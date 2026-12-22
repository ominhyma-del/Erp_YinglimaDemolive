"""
Push notifications for the mobile app via Firebase Cloud Messaging (HTTP v1).

How it is wired
---------------
Every row added to ``notifications`` (whichever module creates it) is noticed by an ORM ``after_insert`` hook and
remembered on its database session.  Only when that session COMMITS are the remembered notifications pushed, in a
background task with its own database session.  So:

* a rolled-back transaction never produces a push;
* the request that created the notification never waits for Firebase;
* any failure here is logged and swallowed -- it can never break the business write.

Nothing at all happens unless ``MOBILE_PUSH_ENABLED=true`` and ``FCM_SERVICE_ACCOUNT_JSON`` is set.
Tokens that Firebase reports as no longer valid are cleared from ``mobile_devices``.
"""

from __future__ import annotations

import asyncio
import base64
import json
import time
import uuid
from typing import Any

from sqlalchemy import event, select, update
from sqlalchemy.orm import Session, object_session

from app.core.config import settings
from app.core.logging import get_logger

logger = get_logger(__name__)

_FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
_PENDING_KEY = "mobile_push_pending"
_MAX_CONCURRENT_SENDS = 10

_token_cache: dict[str, Any] = {"token": None, "exp": 0.0}
_background_tasks: set[asyncio.Task] = set()
_hooks_registered = False


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
def _service_account() -> dict | None:
    raw = (getattr(settings, "FCM_SERVICE_ACCOUNT_JSON", "") or "").strip()
    if not raw:
        return None
    try:
        if not raw.startswith("{"):
            raw = base64.b64decode(raw).decode("utf-8")
        data = json.loads(raw)
        if data.get("client_email") and data.get("private_key"):
            return data
    except Exception:  # noqa: BLE001
        logger.warning("FCM_SERVICE_ACCOUNT_JSON is set but could not be parsed; push stays off.")
    return None


def push_is_configured() -> bool:
    """True only when push is switched on AND a usable service account is present."""
    return bool(getattr(settings, "MOBILE_PUSH_ENABLED", False)) and _service_account() is not None


def _project_id(sa: dict) -> str:
    return (getattr(settings, "FCM_PROJECT_ID", "") or "").strip() or str(sa.get("project_id") or "")


# ---------------------------------------------------------------------------
# Firebase HTTP v1
# ---------------------------------------------------------------------------
async def _access_token(client: Any, sa: dict) -> str:
    """OAuth2 access token for FCM, cached until one minute before it expires."""
    now = time.time()
    if _token_cache["token"] and now < float(_token_cache["exp"]) - 60:
        return str(_token_cache["token"])

    import jwt  # pyjwt (already a dependency)

    token_uri = sa.get("token_uri") or "https://oauth2.googleapis.com/token"
    assertion = jwt.encode(
        {"iss": sa["client_email"], "scope": _FCM_SCOPE, "aud": token_uri, "iat": int(now), "exp": int(now) + 3600},
        sa["private_key"],
        algorithm="RS256",
    )
    resp = await client.post(
        token_uri,
        data={"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer", "assertion": assertion},
        timeout=15,
    )
    resp.raise_for_status()
    body = resp.json()
    _token_cache["token"] = body["access_token"]
    _token_cache["exp"] = now + float(body.get("expires_in", 3600))
    return str(_token_cache["token"])


def _is_dead_token_response(status_code: int, body: str) -> bool:
    if status_code == 404:
        return True
    return status_code == 400 and ("UNREGISTERED" in body or "registration token" in body.lower())


async def _send_one(client: Any, sa: dict, access_token: str, push_token: str, message: dict) -> str:
    """Send one message; returns "ok", "dead" (token must be dropped) or "error"."""
    url = f"https://fcm.googleapis.com/v1/projects/{_project_id(sa)}/messages:send"
    payload = {"message": {**message, "token": push_token}}
    try:
        resp = await client.post(url, json=payload, headers={"Authorization": f"Bearer {access_token}"}, timeout=15)
    except Exception as exc:  # noqa: BLE001
        logger.warning("FCM send failed (network): %s", exc)
        return "error"
    if resp.status_code == 200:
        return "ok"
    if _is_dead_token_response(resp.status_code, resp.text):
        return "dead"
    logger.warning("FCM send failed: HTTP %s %s", resp.status_code, resp.text[:300])
    return "error"


def build_message(item: dict) -> dict:
    """FCM message for one notification row (data values must be strings)."""
    data = {
        "notification_id": str(item.get("id") or ""),
        "type": str(item.get("type") or ""),
        "link": str(item.get("link") or ""),
        "erp_key": str(getattr(settings, "ERP_KEY", "") or ""),
    }
    return {
        "notification": {"title": str(item.get("title") or "")[:200], "body": str(item.get("message") or "")[:1000]},
        "data": data,
        "android": {"priority": "HIGH", "notification": {"channel_id": "erp_default"}},
        "apns": {"payload": {"aps": {"sound": "default"}}},
    }


async def deliver(items: list[dict]) -> dict[str, int]:
    """Push every item to every active device of its user.  Safe to call directly (tests, scripts)."""
    result = {"sent": 0, "dead": 0, "failed": 0}
    sa = _service_account()
    if not items or not push_is_configured() or sa is None:
        return result

    import httpx

    from app.database.engine import get_sessionmaker
    from app.mobile.models import MobileDevice

    user_ids = {uuid.UUID(str(i["user_id"])) for i in items if i.get("user_id")}
    async with get_sessionmaker()() as db:
        rows = (
            await db.execute(
                select(MobileDevice.id, MobileDevice.user_id, MobileDevice.push_token).where(
                    MobileDevice.user_id.in_(user_ids),
                    MobileDevice.revoked_at.is_(None),
                    MobileDevice.push_token.is_not(None),
                )
            )
        ).all()
        if not rows:
            return result
        by_user: dict[uuid.UUID, list[tuple[uuid.UUID, str]]] = {}
        for device_id, user_id, token in rows:
            by_user.setdefault(user_id, []).append((device_id, token))

        dead: set[uuid.UUID] = set()
        sem = asyncio.Semaphore(_MAX_CONCURRENT_SENDS)
        async with httpx.AsyncClient() as client:
            access = await _access_token(client, sa)

            async def _one(device_pk: uuid.UUID, token: str, message: dict) -> None:
                async with sem:
                    outcome = await _send_one(client, sa, access, token, message)
                if outcome == "ok":
                    result["sent"] += 1
                elif outcome == "dead":
                    result["dead"] += 1
                    dead.add(device_pk)
                else:
                    result["failed"] += 1

            jobs = []
            for item in items:
                message = build_message(item)
                for device_pk, token in by_user.get(uuid.UUID(str(item["user_id"])), []):
                    jobs.append(_one(device_pk, token, message))
            await asyncio.gather(*jobs)

        if dead:
            await db.execute(update(MobileDevice).where(MobileDevice.id.in_(dead)).values(push_token=None))
            await db.commit()
    return result


# ---------------------------------------------------------------------------
# ORM hooks: push after commit, for notifications created anywhere
# ---------------------------------------------------------------------------
def _remember_notification(_mapper: Any, _connection: Any, target: Any) -> None:
    if not push_is_configured():
        return
    session = object_session(target)
    if session is None:
        return
    session.info.setdefault(_PENDING_KEY, []).append(
        {
            "id": getattr(target, "id", None),
            "user_id": getattr(target, "user_id", None),
            "type": getattr(target, "type", None),
            "title": getattr(target, "title", None),
            "message": getattr(target, "message", None),
            "link": getattr(target, "link", None),
        }
    )


def _on_commit(session: Session) -> None:
    pending = session.info.pop(_PENDING_KEY, None)
    if not pending:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return  # no event loop (sync script) -- nothing to schedule on

    async def _run() -> None:
        try:
            await deliver(pending)
        except Exception:  # noqa: BLE001
            logger.exception("Mobile push delivery failed.")

    task = loop.create_task(_run())
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)


def _on_rollback(session: Session, *_: Any) -> None:
    session.info.pop(_PENDING_KEY, None)


def register_push_hooks() -> None:
    """Attach the ORM hooks once per process (idempotent)."""
    global _hooks_registered
    if _hooks_registered:
        return
    from app.notifications.models import Notification

    event.listen(Notification, "after_insert", _remember_notification)
    event.listen(Session, "after_commit", _on_commit)
    event.listen(Session, "after_soft_rollback", _on_rollback)
    _hooks_registered = True
