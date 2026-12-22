"""create mobile_devices table (Flutter mobile app)

Revision ID: m0b1l2e3d4v5
Revises: h0c1d2e3f4a5
Create Date: 2026-11-26 12:00:00.000000

One row per user per mobile-app installation: platform, app version, FCM push token and the login session the phone
last used (so a single phone can be signed out without touching the user's other logins).  Purely additive.
"""

from __future__ import annotations

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect

from app.database.base import GUID

revision: str = "m0b1l2e3d4v5"
down_revision: Union[str, Sequence[str], None] = "h0c1d2e3f4a5"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    if "mobile_devices" in inspect(bind).get_table_names():
        return
    op.create_table(
        "mobile_devices",
        sa.Column("id", GUID(), primary_key=True, nullable=False),
        sa.Column("user_id", GUID(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("device_id", sa.String(length=128), nullable=False),
        sa.Column("platform", sa.String(length=20), nullable=False, server_default="android"),
        sa.Column("device_name", sa.String(length=150), nullable=True),
        sa.Column("os_version", sa.String(length=60), nullable=True),
        sa.Column("app_version", sa.String(length=30), nullable=True),
        sa.Column("push_token", sa.Text(), nullable=True),
        sa.Column("session_id", sa.String(length=80), nullable=True),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("user_id", "device_id", name="uq_mobile_devices_user_device"),
    )
    op.create_index("ix_mobile_devices_user_id", "mobile_devices", ["user_id"])
    op.create_index("ix_mobile_devices_device_id", "mobile_devices", ["device_id"])
    op.create_index("ix_mobile_devices_session_id", "mobile_devices", ["session_id"])


def downgrade() -> None:
    bind = op.get_bind()
    if "mobile_devices" not in inspect(bind).get_table_names():
        return
    op.drop_index("ix_mobile_devices_session_id", table_name="mobile_devices")
    op.drop_index("ix_mobile_devices_device_id", table_name="mobile_devices")
    op.drop_index("ix_mobile_devices_user_id", table_name="mobile_devices")
    op.drop_table("mobile_devices")
