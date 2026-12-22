"""ORM model for registered mobile devices (one row per user per app install)."""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.database.base import GUID, Base, TimestampMixin, UUIDPrimaryKeyMixin


class MobileDevice(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    """
    A phone/tablet on which a user is signed in to the mobile app.

    ``device_id`` is a random id the app generates once per installation and keeps in secure storage, so re-installing
    the app or signing in again updates the same row instead of creating duplicates.  ``session_id`` is the login
    session the device last used; signing the device out revokes exactly that session (other logins are untouched).
    Rows are never deleted by the app: a signed-out device keeps its history with ``revoked_at`` set.
    """

    __tablename__ = "mobile_devices"
    __table_args__ = (UniqueConstraint("user_id", "device_id", name="uq_mobile_devices_user_device"),)

    user_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    device_id: Mapped[str] = mapped_column(String(128), nullable=False, index=True)
    platform: Mapped[str] = mapped_column(String(20), nullable=False, default="android")
    device_name: Mapped[str | None] = mapped_column(String(150), nullable=True)
    os_version: Mapped[str | None] = mapped_column(String(60), nullable=True)
    app_version: Mapped[str | None] = mapped_column(String(30), nullable=True)
    push_token: Mapped[str | None] = mapped_column(Text, nullable=True)
    session_id: Mapped[str | None] = mapped_column(String(80), nullable=True, index=True)
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"<MobileDevice user={self.user_id} device={self.device_id} platform={self.platform}>"
