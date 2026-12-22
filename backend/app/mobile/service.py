"""Business logic for mobile devices."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.mobile.models import MobileDevice
from app.mobile.schemas import DeviceRead, DeviceRegisterRequest


def _now() -> datetime:
    return datetime.now(timezone.utc)


def to_read(device: MobileDevice, current_session_id: str = "") -> DeviceRead:
    return DeviceRead(
        id=device.id,
        device_id=device.device_id,
        platform=device.platform,
        device_name=device.device_name,
        os_version=device.os_version,
        app_version=device.app_version,
        has_push_token=bool(device.push_token),
        is_current=bool(current_session_id) and device.session_id == current_session_id and device.revoked_at is None,
        last_seen_at=device.last_seen_at,
        revoked_at=device.revoked_at,
        created_at=device.created_at,
    )


class MobileDeviceService:
    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def register(self, *, user_id: uuid.UUID, session_id: str, payload: DeviceRegisterRequest) -> MobileDevice:
        """
        Create or refresh this user's row for this app install.

        A push token belongs to ONE phone.  When several employees share a phone, the token is moved to whoever is
        signed in now, so nobody receives another person's notifications.
        """
        now = _now()
        device = (
            await self.db.execute(
                select(MobileDevice).where(MobileDevice.user_id == user_id, MobileDevice.device_id == payload.device_id)
            )
        ).scalars().first()
        if device is None:
            device = MobileDevice(user_id=user_id, device_id=payload.device_id, platform=payload.platform)
            self.db.add(device)

        device.platform = payload.platform
        device.device_name = payload.device_name
        device.os_version = payload.os_version
        device.app_version = payload.app_version
        device.session_id = session_id or device.session_id
        device.last_seen_at = now
        device.revoked_at = None
        if payload.push_token:
            device.push_token = payload.push_token
        await self.db.flush()

        # Same physical phone (same install id or same push token) under OTHER users: stop pushing to them.
        conditions = [MobileDevice.device_id == payload.device_id]
        if payload.push_token:
            conditions.append(MobileDevice.push_token == payload.push_token)
        for condition in conditions:
            await self.db.execute(
                update(MobileDevice)
                .where(condition, MobileDevice.user_id != user_id, MobileDevice.push_token.is_not(None))
                .values(push_token=None)
            )
        await self.db.flush()
        return device

    async def list_for_user(self, user_id: uuid.UUID) -> list[MobileDevice]:
        rows = await self.db.execute(
            select(MobileDevice)
            .where(MobileDevice.user_id == user_id)
            .order_by(MobileDevice.revoked_at.is_not(None), MobileDevice.last_seen_at.desc())
        )
        return list(rows.scalars().all())

    async def get_owned(self, *, user_id: uuid.UUID, device_pk: uuid.UUID) -> MobileDevice | None:
        device = await self.db.get(MobileDevice, device_pk)
        if device is None or device.user_id != user_id:
            return None
        return device

    async def mark_signed_out(self, device: MobileDevice) -> str | None:
        """Mark the device signed out; returns the session id that must be revoked (if any)."""
        sid = device.session_id
        device.revoked_at = _now()
        device.push_token = None
        await self.db.flush()
        return sid
