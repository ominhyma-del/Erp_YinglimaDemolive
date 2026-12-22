"""remove forced password change: clear must_change_password and PASSWORD_CHANGE_REQUIRED

Revision ID: n0f0r1c2e3p4
Revises: m0b1l2e3d4v5
Create Date: 2026-11-27 12:00:00.000000

The system no longer forces users to change their password (they change it from Profile whenever they want).
This clears the flag on every account and moves accounts stuck in PASSWORD_CHANGE_REQUIRED back to ACTIVE.
Data-only; nothing to undo (the old forced state is not restored on downgrade).
"""

from __future__ import annotations

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "n0f0r1c2e3p4"
down_revision: Union[str, Sequence[str], None] = "m0b1l2e3d4v5"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    if "users" not in sa.inspect(op.get_bind()).get_table_names():
        return
    op.execute("UPDATE users SET status = 'ACTIVE' WHERE status = 'PASSWORD_CHANGE_REQUIRED'")
    op.execute(sa.text("UPDATE users SET must_change_password = :f WHERE must_change_password = :t").bindparams(f=False, t=True))


def downgrade() -> None:
    pass
