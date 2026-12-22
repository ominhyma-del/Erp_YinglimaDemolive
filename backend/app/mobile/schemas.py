"""Pydantic schemas for the mobile module."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class DeviceRegisterRequest(BaseModel):
    """Payload for ``POST /mobile/devices``; safe to call on every app start."""

    device_id: str = Field(..., min_length=8, max_length=128, description="Random per-install id kept by the app.")
    platform: Literal["android", "ios"] = "android"
    device_name: str | None = Field(default=None, max_length=150)
    os_version: str | None = Field(default=None, max_length=60)
    app_version: str | None = Field(default=None, max_length=30)
    push_token: str | None = Field(default=None, max_length=4096, description="FCM registration token, if any.")


class DeviceRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    device_id: str
    platform: str
    device_name: str | None = None
    os_version: str | None = None
    app_version: str | None = None
    has_push_token: bool = False
    is_current: bool = False
    last_seen_at: datetime | None = None
    revoked_at: datetime | None = None
    created_at: datetime


class AppVersionPolicy(BaseModel):
    min_supported: str
    latest: str


class BrandingRead(BaseModel):
    company_name: str
    legal_name: str | None = None
    logo_url: str | None = None


class ErpIdentity(BaseModel):
    key: str
    instance_id: str
    display_name: str


class BootstrapResponse(BaseModel):
    """Everything the app needs right after sign-in / ERP switch, in one round trip."""

    profile: dict
    branding: BrandingRead
    erp: ErpIdentity
    app_version: AppVersionPolicy
    push_enabled: bool
    server_time: datetime
