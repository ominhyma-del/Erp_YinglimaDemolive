"""
Wave 5 Regression Tests for Yinglima_ERP Route Ordering & Duplicate Route Cleanup (AUD-041 & AUD-047a).
"""

from __future__ import annotations

import uuid

import pytest
from httpx import ASGITransport, AsyncClient

from app.auth.dependencies import get_current_user
from app.auth.service import CurrentUser
from app.main import create_application


@pytest.mark.asyncio
async def test_aud041_inquiries_sample_template_not_shadowed_by_inquiry_id():
    app = create_application()
    user = CurrentUser(
        id=uuid.uuid4(),
        username="inq_viewer",
        is_super_admin=False,
        permissions={"inquiry.view"},
    )
    app.dependency_overrides[get_current_user] = lambda: user

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as ac:
        res = await ac.get("/api/v1/inquiries/sample-template")
        assert res.status_code == 200, res.text
        assert "text/csv" in res.headers.get("content-type", "")
        assert "Product Name" in res.text


def _collect_all_routes(routes, prefix: str = ""):
    found = []
    for route in routes:
        orig = getattr(route, "original_router", None)
        if orig is not None:
            ctx = getattr(route, "include_context", None)
            sub_prefix = prefix + (getattr(ctx, "prefix", "") or "")
            found.extend(_collect_all_routes(orig.routes, sub_prefix))
        elif hasattr(route, "path"):
            found.append((prefix + route.path, route))
    return found


def test_aud047a_organizations_public_route_registered_exactly_once():
    import app.api.v1.router as router_mod

    assert not hasattr(router_mod, "get_public_org_info")
    app = create_application()
    matches = [
        route for full_path, route in _collect_all_routes(app.routes)
        if full_path == "/api/v1/organizations/public"
    ]
    assert len(matches) == 1
    assert matches[0].endpoint.__name__ == "get_public_organization_branding"

    openapi = app.openapi()
    op_id = openapi["paths"]["/api/v1/organizations/public"]["get"]["operationId"]
    assert op_id.startswith("get_public_organization_branding")
