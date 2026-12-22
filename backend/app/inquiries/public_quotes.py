"""
Public Supplier Quotation Submission API.

Provides unauthenticated (token-protected) endpoints for external suppliers
to view RFQ specifications and submit their quotations directly into the ERP.
"""

from __future__ import annotations

import time
import uuid
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Any

import jwt
from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.service import AuditService
from app.core.config import settings
from app.core.responses import build_success_response
from app.database.session import get_db_session
from app.events.channels import module_channel
from app.events.dependencies import get_event_dispatcher
from app.events.dispatcher import EventDispatcher
from app.events.models import Event
from app.inquiries.models import Inquiry, InquiryItem, Quotation, QuotationStatus, RFQ
from app.masters.products.models import Product
from app.masters.uom.models import UnitOfMeasurement
from app.buyers.models import Buyer
from app.suppliers.models import Supplier

router = APIRouter(prefix="/public/rfq", tags=["Public Supplier RFQ"])

_RFQ_TOKEN_AUDIENCE = "yinglima-public-rfq"
_RFQ_TOKEN_ISSUER = "yinglima-erp"
_RFQ_TOKEN_TTL_DAYS = 30
_PUBLIC_RFQ_RATE_WINDOW_SECONDS = 60.0
_PUBLIC_RFQ_MAX_REQUESTS_PER_WINDOW = 30
_public_rfq_hits: dict[str, list[float]] = defaultdict(list)


def _enforce_public_rfq_rate_limit(request: Request) -> None:
    client_ip = (request.client.host if request.client else "unknown") or "unknown"
    now = time.monotonic()
    cutoff = now - _PUBLIC_RFQ_RATE_WINDOW_SECONDS
    if len(_public_rfq_hits) > 1000:
        stale_ips = [ip for ip, ts_list in _public_rfq_hits.items() if not ts_list or ts_list[-1] < cutoff]
        for ip in stale_ips:
            _public_rfq_hits.pop(ip, None)
    bucket = _public_rfq_hits[client_ip]
    while bucket and bucket[0] < cutoff:
        bucket.pop(0)
    if len(bucket) >= _PUBLIC_RFQ_MAX_REQUESTS_PER_WINDOW:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many requests. Please try again shortly.",
        )
    bucket.append(now)


def _verify_supplier_in_rfq(rfq: RFQ, supplier_id: uuid.UUID, token_item_id: str | None = None) -> None:
    if token_item_id and str(rfq.inquiry_item_id).lower() != str(token_item_id).strip().lower():
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This quotation link does not match the requested item.",
        )
    allowed = {str(sid).strip().lower() for sid in (rfq.supplier_ids or []) if sid}
    if not allowed:
        # Legacy RFQs created with supplier_type="all" before supplier_ids persistence
        if (rfq.supplier_type or "").strip().lower() == "all":
            return
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This quotation link is not authorized for the specified supplier.",
        )
    if str(supplier_id).lower() not in allowed:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This quotation link is not authorized for the specified supplier.",
        )


def generate_rfq_token(rfq_id: uuid.UUID, item_id: uuid.UUID, supplier_id: uuid.UUID) -> str:
    """Generate a signed, expiring HS256 JWT token for supplier quotation submission (AUD-036)."""
    now = datetime.now(timezone.utc)
    payload = {
        "sub": "supplier_rfq",
        "aud": _RFQ_TOKEN_AUDIENCE,
        "iss": _RFQ_TOKEN_ISSUER,
        "jti": str(uuid.uuid4()),
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(days=_RFQ_TOKEN_TTL_DAYS)).timestamp()),
        "rfq_id": str(rfq_id),
        "item_id": str(item_id),
        "supplier_id": str(supplier_id),
    }
    return jwt.encode(payload, settings.JWT_SECRET_KEY, algorithm="HS256")


def decode_rfq_token(token: str) -> dict[str, Any]:
    """Decode and strictly verify a signed supplier RFQ JWT token (rejects unsigned tokens)."""
    clean_token = (token or "").strip()
    if not clean_token:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid or expired quotation link.",
        )

    try:
        payload = jwt.decode(
            clean_token,
            settings.JWT_SECRET_KEY,
            algorithms=["HS256"],
            audience=_RFQ_TOKEN_AUDIENCE,
            issuer=_RFQ_TOKEN_ISSUER,
        )
        if payload.get("sub") != "supplier_rfq":
            raise ValueError("Invalid token subject")
        uuid.UUID(str(payload.get("rfq_id")))
        uuid.UUID(str(payload.get("supplier_id")))
        return payload
    except jwt.ExpiredSignatureError:
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail="This Request for Quotation link has expired.",
        )
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid or expired quotation link.",
        )


class PublicSupplierQuoteSubmit(BaseModel):
    unit_price: float = Field(..., gt=0, description="Unit Price in quoted currency")
    quantity: float | None = Field(default=None, gt=0, description="Quoted quantity")
    currency: str = Field(default="CNY", max_length=10, description="Currency e.g. CNY, USD, INR")
    expected_receiving_date: str | None = Field(default=None, description="Expected delivery date or lead time")
    terms_and_conditions: str | None = Field(default=None, description="Payment terms, warranty, MOQ, etc.")
    remarks: str | None = Field(default=None, description="Additional notes or specifications")


@router.get("/{token}")
async def get_public_rfq_details(
    token: str,
    request: Request,
    db: AsyncSession = Depends(get_db_session),
) -> dict:
    """Fetch public RFQ details for the supplier to review product requirements."""
    _enforce_public_rfq_rate_limit(request)
    token_data = decode_rfq_token(token)
    rfq_id = uuid.UUID(token_data["rfq_id"])
    supplier_id = uuid.UUID(token_data["supplier_id"])

    # Load RFQ
    rfq_stmt = select(RFQ).where(RFQ.id == rfq_id, RFQ.deleted_at.is_(None))
    rfq = (await db.execute(rfq_stmt)).scalar_one_or_none()
    if not rfq:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Request for Quotation not found or expired.")
    _verify_supplier_in_rfq(rfq, supplier_id, token_data.get("item_id"))

    item_id = rfq.inquiry_item_id

    # Load Item
    item_stmt = select(InquiryItem).where(InquiryItem.id == item_id, InquiryItem.deleted_at.is_(None))
    item = (await db.execute(item_stmt)).scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Inquiry item not found or expired.")

    # Load Product
    prod: Product | None = None
    product_name = item.product_specs_remarks or "Product"
    product_code = "N/A"
    uom_name = "NOS"
    if item.product_id:
        prod = (await db.execute(select(Product).where(Product.id == item.product_id))).scalar_one_or_none()
        if prod:
            product_name = prod.product_name_tally or prod.product_name
            product_code = prod.product_code or "N/A"
    effective_uom_id = item.uom_id or (prod.uom_id if prod else None)
    if effective_uom_id:
        uom = (await db.execute(select(UnitOfMeasurement).where(UnitOfMeasurement.id == effective_uom_id))).scalar_one_or_none()
        if uom:
            uom_name = uom.name

    # Load Supplier
    supplier_stmt = select(Supplier).where(Supplier.id == supplier_id)
    supplier = (await db.execute(supplier_stmt)).scalar_one_or_none()

    # Load Buyer / Inquiry
    inquiry_stmt = select(Inquiry).where(Inquiry.id == item.inquiry_id)
    inquiry = (await db.execute(inquiry_stmt)).scalar_one_or_none()
    buyer_name = "Buyer Company"
    if inquiry and inquiry.buyer_id:
        buyer = (await db.execute(select(Buyer).where(Buyer.id == inquiry.buyer_id))).scalar_one_or_none()
        if buyer:
            buyer_name = buyer.company_name or "Buyer Company"

    # Check if a quote was already submitted by this supplier for this item
    existing_quote_stmt = select(Quotation).where(
        Quotation.inquiry_item_id == item_id,
        Quotation.supplier_id == supplier_id,
        Quotation.deleted_at.is_(None),
    )
    existing_quote = (await db.execute(existing_quote_stmt)).scalars().first()

    data = {
        "item_id": str(item.id),
        "rfq_id": str(rfq.id) if rfq else str(rfq_id),
        "supplier_id": str(supplier_id),
        "supplier_name": supplier.company_name if supplier else "Valued Supplier",
        "buyer_company_name": buyer_name,
        "product_name": product_name,
        "product_code": product_code,
        "quantity": float(item.quantity),
        "uom_name": uom_name,
        "brand_preference": item.brand_preference,
        "product_specs_remarks": item.product_specs_remarks,
        "procurement_remarks": None,
        "expected_receiving_date": str(rfq.expected_receiving_date) if rfq and rfq.expected_receiving_date else None,
        "rfq_notes": rfq.notes if rfq else None,
        "packaging_quantity": float(prod.packaging_quantity) if prod and prod.packaging_quantity is not None else None,
        "packaging_gross_weight": float(prod.packaging_gross_weight) if prod and prod.packaging_gross_weight is not None else None,
        "packaging_unit_cbm": float(prod.packaging_unit_cbm) if prod and prod.packaging_unit_cbm is not None else None,
        "already_submitted": bool(existing_quote),
        "submitted_quote": {
            "quote_number": existing_quote.quote_number,
            "unit_price": float(existing_quote.unit_price) if existing_quote.unit_price is not None else None,
            "total_cost": float(existing_quote.total_cost) if existing_quote.total_cost is not None else None,
            "currency": existing_quote.currency,
            "expected_receiving_date": str(existing_quote.expected_receiving_date) if existing_quote.expected_receiving_date else None,
            "terms_and_conditions": existing_quote.terms_and_conditions,
            "remarks": existing_quote.remarks,
            "created_at": existing_quote.created_at.isoformat() if existing_quote.created_at else None,
        } if existing_quote else None,
    }

    return build_success_response(
        data=data,
        request_id=request.state.request_id,
        message="RFQ details loaded successfully.",
    )


@router.post("/{token}/submit", status_code=status.HTTP_201_CREATED)
async def submit_public_rfq_quotation(
    token: str,
    payload: PublicSupplierQuoteSubmit,
    request: Request,
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Submit a quotation from the supplier for the specified RFQ."""
    _enforce_public_rfq_rate_limit(request)
    token_data = decode_rfq_token(token)
    rfq_id = uuid.UUID(token_data["rfq_id"])
    supplier_id = uuid.UUID(token_data["supplier_id"])

    # Load non-deleted RFQ and verify supplier membership
    rfq_stmt = select(RFQ).where(RFQ.id == rfq_id, RFQ.deleted_at.is_(None))
    rfq = (await db.execute(rfq_stmt)).scalar_one_or_none()
    if not rfq:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Request for Quotation not found.")
    _verify_supplier_in_rfq(rfq, supplier_id, token_data.get("item_id"))

    item_id = rfq.inquiry_item_id
    creator_id = rfq.created_by

    # Load Item
    item_stmt = select(InquiryItem).where(InquiryItem.id == item_id, InquiryItem.deleted_at.is_(None))
    item = (await db.execute(item_stmt)).scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Inquiry item not found.")

    # Enforce single/idempotent quotation submission per supplier for this RFQ item
    existing_quote_stmt = select(Quotation).where(
        Quotation.inquiry_item_id == item_id,
        Quotation.supplier_id == supplier_id,
        Quotation.deleted_at.is_(None),
    )
    existing_quote = (await db.execute(existing_quote_stmt)).scalars().first()
    if existing_quote is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A quotation has already been submitted for this RFQ link.",
        )

    # Parse expected date if provided
    exp_date: date | None = None
    if payload.expected_receiving_date:
        try:
            exp_date = date.fromisoformat(payload.expected_receiving_date.strip()[:10])
        except ValueError:
            exp_date = None

    quote_qty = payload.quantity if payload.quantity and payload.quantity > 0 else float(item.quantity)
    total_cost = round(quote_qty * payload.unit_price, 2)

    # Generate sequential quote number
    quote_number = f"QT-{uuid.uuid4().hex[:6].upper()}"

    quotation = Quotation(
        quote_number=quote_number,
        inquiry_item_id=item_id,
        supplier_id=supplier_id,
        quantity=quote_qty,
        unit_price=payload.unit_price,
        total_cost=total_cost,
        currency=payload.currency.upper() if payload.currency else "CNY",
        expected_receiving_date=exp_date,
        terms_and_conditions=payload.terms_and_conditions.strip() if payload.terms_and_conditions else None,
        remarks=payload.remarks.strip() if payload.remarks else None,
        status=QuotationStatus.PENDING,
        created_by=creator_id,
    )

    db.add(quotation)
    await db.commit()
    await db.refresh(quotation)

    # Broadcast live real-time event to all connected ERP screens
    try:
        event = Event(
            event_type="quotation.created",
            entity="inquiry",
            entity_id=str(item_id),
            version=None,
            user_id=str(creator_id),
            changes={
                "quote_id": str(quotation.id),
                "quote_number": quotation.quote_number,
                "supplier_id": str(quotation.supplier_id),
                "inquiry_item_id": str(item_id),
                "inquiry_id": str(item.inquiry_id),
                "total_cost": quotation.total_cost,
                "unit_price": quotation.unit_price,
            },
        )
        await dispatcher.publish(module_channel("inquiries"), event)
    except Exception:
        pass

    return build_success_response(
        data={
            "id": str(quotation.id),
            "quote_number": quotation.quote_number,
            "supplier_id": str(quotation.supplier_id),
            "quantity": quotation.quantity,
            "unit_price": quotation.unit_price,
            "total_cost": quotation.total_cost,
            "currency": quotation.currency,
            "status": quotation.status.value if hasattr(quotation.status, "value") else str(quotation.status),
            "created_at": quotation.created_at.isoformat() if quotation.created_at else None,
        },
        request_id=request.state.request_id,
        message="Quotation submitted successfully. Thank you!",
    )
