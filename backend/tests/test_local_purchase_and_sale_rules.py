"""
Unit tests for Local Purchase and Sale Process module business rules
(per doc/MODULE_LOCAL_PURCHASE.md and doc/MODULE_SALE_PROCESS.md).
"""

from __future__ import annotations

import asyncio
import io
import types
import uuid
from datetime import date
from unittest.mock import AsyncMock, MagicMock, patch

import openpyxl
import pytest

from app.core.exceptions import BadRequestException
from app.purchases.local.schemas import (
    LocalPurchaseInwardItem,
    LocalPurchaseInwardRequest,
    LocalPurchaseUpdate,
)
from app.purchases.local.service import LocalPurchaseService
from app.sales.schemas import (
    SaleOrderCreate,
    SaleOrderDispatchItem,
    SaleOrderDispatchRequest,
    SaleOrderItemCreate,
)
from app.sales.service import SaleService


class _FakeScalarResult:
    def __init__(self, items):
        self._items = items

    def all(self):
        return list(self._items)

    def first(self):
        return self._items[0] if self._items else None


class _FakeExecuteResult:
    def __init__(self, items=None, scalar_val=None):
        self._items = items or []
        self._scalar_val = scalar_val

    def scalars(self):
        return _FakeScalarResult(self._items)

    def scalar(self):
        return self._scalar_val

    def scalar_one_or_none(self):
        return self._scalar_val

    def first(self):
        return self._items[0] if self._items else None

    def all(self):
        return list(self._items)


def _make_session():
    session = AsyncMock()
    session.bind = types.SimpleNamespace(dialect=types.SimpleNamespace(name="sqlite"))
    session.add = MagicMock()
    session.commit = AsyncMock()
    session.flush = AsyncMock()
    session.refresh = AsyncMock()
    return session


# ---------------------------------------------------------------------------
# Local Purchase Rules
# ---------------------------------------------------------------------------


def test_local_purchase_blocks_mutating_inwarded_po_but_allows_bill_and_remarks():
    async def _run():
        session = _make_session()
        purchase_id = uuid.uuid4()
        purchase = types.SimpleNamespace(
            id=purchase_id,
            invoice_no="LP-001",
            status="Inwarded",
            stock_movement_id=uuid.uuid4(),
            stock_movement_number="INW-2026-0001",
            supplier_id=uuid.uuid4(),
            supplier_name="Supplier A",
            invoice_date=date(2026, 12, 1),
            consignment_code="MUM 48",
            planning_sheet_id=None,
            planning_column_id=None,
            currency="RMB",
            invoice_total_value=1000.0,
            packing_forwarding=0.0,
            transport_expense=0.0,
            offloading_expense=0.0,
            other_expense=0.0,
            total_expenses=0.0,
            basic_amount=1000.0,
            tax_amount=0.0,
            net_amount=1000.0,
            bill_file_url=None,
            remarks="old",
            items=[],
        )
        session.execute = AsyncMock(return_value=_FakeExecuteResult([purchase]))

        svc = LocalPurchaseService(session)
        svc.repo.update_purchase = AsyncMock(side_effect=lambda p, _: p)
        # Attempting to change invoice_total_value on an Inwarded PO must fail
        with pytest.raises(BadRequestException, match="already been inwarded"):
            await svc.update_purchase(
                purchase_id,
                LocalPurchaseUpdate(invoice_total_value=1200.0),
            )

        # Updating only bill_file_url / remarks on an Inwarded PO must succeed
        updated = await svc.update_purchase(
            purchase_id,
            LocalPurchaseUpdate(
                bill_file_url="https://example.supabase.co/storage/v1/object/sign/purchase-bills/abc.pdf?token=x",
                remarks="Attached scanned bill",
            ),
        )
        assert updated.bill_file_url.endswith("token=x")
        assert updated.remarks == "Attached scanned bill"

    asyncio.run(_run())


def test_local_purchase_inward_requires_confirmed_status():
    async def _run():
        session = _make_session()
        purchase_id = uuid.uuid4()
        purchase = types.SimpleNamespace(
            id=purchase_id,
            invoice_no="LP-002",
            status="Pending",
            stock_movement_id=None,
            stock_movement_number=None,
            items=[],
        )
        session.execute = AsyncMock(return_value=_FakeExecuteResult([purchase]))

        svc = LocalPurchaseService(session)
        with pytest.raises(BadRequestException, match="(?i)confirmed"):
            await svc.inward_purchase(purchase_id, LocalPurchaseInwardRequest())

    asyncio.run(_run())


def test_local_purchase_inward_preserves_zero_quantity_and_uses_atomic_auto_commit_false():
    async def _run():
        session = _make_session()
        purchase_id = uuid.uuid4()
        prod_id = uuid.uuid4()
        purchase = types.SimpleNamespace(
            id=purchase_id,
            invoice_no="LP-003",
            invoice_date=date(2026, 12, 1),
            status="Confirmed",
            supplier_id=uuid.uuid4(),
            supplier_name="Supplier A",
            consignment_code="MUM 48",
            stock_movement_id=None,
            stock_movement_number=None,
            items=[],
        )
        session.execute = AsyncMock(return_value=_FakeExecuteResult([purchase]))

        captured_kwargs = {}

        async def _fake_create_movement(self, **kwargs):
            captured_kwargs.update(kwargs)
            return types.SimpleNamespace(id=uuid.uuid4(), movement_no="INW-2026-0001")

        inward_req = LocalPurchaseInwardRequest(
            items=[
                LocalPurchaseInwardItem(
                    product_id=prod_id,
                    product_name="Broken Machine",
                    expected_quantity=10.0,
                    quantity=0.0,
                    damaged_quantity=10.0,
                    unit_rate=500.0,
                )
            ]
        )

        with patch("app.stock.service.StockMovementService.create_movement", new=_fake_create_movement):
            svc = LocalPurchaseService(session)
            res = await svc.inward_purchase(purchase_id, inward_data=inward_req)

        assert res.status == "Inwarded"
        assert captured_kwargs["auto_commit"] is False
        sent_item = captured_kwargs["data"].items[0]
        assert sent_item.quantity == 0.0
        assert sent_item.accepted_quantity == 0.0
        assert sent_item.damaged_quantity == 10.0

    asyncio.run(_run())


def test_local_purchase_get_fresh_bill_url_resigns_supabase_path():
    async def _run():
        session = _make_session()
        purchase_id = uuid.uuid4()
        expired_url = (
            "https://demo.supabase.co/storage/v1/object/sign/purchase-bills/"
            "abc12345_invoice.pdf?token=expired_jwt"
        )
        purchase = types.SimpleNamespace(id=purchase_id, bill_file_url=expired_url)
        svc = LocalPurchaseService(session)
        svc.repo.get_with_items = AsyncMock(return_value=purchase)

        with patch(
            "app.common.storage.create_signed_url",
            new=AsyncMock(return_value="https://demo.supabase.co/storage/v1/object/sign/purchase-bills/abc12345_invoice.pdf?token=fresh_jwt"),
        ) as mock_sign:
            result = await svc.get_fresh_bill_url(purchase_id)

        mock_sign.assert_awaited_once_with("purchase-bills", "abc12345_invoice.pdf", expires_in=3600)
        assert result.endswith("token=fresh_jwt")

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# Sale Process Rules
# ---------------------------------------------------------------------------


def test_sale_create_order_forces_pending_status():
    async def _run():
        session = _make_session()
        svc = SaleService(session)
        svc.repo.generate_order_no = AsyncMock(return_value="SO-YLM/26-27/0001")

        captured = {}

        async def _fake_create(order):
            captured["order"] = order
            return order

        svc.repo.create = _fake_create
        session.execute = AsyncMock(return_value=_FakeExecuteResult([]))

        payload = SaleOrderCreate(
            organization_id=uuid.uuid4(),
            organization_name="Yinglima LLP",
            buyer_name="Inhyma Mumbai",
            order_date=date(2026, 12, 1),
            currency="RMB",
            status="admin_approved",
            items=[
                SaleOrderItemCreate(
                    product_id=None,
                    product_name="Test Machine",
                    quantity=2.0,
                    unit_rate=100.0,
                    tax_percent=0.0,
                )
            ],
        )

        with patch("app.notifications.service.NotificationService.dispatch_event", new=AsyncMock()):
            order = await svc.create_order(payload)

        assert order.status == "pending"
        assert captured["order"].status == "pending"

    asyncio.run(_run())


def test_sale_dispatch_order_preserves_unit_rate_and_uses_auto_commit_false():
    async def _run():
        session = _make_session()
        order_id = uuid.uuid4()
        prod_id = uuid.uuid4()
        order = types.SimpleNamespace(
            id=order_id,
            order_no="SO-YLM/26-27/0002",
            order_date=date(2026, 12, 1),
            status="confirmed",
            buyer_id=uuid.uuid4(),
            buyer_name="Inhyma Mumbai",
            lr_no=None,
            transporter_name=None,
            container_no="CONT-1",
            stock_movement_id=None,
            stock_movement_number=None,
            planning_column_id=None,
            items=[
                types.SimpleNamespace(
                    product_id=prod_id,
                    product_name="Band Sealer",
                    product_code="BS-1",
                    quantity=5.0,
                    unit_rate=250.0,
                )
            ],
        )
        session.execute = AsyncMock(return_value=_FakeExecuteResult([order]))

        captured_kwargs = {}

        async def _fake_create_movement(self, **kwargs):
            captured_kwargs.update(kwargs)
            return types.SimpleNamespace(id=uuid.uuid4(), movement_no="OUT-2026-0001")

        dispatch_req = SaleOrderDispatchRequest(
            items=[
                SaleOrderDispatchItem(
                    product_id=prod_id,
                    product_name="Band Sealer",
                    product_code="BS-1",
                    quantity=5.0,
                    unit_rate=0.0,
                )
            ]
        )

        svc = SaleService(session)
        svc._delete_planning_consignment_column_if_present = AsyncMock()
        with patch("app.stock.service.StockMovementService.create_movement", new=_fake_create_movement):
            res = await svc.dispatch_order(order_id, dispatch_data=dispatch_req)

        assert res.status == "dispatched"
        assert captured_kwargs["auto_commit"] is False
        assert captured_kwargs["data"].items[0].unit_rate == 250.0

    asyncio.run(_run())


def test_sale_trade_details_packing_weight_zero_fallback_and_hsn():
    async def _run():
        session = _make_session()
        order_id = uuid.uuid4()
        prod_id = uuid.uuid4()
        hsn_id = uuid.uuid4()

        prod = types.SimpleNamespace(
            id=prod_id,
            product_name="Shrink Tunnel",
            product_name_invoice="Shrink Tunnel",
            product_code="ST-01",
            barcode="999999999999",
            uom_id=None,
            hsn_id=hsn_id,
            category_id=None,
            supplier_name="Legacy Supplier Should Not Leak",
            packaging_quantity=98,
            packaging_net_weight=50.0,
            packaging_gross_weight=56.0,
            packaging_unit_cbm=0.5,
            weight=10.0,
        )
        hsn = types.SimpleNamespace(id=hsn_id, code="8422.30.90")

        order = types.SimpleNamespace(
            id=order_id,
            order_no="SO-YLM/26-27/0003",
            consignment_code="MUM 48",
            order_date=date(2026, 12, 1),
            status="pending",
            buyer_id=None,
            buyer_name="Inhyma Mumbai",
            buyer_branch_name=None,
            currency="USD",
            ocean_freight_usd=1000.0,
            local_charges_coc_usd=200.0,
            usd_exchange_rate=6.70,
            profit_percent=3.0,
            total_container_cbm=0.0,
            items=[
                types.SimpleNamespace(
                    product_id=prod_id,
                    product_name="Shrink Tunnel",
                    product_code="ST-01",
                    hsn_code=None,
                    quantity=196.0,
                    unit_rate=25.0,
                    tax_percent=0.0,
                    supplier_id=None,
                    supplier_name=None,
                    unit_price_rmb_with_vat=0.0,
                    unit_price_rmb_ex_vat=0.0,
                    profit_percent=3.0,
                    fob_price_usd=0.0,
                    freight_unit_usd=0.0,
                    cfr_price_usd=25.0,
                    cbm_per_unit=0.0,
                    total_cbm=0.0,
                    total_supplier_amount_rmb=0.0,
                    is_spare=False,
                )
            ],
        )

        # Sequence of executes in get_trade_document_details: products, hsns
        session.execute = AsyncMock(
            side_effect=[
                _FakeExecuteResult([prod]),
                _FakeExecuteResult([hsn]),
            ]
        )

        svc = SaleService(session)
        svc.repo.get_by_id = AsyncMock(return_value=order)

        with patch("app.sales.service.get_active_rates", new=AsyncMock(return_value={"CNY": 7.14})):
            details = await svc.get_trade_document_details(order_id)

        item = details["items"][0]
        # 196 pcs / 98 per box = 2 packages; 2 * 56 kg = 112 kg (NOT 196 * 56 = 10976 kg!)
        assert item["packages"] == 2
        assert item["net_weight"] == 100.0
        assert item["gross_weight"] == 112.0
        # HSN comes from HsnCode, never product.barcode
        assert item["hs_code"] == "8422.30.90"
        # Strict Zero-Fallback preserved
        assert item["supplier_name"] == "—"
        assert item["unit_price_rmb_with_vat"] == 0.0
        assert item["unit_price_rmb_ex_vat"] == 0.0
        assert item["vat_rate"] == 0.0

    asyncio.run(_run())


def test_sale_excel_export_guards_div0_and_uses_dynamic_vat():
    async def _run():
        session = _make_session()
        svc = SaleService(session)
        order_id = uuid.uuid4()

        mock_trade_data = {
            "order_no": "SO-YLM/26-27/0004",
            "consignment_code": "MUM 48",
            "order_date": "2026-12-01",
            "payment_terms": "Full Payment After Documents",
            "shipping_terms": "CIF INDIA",
            "delivery_time": "Within 25 Working Days",
            "shipper": {
                "company_name": "YINGLIMA",
                "address": "Wenzhou",
                "contact_person": "Pawan",
                "phone": "123",
                "wechat": "123",
                "email": "a@b.com",
            },
            "recipient": {
                "company_name": "Inhyma",
                "address": "Mumbai",
                "contact_person": "Om",
                "phone": "999",
                "email": "om@b.com",
            },
            "bank_details": {
                "bank_name": "ICBC",
                "swift_bic": "ICBK",
                "beneficiary_name": "YINGLIMA",
                "address": "Wenzhou",
                "account_no": "12345",
            },
            "declaration": "True and correct.",
            "items": [
                {
                    "sr_no": 1,
                    "description": "Zero VAT Machine",
                    "hs_code": "8422.30.90",
                    "uom": "NOS",
                    "quantity": 2,
                    "unit_price_usd": 100.0,
                    "total_amount_usd": 200.0,
                    "unit_price_rmb_with_vat": 500.0,
                    "unit_price_rmb_ex_vat": 500.0,
                    "vat_rate": 0.0,
                    "supplier_name": "Factory A",
                    "total_cbm": 0.0,
                    "cbm": 0.0,
                    "packages": 1,
                    "net_weight": 50.0,
                    "gross_weight": 55.0,
                }
            ],
            "spare_items": [],
            "totals": {
                "quantity": 2,
                "packages": 1,
                "total_amount_usd": 200.0,
                "total_amount_rmb": 1000.0,
                "net_weight": 50.0,
                "gross_weight": 55.0,
                "cbm": 0.0,
                "costing": {
                    "ocean_freight_usd": 1000.0,
                    "local_charges_coc_usd": 200.0,
                    "usd_exchange_rate": 6.70,
                    "profit_percent": 3.0,
                    "total_container_cbm": 0.0,
                },
            },
        }

        svc.get_trade_document_details = AsyncMock(return_value=mock_trade_data)
        excel_buf = await svc.export_trade_documents_excel(order_id, mode="internal")

        wb = openpyxl.load_workbook(excel_buf)
        ws_ci = wb.worksheets[0]
        # L13 must guard against total CBM = 0 (#DIV/0!)
        assert str(ws_ci["L13"].value).startswith("=IF(O")
        # Find the Zero VAT Machine row dynamically
        item_row = next(
            r for r in range(1, ws_ci.max_row + 1)
            if ws_ci.cell(r, 2).value == "Zero VAT Machine"
        )
        # Col 9 (I) must divide by 1.0 (0% VAT), not hardcoded 1.13
        assert ws_ci.cell(item_row, 9).value == f"=H{item_row}/1.0"
        # Col 12 (L) must guard against qty = 0
        assert str(ws_ci.cell(item_row, 12).value).startswith(f"=IF(E{item_row}>0,")

    asyncio.run(_run())


def test_local_purchase_csv_export_uses_neutralize_and_returns_csv():
    async def _run():
        from app.purchases.local.routes import export_local_purchases

        rec = types.SimpleNamespace(
            invoice_no="=LP-001",
            invoice_date=date(2026, 12, 25),
            organization_name="Yinglima LLP",
            branch_name="Mumbai",
            consignment_code="MUM 48",
            supplier_name="Supplier A",
            currency="RMB",
            invoice_total_value=1000.0,
            items_total_basic=1000.0,
            items_total_vat=0.0,
            total_expenses=0.0,
            items_total_landing=1000.0,
            items=[object(), object()],
            status="Confirmed",
            remarks="ok",
        )
        fake_svc = types.SimpleNamespace(
            repo=types.SimpleNamespace(list_with_filters=AsyncMock(return_value=([rec], 1)))
        )

        resp = await export_local_purchases(
            format="csv",
            search=None,
            supplier_id=None,
            status=None,
            currency=None,
            date_from=None,
            date_to=None,
            service=fake_svc,
            _current_user=None,
        )
        assert resp.media_type == "text/csv; charset=utf-8"
        text_body = resp.body.decode("utf-8-sig")
        assert "'=LP-001" in text_body
        assert ",2,Confirmed,ok" in text_body

    asyncio.run(_run())


def test_sale_packing_list_never_mixes_carton_gross_with_piece_net_weight():
    async def _run():
        session = _make_session()
        order_id = uuid.uuid4()
        prod_id = uuid.uuid4()

        # packaging_gross_weight is set (12 kg/carton), packaging_net_weight is None, product.weight is 12 kg/pc
        # Qty = 50, pack_qty = 10 -> 5 packages; BOTH Net & Gross must use carton basis (60 kg), NOT 600 kg vs 60 kg!
        prod = types.SimpleNamespace(
            id=prod_id,
            product_name="XP2 Electrical Capping Machine",
            product_name_invoice="XP2 Electrical Capping Machine",
            product_code="XP2",
            barcode=None,
            uom_id=None,
            hsn_id=None,
            category_id=None,
            supplier_name=None,
            packaging_quantity=10,
            packaging_net_weight=None,
            packaging_gross_weight=12.0,
            packaging_unit_cbm=0.1,
            weight=12.0,
        )
        order = types.SimpleNamespace(
            id=order_id,
            order_no="SO-YLM/26-27/0007",
            consignment_code="MUM 48",
            order_date=date(2026, 12, 25),
            status="confirmed",
            buyer_id=None,
            buyer_name="Inhyma Mumbai",
            buyer_branch_name=None,
            currency="USD",
            ocean_freight_usd=0.0,
            local_charges_coc_usd=0.0,
            usd_exchange_rate=6.70,
            profit_percent=3.0,
            total_container_cbm=0.0,
            items=[
                types.SimpleNamespace(
                    product_id=prod_id,
                    product_name="XP2 Electrical Capping Machine",
                    product_code="XP2",
                    hsn_code=None,
                    quantity=50.0,
                    unit_rate=10.0,
                    tax_percent=0.0,
                    supplier_id=None,
                    supplier_name=None,
                    unit_price_rmb_with_vat=0.0,
                    unit_price_rmb_ex_vat=0.0,
                    profit_percent=3.0,
                    fob_price_usd=0.0,
                    freight_unit_usd=0.0,
                    cfr_price_usd=10.0,
                    cbm_per_unit=0.0,
                    total_cbm=0.0,
                    total_supplier_amount_rmb=0.0,
                    is_spare=False,
                )
            ],
        )
        session.execute = AsyncMock(return_value=_FakeExecuteResult([prod]))
        svc = SaleService(session)
        svc.repo.get_by_id = AsyncMock(return_value=order)

        with patch("app.sales.service.get_active_rates", new=AsyncMock(return_value={"CNY": 7.14})):
            details = await svc.get_trade_document_details(order_id)

        item = details["items"][0]
        assert item["packages"] == 5
        assert item["net_weight"] == 60.0
        assert item["gross_weight"] == 60.0
        assert item["gross_weight"] >= item["net_weight"]

    asyncio.run(_run())
