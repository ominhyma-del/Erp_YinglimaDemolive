"""Unit tests for Suppliers business rules, validators, OCC schemas, and update/contact invariants."""

from __future__ import annotations

import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest
from pydantic import ValidationError

from app.core.exceptions import BadRequestException, ConflictException
from app.suppliers.models import SupplierCurrentStatus, SupplierGrade, SupplierPotential
from app.suppliers.schemas import SupplierCreate, SupplierRead, SupplierUpdate
from app.suppliers.service import SupplierService
from app.suppliers.validators import validate_phone_number, validate_supplier_row


def _make_service() -> SupplierService:
    repo = AsyncMock()
    repo.session = AsyncMock()
    repo.list_all_product_ids.return_value = []
    return SupplierService(
        repository=repo,
        contact_repository=AsyncMock(),
        country_repository=AsyncMock(),
        state_repository=AsyncMock(),
        city_repository=AsyncMock(),
        category_repository=AsyncMock(),
        sub_category_repository=AsyncMock(),
        cache_manager=AsyncMock(),
        product_repository=AsyncMock(),
    )


def test_status_transition_blocks_existing_to_new_and_none() -> None:
    svc = _make_service()
    # Allowed transitions
    svc._validate_status_transition(None, SupplierCurrentStatus.NEW)
    svc._validate_status_transition(SupplierCurrentStatus.NEW, SupplierCurrentStatus.EXISTING)
    svc._validate_status_transition(SupplierCurrentStatus.EXISTING, SupplierCurrentStatus.EXISTING)

    # Disallowed transitions (neither 'new' nor None/Select allowed once Existing)
    with pytest.raises(ConflictException):
        svc._validate_status_transition(SupplierCurrentStatus.EXISTING, SupplierCurrentStatus.NEW)
    with pytest.raises(ConflictException):
        svc._validate_status_transition(SupplierCurrentStatus.EXISTING, None)


@pytest.mark.asyncio
async def test_update_allows_unchecking_visited_when_remarks_existed(monkeypatch: pytest.MonkeyPatch) -> None:
    svc = _make_service()
    supplier = MagicMock()
    supplier.id = uuid.uuid4()
    supplier.company_name = "Acme Mach"
    supplier.country_id = uuid.uuid4()
    supplier.state_id = uuid.uuid4()
    supplier.city_id = uuid.uuid4()
    supplier.brand_description = "Acme"
    supplier.current_status = SupplierCurrentStatus.NEW
    supplier.supplier_grade = SupplierGrade.A
    supplier.visited_factory_office = True
    supplier.visit_remarks = "Great factory"
    supplier.contacts = []
    supplier.emails = []

    monkeypatch.setattr(svc, "get_by_id_or_raise", AsyncMock(return_value=supplier))
    monkeypatch.setattr("app.suppliers.service.notify_source_record_changed", AsyncMock())
    monkeypatch.setattr("app.suppliers.service.refresh_planning_cells_for_record", AsyncMock())

    async def fake_update(obj, **kwargs):
        for k, v in kwargs.items():
            setattr(obj, k, v)
        return obj

    svc.repository.update.side_effect = fake_update

    # Frontend sends visited_factory_office=False, visit_remarks=None -> must succeed (no 400!)
    updated = await svc.update(supplier.id, visited_factory_office=False, visit_remarks=None)
    assert updated.visited_factory_office is False
    assert updated.visit_remarks is None


@pytest.mark.asyncio
async def test_update_refreshes_planning_when_company_name_changes(monkeypatch: pytest.MonkeyPatch) -> None:
    svc = _make_service()
    supplier = MagicMock()
    supplier.id = uuid.uuid4()
    supplier.company_name = "Old Name"
    supplier.country_id = uuid.uuid4()
    supplier.state_id = uuid.uuid4()
    supplier.city_id = uuid.uuid4()
    supplier.brand_description = "BrandA"
    supplier.current_status = SupplierCurrentStatus.NEW
    supplier.supplier_grade = SupplierGrade.A
    supplier.visited_factory_office = False
    supplier.visit_remarks = None
    supplier.contacts = []
    supplier.emails = []

    svc.repository.get_any_by_company_name.return_value = None
    prod_res = MagicMock()
    prod_res.scalars.return_value.all.return_value = []
    svc.repository.session.execute.return_value = prod_res

    async def fake_update(obj, **kwargs):
        for k, v in kwargs.items():
            setattr(obj, k, v)
        return obj

    svc.repository.update.side_effect = fake_update
    monkeypatch.setattr(svc, "get_by_id_or_raise", AsyncMock(return_value=supplier))
    monkeypatch.setattr("app.suppliers.service.notify_source_record_changed", AsyncMock())
    refresh_mock = AsyncMock()
    monkeypatch.setattr("app.suppliers.service.refresh_planning_cells_for_record", refresh_mock)

    await svc.update(supplier.id, company_name="New Name")
    refresh_mock.assert_awaited_once_with(svc.repository.session, "supplier", supplier.id)


@pytest.mark.asyncio
async def test_update_contact_can_clear_optional_fields_to_none(monkeypatch: pytest.MonkeyPatch) -> None:
    svc = _make_service()
    supplier = MagicMock()
    supplier.id = uuid.uuid4()
    supplier.contact_full_name = "Alice"
    supplier.emails = []

    contact = MagicMock()
    contact.id = uuid.uuid4()
    contact.supplier_id = supplier.id
    contact.is_primary = True
    contact.salutation = "Ms."
    contact.person_name = "Alice"
    contact.designation = "Sales Manager"
    contact.calling_number = "+86 13800138000"
    contact.whatsapp_number = "+86 13800138000"
    contact.wechat_number = "alice_wx"
    contact.email = "alice@example.com"

    async def fake_contact_update(obj, **kwargs):
        for k, v in kwargs.items():
            setattr(obj, k, v)
        return obj

    svc.contact_repository.update.side_effect = fake_contact_update
    monkeypatch.setattr(svc, "get_by_id_or_raise", AsyncMock(return_value=supplier))
    monkeypatch.setattr(svc, "get_contact_or_raise", AsyncMock(return_value=contact))
    monkeypatch.setattr("app.suppliers.service.notify_source_record_changed", AsyncMock())

    updated = await svc.update_contact(
        supplier.id,
        contact.id,
        designation=None,
        wechat_number=None,
        email=None,
    )
    assert updated.designation is None
    assert updated.wechat_number is None
    assert updated.email is None


def test_validator_allows_alphanumeric_wechat_unescapes_phone_and_rejects_bad_enums() -> None:
    assert validate_phone_number("'+86 13800138000", field_label="Calling") == "+86 13800138000"

    row = validate_supplier_row(
        {
            "Company Name": "Test Co",
            "Country": "China",
            "State / Province": "Guangdong",
            "City": "Shenzhen",
            "Salutation": "Dr.",
            "Calling Number": "'+86 13800138000",
            "WeChat Number": "zhangwei_sales",
            "WeChat Number 2": "wx_second_user",
            "Supplier Grade": "Grade B",
            "Current Status": "Existing",
            "Potential": "Yes",
        },
        row_number=2,
    )
    assert row["contact_salutation"] == "Dr."
    assert row["contact_calling_number"] == "+86 13800138000"
    assert row["contact_wechat_number"] == "zhangwei_sales"
    assert row["contact_2"]["wechat_number"] == "wx_second_user"
    assert row["supplier_grade"] == SupplierGrade.B
    assert row["current_status"] == SupplierCurrentStatus.EXISTING
    assert row["potential"] == SupplierPotential.YES

    with pytest.raises(BadRequestException, match="Invalid Supplier Grade"):
        validate_supplier_row(
            {
                "Company Name": "Bad Grade Co",
                "Country": "China",
                "State / Province": "Guangdong",
                "City": "Shenzhen",
                "Supplier Grade": "Z",
            },
            row_number=3,
        )


def test_schemas_enforce_safe_visit_media_and_expose_version() -> None:
    upd = SupplierUpdate(version=3, visit_media=["https://cdn.example.com/a.jpg", "/uploads/suppliers/b.png"])
    assert upd.version == 3
    assert upd.visit_media == ["https://cdn.example.com/a.jpg", "/uploads/suppliers/b.png"]

    with pytest.raises(ValidationError):
        SupplierUpdate(visit_media=["javascript:alert(1)"])

    with pytest.raises(ValidationError):
        SupplierCreate(
            company_name="XSS Test",
            country_id=uuid.uuid4(),
            state_id=uuid.uuid4(),
            city_id=uuid.uuid4(),
            visit_media=["javascript:alert(1)"],
        )

    assert "version" in SupplierRead.model_fields
