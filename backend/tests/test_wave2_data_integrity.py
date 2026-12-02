"""
Wave 2 Regression Tests for Yinglima_ERP Data Integrity, Finance & Inventory Concurrency.

Covers:
- AUD-036: Inbound quotation webhook decodes signed rfq_token via rfq_id (no inquiry_item_id KeyError)
  and never falls back to an arbitrary first Supplier in the DB when sender is unmatched
- AUD-044: Finance add_payment/update_meta verify source existence, enforce currency match & overpayment cap,
  USD Local Purchase does not double-divide by usd_to_rmb, VAT receipt enforces overpayment cap,
  consignment document deletion deletes backing storage file
- AUD-045: SaleOrder & LocalPurchase force initial pending status on create, block deleting dispatched/inwarded
  documents, disallow direct PUT status="Inwarded", collision-safe movement numbering, stock cancel unlinks LP/SO,
  stock route inward/outward & extract RBAC enforcement
- AUD-048: CSV/XLSX formula injection neutralization + import size caps
"""

from __future__ import annotations

import hashlib
import hmac
import io
import json
import time
import uuid
from datetime import date
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import pytest
from httpx import ASGITransport, AsyncClient
from openpyxl import load_workbook
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from app.auth.dependencies import get_current_user
from app.auth.service import CurrentUser
from app.core.config import settings
from app.core.exceptions import BadRequestException, NotFoundException, ValidationException
from app.database.base import Base
from app.database.session import get_db_session
from app.finance.models import (
    ConsignmentOverviewMeta,
    FinancePayment,
    FinanceRecordMeta,
    VatReturnReceipt,
    VatReturnRecord,
)
from app.finance.schemas import FinanceMetaUpdate, FinancePaymentCreate, VatReturnReceiptCreate
from app.finance.service import CONSIGNMENT_DOC_SLOTS, FinanceService
from app.inquiries.models import Inquiry, InquiryItem, InquiryMessage, Quotation, RFQ
from app.inquiries.public_quotes import generate_rfq_token
from app.main import create_application
from app.masters.import_export import (
    MAX_IMPORT_BYTES,
    build_csv_export,
    build_excel_export,
    parse_rows_from_file,
)
from app.masters.products.models import Product
from app.planning.models import PlanningColumn
from app.purchases.local.models import LocalPurchase, LocalPurchaseItem
from app.purchases.local.schemas import LocalPurchaseCreate, LocalPurchaseItemCreate, LocalPurchaseUpdate
from app.purchases.local.service import LocalPurchaseService
from app.sales.models import SaleOrder, SaleOrderItem
from app.sales.schemas import SaleOrderCreate, SaleOrderItemCreate
from app.sales.service import SaleService
from app.stock.models import StockMovement, StockMovementItem
from app.stock.schemas import StockMovementCreate, StockMovementItemCreate
from app.stock.service import StockMovementService
from app.suppliers.models import (
    Supplier,
    SupplierCategoryLink,
    SupplierContact,
    SupplierEmail,
    SupplierProductLink,
    SupplierSubCategoryLink,
)


def test_aud048_csv_xlsx_formula_neutralization_and_caps():
    rows = [{"Name": "=CMD|' /C calc'!A0", "Amount": 42.5, "Tag": "+1+1", "Note": "@bad"}]
    csv_text = build_csv_export(["Name", "Amount", "Tag", "Note"], rows).decode("utf-8-sig")
    assert "'=CMD" in csv_text
    assert "'+1+1" in csv_text
    assert "'@bad" in csv_text

    wb = load_workbook(io.BytesIO(build_excel_export(["Name", "Amount", "Tag", "Note"], rows)))
    ws = wb.active
    vals = [c.value for c in ws[2]]
    assert vals[0].startswith("'=")
    assert vals[1] == 42.5
    assert vals[2].startswith("'+")
    assert vals[3].startswith("'@")

    with pytest.raises(BadRequestException, match="maximum allowed size"):
        parse_rows_from_file("huge.csv", b"x" * (MAX_IMPORT_BYTES + 1))


@pytest.mark.asyncio
async def test_aud036_inbound_webhook_rfq_token_and_no_random_supplier_fallback(monkeypatch):
    monkeypatch.setattr(settings, "INBOUND_WEBHOOK_SECRET", "test-webhook-secret-123456")

    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    tables = [
        Product.__table__,
        Supplier.__table__,
        SupplierEmail.__table__,
        SupplierContact.__table__,
        SupplierCategoryLink.__table__,
        SupplierSubCategoryLink.__table__,
        SupplierProductLink.__table__,
        Inquiry.__table__,
        InquiryItem.__table__,
        RFQ.__table__,
        InquiryMessage.__table__,
        Quotation.__table__,
    ]
    async with engine.begin() as conn:
        await conn.run_sync(lambda sc: Base.metadata.create_all(sc, tables=tables))
    sf = async_sessionmaker(engine, expire_on_commit=False)

    async def _db():
        async with sf() as s:
            yield s

    app = create_application()
    app.dependency_overrides[get_db_session] = _db

    try:
        async with sf() as s:
            supp_unrelated = Supplier(
                company_name="Unrelated Random Supplier",
                country_id=uuid.uuid4(),
                state_id=uuid.uuid4(),
                city_id=uuid.uuid4(),
            )
            s.add(supp_unrelated)
            inq = Inquiry(
                buyer_id=uuid.uuid4(),
                consignment_code_id=uuid.uuid4(),
                created_by=uuid.uuid4(),
            )
            s.add(inq)
            await s.flush()
            item = InquiryItem(
                inquiry_id=inq.id,
                product_id=uuid.uuid4(),
                uom_id=uuid.uuid4(),
                quantity=10,
                proposed_by=uuid.uuid4(),
            )
            s.add(item)
            await s.flush()
            rfq = RFQ(
                inquiry_item_id=item.id,
                supplier_ids=[str(supp_unrelated.id)],
                created_by=uuid.uuid4(),
            )
            s.add(rfq)
            await s.commit()
            item_id = item.id
            rfq_id = rfq.id
            supp_id = supp_unrelated.id

        # 1) Unmatched sender with explicit item_id MUST NOT attribute quote to supp_unrelated
        body1 = json.dumps(
            {
                "channel": "email",
                "sender": "stranger@unknown-domain.example",
                "text": "Price is 50 RMB per unit",
                "item_id": str(item_id),
            }
        ).encode("utf-8")
        ts1 = str(int(time.time()))
        sig1 = hmac.new(b"test-webhook-secret-123456", ts1.encode() + b"." + body1, hashlib.sha256).hexdigest()

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as ac:
            r1 = await ac.post(
                "/api/v1/inquiries/inbound-webhook",
                content=body1,
                headers={
                    "Content-Type": "application/json",
                    "X-Webhook-Timestamp": ts1,
                    "X-Webhook-Signature": f"sha256={sig1}",
                    "X-Webhook-Id": f"evt-{uuid.uuid4()}",
                },
            )
            assert r1.status_code == 200, r1.text
            assert r1.json()["data"]["created"] is False
            assert r1.json()["data"]["reason"] == "unmatched_supplier"

        # 2) Valid signed rfq_token resolves both inquiry_item_id AND supplier without KeyError
        token = generate_rfq_token(rfq_id, item_id, supp_id)
        body2 = json.dumps(
            {
                "channel": "email",
                "sender": "unregistered-alias@example.com",
                "text": "Hello, just checking specs",
                "rfq_token": token,
            }
        ).encode("utf-8")
        ts2 = str(int(time.time()))
        sig2 = hmac.new(b"test-webhook-secret-123456", ts2.encode() + b"." + body2, hashlib.sha256).hexdigest()

        fake_ai = type("AI", (), {"is_quotation_detected": False, "unit_price": None})()
        with patch("app.inquiries.routes.extract_supplier_quotation", new=AsyncMock(return_value=fake_ai)):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as ac:
                r2 = await ac.post(
                    "/api/v1/inquiries/inbound-webhook",
                    content=body2,
                    headers={
                        "Content-Type": "application/json",
                        "X-Webhook-Timestamp": ts2,
                        "X-Webhook-Signature": f"sha256={sig2}",
                        "X-Webhook-Id": f"evt-{uuid.uuid4()}",
                    },
                )
                assert r2.status_code == 200, r2.text
                # Resolved item + supplier via signed rfq_token (no unmatched_supplier, no KeyError)
                assert r2.json()["data"].get("reason") != "unmatched_supplier"
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_aud044_finance_integrity_usd_lp_overpayment_currency_and_file_cleanup():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    tables = [
        LocalPurchase.__table__,
        LocalPurchaseItem.__table__,
        SaleOrder.__table__,
        SaleOrderItem.__table__,
        PlanningColumn.__table__,
        FinancePayment.__table__,
        FinanceRecordMeta.__table__,
        ConsignmentOverviewMeta.__table__,
        VatReturnRecord.__table__,
        VatReturnReceipt.__table__,
    ]
    async with engine.begin() as conn:
        await conn.run_sync(lambda sc: Base.metadata.create_all(sc, tables=tables))
    sf = async_sessionmaker(engine, expire_on_commit=False)

    try:
        async with sf() as s:
            lp_usd = LocalPurchase(
                supplier_id=uuid.uuid4(),
                invoice_no="LP-USD-01",
                invoice_date=date(2026, 5, 1),
                supplier_name="USD Supplier",
                currency="USD",
                invoice_total_value=1000.0,
                total_expenses=0.0,
                status="Confirmed",
            )
            s.add(lp_usd)
            vr = VatReturnRecord(
                source_type="sale_order",
                source_id=uuid.uuid4(),
                exp_no="EXP-2026-001",
                total_vat_return_override=Decimal("500.00"),
            )
            s.add(vr)
            valid_slot = CONSIGNMENT_DOC_SLOTS[0][0]
            meta = ConsignmentOverviewMeta(
                consignment_key="CONS-1",
                documents_json=json.dumps({valid_slot: {"url": "/uploads/consignment_docs/test.pdf"}}),
            )
            s.add(meta)
            await s.commit()

            svc = FinanceService(s)

            # 1) Non-existent source rejected on add_payment and update_meta
            with pytest.raises(NotFoundException):
                await svc.add_payment(
                    source_type="local_purchase",
                    source_id=uuid.uuid4(),
                    payload=FinancePaymentCreate(payment_date=date(2026, 5, 2), amount=100.0),
                )
            with pytest.raises(NotFoundException):
                await svc.update_meta(
                    source_type="local_purchase",
                    source_id=uuid.uuid4(),
                    payload=FinanceMetaUpdate(remarks="orphan"),
                )

            # 2) Currency mismatch rejected (LP is USD, payment says RMB)
            with pytest.raises(ValidationException, match="does not match"):
                await svc.add_payment(
                    source_type="local_purchase",
                    source_id=lp_usd.id,
                    payload=FinancePaymentCreate(payment_date=date(2026, 5, 2), amount=100.0, currency="RMB"),
                )

            # 3) Valid partial payment succeeds, overpayment beyond 1000 rejected
            p1 = await svc.add_payment(
                source_type="local_purchase",
                source_id=lp_usd.id,
                payload=FinancePaymentCreate(payment_date=date(2026, 5, 2), amount=600.0, currency="USD"),
            )
            assert p1.amount == 600.0
            with pytest.raises(ValidationException, match="exceeds remaining balance"):
                await svc.add_payment(
                    source_type="local_purchase",
                    source_id=lp_usd.id,
                    payload=FinancePaymentCreate(payment_date=date(2026, 5, 3), amount=500.0, currency="USD"),
                )

            # 4) USD Local Purchase NOT double-divided by usd_to_rmb in get_report()
            with patch.object(FinanceService, "_get_usd_to_rmb_rate", new=AsyncMock(return_value=7.2)):
                report = await svc.get_report()
            assert len(report.local_purchases) == 1
            lp_row = report.local_purchases[0]
            assert lp_row.currency == "USD"
            assert lp_row.total_amount_usd == 1000.0
            assert lp_row.paid_amount_usd == 600.0
            assert lp_row.balance_amount_usd == 400.0
            assert report.local_purchase_kpi.total_amount_secondary == 1000.0

            # 5) VAT receipt overpayment cap enforced
            r_ok = await svc.add_vat_receipt(
                record_key=f"VR:{vr.id}",
                payload=VatReturnReceiptCreate(receipt_date=date(2026, 5, 5), amount_rmb=300.0),
            )
            assert r_ok.amount_rmb == 300.0
            with pytest.raises(ValidationException, match="exceeds remaining VAT receivable"):
                await svc.add_vat_receipt(
                    record_key=f"VR:{vr.id}",
                    payload=VatReturnReceiptCreate(receipt_date=date(2026, 5, 6), amount_rmb=250.0),
                )

            # 6) Deleting consignment doc invokes delete_stored_file for backing object
            with patch("app.finance.service.delete_stored_file", new=AsyncMock(return_value=True)) as mock_del:
                await svc.delete_consignment_document(consignment_key="CONS-1", slot_key=valid_slot)
                mock_del.assert_awaited_once()
                assert "/uploads/consignment_docs/test.pdf" in str(mock_del.call_args)
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_aud045_sales_purchases_stock_state_machine_and_rbac():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    tables = [
        Supplier.__table__,
        Product.__table__,
        LocalPurchase.__table__,
        LocalPurchaseItem.__table__,
        SaleOrder.__table__,
        SaleOrderItem.__table__,
        StockMovement.__table__,
        StockMovementItem.__table__,
    ]
    async with engine.begin() as conn:
        await conn.run_sync(lambda sc: Base.metadata.create_all(sc, tables=tables))
    sf = async_sessionmaker(engine, expire_on_commit=False)

    try:
        async with sf() as s:
            supp_a = Supplier(
                company_name="Supp A",
                country_id=uuid.uuid4(),
                state_id=uuid.uuid4(),
                city_id=uuid.uuid4(),
            )
            s.add(supp_a)
            await s.commit()

            lp_svc = LocalPurchaseService(s)
            so_svc = SaleService(s)
            st_svc = StockMovementService(s)

            # 1) Create LP spoofing status="Inwarded" -> forced "Pending"
            with patch("app.notifications.service.NotificationService.dispatch_event", new=AsyncMock()):
                lp = await lp_svc.create_purchase(
                    LocalPurchaseCreate(
                        supplier_id=supp_a.id,
                        invoice_no="LP-SM-01",
                        invoice_date=date(2026, 5, 1),
                        supplier_name="Supp A",
                        currency="RMB",
                        invoice_total_value=500.0,
                        status="Inwarded",
                        items=[
                            LocalPurchaseItemCreate(
                                product_name="Pump X",
                                product_code="PX-1",
                                quantity=5,
                                unit_rate=100.0,
                                vat_rate=0.0,
                            )
                        ],
                    )
                )
            assert lp.status == "Pending"

            # Direct update to "Inwarded" without stock movement rejected
            with pytest.raises(BadRequestException, match="Use the Inward action"):
                await lp_svc.update_purchase(lp.id, LocalPurchaseUpdate(status="Inwarded"))

            # Create inward stock movement linked to LP, mark LP inwarded
            mv1 = await st_svc.create_movement(
                StockMovementCreate(
                    movement_type="inward",
                    movement_date=date(2026, 5, 2),
                    source_type="local_purchase",
                    purchase_id=lp.id,
                    purchase_invoice_no=lp.invoice_no,
                    items=[
                        StockMovementItemCreate(
                            product_name="Pump X",
                            product_code="PX-1",
                            expected_quantity=5,
                            quantity=5,
                            damaged_quantity=0,
                            accepted_quantity=5,
                            unit_rate=100.0,
                        )
                    ],
                )
            )
            lp.status = "Inwarded"
            lp.stock_movement_id = mv1.id
            lp.stock_movement_number = mv1.movement_no
            await s.commit()

            # Deleting an Inwarded LocalPurchase MUST be blocked
            with pytest.raises(BadRequestException, match="already been inwarded"):
                await lp_svc.delete_purchase(lp.id)

            # Cancelling the inward movement unlinks LP and reverts status to Confirmed
            await st_svc.cancel_movement(mv1.id, reason="Test reversal")
            await s.refresh(lp)
            assert lp.stock_movement_id is None
            assert lp.status == "Confirmed"

            # Next inward movement number increments past mv1 without colliding even after soft delete
            await st_svc.delete_movement(mv1.id)
            next_no = await st_svc.repository.get_next_movement_no("inward")
            assert next_no != mv1.movement_no
            assert next_no.endswith("-0002")

            # 2) Create SaleOrder spoofing status="dispatched" -> forced "pending"
            with patch("app.notifications.service.NotificationService.dispatch_event", new=AsyncMock()):
                so = await so_svc.create_order(
                    SaleOrderCreate(
                        organization_id=uuid.uuid4(),
                        order_date=date(2026, 5, 2),
                        buyer_name="Buyer B",
                        currency="USD",
                        status="dispatched",
                        items=[
                            SaleOrderItemCreate(
                                product_name="Pump X",
                                product_code="PX-1",
                                quantity=2,
                                unit_rate=150.0,
                            )
                        ],
                    ),
                    current_user=CurrentUser(id=uuid.uuid4(), username="u", is_super_admin=True),
                )
            assert so.status == "pending"

            # Mark dispatched -> delete_order MUST be blocked
            so.status = "dispatched"
            so.stock_movement_id = uuid.uuid4()
            await s.commit()
            with pytest.raises(BadRequestException, match="Cannot delete sale order"):
                await so_svc.delete_order(so.id)

        # 3) Stock route RBAC: inward-only user cannot extract sale orders or list outward movements
        app = create_application()

        async def _db():
            async with sf() as s:
                yield s

        inward_only = CurrentUser(
            id=uuid.uuid4(),
            username="inward_clerk",
            is_super_admin=False,
            permissions={"stock_movement.inward.view"},
        )
        app.dependency_overrides[get_db_session] = _db
        app.dependency_overrides[get_current_user] = lambda: inward_only

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as ac:
            r_out = await ac.get("/api/v1/stock/movements", params={"movement_type": "outward"})
            assert r_out.status_code == 403
            r_ext_so = await ac.get(f"/api/v1/stock/extract/sale-order/{uuid.uuid4()}")
            assert r_ext_so.status_code == 403
    finally:
        await engine.dispose()
