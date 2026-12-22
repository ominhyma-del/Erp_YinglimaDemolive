"""Unit tests for NotificationService rule sanitization and recipient filtering."""

from __future__ import annotations

import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.notifications.models import Notification, NotificationRule
from app.notifications.schemas import NotificationRuleUpdate
from app.notifications.service import NotificationService, _parse_uuid_list


def _scalar_result(values: list) -> MagicMock:
    scalars = MagicMock()
    scalars.all.return_value = values
    scalars.first.return_value = values[0] if values else None
    scalars.__iter__ = lambda self: iter(values)
    res = MagicMock()
    res.scalars.return_value = scalars
    return res


def test_parse_uuid_list_deduplicates_and_ignores_invalid() -> None:
    uid1 = uuid.uuid4()
    uid2 = uuid.uuid4()
    parsed = _parse_uuid_list([str(uid1), "not-a-uuid", str(uid1), str(uid2), None])
    assert parsed == [uid1, uid2]


@pytest.mark.asyncio
async def test_update_rule_prunes_deleted_and_unknown_ids(monkeypatch: pytest.MonkeyPatch) -> None:
    """update_rule must drop non-existent or soft-deleted user/role IDs while keeping non-deleted users."""
    active_user_id = uuid.uuid4()
    inactive_user_id = uuid.uuid4()
    deleted_user_id = uuid.uuid4()
    active_role_id = uuid.uuid4()
    deleted_role_id = uuid.uuid4()

    rule = NotificationRule(
        id=uuid.uuid4(),
        event_key="shipment_requirement_raised",
        title="Shipment Planning: Requirement Quantity Added",
        module="planning",
        role_ids=[],
        user_ids=[],
        is_active=True,
    )

    monkeypatch.setattr(
        NotificationService,
        "get_rule_by_key",
        AsyncMock(return_value=rule),
    )

    db = AsyncMock()
    # 1st execute: non-deleted role IDs; 2nd execute: non-deleted user IDs (includes temporarily inactive)
    db.execute.side_effect = [
        _scalar_result([active_role_id]),
        _scalar_result([active_user_id, inactive_user_id]),
    ]

    updated = await NotificationService.update_rule(
        db,
        rule.event_key,
        NotificationRuleUpdate(
            role_ids=[str(active_role_id), str(deleted_role_id), "bad-uuid"],
            user_ids=[
                str(active_user_id),
                str(active_user_id),
                str(inactive_user_id),
                str(deleted_user_id),
                "bad-uuid",
            ],
        ),
    )

    assert updated is rule
    assert updated.role_ids == [str(active_role_id)]
    assert updated.user_ids == [str(active_user_id), str(inactive_user_id)]
    db.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_dispatch_event_notifies_only_active_assigned_recipients(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """dispatch_event must notify only active assigned users/role members, excluding sender."""
    user_d_id = uuid.uuid4()
    role_member_id = uuid.uuid4()
    inactive_user_id = uuid.uuid4()
    sender_id = uuid.uuid4()
    dept_role_id = uuid.uuid4()

    rule = NotificationRule(
        id=uuid.uuid4(),
        event_key="shipment_requirement_raised",
        title="Shipment Planning: Requirement Quantity Added",
        module="planning",
        role_ids=[str(dept_role_id)],
        user_ids=[str(user_d_id), str(inactive_user_id), str(sender_id)],
        is_active=True,
    )

    monkeypatch.setattr(
        NotificationService,
        "get_rule_by_key",
        AsyncMock(return_value=rule),
    )

    db = AsyncMock()
    db.add = MagicMock()
    # 1st execute: role members; 2nd execute: active non-deleted users among candidates
    db.execute.side_effect = [
        _scalar_result([role_member_id]),
        _scalar_result([user_d_id, role_member_id]),
    ]

    recipients = await NotificationService.dispatch_event(
        db,
        event_key=rule.event_key,
        title="Requirement Added",
        message="Only User D and dept member should receive this.",
        sender_id=sender_id,
    )

    assert set(recipients) == {user_d_id, role_member_id}
    assert inactive_user_id not in recipients
    assert sender_id not in recipients
    assert db.add.call_count == 2
    added_user_ids = {call.args[0].user_id for call in db.add.call_args_list}
    assert added_user_ids == {user_d_id, role_member_id}
    assert all(isinstance(call.args[0], Notification) for call in db.add.call_args_list)
    db.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_dispatch_event_empty_rule_notifies_nobody(monkeypatch: pytest.MonkeyPatch) -> None:
    """When role_ids and user_ids are both empty, dispatch_event must notify zero users."""
    rule = NotificationRule(
        id=uuid.uuid4(),
        event_key="empty_rule",
        title="Empty Rule",
        module="planning",
        role_ids=[],
        user_ids=[],
        is_active=True,
    )
    monkeypatch.setattr(NotificationService, "get_rule_by_key", AsyncMock(return_value=rule))

    db = AsyncMock()
    recipients = await NotificationService.dispatch_event(
        db,
        event_key="empty_rule",
        title="Empty",
        message="Nobody should get this.",
    )
    assert recipients == []
    db.execute.assert_not_called()


@pytest.mark.asyncio
async def test_get_rules_auto_prunes_unknown_and_deleted_ids() -> None:
    """get_rules must strip unknown/deleted IDs while preserving temporarily inactive (non-deleted) users."""
    active_user_id = uuid.uuid4()
    inactive_user_id = uuid.uuid4()
    unknown_user_id = uuid.uuid4()
    active_role_id = uuid.uuid4()
    deleted_role_id = uuid.uuid4()

    rule = NotificationRule(
        id=uuid.uuid4(),
        event_key="shipment_requirement_raised",
        title="Shipment Planning: Requirement Quantity Added",
        module="planning",
        role_ids=[str(active_role_id), str(deleted_role_id)],
        user_ids=[str(unknown_user_id), str(active_user_id), str(inactive_user_id)],
        is_active=True,
    )

    db = AsyncMock()
    db.info = {}
    db.execute.side_effect = [
        _scalar_result([rule]),
        _scalar_result([active_role_id]),
        _scalar_result([active_user_id, inactive_user_id]),
    ]

    rules = await NotificationService.get_rules(db)
    assert len(rules) == 1
    assert rules[0].role_ids == [str(active_role_id)]
    assert rules[0].user_ids == [str(active_user_id), str(inactive_user_id)]
    assert db.info.get("_notification_rules_pruned") is True
    db.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_dispatch_event_truncates_oversized_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    """dispatch_event must clamp oversized title/type/link fields so DB VARCHAR limits never fail."""
    recipient_id = uuid.uuid4()
    long_event_key = "x" * 80
    rule = NotificationRule(
        id=uuid.uuid4(),
        event_key=long_event_key,
        title="Long Event",
        module="m" * 70,
        role_ids=[],
        user_ids=[str(recipient_id)],
        is_active=True,
    )
    monkeypatch.setattr(NotificationService, "get_rule_by_key", AsyncMock(return_value=rule))

    db = AsyncMock()
    db.add = MagicMock()
    db.execute.side_effect = [_scalar_result([recipient_id])]

    recipients = await NotificationService.dispatch_event(
        db,
        event_key=long_event_key,
        title="T" * 400,
        message="Body text",
        link="/planning?" + ("a" * 300),
    )

    assert recipients == [recipient_id]
    notif = db.add.call_args.args[0]
    assert isinstance(notif, Notification)
    assert len(notif.type) == 50
    assert len(notif.module or "") == 50
    assert len(notif.title) == 255
    assert notif.title.endswith("...")
    assert notif.link is None
