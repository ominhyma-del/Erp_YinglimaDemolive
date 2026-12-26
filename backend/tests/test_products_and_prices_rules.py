"""Unit tests for Product Master & Product Prices business rules, validators, CBM preservation, and search."""

from __future__ import annotations

import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.core.constants import RecordStatus
from app.core.exceptions import BadRequestException
from app.masters.products.repository import ProductRepository
from app.masters.products.service import ProductService
from app.masters.products.validators import validate_product_row


def _make_product_service() -> ProductService:
    repo = AsyncMock()
    repo.session = AsyncMock()
    return ProductService(
        repository=repo,
        category_repository=AsyncMock(),
        sub_category_repository=AsyncMock(),
        brand_repository=AsyncMock(),
        hsn_repository=AsyncMock(),
        uom_repository=AsyncMock(),
        cache_manager=AsyncMock(),
    )


def test_validate_product_row_does_not_copy_license_to_spec_and_rejects_bad_status() -> None:
    row = validate_product_row(
        {
            "Product Name (As Per Tally)": "Vacuum Sealer Pro",
            "Category": "Packaging",
            "Sub Category": "Sealers",
            "HSN Code": "8422.30.90",
            "UOM": "NOS",
            "Compliance & License Requirements": "CE Certificate Required",
            "Status": "Inactive",
        },
        row_number=2,
    )
    assert row["license_certificate_required"] == "CE Certificate Required"
    assert row["specification"] is None
    assert row["status"] == RecordStatus.INACTIVE
    assert row["product_code"].startswith("AUTO-")

    with pytest.raises(BadRequestException):
        validate_product_row(
            {
                "Product Name (As Per Tally)": "Vacuum Sealer Pro",
                "Category": "Packaging",
                "Sub Category": "Sealers",
                "HSN Code": "8422.30.90",
                "UOM": "NOS",
                "Status": "Archived",
            },
            row_number=3,
        )


@pytest.mark.asyncio
async def test_product_update_preserves_manual_cbm_on_non_dimension_edit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc = _make_product_service()
    product = MagicMock()
    product.id = uuid.uuid4()
    product.product_code = "DAR-001"
    product.product_name = "Test Machine"
    product.category_id = uuid.uuid4()
    product.sub_category_id = uuid.uuid4()
    product.brand_id = None
    product.hsn_id = uuid.uuid4()
    product.uom_id = uuid.uuid4()
    product.secondary_uom_id = None
    product.supplier_id = None
    product.length_cm = 100.0
    product.width_cm = 50.0
    product.height_cm = 40.0
    product.length = None
    product.width = None
    product.height = None
    product.packaging_unit_cbm = 0.35  # manual override (L*W*H/1e6 would be 0.2)

    captured_kwargs: dict = {}

    async def fake_update(obj, **kwargs):
        captured_kwargs.update(kwargs)
        for k, v in kwargs.items():
            setattr(obj, k, v)
        return obj

    svc.repository.update.side_effect = fake_update
    monkeypatch.setattr(svc, "get_by_id_or_raise", AsyncMock(return_value=product))
    monkeypatch.setattr("app.masters.products.service.notify_source_record_changed", AsyncMock())
    monkeypatch.setattr("app.masters.products.service.refresh_planning_cells_for_record", AsyncMock())

    # Editing images only must NOT recalculate/overwrite packaging_unit_cbm
    await svc.update(product.id, images=["https://example.com/a.jpg"])
    assert "packaging_unit_cbm" not in captured_kwargs
    assert product.packaging_unit_cbm == 0.35

    # Updating dimensions without explicit CBM DOES recompute packaging_unit_cbm
    captured_kwargs.clear()
    await svc.update(product.id, length_cm=100.0, width_cm=50.0, height_cm=40.0)
    assert captured_kwargs["packaging_unit_cbm"] == 0.2


def test_product_repository_apply_search_includes_spec_and_suppliers_without_order_by_override() -> None:
    from sqlalchemy import select
    from app.masters.products.models import Product

    repo = ProductRepository(session=AsyncMock())
    stmt = repo._apply_search(select(Product), "Acme")
    sql = str(stmt)
    assert "specification" in sql
    assert "suppliers" in sql
    assert "ORDER BY" not in sql.upper()
