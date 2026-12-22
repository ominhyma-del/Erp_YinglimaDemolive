"""Forced password change is removed: resets never force a change, 'forgot password' notifies admins."""

from __future__ import annotations

import importlib
import importlib.util
from pathlib import Path
from types import SimpleNamespace

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

ROOT = Path(__file__).resolve().parents[1]
for path in sorted((ROOT / "app").rglob("models.py")):
    importlib.import_module(".".join(path.relative_to(ROOT).with_suffix("").parts))

from app.auth.service import AuthService  # noqa: E402
from app.database.base import Base  # noqa: E402
from app.notifications.models import Notification  # noqa: E402
from app.rbac.models import Role, UserRole  # noqa: E402
from app.users.models import User, UserStatus  # noqa: E402


@pytest.fixture
async def maker():
    engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    async with engine.begin() as conn:
        await conn.run_sync(lambda c: Base.metadata.create_all(c, tables=[User.__table__, Role.__table__, UserRole.__table__, Notification.__table__]))
    yield async_sessionmaker(engine, expire_on_commit=False)
    await engine.dispose()


class _Repo:
    def __init__(self, user):
        self.user = user

    async def get_by_identifier(self, _identifier):
        return self.user

    async def update(self, _user):
        return None


def _service(session, user) -> AuthService:
    svc = AuthService.__new__(AuthService)
    svc.user_repository = _Repo(user)
    svc.role_repository = SimpleNamespace(session=session)
    return svc


@pytest.mark.asyncio
async def test_forgot_password_notifies_admins_and_does_not_touch_the_account(maker):
    async with maker() as s:
        admin = User(username="boss", email="boss@x.com", first_name="Boss")
        user = User(username="ravi", email="ravi@x.com", first_name="Ravi")
        role = Role(name="super_admin")
        s.add_all([admin, user, role])
        await s.flush()
        s.add(UserRole(user_id=admin.id, role_id=role.id))
        await s.flush()

        await _service(s, user).forgot_password("ravi")
        await s.commit()

        assert user.must_change_password is False
        assert user.status != UserStatus.PASSWORD_CHANGE_REQUIRED
        notes = (await s.execute(select(Notification))).scalars().all()
        assert [n.user_id for n in notes] == [admin.id]
        assert notes[0].type == "PASSWORD_RESET_REQUEST"


def test_migration_clears_forced_state():
    import sqlalchemy as sa

    engine = sa.create_engine("sqlite://")
    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY, status VARCHAR, must_change_password BOOLEAN)"))
        conn.execute(text("INSERT INTO users VALUES (1, 'PASSWORD_CHANGE_REQUIRED', 1), (2, 'ACTIVE', 0)"))
        path = ROOT / "alembic" / "versions" / "n0f0r1c2e3p4_remove_forced_password_change.py"
        spec = importlib.util.spec_from_file_location("mig", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        with Operations.context(MigrationContext.configure(conn)):
            mod.upgrade()
        rows = conn.execute(text("SELECT status, must_change_password FROM users ORDER BY id")).all()
    assert rows == [("ACTIVE", 0), ("ACTIVE", 0)]
