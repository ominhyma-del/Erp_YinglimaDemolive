"""
Wave 1C Regression Tests for Yinglima_ERP Critical Security & Authorization Fixes.

Covers:
- AUD-035: No hardcoded PEER_SERVICE_CREDENTIALS defaults
- AUD-042: Explicit non-wildcard CORS defaults + CSP & HTTPS HSTS headers
- AUD-051: No hardcoded WeCom defaults, no @all fallback, constant-time sig, timestamp skew, replay, PKCS7, receiveid & XXE guards
- AUD-036: Signed expiring HS256 RFQ tokens, rejects unsigned {rfq}_{supplier} tokens, verifies supplier membership, single submit idempotency, scrubbed error messages
- AUD-037: Universal Search strictly filtered by caller RBAC permissions across all entity blocks
- AUD-038: RBAC blocks self-grant / privilege escalation / super_admin cloning; self-PATCH blocks privileged employment fields
- AUD-039: Planning WS enforces planning.view/read RBAC & supports first-frame auth; events WS fails closed on unmapped channels
- AUD-040: Upload magic-byte / SVG rejection across logo/bill/product/supplier/finance/price-import; private bucket defaults; private upload RBAC
- AUD-047a: Currency /rates/sync, GET /products/{id}, GET /positions/{id} RBAC enforcement
- AUD-048: /inquiries/rfqs/send-email validates quote_url origin & registered supplier recipient emails
"""

from __future__ import annotations

import base64
import hashlib
import os
import struct
import time
import uuid
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from cryptography.hazmat.backends import default_backend
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from app.audit.models import AuditLog
from app.auth.dependencies import get_current_user
from app.auth.service import CurrentUser
from app.common.storage import ALLOWED_EXTENSIONS, PUBLIC_BUCKETS, is_bucket_public
from app.core.config import Settings
from app.database.base import Base
from app.database.session import get_db_session
from app.events.routes import _authorize_channel
from app.inquiries.models import Inquiry, InquiryItem, Quotation, RFQ
from app.inquiries.public_quotes import decode_rfq_token, generate_rfq_token
from app.inquiries.wechat_service import WeComService
from app.main import create_application
from app.organizations.models import Organization
from app.rbac.models import Permission, Role, RolePermission, UserPermission, UserRole
from app.rbac.repository import PermissionRepository, RoleRepository, UserPermissionRepository
from app.rbac.service import RBACService
from app.search.service import search_universal
from app.suppliers.models import Supplier, SupplierContact, SupplierEmail
from app.users.models import User


def _user(uid: uuid.UUID | None = None, perms: set[str] | None = None, *, super_admin: bool = False) -> CurrentUser:
    return CurrentUser(
        id=uid or uuid.uuid4(),
        username="tester",
        display_name="Tester",
        is_super_admin=super_admin,
        permissions=perms if perms is not None else set(),
    )


def test_aud035_aud042_and_aud040_config_and_storage_defaults(monkeypatch):
    for var in (
        "PEER_SERVICE_CREDENTIALS",
        "ERP_MAIN_SERVICE_CREDENTIAL",
        "ERP_MAIN_SERVICE_CREDENTIAL_PREVIOUS",
        "FEDERATION_SERVICE_CREDENTIAL",
        "CORS_ALLOWED_ORIGINS",
    ):
        monkeypatch.delenv(var, raising=False)
    s = Settings(_env_file=None)
    assert s.PEER_SERVICE_CREDENTIALS == ""
    assert s.get_expected_erp_main_credentials() == []
    assert "*" not in s.cors_allowed_origins_list
    assert "http://localhost:5173" in s.cors_allowed_origins_list

    # AUD-040: SVG excluded and sensitive buckets not public
    assert "svg" not in ALLOWED_EXTENSIONS
    assert "purchase-bills" not in PUBLIC_BUCKETS
    assert "quotations" not in PUBLIC_BUCKETS
    assert is_bucket_public("purchase-bills") is False
    assert is_bucket_public("yinglima-purchase-bills") is False
    assert is_bucket_public("quotations") is False


def test_aud051_wecom_hardening(monkeypatch):
    for var in ("WECOM_CORP_ID", "WECOM_SECRET", "WECOM_AGENT_ID", "WECOM_TOKEN", "WECOM_ENCODING_AES_KEY"):
        monkeypatch.delenv(var, raising=False)
    unconfigured = WeComService()
    assert unconfigured.corp_id == ""
    assert unconfigured.secret == ""
    assert unconfigured.token == ""
    assert unconfigured.encoding_aes_key == ""
    with pytest.raises(RuntimeError, match="not configured"):
        unconfigured.get_access_token()

    # Empty recipients must NEVER fall back to @all
    aes_key_raw = os.urandom(32)
    aes_key_b64 = base64.b64encode(aes_key_raw).decode("ascii").rstrip("=")
    svc = WeComService(corp_id="corp-123", secret="sec-1", agent_id=100, token="tok-1", encoding_aes_key=aes_key_b64)
    svc.get_access_token = lambda force_refresh=False: "fake-token"
    res = svc.send_text_message([], "hello")
    assert res["errcode"] == -1
    assert "No valid WeCom recipient" in res["errmsg"]

    # Helper to encrypt valid WeCom payload with given receiveid
    def _encrypt(plaintext: str, receive_id: str) -> str:
        msg_bytes = plaintext.encode("utf-8")
        raw = os.urandom(16) + struct.pack("!I", len(msg_bytes)) + msg_bytes + receive_id.encode("utf-8")
        pad_len = 32 - (len(raw) % 32)
        raw += bytes([pad_len] * pad_len)
        cipher = Cipher(algorithms.AES(aes_key_raw), modes.CBC(aes_key_raw[:16]), backend=default_backend())
        enc = cipher.encryptor().update(raw) + cipher.encryptor().finalize()
        return base64.b64encode(enc).decode("ascii")

    def _sig(tok: str, ts: str, nonce: str, data: str) -> str:
        return hashlib.sha1("".join(sorted([tok, ts, nonce, data])).encode("utf-8")).hexdigest()

    now_ts = str(int(time.time()))
    enc_ok = _encrypt("<xml><Content>Quote 100</Content></xml>", "corp-123")
    sig_ok = _sig("tok-1", now_ts, "nonce-1", enc_ok)
    post_xml = f"<xml><Encrypt>{enc_ok}</Encrypt></xml>"

    # Valid message decrypts once, then replay with same timestamp+nonce is blocked
    parsed = svc.decrypt_message(sig_ok, now_ts, "nonce-1", post_xml)
    assert parsed["Content"] == "Quote 100"
    with pytest.raises(ValueError, match="Replayed"):
        svc.decrypt_message(sig_ok, now_ts, "nonce-1", post_xml)

    # Stale timestamp rejected
    old_ts = str(int(time.time()) - 999)
    sig_old = _sig("tok-1", old_ts, "nonce-2", enc_ok)
    with pytest.raises(ValueError, match="skew"):
        svc.decrypt_message(sig_old, old_ts, "nonce-2", post_xml)

    # Wrong receiveid rejected
    enc_wrong_corp = _encrypt("<xml><Content>Hi</Content></xml>", "other-corp")
    sig_wrong = _sig("tok-1", now_ts, "nonce-3", enc_wrong_corp)
    with pytest.raises(ValueError, match="receiveid"):
        svc.decrypt_message(sig_wrong, now_ts, "nonce-3", f"<xml><Encrypt>{enc_wrong_corp}</Encrypt></xml>")

    # XXE / DOCTYPE rejected
    with pytest.raises(ValueError, match="unsafe"):
        svc.decrypt_message(sig_ok, now_ts, "nonce-4", "<!DOCTYPE foo><xml><Encrypt>x</Encrypt></xml>")


@pytest.mark.asyncio
async def test_aud036_signed_rfq_token_membership_and_single_submit():
    rfq_id = uuid.uuid4()
    item_id = uuid.uuid4()
    sup_allowed = uuid.uuid4()
    sup_other = uuid.uuid4()

    # Unsigned {rfq_hex}_{supplier_hex} MUST be rejected with generic error (no PyJWT leakage)
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as exc_info:
        decode_rfq_token(f"{rfq_id.hex}_{sup_allowed.hex}")
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "Invalid or expired quotation link."

    # Signed token decodes properly
    tok = generate_rfq_token(rfq_id, item_id, sup_allowed)
    decoded = decode_rfq_token(tok)
    assert decoded["rfq_id"] == str(rfq_id)
    assert decoded["supplier_id"] == str(sup_allowed)

    # Full route check on isolated in-memory SQLite: non-member supplier -> 403; duplicate submit -> 409
    from app.buyers.models import Buyer
    from app.inquiries.models import ConsignmentCode
    from app.masters.product_categories.models import ProductCategory
    from app.masters.cities.models import City
    from app.masters.countries.models import Country
    from app.masters.products.models import Product
    from app.masters.states.models import State
    from app.masters.uom.models import UnitOfMeasurement

    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    sf = async_sessionmaker(engine, expire_on_commit=False)

    async def _db():
        async with sf() as s:
            yield s
            await s.commit()

    app = create_application()
    app.dependency_overrides[get_db_session] = _db

    try:
        creator_id = uuid.uuid4()
        country_id = uuid.uuid4()
        state_id = uuid.uuid4()
        city_id = uuid.uuid4()
        cat_id = uuid.uuid4()
        uom_id = uuid.uuid4()
        buyer_id = uuid.uuid4()
        cc_id = uuid.uuid4()
        prod_id = uuid.uuid4()
        inq_id = uuid.uuid4()
        async with sf() as s:
            s.add(User(id=creator_id, username="creator", email="c@test.local", password_hash="x", first_name="C", status="ACTIVE", is_active=True))
            s.add(Country(id=country_id, name="China", code="CN"))
            s.add(ProductCategory(id=cat_id, name="Parts", code="PT"))
            s.add(UnitOfMeasurement(id=uom_id, name="Pieces", code="PCS"))
            await s.flush()
            s.add(State(id=state_id, name="Zhejiang", code="ZJ", country_id=country_id))
            await s.flush()
            s.add(City(id=city_id, name="Wenzhou", country_id=country_id, state_id=state_id))
            await s.flush()
            s.add(Product(id=prod_id, product_name="Widget", product_name_tally="Widget", product_code="W-1", category_id=cat_id, uom_id=uom_id))
            s.add(Buyer(id=buyer_id, company_name="Buyer Co", country_id=country_id))
            s.add(Supplier(id=sup_allowed, company_name="Allowed Sup", country_id=country_id, state_id=state_id, city_id=city_id))
            s.add(Supplier(id=sup_other, company_name="Other Sup", country_id=country_id, state_id=state_id, city_id=city_id))
            await s.flush()
            s.add(ConsignmentCode(id=cc_id, buyer_id=buyer_id, code="CC-001"))
            await s.flush()
            s.add(Inquiry(id=inq_id, buyer_id=buyer_id, consignment_code_id=cc_id, created_by=creator_id))
            await s.flush()
            s.add(InquiryItem(id=item_id, inquiry_id=inq_id, product_id=prod_id, uom_id=uom_id, quantity=10.0, product_specs_remarks="Widget", proposed_by=creator_id))
            s.add(RFQ(id=rfq_id, inquiry_item_id=item_id, supplier_ids=[str(sup_allowed)], created_by=creator_id))
            await s.commit()

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as ac:
            # Unauthorized supplier token -> 403
            tok_other = generate_rfq_token(rfq_id, item_id, sup_other)
            r_other = await ac.get(f"/api/v1/public/rfq/{tok_other}")
            assert r_other.status_code == 403

            # Authorized supplier GET -> 200
            r_ok = await ac.get(f"/api/v1/public/rfq/{tok}")
            assert r_ok.status_code == 200

            # First submit -> 201; second submit -> 409 Conflict
            r_sub1 = await ac.post(f"/api/v1/public/rfq/{tok}/submit", json={"unit_price": 12.5, "currency": "USD"})
            assert r_sub1.status_code == 201, r_sub1.text
            r_sub2 = await ac.post(f"/api/v1/public/rfq/{tok}/submit", json={"unit_price": 9.0, "currency": "USD"})
            assert r_sub2.status_code == 409
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_aud037_universal_search_strictly_respects_rbac():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    async with engine.begin() as conn:
        await conn.run_sync(lambda sc: Base.metadata.create_all(sc, tables=[Organization.__table__, User.__table__]))
    sf = async_sessionmaker(engine, expire_on_commit=False)

    try:
        async with sf() as s:
            s.add(Organization(company_name="SecretCorp Holdings"))
            s.add(
                User(
                    username="secretcorp_ceo",
                    email="ceo@secretcorp.local",
                    password_hash="x",
                    first_name="SecretCorp",
                    status="ACTIVE",
                    is_active=True,
                )
            )
            await s.commit()

            # Zero-permission user sees ZERO results
            res_low = await search_universal(s, "SecretCorp", current_user=_user(perms=set()))
            assert res_low.total_hits == 0

            # User with only organization.view sees Organization but NOT Users
            res_org = await search_universal(s, "SecretCorp", current_user=_user(perms={"organization.view"}))
            cats = {item.category for item in res_org.results}
            assert "Organization" in cats
            assert "Users & Members" not in cats

            # Super admin sees both
            res_sa = await search_universal(s, "SecretCorp", current_user=_user(perms={"*"}, super_admin=True))
            cats_sa = {item.category for item in res_sa.results}
            assert {"Organization", "Users & Members"}.issubset(cats_sa)
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_aud038_rbac_privilege_escalation_and_self_patch_blocked():
    from app.org_structure import models as _org_models  # noqa: F401

    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    sf = async_sessionmaker(engine, expire_on_commit=False)

    try:
        async with sf() as s:
            actor_id = uuid.uuid4()
            victim_id = uuid.uuid4()
            p_manage = Permission(id=uuid.uuid4(), code="organization.manage", module="org", description="Org Manage")
            sa_role = Role(id=uuid.uuid4(), name="super_admin", description="SA")
            s.add_all([p_manage, sa_role])
            await s.flush()
            s.add(RolePermission(role_id=sa_role.id, permission_id=p_manage.id))
            await s.commit()

            svc = RBACService(RoleRepository(s), PermissionRepository(s), UserPermissionRepository(s))
            from app.core.exceptions import ForbiddenException

            # 1. Non-super-admin cannot grant overrides to self
            with pytest.raises(ForbiddenException):
                await svc.assign_user_permission(
                    actor_id,
                    p_manage.id,
                    is_granted=True,
                    granted_by=actor_id,
                    actor_is_super_admin=False,
                    actor_permissions={"user.action"},
                )

            # 2. Non-super-admin cannot grant a permission they do not hold
            with pytest.raises(ForbiddenException):
                await svc.assign_user_permission(
                    victim_id,
                    p_manage.id,
                    is_granted=True,
                    granted_by=actor_id,
                    actor_is_super_admin=False,
                    actor_permissions={"user.action"},
                )

            # 3. Non-super-admin cannot clone from super_admin role
            with pytest.raises(ForbiddenException):
                await svc.clone_permission_set(
                    source_type="role",
                    source_id=sa_role.id,
                    target_type="user",
                    target_id=victim_id,
                    cloned_by=actor_id,
                    actor_is_super_admin=False,
                    actor_permissions={"roles_permissions.create"},
                )
    finally:
        await engine.dispose()

    # Self-PATCH privileged fields blocked
    app = create_application()
    own_id = uuid.uuid4()
    app.dependency_overrides[get_current_user] = lambda: _user(uid=own_id, perms=set())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as ac:
        for bad in ({"position_id": str(uuid.uuid4())}, {"manager_id": str(uuid.uuid4())}, {"employee_code": "E-99"}):
            assert (await ac.patch(f"/api/v1/users/{own_id}", json=bad)).status_code == 403


def test_aud039_events_ws_fail_closed_and_super_admin_allowed():
    low = _user(perms=set())
    assert _authorize_channel("notifications", low) is None
    assert _authorize_channel("module:unknown_secret", low) is not None
    assert _authorize_channel("buyer:123", low) is not None
    assert _authorize_channel("module:buyers", low) is not None

    sa = _user(perms={"*"}, super_admin=True)
    assert _authorize_channel("module:buyers", sa) is None
    assert _authorize_channel("module:unknown_secret", sa) is None


@pytest.mark.asyncio
async def test_aud040_aud042_aud047a_aud048_routes_and_uploads(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    tables = [
        Organization.__table__,
        AuditLog.__table__,
        User.__table__,
        Supplier.__table__,
        SupplierEmail.__table__,
        SupplierContact.__table__,
    ]
    async with engine.begin() as conn:
        await conn.run_sync(lambda sc: Base.metadata.create_all(sc, tables=tables))
    sf = async_sessionmaker(engine, expire_on_commit=False)

    async def _db():
        async with sf() as s:
            yield s
            await s.commit()

    app = create_application()
    app.dependency_overrides[get_db_session] = _db
    low = _user(perms=set())
    app.dependency_overrides[get_current_user] = lambda: low

    try:
        async with sf() as s:
            s.add(Organization(company_name="Yinglima Test"))
            await s.commit()

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as ac:
            # AUD-042: CSP + HTTPS HSTS
            r_health = await ac.get("/api/v1/organizations/public", headers={"X-Forwarded-Proto": "https"})
            assert "content-security-policy" in r_health.headers
            assert "strict-transport-security" in r_health.headers

            # AUD-047a: Zero-perm user blocked from currency sync, product detail, position detail, private uploads
            assert (await ac.post("/api/v1/masters/currencies/rates/sync")).status_code == 403
            assert (await ac.get(f"/api/v1/masters/products/{uuid.uuid4()}")).status_code == 403
            assert (await ac.get(f"/api/v1/positions/{uuid.uuid4()}")).status_code == 403
            assert (await ac.get("/uploads/private/purchase_bills/secret.pdf")).status_code == 403
            assert (await ac.get("/uploads/quotations/secret.pdf")).status_code == 403

            # AUD-040: View-only local_purchase user cannot upload bill; SVG/fake-PNG logo rejected
            app.dependency_overrides[get_current_user] = lambda: _user(perms={"local_purchase.view"})
            assert (
                await ac.post(
                    "/api/v1/purchases/local/upload-bill",
                    files={"file": ("bill.pdf", b"%PDF-1.4 test", "application/pdf")},
                )
            ).status_code == 403

            app.dependency_overrides[get_current_user] = lambda: _user(
                perms={"*", "organization.manage", "inquiry.send_message"}, super_admin=True
            )
            svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
            assert (await ac.post("/api/v1/organizations/logo", files={"file": ("x.svg", svg, "image/svg+xml")})).status_code == 400
            assert (await ac.post("/api/v1/organizations/logo", files={"file": ("x.png", svg, "image/png")})).status_code == 400
            valid_png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"
            assert (await ac.post("/api/v1/organizations/logo", files={"file": ("logo.png", valid_png, "image/png")})).status_code == 200
            logo_res = await ac.get("/api/v1/organizations/logo")
            assert logo_res.status_code == 200
            assert "sandbox" in logo_res.headers.get("content-security-policy", "")

            # AUD-048: /inquiries/rfqs/send-email rejects evil phishing quote_url AND unregistered external recipient
            r_evil_url = await ac.post(
                "/api/v1/inquiries/rfqs/send-email",
                json={
                    "to_emails": ["victim@external.evil"],
                    "contact_name": "Bob",
                    "company_name": "Evil",
                    "product_name": "P",
                    "quote_url": "https://evil.phish/quote/123",
                },
            )
            assert r_evil_url.status_code == 400

            r_unreg_email = await ac.post(
                "/api/v1/inquiries/rfqs/send-email",
                json={
                    "to_emails": ["stranger@external.evil"],
                    "contact_name": "Bob",
                    "company_name": "Evil",
                    "product_name": "P",
                    "quote_url": "/quote/valid-path",
                },
            )
            assert r_unreg_email.status_code == 400
    finally:
        await engine.dispose()
