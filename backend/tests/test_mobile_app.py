"""Tests for the Flutter mobile-app support module (app/mobile): devices, bootstrap, push, migration."""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import json
import uuid
from pathlib import Path

import httpx
import pytest
import pytest_asyncio
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import inspect, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool


def _import_all_models() -> None:
    root = Path(__file__).resolve().parents[1]
    for path in sorted((root / "app").rglob("models.py")):
        importlib.import_module(".".join(path.relative_to(root).with_suffix("").parts))


_import_all_models()

import app.database.engine as engine_module  # noqa: E402
from app.auth.dependencies import get_auth_service, get_current_user  # noqa: E402
from app.auth.service import CurrentUser  # noqa: E402
from app.core.config import settings  # noqa: E402
from app.core.exception_handlers import register_exception_handlers  # noqa: E402
from app.database.base import Base  # noqa: E402
from app.database.session import get_db_session  # noqa: E402
from app.mobile import push as push_module  # noqa: E402
from app.mobile.models import MobileDevice  # noqa: E402
from app.mobile.routes import router as mobile_router  # noqa: E402
from app.notifications.models import Notification  # noqa: E402
from app.organizations.dependencies import get_organization_service  # noqa: E402
from app.rbac.dependencies import get_rbac_service  # noqa: E402
from app.users.models import User  # noqa: E402

VERSIONS = Path(__file__).resolve().parents[1] / "alembic" / "versions"
MIGRATION = "m0b1l2e3d4v5_create_mobile_devices_table.py"


def _migrate(sync_conn, direction: str = "upgrade") -> None:
    spec = importlib.util.spec_from_file_location(MIGRATION[:-3], VERSIONS / MIGRATION)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    with Operations.context(MigrationContext.configure(sync_conn)):
        getattr(module, direction)()


class _Role:
    def __init__(self, name: str) -> None:
        self.name = name


class _StubRbac:
    async def list_roles_for_user(self, _user_id):
        return [_Role("Sales")]


class _Org:
    company_name = "YINGLIMA IMPORT & EXPORT"
    legal_name = "Inhyma Solutions LLP"
    logo_url = "/uploads/branding/logo.png"
    logo_data = "data:image/png;base64,AAAA"


class _StubOrgService:
    async def get_or_raise(self):
        return _Org()


class _StubAuth:
    def __init__(self) -> None:
        self.revoked: list[str] = []

    async def revoke_session(self, sid: str, *, reason: str = "") -> None:
        self.revoked.append(sid)


@pytest_asyncio.fixture
async def env():
    engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    async with engine.begin() as conn:
        await conn.run_sync(lambda c: Base.metadata.create_all(c, tables=[User.__table__, Notification.__table__]))
        await conn.run_sync(_migrate, "upgrade")
    maker = async_sessionmaker(engine, expire_on_commit=False)

    user_a = User(username="alice", email="alice@example.com", first_name="Alice")
    user_b = User(username="bob", email="bob@example.com", first_name="Bob")
    async with maker() as s:
        s.add_all([user_a, user_b])
        await s.commit()

    auth = _StubAuth()
    state = {
        "user": CurrentUser(id=user_a.id, username="alice", permissions={"company.view", "saleorder.view"}, session_id="sess-a")
    }
    app = FastAPI()
    register_exception_handlers(app)
    app.include_router(mobile_router, prefix="/api/v1")

    async def _db():
        async with maker() as session:
            yield session
            await session.commit()

    app.dependency_overrides[get_db_session] = _db
    app.dependency_overrides[get_current_user] = lambda: state["user"]
    app.dependency_overrides[get_rbac_service] = lambda: _StubRbac()
    app.dependency_overrides[get_organization_service] = lambda: _StubOrgService()
    app.dependency_overrides[get_auth_service] = lambda: auth

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        yield {"client": client, "maker": maker, "state": state, "a": user_a, "b": user_b, "auth": auth, "engine": engine}
    await engine.dispose()


def _device(device_id: str = "install-0001", token: str | None = "tok-1") -> dict:
    return {"device_id": device_id, "platform": "android", "device_name": "Pixel 8", "app_version": "1.0.0", "push_token": token}


@pytest.mark.asyncio
async def test_register_is_idempotent_and_lists_current_device(env):
    c = env["client"]
    r1 = await c.post("/api/v1/mobile/devices", json=_device())
    assert r1.status_code == 200, r1.text
    r2 = await c.post("/api/v1/mobile/devices", json={**_device(), "app_version": "1.0.1"})
    assert r2.status_code == 200
    assert r1.json()["data"]["id"] == r2.json()["data"]["id"]

    listed = (await c.get("/api/v1/mobile/devices")).json()["data"]
    assert len(listed) == 1
    assert listed[0]["app_version"] == "1.0.1"
    assert listed[0]["is_current"] is True
    assert listed[0]["has_push_token"] is True
    assert "push_token" not in listed[0]  # the token itself is never returned


@pytest.mark.asyncio
async def test_shared_phone_moves_push_token_to_signed_in_user(env):
    c = env["client"]
    await c.post("/api/v1/mobile/devices", json=_device())
    env["state"]["user"] = CurrentUser(id=env["b"].id, username="bob", permissions=set(), session_id="sess-b")
    await c.post("/api/v1/mobile/devices", json=_device())

    async with env["maker"]() as s:
        rows = {d.user_id: d for d in (await s.execute(select(MobileDevice))).scalars()}
    assert rows[env["a"].id].push_token is None
    assert rows[env["b"].id].push_token == "tok-1"


@pytest.mark.asyncio
async def test_sign_out_device_revokes_its_session_and_is_owner_only(env):
    c = env["client"]
    device = (await c.post("/api/v1/mobile/devices", json=_device())).json()["data"]

    env["state"]["user"] = CurrentUser(id=env["b"].id, username="bob", permissions=set(), session_id="sess-b")
    assert (await c.delete(f"/api/v1/mobile/devices/{device['id']}")).status_code == 404
    assert env["auth"].revoked == []

    env["state"]["user"] = CurrentUser(id=env["a"].id, username="alice", permissions=set(), session_id="sess-a")
    resp = await c.delete(f"/api/v1/mobile/devices/{device['id']}")
    assert resp.status_code == 200
    assert resp.json()["data"]["revoked_at"] is not None
    assert resp.json()["data"]["has_push_token"] is False
    assert env["auth"].revoked == ["sess-a"]


@pytest.mark.asyncio
async def test_bootstrap_returns_profile_permissions_branding_and_versions(env, monkeypatch):
    import app.auth.routes as auth_routes

    seen = {}

    async def fake_profile(*, request, current_user, rbac_service, db):
        seen["user"] = current_user.username
        return {
            "success": True,
            "data": {
                "username": current_user.username,
                "roles": ["Sales"],
                "permissions": sorted(current_user.permissions),
                "hrms_effective_modules": ["attendance", "leave"],
                "crm_is_active_salesperson": True,
            },
        }

    monkeypatch.setattr(auth_routes, "get_profile", fake_profile)
    monkeypatch.setattr(settings, "MOBILE_MIN_APP_VERSION", "1.2.0")
    monkeypatch.setattr(settings, "MOBILE_LATEST_APP_VERSION", "1.3.0")
    data = (await env["client"].get("/api/v1/mobile/bootstrap")).json()["data"]
    assert seen["user"] == "alice"
    # Profile is exactly what GET /auth/profile produces (incl. HRMS location visibility & salesperson flag).
    assert data["profile"]["permissions"] == ["company.view", "saleorder.view"]
    assert data["profile"]["hrms_effective_modules"] == ["attendance", "leave"]
    assert data["profile"]["crm_is_active_salesperson"] is True
    assert data["branding"]["logo_url"].startswith("/api/v1/organizations/logo?v=")
    assert data["erp"]["key"] == settings.ERP_KEY
    assert data["app_version"] == {"min_supported": "1.2.0", "latest": "1.3.0"}
    assert data["push_enabled"] is False


# ---------------------------------------------------------------------------
# Push
# ---------------------------------------------------------------------------
def _service_account_json() -> str:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ).decode()
    return json.dumps(
        {"client_email": "push@test.iam.gserviceaccount.com", "private_key": pem, "project_id": "erp-test",
         "token_uri": "https://oauth2.googleapis.com/token"}
    )


@pytest.fixture
def fake_fcm(monkeypatch, env):
    sent: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "oauth2.googleapis.com":
            return httpx.Response(200, json={"access_token": "ya29.test", "expires_in": 3600})
        body = json.loads(request.content)
        sent.append(body["message"])
        if body["message"]["token"] == "dead-token":
            return httpx.Response(404, json={"error": {"status": "NOT_FOUND"}})
        return httpx.Response(200, json={"name": "projects/erp-test/messages/1"})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda *a, **k: real_client(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(settings, "MOBILE_PUSH_ENABLED", True)
    monkeypatch.setattr(settings, "FCM_SERVICE_ACCOUNT_JSON", _service_account_json())
    monkeypatch.setattr(engine_module, "get_sessionmaker", lambda: env["maker"])
    push_module._token_cache.update({"token": None, "exp": 0.0})
    return sent


@pytest.mark.asyncio
async def test_deliver_sends_to_active_devices_and_drops_dead_tokens(env, fake_fcm):
    async with env["maker"]() as s:
        s.add_all([
            MobileDevice(user_id=env["a"].id, device_id="dev-good", platform="android", push_token="good-token"),
            MobileDevice(user_id=env["a"].id, device_id="dev-dead", platform="android", push_token="dead-token"),
            MobileDevice(user_id=env["b"].id, device_id="dev-bob", platform="ios", push_token="bob-token"),
        ])
        await s.commit()

    result = await push_module.deliver(
        [{"id": uuid.uuid4(), "user_id": env["a"].id, "type": "TASK", "title": "New task", "message": "Call ACME", "link": "/tasks"}]
    )
    assert result == {"sent": 1, "dead": 1, "failed": 0}
    assert {m["token"] for m in fake_fcm} == {"good-token", "dead-token"}
    assert fake_fcm[0]["data"]["link"] == "/tasks"
    async with env["maker"]() as s:
        dead = (await s.execute(select(MobileDevice).where(MobileDevice.device_id == "dev-dead"))).scalar_one()
    assert dead.push_token is None


@pytest.mark.asyncio
async def test_hooks_push_after_commit_but_not_after_rollback(env, fake_fcm):
    push_module.register_push_hooks()
    async with env["maker"]() as s:
        s.add(MobileDevice(user_id=env["a"].id, device_id="dev-1", platform="android", push_token="good-token"))
        await s.commit()

    async with env["maker"]() as s:
        s.add(Notification(user_id=env["a"].id, type="TEST", title="Rolled back", message="never"))
        await s.flush()
        await s.rollback()
    async with env["maker"]() as s:
        s.add(Notification(user_id=env["a"].id, type="TEST", title="Hello", message="World"))
        await s.commit()

    for _ in range(50):
        if fake_fcm:
            break
        await asyncio.sleep(0.02)
    await asyncio.sleep(0.05)
    assert [m["notification"]["title"] for m in fake_fcm] == ["Hello"]


@pytest.mark.asyncio
async def test_push_is_inert_when_disabled(env):
    assert push_module.push_is_configured() is False
    assert await push_module.deliver([{"user_id": env["a"].id, "title": "x"}]) == {"sent": 0, "dead": 0, "failed": 0}


@pytest.mark.asyncio
async def test_migration_is_idempotent_and_reversible(env):
    async with env["engine"].begin() as conn:
        await conn.run_sync(_migrate, "upgrade")  # second run: no-op
        await conn.run_sync(_migrate, "downgrade")
        assert "mobile_devices" not in await conn.run_sync(lambda c: inspect(c).get_table_names())
        await conn.run_sync(_migrate, "upgrade")
        assert "mobile_devices" in await conn.run_sync(lambda c: inspect(c).get_table_names())
