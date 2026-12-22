"""Unit tests for Buyers business rules, validators, schemas, OCC, and contact/status invariants."""

from __future__ import annotations

import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest
from pydantic import ValidationError

from app.buyers.models import BuyerCurrentStatus, BuyerGrade, BuyerPotential
from app.buyers.schemas import BuyerContactCreate, BuyerContactUpdate, BuyerCreate, BuyerUpdate
from app.buyers.service import BuyerService
from app.buyers.validators import validate_buyer_row, validate_phone_number
from app.core.exceptions import BadRequestException, ConflictException


def _make_service() -> BuyerService:
    repo = AsyncMock()
    repo.session = AsyncMock()
    return BuyerService(
        repository=repo,
        contact_repository=AsyncMock(),
        country_repository=AsyncMock(),
        category_repository=AsyncMock(),
        sub_category_repository=AsyncMock(),
        cache_manager=AsyncMock(),
        state_repository=AsyncMock(),
    )


def test_status_transition_blocks_existing_to_new_and_none() -> None:
    svc = _make_service()
    svc._validate_status_transition(None, BuyerCurrentStatus.NEW)
    svc._validate_status_transition(BuyerCurrentStatus.NEW, BuyerCurrentStatus.EXISTING)
    svc._validate_status_transition(BuyerCurrentStatus.EXISTING, BuyerCurrentStatus.EXISTING)

    with pytest.raises(ConflictException):
        svc._validate_status_transition(BuyerCurrentStatus.EXISTING, BuyerCurrentStatus.NEW)
    with pytest.raises(ConflictException):
        svc._validate_status_transition(BuyerCurrentStatus.EXISTING, None)


@pytest.mark.asyncio
async def test_update_potential_no_to_yes_clears_potential_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    svc = _make_service()
    buyer = MagicMock()
    buyer.id = uuid.uuid4()
    buyer.potential = BuyerPotential.NO
    buyer.potential_reason = "Too small"

    async def fake_update(obj, **kwargs):
        for k, v in kwargs.items():
            setattr(obj, k, v)
        return obj

    svc.repository.update.side_effect = fake_update
    monkeypatch.setattr(svc, "get_by_id_or_raise", AsyncMock(return_value=buyer))
    monkeypatch.setattr("app.buyers.service.notify_source_record_changed", AsyncMock())
    monkeypatch.setattr("app.buyers.service.refresh_planning_cells_for_record", AsyncMock())

    updated = await svc.update_potential(buyer.id, BuyerPotential.YES)
    assert updated.potential == BuyerPotential.YES
    assert updated.potential_reason is None


@pytest.mark.asyncio
async def test_update_current_status_blocks_clearing_existing_to_none(monkeypatch: pytest.MonkeyPatch) -> None:
    svc = _make_service()
    buyer = MagicMock()
    buyer.id = uuid.uuid4()
    buyer.current_status = BuyerCurrentStatus.EXISTING

    monkeypatch.setattr(svc, "get_by_id_or_raise", AsyncMock(return_value=buyer))

    with pytest.raises(ConflictException):
        await svc.update_current_status(buyer.id, None)


@pytest.mark.asyncio
async def test_update_contact_blocks_primary_demotion_and_clears_optional_fields(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc = _make_service()
    buyer = MagicMock()
    buyer.id = uuid.uuid4()
    buyer.emails = []

    contact = MagicMock()
    contact.id = uuid.uuid4()
    contact.buyer_id = buyer.id
    contact.is_primary = True
    contact.salutation = "Mr."
    contact.person_name = "John Doe"
    contact.designation = "Manager"
    contact.calling_number = "+256 772123456"
    contact.whatsapp_number = "+256 772123456"
    contact.email = "john@example.com, sales@example.com"

    async def fake_contact_update(obj, **kwargs):
        for k, v in kwargs.items():
            setattr(obj, k, v)
        return obj

    svc.contact_repository.update.side_effect = fake_contact_update
    svc.repository.find_duplicate.return_value = None
    monkeypatch.setattr(svc, "get_by_id_or_raise", AsyncMock(return_value=buyer))
    monkeypatch.setattr(svc, "get_contact_or_raise", AsyncMock(return_value=contact))
    monkeypatch.setattr("app.buyers.service.notify_source_record_changed", AsyncMock())
    monkeypatch.setattr("app.buyers.service.refresh_planning_cells_for_record", AsyncMock())

    # Attempting to demote primary directly must raise BadRequestException
    with pytest.raises(BadRequestException):
        await svc.update_contact(buyer.id, contact.id, is_primary=False)

    # Clearing optional fields to None must persist
    updated = await svc.update_contact(
        buyer.id,
        contact.id,
        designation=None,
        email=None,
    )
    assert updated.designation is None
    assert updated.email is None


@pytest.mark.asyncio
async def test_sync_buyer_primary_fields_enforces_duplicate_phone_and_splits_multi_email() -> None:
    svc = _make_service()
    buyer = MagicMock()
    buyer.id = uuid.uuid4()
    buyer.emails = []

    # 1. Duplicate phone must raise ConflictException
    svc.repository.find_duplicate.return_value = (MagicMock(), "Calling number already exists.")
    with pytest.raises(ConflictException):
        await svc._sync_buyer_primary_fields(
            buyer,
            salutation="Dr.",
            full_name="Jane Smith",
            designation="Director",
            calling_number="+256 772111222",
            whatsapp_number="+256 772111222",
            email="jane@acme.com, ops@acme.com",
        )

    # 2. Unique phone splits comma-separated emails into distinct buyer_emails rows
    svc.repository.find_duplicate.return_value = None
    await svc._sync_buyer_primary_fields(
        buyer,
        salutation="Dr.",
        full_name="Jane Smith",
        designation="Director",
        calling_number="+256 772111222",
        whatsapp_number="+256 772111222",
        email="jane@acme.com, ops@acme.com",
    )
    svc.repository.replace_emails.assert_awaited_once_with(buyer.id, ["jane@acme.com", "ops@acme.com"])


@pytest.mark.asyncio
async def test_update_clears_primary_flag_before_soft_deleting_primary_contact(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc = _make_service()
    buyer = MagicMock()
    buyer.id = uuid.uuid4()
    buyer.company_name = "Alpha Trading"
    buyer.country_id = uuid.uuid4()
    buyer.state_id = None
    buyer.city = None
    buyer.current_status = BuyerCurrentStatus.NEW
    buyer.potential = None
    buyer.potential_reason = None
    buyer.buyer_grade = BuyerGrade.A
    buyer.contact_calling_number = None
    buyer.contact_whatsapp_number = None
    buyer.emails = []

    primary_contact = MagicMock()
    primary_contact.id = uuid.uuid4()
    primary_contact.is_primary = True

    svc.repository.find_duplicate.return_value = None
    svc.contact_repository.get_primary_contact.return_value = primary_contact

    async def fake_update(obj, **kwargs):
        for k, v in kwargs.items():
            setattr(obj, k, v)
        return obj

    svc.repository.update.side_effect = fake_update
    svc.contact_repository.update.side_effect = fake_update
    monkeypatch.setattr(svc, "get_by_id_or_raise", AsyncMock(return_value=buyer))
    monkeypatch.setattr("app.buyers.service.notify_source_record_changed", AsyncMock())
    monkeypatch.setattr("app.buyers.service.refresh_planning_cells_for_record", AsyncMock())

    await svc.update(buyer.id, contact_full_name=None)
    assert primary_contact.is_primary is False
    svc.contact_repository.update.assert_awaited_once_with(primary_contact, is_primary=False)
    svc.contact_repository.delete.assert_awaited_once_with(primary_contact)


def test_validator_unescapes_phone_enforces_lengths_and_rejects_bad_enums() -> None:
    assert validate_phone_number("'+256 772123456", field_label="Calling") == "+256 772123456"

    row = validate_buyer_row(
        {
            "Company Name": "Kampala Packaging Ltd",
            "Country": "Uganda",
            "Contact Salutation": "Dr.",
            "Calling Number": "'+256 772123456",
            "Buyer Grade": "Grade B",
            "Current Status": "Existing",
            "Potential": "Yes",
        },
        row_number=2,
    )
    assert row["contact_calling_number"] == "+256 772123456"
    assert row["buyer_grade"] == BuyerGrade.B
    assert row["current_status"] == BuyerCurrentStatus.EXISTING
    assert row["potential"] == BuyerPotential.YES

    with pytest.raises(BadRequestException):
        validate_buyer_row({"Company Name": "Test", "Country": "Uganda", "Buyer Grade": "Z"}, row_number=3)
    with pytest.raises(BadRequestException):
        validate_buyer_row({"Company Name": "Test", "Country": "Uganda", "Current Status": "VIP"}, row_number=4)
    with pytest.raises(BadRequestException):
        validate_buyer_row({"Company Name": "Test", "Country": "Uganda", "Potential": "Maybe"}, row_number=5)
    with pytest.raises(BadRequestException):
        validate_buyer_row({"Company Name": "A" * 256, "Country": "Uganda"}, row_number=6)


def test_schemas_validate_multi_email_contacts_and_buyer_emails() -> None:
    contact = BuyerContactCreate(
        person_name="Alice",
        email="alice@acme.com, sales@acme.com",
        calling_number="+256 772123456",
    )
    assert contact.email == "alice@acme.com, sales@acme.com"

    with pytest.raises(ValidationError):
        BuyerContactCreate(person_name="Alice", email="alice@acme.com, not-an-email")

    with pytest.raises(ValidationError):
        BuyerContactUpdate(email="invalid-email")

    buyer = BuyerCreate(
        company_name="Acme Uganda",
        country_id=uuid.uuid4(),
        emails=["info@acme.com", "INFO@ACME.COM", "sales@acme.com"],
    )
    assert buyer.emails == ["info@acme.com", "sales@acme.com"]

    with pytest.raises(ValidationError):
        BuyerCreate(company_name="Acme Uganda", country_id=uuid.uuid4(), emails=["bad-email"])

    upd = BuyerUpdate(emails=["valid@acme.com"])
    assert upd.emails == ["valid@acme.com"]
