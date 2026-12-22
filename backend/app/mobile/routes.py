"""HTTP routes for the mobile app (see :mod:`app.mobile`)."""

from __future__ import annotations

import hashlib
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_auth_service, get_current_user
from app.auth.service import AuthService, CurrentUser
from app.core.config import settings
from app.core.exceptions import NotFoundException, UnauthorizedException
from app.core.responses import build_success_response
from app.database.session import get_db_session
from app.mobile.push import push_is_configured
from app.mobile.schemas import (
    AppVersionPolicy,
    BootstrapResponse,
    BrandingRead,
    DeviceRegisterRequest,
    ErpIdentity,
)
from app.mobile.service import MobileDeviceService, to_read
from app.organizations.dependencies import get_organization_service
from app.organizations.service import OrganizationService
from app.rbac.dependencies import get_rbac_service
from app.rbac.service import RBACService

router = APIRouter(prefix="/mobile", tags=["Mobile App"])


def _rid(request: Request) -> str:
    return getattr(request.state, "request_id", "-")


async def _branding(organization_service: OrganizationService) -> BrandingRead:
    """Same branding as GET /organizations/public (logo served from the DB copy when present)."""
    try:
        organization = await organization_service.get_or_raise()
    except Exception:  # noqa: BLE001 -- branding must never block sign-in
        return BrandingRead(company_name="ERP")
    logo_url = organization.logo_url
    logo_data = getattr(organization, "logo_data", None)
    if logo_data and str(logo_data).startswith("data:"):
        version = hashlib.sha1(str(logo_data).encode("utf-8")).hexdigest()[:12]
        logo_url = f"/api/v1/organizations/logo?v={version}"
    return BrandingRead(
        company_name=organization.company_name or "ERP",
        legal_name=getattr(organization, "legal_name", None),
        logo_url=logo_url,
    )


@router.get("/bootstrap", summary="Profile, permissions, branding and app-version policy in one call")
async def bootstrap(
    request: Request,
    current_user: CurrentUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db_session),
    rbac_service: RBACService = Depends(get_rbac_service),
    organization_service: OrganizationService = Depends(get_organization_service),
) -> dict:
    # The profile is produced by the very same code as GET /auth/profile, so the phone always receives exactly
    # what the web receives (roles, effective permissions, location-based HRMS visibility, salesperson flags…).
    from app.auth.routes import get_profile

    profile_body = await get_profile(request=request, current_user=current_user, rbac_service=rbac_service, db=db)
    profile = profile_body.get("data") if isinstance(profile_body, dict) else None
    if not isinstance(profile, dict):
        raise UnauthorizedException("User account no longer exists.")
    data = BootstrapResponse(
        profile=profile,
        branding=await _branding(organization_service),
        erp=ErpIdentity(
            key=settings.ERP_KEY,
            instance_id=settings.ERP_INSTANCE_ID,
            display_name=getattr(settings, "ERP_DISPLAY_NAME", settings.ERP_KEY),
        ),
        app_version=AppVersionPolicy(
            min_supported=settings.MOBILE_MIN_APP_VERSION, latest=settings.MOBILE_LATEST_APP_VERSION
        ),
        push_enabled=push_is_configured(),
        server_time=datetime.now(timezone.utc),
    )
    return build_success_response(data=data.model_dump(mode="json"), request_id=_rid(request))


@router.post("/devices", summary="Register or refresh this phone (call on every app start / token change)")
async def register_device(
    payload: DeviceRegisterRequest,
    request: Request,
    current_user: CurrentUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db_session),
) -> dict:
    device = await MobileDeviceService(db).register(
        user_id=current_user.id, session_id=current_user.session_id, payload=payload
    )
    return build_success_response(
        data=to_read(device, current_user.session_id).model_dump(mode="json"), request_id=_rid(request)
    )


@router.get("/devices", summary="List the caller's own registered phones")
async def list_devices(
    request: Request,
    current_user: CurrentUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db_session),
) -> dict:
    devices = await MobileDeviceService(db).list_for_user(current_user.id)
    data = [to_read(d, current_user.session_id).model_dump(mode="json") for d in devices]
    return build_success_response(data=data, request_id=_rid(request))


@router.delete("/devices/{device_pk}", status_code=status.HTTP_200_OK, summary="Sign one of the caller's phones out")
async def sign_out_device(
    device_pk: uuid.UUID,
    request: Request,
    current_user: CurrentUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db_session),
    auth_service: AuthService = Depends(get_auth_service),
) -> dict:
    service = MobileDeviceService(db)
    device = await service.get_owned(user_id=current_user.id, device_pk=device_pk)
    if device is None:
        raise NotFoundException("Device not found.")
    sid = await service.mark_signed_out(device)
    if sid:
        await auth_service.revoke_session(sid, reason="mobile_device_signed_out")
    return build_success_response(
        data=to_read(device, current_user.session_id).model_dump(mode="json"), request_id=_rid(request)
    )
