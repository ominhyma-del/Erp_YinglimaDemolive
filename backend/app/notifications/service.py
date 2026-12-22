"""
Notification Service.

Handles fetching and updating notification rules, retrieving user inbox alerts,
and dispatching events to mapped roles/departments and users.
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import date
from typing import Any, Sequence

from sqlalchemy import event, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session, object_session

from app.notifications.models import Notification, NotificationRule
from app.notifications.schemas import NotificationRuleUpdate
from app.rbac.models import Role, RoleAssignmentStatus, UserRole
from app.users.models import User, UserStatus

logger = logging.getLogger("notifications")

_WS_PENDING_KEY = "_pending_ws_notifications"
_ws_hooks_registered = False
_ws_background_tasks: set[asyncio.Task[Any]] = set()


def _truncate_str(value: str | None, max_len: int, *, ellipsis: bool = False) -> str | None:
    if value is None:
        return None
    if len(value) <= max_len:
        return value
    if ellipsis and max_len > 3:
        return value[: max_len - 3] + "..."
    return value[:max_len]


def _remember_ws_notification(_mapper: Any, _connection: Any, target: Any) -> None:
    session = object_session(target)
    if session is None:
        return
    user_id = getattr(target, "user_id", None)
    if user_id is None:
        return
    session.info.setdefault(_WS_PENDING_KEY, []).append(
        {
            "id": str(getattr(target, "id", "") or uuid.uuid4()),
            "user_id": str(user_id),
            "type": getattr(target, "type", None),
            "module": getattr(target, "module", None),
            "title": getattr(target, "title", None),
        }
    )


def _on_ws_commit(session: Session) -> None:
    pending = session.info.pop(_WS_PENDING_KEY, None)
    if not pending:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return

    async def _broadcast() -> None:
        try:
            from app.events.channels import user_channel
            from app.events.dispatcher import EventDispatcher
            from app.events.models import Event

            dispatcher = EventDispatcher()
            for item in pending:
                try:
                    uid = uuid.UUID(item["user_id"])
                except (ValueError, TypeError):
                    continue
                ev = Event(
                    event_type="notification.created",
                    entity="notification",
                    entity_id=item["id"],
                    user_id=uid,
                    changes={
                        "type": item.get("type"),
                        "module": item.get("module"),
                        "title": item.get("title"),
                    },
                )
                await dispatcher.publish(user_channel(uid), ev)
        except Exception:  # noqa: BLE001
            logger.exception("Live notification WebSocket broadcast failed.")

    task = loop.create_task(_broadcast())
    _ws_background_tasks.add(task)
    task.add_done_callback(_ws_background_tasks.discard)


def _on_ws_rollback(session: Session, *_: Any) -> None:
    session.info.pop(_WS_PENDING_KEY, None)


def register_notification_live_hooks() -> None:
    """Attach after-commit WebSocket notification hooks once per process (idempotent)."""
    global _ws_hooks_registered
    if _ws_hooks_registered:
        return
    event.listen(Notification, "after_insert", _remember_ws_notification)
    event.listen(Session, "after_commit", _on_ws_commit)
    event.listen(Session, "after_rollback", _on_ws_rollback)
    _ws_hooks_registered = True


register_notification_live_hooks()


def _parse_uuid_list(values: Sequence[Any] | None) -> list[uuid.UUID]:
    """Parse a sequence of UUID-like values into a deduplicated, order-preserving list."""
    parsed: list[uuid.UUID] = []
    seen: set[uuid.UUID] = set()
    for val in values or []:
        try:
            uid = uuid.UUID(str(val))
        except (ValueError, TypeError):
            continue
        if uid not in seen:
            seen.add(uid)
            parsed.append(uid)
    return parsed


class NotificationService:
    """Core service for managing notification rules and dispatching in-app alerts."""

    @staticmethod
    async def get_rules(db: AsyncSession) -> Sequence[NotificationRule]:
        stmt = select(NotificationRule).order_by(NotificationRule.module, NotificationRule.created_at)
        result = await db.execute(stmt)
        rules = list(result.scalars().all())
        if not rules:
            return rules

        all_role_uuids = _parse_uuid_list(
            [rid for rule in rules for rid in (rule.role_ids or [])]
        )
        all_user_uuids = _parse_uuid_list(
            [uid for rule in rules for uid in (rule.user_ids or [])]
        )

        valid_role_set: set[uuid.UUID] = set()
        if all_role_uuids:
            role_res = await db.execute(
                select(Role.id).where(
                    Role.id.in_(all_role_uuids),
                    Role.deleted_at.is_(None),
                )
            )
            valid_role_set = set(role_res.scalars().all())

        valid_user_set: set[uuid.UUID] = set()
        if all_user_uuids:
            user_res = await db.execute(
                select(User.id).where(
                    User.id.in_(all_user_uuids),
                    User.deleted_at.is_(None),
                )
            )
            valid_user_set = set(user_res.scalars().all())

        changed = False
        for rule in rules:
            cleaned_roles = [
                str(rid)
                for rid in _parse_uuid_list(rule.role_ids)
                if rid in valid_role_set
            ]
            if cleaned_roles != (rule.role_ids or []):
                rule.role_ids = cleaned_roles
                changed = True

            cleaned_users = [
                str(uid)
                for uid in _parse_uuid_list(rule.user_ids)
                if uid in valid_user_set
            ]
            if cleaned_users != (rule.user_ids or []):
                rule.user_ids = cleaned_users
                changed = True

        if changed:
            await db.flush()
            info = getattr(db, "info", None)
            if isinstance(info, dict):
                info["_notification_rules_pruned"] = True

        return rules

    @staticmethod
    async def get_rule_by_key(db: AsyncSession, event_key: str) -> NotificationRule | None:
        stmt = select(NotificationRule).where(NotificationRule.event_key == event_key)
        result = await db.execute(stmt)
        return result.scalars().first()

    @staticmethod
    async def update_rule(
        db: AsyncSession, event_key: str, data: NotificationRuleUpdate
    ) -> NotificationRule | None:
        rule = await NotificationService.get_rule_by_key(db, event_key)
        if not rule:
            return None

        if data.role_ids is not None:
            parsed_roles = _parse_uuid_list(data.role_ids)
            if parsed_roles:
                res = await db.execute(
                    select(Role.id).where(
                        Role.id.in_(parsed_roles),
                        Role.deleted_at.is_(None),
                    )
                )
                valid_role_set = set(res.scalars().all())
                rule.role_ids = [str(rid) for rid in parsed_roles if rid in valid_role_set]
            else:
                rule.role_ids = []

        if data.user_ids is not None:
            parsed_users = _parse_uuid_list(data.user_ids)
            if parsed_users:
                res = await db.execute(
                    select(User.id).where(
                        User.id.in_(parsed_users),
                        User.deleted_at.is_(None),
                    )
                )
                valid_user_set = set(res.scalars().all())
                rule.user_ids = [str(uid) for uid in parsed_users if uid in valid_user_set]
            else:
                rule.user_ids = []

        if data.is_active is not None:
            rule.is_active = data.is_active

        await db.flush()
        return rule

    @staticmethod
    async def get_user_notifications(
        db: AsyncSession, user_id: uuid.UUID, limit: int = 50, unread_only: bool = False
    ) -> Sequence[Notification]:
        stmt = select(Notification).where(Notification.user_id == user_id)
        if unread_only:
            stmt = stmt.where(Notification.is_read.is_(False))
        stmt = stmt.order_by(Notification.created_at.desc()).limit(limit)
        result = await db.execute(stmt)
        return result.scalars().all()

    @staticmethod
    async def get_unread_count(db: AsyncSession, user_id: uuid.UUID) -> int:
        stmt = select(func.count()).select_from(Notification).where(
            Notification.user_id == user_id,
            Notification.is_read.is_(False),
        )
        result = await db.execute(stmt)
        return result.scalar() or 0

    @staticmethod
    async def mark_as_read(db: AsyncSession, notification_id: uuid.UUID, user_id: uuid.UUID) -> bool:
        stmt = (
            update(Notification)
            .where(Notification.id == notification_id, Notification.user_id == user_id)
            .values(is_read=True)
        )
        res = await db.execute(stmt)
        await db.flush()
        return (res.rowcount or 0) > 0

    @staticmethod
    async def mark_all_as_read(db: AsyncSession, user_id: uuid.UUID) -> int:
        stmt = (
            update(Notification)
            .where(Notification.user_id == user_id, Notification.is_read.is_(False))
            .values(is_read=True)
        )
        res = await db.execute(stmt)
        await db.flush()
        return res.rowcount or 0

    @staticmethod
    async def dispatch_event(
        db: AsyncSession,
        event_key: str,
        title: str,
        message: str,
        link: str | None = None,
        sender_id: uuid.UUID | None = None,
    ) -> list[uuid.UUID]:
        """
        Dispatches an in-app alert according to the configured rule for event_key.
        Finds all active users matching the rule's role_ids and user_ids, excluding sender_id.
        """
        rule = await NotificationService.get_rule_by_key(db, event_key)
        if not rule or not rule.is_active:
            return []

        candidate_ids: set[uuid.UUID] = set()

        # 1. Parse directly assigned user IDs
        for uid in _parse_uuid_list(rule.user_ids):
            candidate_ids.add(uid)

        # 2. Parse mapped role/department IDs and find active, non-expired member users of active roles
        role_uuids = _parse_uuid_list(rule.role_ids)
        if role_uuids:
            today = date.today()
            stmt = (
                select(UserRole.user_id)
                .join(Role, Role.id == UserRole.role_id)
                .where(
                    UserRole.role_id.in_(role_uuids),
                    UserRole.status == RoleAssignmentStatus.ACTIVE,
                    or_(UserRole.effective_from.is_(None), UserRole.effective_from <= today),
                    or_(UserRole.effective_to.is_(None), UserRole.effective_to >= today),
                    Role.deleted_at.is_(None),
                )
            )
            res = await db.execute(stmt)
            for r in res.scalars():
                candidate_ids.add(r)

        # 3. Filter to active, non-deleted users only and exclude sender
        if sender_id and sender_id in candidate_ids:
            candidate_ids.remove(sender_id)

        if not candidate_ids:
            return []

        active_users_res = await db.execute(
            select(User.id).where(
                User.id.in_(candidate_ids),
                User.deleted_at.is_(None),
                User.is_active.is_(True),
                User.status == UserStatus.ACTIVE,
            )
        )
        recipient_ids = set(active_users_res.scalars().all())

        if not recipient_ids:
            return []

        # 4. Create notification records in bulk (safely truncated + SAVEPOINT isolated so failures never poison caller tx)
        safe_type = _truncate_str(rule.event_key, 50) or "notification"
        safe_module = _truncate_str(rule.module, 50)
        safe_title = _truncate_str(title, 255, ellipsis=True) or "Notification"
        safe_link = link if (link is None or len(link) <= 255) else None

        def _add_records() -> None:
            for r_user_id in recipient_ids:
                notif = Notification(
                    user_id=r_user_id,
                    sender_id=sender_id,
                    type=safe_type,
                    module=safe_module,
                    title=safe_title,
                    message=message,
                    link=safe_link,
                    is_read=False,
                )
                db.add(notif)

        if isinstance(db, AsyncSession):
            async with db.begin_nested():
                _add_records()
                await db.flush()
        else:
            _add_records()
            await db.flush()

        logger.info(f"Dispatched notification '{event_key}' to {len(recipient_ids)} recipients.")
        return list(recipient_ids)

    @staticmethod
    async def get_active_users(db: AsyncSession) -> list[dict[str, Any]]:
        """Retrieve active users belonging to Yinglima ERP for notification recipient configuration."""
        stmt = (
            select(User)
            .where(
                User.deleted_at.is_(None),
                User.is_active.is_(True),
                User.status == UserStatus.ACTIVE,
            )
            .order_by(User.display_name.nulls_last(), User.first_name.nulls_last(), User.username)
        )
        result = await db.execute(stmt)
        users = result.scalars().all()
        return [
            {
                "id": str(u.id),
                "username": u.username or u.employee_code or "user",
                "display_name": (u.display_name or "").strip() or u.full_name,
                "full_name": u.full_name,
                "first_name": u.first_name,
                "last_name": u.last_name,
                "email": u.email,
            }
            for u in users
        ]
