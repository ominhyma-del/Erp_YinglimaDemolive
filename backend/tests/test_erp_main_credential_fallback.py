"""
Rule: this ERP tries every credential it holds when ERP_Main answers 401, and remembers the one ERP_Main accepted.
When ERP_Main refuses outright, that is reported as a refusal with its reason -- never as "temporarily unavailable".
"""
from __future__ import annotations

import json

import httpx
import pytest

from app.core.config import settings
from app.federation import erp_main_client as cm

BASE = "http://erp-main.test/api/v1"
GOOD = "the-credential-erp-main-accepts-0123456789"
WRONG = "a-stale-credential-erp-main-refuses-0123"
SESSION = {"active": True, "session_id": "s-1", "email": "a@example.com", "allowed_erps": ["*"], "role": "super_admin"}


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setattr(settings, "ERP_MAIN_API_BASE_URL", BASE)
    monkeypatch.setattr(settings, "ERP_MAIN_URL", "")
    monkeypatch.setattr(settings, "ERP_MAIN_ISSUER", "")
    monkeypatch.setattr(settings, "ERP_MAIN_JWKS_URL", "")
    monkeypatch.setattr(settings, "ERP_MAIN_SERVICE_CREDENTIAL", WRONG)
    monkeypatch.setattr(settings, "ERP_MAIN_SERVICE_CREDENTIAL_PREVIOUS", None)
    monkeypatch.setattr(settings, "FEDERATION_SERVICE_CREDENTIAL", GOOD)
    monkeypatch.setattr(cm, "_ACCEPTED_CREDENTIAL", None)
    cm._LAST_GOOD_SESSIONS.clear()
    yield


def _erp_main(monkeypatch, handler):
    """Route every call to ERP_Main through `handler` (no network)."""
    seen: list[str] = []

    def wrapped(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers.get("authorization", ""))
        return handler(request)

    transport = httpx.MockTransport(wrapped)
    monkeypatch.setattr(cm, "_client_for_erp_main", lambda timeout: httpx.AsyncClient(transport=transport))
    real_client = httpx.AsyncClient
    monkeypatch.setattr(cm.httpx, "AsyncClient", lambda *a, **k: real_client(transport=transport))
    return seen


def _only_good(request: httpx.Request) -> httpx.Response:
    if request.headers.get("authorization") == f"Bearer {GOOD}":
        return httpx.Response(200, json={"success": True, "data": SESSION})
    return httpx.Response(401, json={"success": False, "error": {"message": "Invalid service credential: no match."}})


@pytest.mark.asyncio
async def test_falls_back_to_the_next_credential_and_remembers_it(monkeypatch):
    seen = _erp_main(monkeypatch, _only_good)
    data = await cm.verify_ecosystem_session("s-1", budget_seconds=3)
    assert data["active"] is True
    assert seen == [f"Bearer {WRONG}", f"Bearer {GOOD}"]

    seen.clear()
    await cm.verify_ecosystem_session("s-1", budget_seconds=3)
    assert seen == [f"Bearer {GOOD}"], "the accepted credential is tried first from then on"


@pytest.mark.asyncio
async def test_open_central_session_and_signout_also_fall_back(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.headers.get("authorization") != f"Bearer {GOOD}":
            return httpx.Response(401, json={"success": False})
        if request.url.path.endswith("/internal/sessions/open"):
            assert json.loads(request.content)["email"] == "a@example.com"
            return httpx.Response(200, json={"success": True, "data": {"session_id": "central-1"}})
        return httpx.Response(200, json={"success": True, "data": {}})

    _erp_main(monkeypatch, handler)
    opened = await cm.open_central_session("a@example.com")
    assert opened and opened["session_id"] == "central-1", "a real central session, not a local-only loc- one"
    assert await cm.push_session_signout_to_erp_main("central-1") is True


@pytest.mark.asyncio
async def test_refusal_is_reported_as_a_refusal_with_its_reason(monkeypatch):
    monkeypatch.setattr(settings, "FEDERATION_SERVICE_CREDENTIAL", "")
    _erp_main(monkeypatch, _only_good)
    with pytest.raises(cm.EcosystemSessionRejected) as info:
        await cm.verify_ecosystem_session("s-1", budget_seconds=3)
    assert not isinstance(info.value, cm.EcosystemSessionUnavailable)
    assert "HTTP 401" in info.value.reason and "Invalid service credential" in info.value.reason
    assert WRONG not in info.value.reason and GOOD not in info.value.reason, "never leak a credential"


@pytest.mark.asyncio
async def test_refusal_is_not_hidden_behind_a_cached_answer(monkeypatch):
    _erp_main(monkeypatch, _only_good)
    await cm.verify_ecosystem_session("s-1", budget_seconds=3)  # cached as good
    monkeypatch.setattr(settings, "FEDERATION_SERVICE_CREDENTIAL", "")
    monkeypatch.setattr(cm, "_ACCEPTED_CREDENTIAL", None)
    with pytest.raises(cm.EcosystemSessionRejected):
        await cm.verify_ecosystem_session("s-1", budget_seconds=3)


@pytest.mark.asyncio
async def test_no_credential_configured_says_so(monkeypatch):
    monkeypatch.setattr(settings, "ERP_MAIN_SERVICE_CREDENTIAL", "")
    monkeypatch.setattr(settings, "FEDERATION_SERVICE_CREDENTIAL", "CHANGE-ME-IN-PRODUCTION")
    _erp_main(monkeypatch, lambda r: httpx.Response(401, json={"detail": "Authentication is required."}))
    with pytest.raises(cm.EcosystemSessionRejected) as info:
        await cm.verify_ecosystem_session("s-1", budget_seconds=3)
    assert "no ERP_MAIN_SERVICE_CREDENTIAL configured" in info.value.reason


@pytest.mark.asyncio
async def test_wrong_address_is_a_configuration_problem(monkeypatch):
    _erp_main(monkeypatch, lambda r: httpx.Response(404, text="not here"))
    with pytest.raises(cm.EcosystemSessionRejected) as info:
        await cm.verify_ecosystem_session("s-1", budget_seconds=3)
    assert "ERP_MAIN_API_BASE_URL" in info.value.reason


@pytest.mark.asyncio
async def test_unreachable_erp_main_is_still_temporary(monkeypatch):
    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    _erp_main(monkeypatch, down)
    with pytest.raises(cm.EcosystemSessionUnavailable):
        await cm.verify_ecosystem_session("s-1", budget_seconds=1.5)
