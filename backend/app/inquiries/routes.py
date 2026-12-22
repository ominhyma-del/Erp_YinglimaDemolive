"""
Inquiry Routes.

Implements the document's two-layer structure directly in the URL shape:

- Layer 1 (company-wise): ``GET /inquiries/companies``
- Layer 1 inside a company: ``GET /inquiries/companies/{buyer_id}``
- Layer 2 (inside a consignment): ``GET /inquiries/{inquiry_id}/items``

Plus the admin-managed Consignment Codes master, and the bulk
Tally-Entry-Posted action.

Phase 9: added live event publishing on every mutation so the Inquiries
page receives real-time updates via ``module:inquiries``. The entity name
``"inquiry"`` already exists in the frontend ENTITY_TO_MODULE_CHANNEL
table (mapped to ``moduleChannel("inquiries")``), so no frontend routing
change is needed. Events are published at the item level (the unit that
actually changes), not the consignment level.
"""

from __future__ import annotations

import logging
import re
import uuid
from datetime import datetime

logger = logging.getLogger("inquiry_routes")

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, Response, UploadFile, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.constants import AuditAction
from app.audit.dependencies import get_audit_service
from app.audit.service import AuditService
from app.auth.dependencies import get_current_user
from app.rbac.dependencies import require_any_permission, require_permission
from app.auth.service import CurrentUser
from app.core.config import settings
from app.core.responses import build_success_response
from app.common.email import send_bulk_rfq_email, send_rfq_email, send_email_async
from app.database.session import get_db_session
from app.events.channels import module_channel
from app.events.dependencies import get_event_dispatcher
from app.events.dispatcher import EventDispatcher
from app.events.models import Event
from app.inquiries.ai_extractor import extract_supplier_quotation
from app.inquiries.dependencies import get_inquiry_service
from app.inquiries.public_quotes import generate_rfq_token
from app.masters.products.models import Product
from app.suppliers.models import Supplier, SupplierContact, SupplierCategoryLink, SupplierSubCategoryLink
from app.inquiries.schemas import (
    BulkRFQCreate,
    BulkTallyPostRequest,
    BulkInquiryItemCreate,
    CompanySummaryRead,
    ConsignmentCodeCreate,
    ConsignmentCodeRead,
    InquiryItemCreate,
    InquiryItemProcurementRemarksUpdate,
    InquiryItemRead,
    InquiryItemShift,
    InquiryItemUpdate,
    InquiryListItemRead,
    InquiryMessageRead,
    InquiryRead,
    QuotationCreate,
    QuotationRead,
    QuotationStatusUpdate,
    QuotationUpdate,
    RFQCreate,
    RFQRead,
    SendInquiryEmailPayload,
    SendInquiryWeChatMessagePayload,
)
from app.inquiries.models import Inquiry, InquiryItem, InquiryMessage, Quotation, RFQ
from app.inquiries.wechat_service import get_wecom_service
from app.inquiries.service import InquiryService

router = APIRouter(prefix="/inquiries", tags=["Inquiries"])


async def _publish_inquiry_event(
    *,
    db: AsyncSession,
    dispatcher: EventDispatcher,
    event_type: str,
    entity_id: uuid.UUID | str,
    user_id: uuid.UUID,
    changes: dict,
) -> None:
    """
    Commit ``db``, then publish an ``inquiry.*`` live event on
    ``module:inquiries``.

    Phase 9: the frontend ENTITY_TO_MODULE_CHANNEL table already maps
    ``entity="inquiry"`` to ``moduleChannel("inquiries")``, and
    ``MODULE_CHANNEL_PERMISSIONS`` already maps that channel to
    ``inquiry.read`` -- both were registered in Phase 1, but nothing
    published to them until now. Events use the item id as ``entity_id``
    (the record that actually changed) rather than the consignment id.
    """
    await dispatcher.publish_lifecycle_event(
        db,
        module="inquiries",
        entity="inquiry",
        entity_id=entity_id,
        event_type=event_type,
        version=None,
        user_id=user_id,
        changes=changes,
    )


async def _record_action(
    *,
    audit_service: AuditService,
    request: Request,
    action: AuditAction,
    actor: CurrentUser,
    entity_id: uuid.UUID | str,
    description: str,
    new_values: dict | None = None,
) -> None:
    """Shared helper: record an inquiry action and mark the request as logged."""
    await audit_service.record(
        action=action,
        module="inquiries",
        user_id=actor.id,
        username_snapshot=actor.display_name or actor.full_name or actor.username,
        entity_type="InquiryItem",
        entity_id=str(entity_id),
        new_values=new_values,
        ip_address=request.client.host if request.client else None,
        user_agent=request.headers.get("user-agent"),
        request_id=request.state.request_id,
        http_method=request.method,
        endpoint=request.url.path,
        response_status=status.HTTP_200_OK,
        description=description,
    )
    request.state.audit_logged = True


async def _publish_inquiry_message_event(
    *,
    db: AsyncSession,
    dispatcher: EventDispatcher,
    inquiry_id: uuid.UUID | str,
    extra_payload: dict | None = None,
) -> None:
    """Durably record + broadcast an inquiry.message.created event."""
    changes = {"inquiry_id": str(inquiry_id), **(extra_payload or {})}

    if settings.DURABLE_EVENTS_ENABLED:
        try:
            from app.durable_events.service import DurableEventService

            await DurableEventService(db).publish_durable_event(
                event_type="inquiry.message.created",
                source=settings.ERP_KEY,
                entity="inquiry",
                entity_id=str(inquiry_id),
                payload=changes,
            )
            await db.commit()
        except Exception:
            logger.exception("Failed to write durable event for inquiry.message.created.")

    await dispatcher.publish(
        module_channel("inquiries"),
        Event(
            entity="inquiry",
            entity_id=str(inquiry_id),
            event_type="inquiry.message.created",
            changes=changes,
        ),
    )


# ---------------------------------------------------------------------------
# Gallery Quotation Documents (Must be declared before /{inquiry_id} wildcards!)
# ---------------------------------------------------------------------------


@router.get("/quotation-documents", summary="Get all quotations with product & supplier metadata for Product Gallery")
async def get_all_quotation_documents(
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    _current_user: CurrentUser = Depends(require_any_permission("product.view", "productgallery.quotations.view", "inquiry.view")),
) -> dict:
    """Fetch all quotations with product and supplier metadata for the Product & Supplier Gallery."""
    if not service.quotation_repository:
        return build_success_response(data=[], request_id=request.state.request_id)
    docs = await service.quotation_repository.get_all_quotation_documents()
    return build_success_response(
        data=docs,
        request_id=request.state.request_id,
    )


# ---------------------------------------------------------------------------
# Consignment Codes (admin-managed master)
# ---------------------------------------------------------------------------


@router.post("/consignment-codes", status_code=status.HTTP_201_CREATED, summary="Create a consignment code")
async def create_consignment_code(
    payload: ConsignmentCodeCreate,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.create')),
    audit_service: AuditService = Depends(get_audit_service),
) -> dict:
    """Document: "Master to create and choose from dropdown menu"."""
    code = await service.create_consignment_code(
        code=payload.code, label=payload.label, buyer_id=payload.buyer_id, branch_id=payload.branch_id
    )
    data = ConsignmentCodeRead.model_validate(code).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.CREATE,
        actor=current_user,
        entity_id=code.id,
        description=f"Created consignment code {code.code!r}.",
        new_values=payload.model_dump(mode="json"),
    )
    return build_success_response(data=data, request_id=request.state.request_id, message="Consignment code created.")


@router.get("/consignment-codes", summary="List consignment codes")
async def list_consignment_codes(
    request: Request,
    buyer_id: uuid.UUID | None = None,
    service: InquiryService = Depends(get_inquiry_service),
    _current_user: CurrentUser = Depends(require_permission('inquiry.view')),
) -> dict:
    """
    List consignment codes, optionally scoped to one buyer (for the create-inquiry dropdown).
    """
    codes = await service.list_consignment_codes(buyer_id=buyer_id)
    data = [ConsignmentCodeRead.model_validate(c).model_dump(mode="json") for c in codes]
    return build_success_response(data=data, request_id=request.state.request_id)


@router.post("/consignment-codes/{consignment_code_id}/deactivate", summary="Deactivate a consignment code")
async def deactivate_consignment_code(
    consignment_code_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.update')),
    audit_service: AuditService = Depends(get_audit_service),
) -> dict:
    code = await service.deactivate_consignment_code(consignment_code_id)
    data = ConsignmentCodeRead.model_validate(code).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.UPDATE,
        actor=current_user,
        entity_id=code.id,
        description=f"Deactivated consignment code {code.code!r}.",
    )
    return build_success_response(data=data, request_id=request.state.request_id)


# ---------------------------------------------------------------------------
# Layer 1: company-wise summary
# ---------------------------------------------------------------------------


@router.get("/companies", summary="Layer 1: company-wise inquiry summary")
async def list_companies_summary(
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    _current_user: CurrentUser = Depends(require_permission('inquiry.view')),
) -> dict:
    """Document: "1st layer summary is company wise (for example, F&B, One Stop, Inhyma etc)"."""
    summaries = await service.list_companies_summary()
    data = [CompanySummaryRead(**s).model_dump(mode="json") for s in summaries]
    return build_success_response(data=data, request_id=request.state.request_id)


@router.get("/companies/{buyer_id}", summary="Layer 1 inside a company: every consignment for that buyer")
async def list_consignments_for_buyer(
    buyer_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    _current_user: CurrentUser = Depends(require_permission('inquiry.view')),
) -> dict:
    """Document: "once we click company, then it opens ... with all columns" (FB1, FB2, ...)."""
    inquiries = await service.list_consignments_for_buyer(buyer_id)
    data = [InquiryListItemRead.model_validate(i).model_dump(mode="json") for i in inquiries]
    return build_success_response(data=data, request_id=request.state.request_id)


@router.delete("/{inquiry_id}", summary="Delete a consignment")
async def delete_consignment(
    inquiry_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.delete')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Document (Layer-1 list): Action "Delete"."""
    await service.delete_consignment(inquiry_id)
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.DELETE,
        actor=current_user,
        entity_id=inquiry_id,
        description="Deleted consignment.",
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="inquiry.deleted",
        entity_id=inquiry_id,
        user_id=current_user.id,
        changes={},
    )
    return build_success_response(data={"deleted": True}, request_id=request.state.request_id)


# ---------------------------------------------------------------------------
# Layer 2: items within a consignment
# ---------------------------------------------------------------------------


@router.post("/items", status_code=status.HTTP_201_CREATED, summary="Add an inquiry item (Quick Access / Add New)")
async def create_item(
    payload: InquiryItemCreate,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.create')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """
    Add one product line to a consignment, creating the consignment header on first use.

    UOM is copied from the Product master automatically; if the product
    requires a license/certificate, the item is flagged so the list can
    highlight it in red (document's rules -- see the service docstring).
    """
    if payload.status == InquiryItemStatus.APPROVED and "inquiry.approve" not in current_user.permissions:
        from app.core.exceptions import ForbiddenException
        raise ForbiddenException("This action requires the 'inquiry.approve' permission to create pre-approved items.")

    item = await service.add_item(
        buyer_id=payload.buyer_id,
        consignment_code_id=payload.consignment_code_id,
        product_id=payload.product_id,
        quantity=payload.quantity,
        brand_preference=payload.brand_preference,
        product_specs_remarks=payload.product_specs_remarks,
        status=payload.status,
        user_id=current_user.id,
        branch_id=getattr(payload, "branch_id", None),
    )
    data = InquiryItemRead.model_validate(item).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.CREATE,
        actor=current_user,
        entity_id=item.id,
        description="Added inquiry item.",
        new_values=payload.model_dump(mode="json"),
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="inquiry.created",
        entity_id=item.id,
        user_id=current_user.id,
        changes=payload.model_dump(mode="json"),
    )
    try:
        from app.notifications.service import NotificationService
        prod_obj = await service.product_repository.get_by_id(item.product_id) if item.product_id else None
        p_name = (prod_obj.product_name_tally or prod_obj.product_name) if prod_obj else "Product"
        await NotificationService.dispatch_event(
            db,
            event_key="inquiry_created",
            title=f"📩 New Inquiry Item: {p_name} ({item.quantity})",
            message=f"{current_user.display_name or current_user.full_name or current_user.username} created an inquiry for {item.quantity} pcs of {p_name}.",
            link=f"/inquiries",
            sender_id=current_user.id,
        )
    except Exception as e:
        logger.warning(f"Failed to dispatch inquiry_created notification: {e}")
    return build_success_response(data=data, request_id=request.state.request_id, message="Inquiry item added.")


@router.post("/items/bulk", status_code=status.HTTP_201_CREATED, summary="Add multiple inquiry items in a single request")
async def create_items_bulk(
    payload: BulkInquiryItemCreate,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.create')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    if any(i.status == InquiryItemStatus.APPROVED for i in payload.items) and "inquiry.approve" not in current_user.permissions:
        from app.core.exceptions import ForbiddenException
        raise ForbiddenException("This action requires the 'inquiry.approve' permission to create pre-approved items.")

    items_raw = [item.model_dump(mode="json") for item in payload.items]
    items = await service.add_items_bulk(
        buyer_id=payload.buyer_id,
        consignment_code_id=payload.consignment_code_id,
        items_payload=items_raw,
        user_id=current_user.id,
        branch_id=getattr(payload, "branch_id", None),
    )
    data = [InquiryItemRead.model_validate(i).model_dump(mode="json") for i in items]
    target_entity_id = items[0].inquiry_id if items else payload.consignment_code_id
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.CREATE,
        actor=current_user,
        entity_id=target_entity_id,
        description=f"Added {len(items)} inquiry items in bulk.",
        new_values={"count": len(items)},
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="inquiry.created",
        entity_id=target_entity_id,
        user_id=current_user.id,
        changes={"count": len(items)},
    )
    if items:
        try:
            from app.notifications.service import NotificationService
            actor_name = current_user.display_name or current_user.full_name or current_user.username
            await NotificationService.dispatch_event(
                db,
                event_key="inquiry_created",
                title=f"📩 New Inquiry Items: {len(items)} item(s) added",
                message=f"{actor_name} added {len(items)} inquiry item(s) in bulk.",
                link="/inquiries",
                sender_id=current_user.id,
            )
        except Exception as e:
            logger.warning(f"Failed to dispatch bulk inquiry_created notification: {e}")
    return build_success_response(data=data, request_id=request.state.request_id, message=f"Added {len(items)} inquiry items.")


@router.get("/sample-template", summary="Download inquiry product items CSV template")
async def download_sample_template(
    _current_user: CurrentUser = Depends(require_permission('inquiry.view')),
) -> Response:
    """Download standard CSV template for importing inquiry product items."""
    content = (
        "Product Name,Product Code,Quantity,UOM,Brand Preference,Product Specs / Remarks,Status\r\n"
        "FR900 Continuous Band Sealer,PC10956df,10,Sets,Yinglima,220V 50Hz with Teflon belts,Proposed\r\n"
        "Ink Cup Set 90mm,,25,PCS,Brother,Ceramic ring standard cup,Proposed\r\n"
    )
    return Response(
        content=content.encode("utf-8"),
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="Sample_Inquiry_Items_Template.csv"'},
    )


@router.get("/{inquiry_id}/items", summary="Layer 2: list items in a consignment")
async def list_items(
    inquiry_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    _current_user: CurrentUser = Depends(require_permission('inquiry.view')),
) -> dict:
    """Document: "go inside and see all items of that consignment with details"."""
    items = await service.list_items(inquiry_id)
    data = [InquiryItemRead.model_validate(i).model_dump(mode="json") for i in items]
    return build_success_response(data=data, request_id=request.state.request_id)


@router.get("/{inquiry_id}", summary="Get a consignment with all its items")
async def get_inquiry(
    inquiry_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    _current_user: CurrentUser = Depends(require_permission('inquiry.view')),
) -> dict:
    inquiry_data = await service.get_inquiry_with_details(inquiry_id)
    data = InquiryRead.model_validate(inquiry_data).model_dump(mode="json")
    return build_success_response(data=data, request_id=request.state.request_id)


@router.get("/{inquiry_id}/export", summary="Export inquiry consignment line items to Excel/CSV")
async def export_consignment(
    inquiry_id: uuid.UUID,
    request: Request,
    format: str = "xlsx",
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.export')),
    audit_service: AuditService = Depends(get_audit_service),
) -> Response:
    """Export all line items for an inquiry consignment as an Excel (.xlsx) or CSV file."""
    file_format = format.lower()
    if file_format not in ("csv", "xlsx"):
        file_format = "xlsx"

    inquiry_data = await service.get_inquiry_with_details(inquiry_id)
    consignment_code = inquiry_data.get("consignment_code") or "Inquiry"
    safe_code = "".join(c for c in consignment_code if c.isalnum() or c in ("-", "_")).strip() or "Inquiry"

    content = await service.export_consignment(inquiry_id, file_format)

    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.EXPORT,
        actor=current_user,
        entity_id=inquiry_id,
        description=f"Exported consignment {consignment_code!r} line items as {file_format}.",
    )

    media_type = (
        "text/csv"
        if file_format == "csv"
        else "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    today_str = datetime.now().strftime("%d-%m-%Y")
    filename = f"Inquiry_{safe_code}_{today_str}.{file_format}"
    return Response(
        content=content,
        media_type=media_type,
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )


@router.post("/{inquiry_id}/items/import", summary="Import inquiry line items from CSV/Excel")
async def import_inquiry_items(
    inquiry_id: uuid.UUID,
    request: Request,
    file: UploadFile = File(...),
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.import')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """
    Import multiple product items into an inquiry consignment from an uploaded CSV or XLSX file.

    Validates every row against the Product Master by Product Code or Product Name.
    Assigns UOM automatically and flags any products requiring licenses.
    """
    raw_bytes = await file.read()
    if len(raw_bytes) > 20 * 1024 * 1024:
        raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="Import file exceeds 20 MB limit.")
    summary = await service.import_items(
        inquiry_id=inquiry_id,
        filename=file.filename or "import.csv",
        raw_bytes=raw_bytes,
        user_id=current_user.id,
        allow_approve=("inquiry.approve" in current_user.permissions),
    )
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.IMPORT,
        actor=current_user,
        entity_id=inquiry_id,
        description=f"Imported inquiry items: {summary.created} created, {summary.failed} failed.",
        new_values=summary.as_dict(),
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="inquiry.updated",
        entity_id=inquiry_id,
        user_id=current_user.id,
        changes={"imported_created": summary.created, "imported_failed": summary.failed},
    )
    if summary.created > 0:
        try:
            from app.notifications.service import NotificationService
            actor_name = current_user.display_name or current_user.full_name or current_user.username
            await NotificationService.dispatch_event(
                db,
                event_key="inquiry_created",
                title=f"📩 Inquiry Items Imported: {summary.created} item(s)",
                message=f"{actor_name} imported {summary.created} inquiry item(s) from '{file.filename or 'file'}'.",
                link="/inquiries",
                sender_id=current_user.id,
            )
        except Exception as e:
            logger.warning(f"Failed to dispatch import inquiry_created notification: {e}")
    return build_success_response(
        data=summary.as_dict(),
        request_id=request.state.request_id,
        message=f"Imported {summary.created} item(s)." if summary.created else "Import completed.",
    )


@router.patch("/{inquiry_id}/items/{item_id}", summary="Update an inquiry item (quantity, brand pref, specs)")
async def update_item(
    inquiry_id: uuid.UUID,
    item_id: uuid.UUID,
    payload: InquiryItemUpdate,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.update')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Document (Process Flow): "editable in quantity ... (but weight, CBM etc will not be editable)"."""
    item = await service.update_item(inquiry_id, item_id, **payload.model_dump(exclude_unset=True))
    data = InquiryItemRead.model_validate(item).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.UPDATE,
        actor=current_user,
        entity_id=item.id,
        description="Updated inquiry item.",
        new_values=payload.model_dump(exclude_none=True, mode="json"),
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="inquiry.updated",
        entity_id=item.id,
        user_id=current_user.id,
        changes=payload.model_dump(exclude_none=True, mode="json"),
    )
    return build_success_response(data=data, request_id=request.state.request_id)


@router.post("/{inquiry_id}/items/{item_id}/shift", summary="Shift an item to another consignment code")
async def shift_item(
    inquiry_id: uuid.UUID,
    item_id: uuid.UUID,
    payload: InquiryItemShift,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.update')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Document (Process Flow): "shifting between FB1 & FB2"."""
    item = await service.shift_item(
        inquiry_id, item_id, to_consignment_code_id=payload.to_consignment_code_id, user_id=current_user.id
    )
    data = InquiryItemRead.model_validate(item).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.UPDATE,
        actor=current_user,
        entity_id=item.id,
        description=f"Shifted inquiry item to consignment code {payload.to_consignment_code_id}.",
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="inquiry.updated",
        entity_id=item.id,
        user_id=current_user.id,
        changes={"consignment_code_id": str(payload.to_consignment_code_id)},
    )
    return build_success_response(data=data, request_id=request.state.request_id)


@router.post("/{inquiry_id}/items/{item_id}/approve", summary="Approve an inquiry item")
async def approve_item(
    inquiry_id: uuid.UUID,
    item_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.approve')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Document: Status moves Proposed -> Approved; Approved Date/By auto-generated from the acting user."""
    item = await service.approve_item(inquiry_id, item_id, user_id=current_user.id)
    data = InquiryItemRead.model_validate(item).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.STATUS_CHANGED,
        actor=current_user,
        entity_id=item.id,
        description="Approved inquiry item.",
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="inquiry.updated",
        entity_id=item.id,
        user_id=current_user.id,
        changes={"status": "Approved"},
    )
    return build_success_response(data=data, request_id=request.state.request_id)


@router.post("/{inquiry_id}/items/{item_id}/revert", summary="Revert an approved item back to Proposed")
async def revert_item(
    inquiry_id: uuid.UUID,
    item_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.approve')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    item = await service.revert_item_to_proposed(inquiry_id, item_id)
    data = InquiryItemRead.model_validate(item).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.STATUS_CHANGED,
        actor=current_user,
        entity_id=item.id,
        description="Reverted inquiry item to Proposed.",
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="inquiry.updated",
        entity_id=item.id,
        user_id=current_user.id,
        changes={"status": "Proposed"},
    )
    return build_success_response(data=data, request_id=request.state.request_id)


@router.patch("/{inquiry_id}/items/{item_id}/procurement-remarks", summary="Add/edit procurement team remarks")
async def set_procurement_remarks(
    inquiry_id: uuid.UUID,
    item_id: uuid.UUID,
    payload: InquiryItemProcurementRemarksUpdate,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.update')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Document: "Remarks (by Yinglima China Procurement Team) ... added or edited from 'Action' Panel"."""
    item = await service.set_procurement_remarks(inquiry_id, item_id, remarks=payload.remarks)
    data = InquiryItemRead.model_validate(item).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.UPDATE,
        actor=current_user,
        entity_id=item.id,
        description="Updated procurement remarks on inquiry item.",
        new_values=payload.model_dump(mode="json"),
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="inquiry.updated",
        entity_id=item.id,
        user_id=current_user.id,
        changes=payload.model_dump(mode="json"),
    )
    return build_success_response(data=data, request_id=request.state.request_id)


@router.delete("/{inquiry_id}/items/{item_id}", summary="Delete an inquiry item")
async def delete_item(
    inquiry_id: uuid.UUID,
    item_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.delete')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    await service.delete_item(inquiry_id, item_id)
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.DELETE,
        actor=current_user,
        entity_id=item_id,
        description="Deleted inquiry item.",
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="inquiry.deleted",
        entity_id=item_id,
        user_id=current_user.id,
        changes={},
    )
    return build_success_response(data={"deleted": True}, request_id=request.state.request_id)


# ---------------------------------------------------------------------------
# Bulk actions
# ---------------------------------------------------------------------------


@router.post("/items/bulk-tally-post", summary="Mark multiple items as Tally Entry Posted")
async def bulk_mark_tally_posted(
    payload: BulkTallyPostRequest,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.update')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Document: "some easy way to select and change multiple items to 'Posted'"."""
    items = await service.bulk_mark_tally_posted(payload.item_ids, user_id=current_user.id)
    data = [InquiryItemRead.model_validate(i).model_dump(mode="json") for i in items]
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.UPDATE,
        actor=current_user,
        entity_id="bulk",
        description=f"Marked {len(items)} inquiry item(s) as Tally Entry Posted.",
        new_values={"item_ids": [str(i) for i in payload.item_ids]},
    )
    # Commit once, then broadcast one event per updated item so each
    # subscriber's liveEntityStore can patch exactly the right row rather
    # than collapsing a bulk action into a single ambiguous event.
    await db.commit()
    from app.events.models import Event
    from app.events.channels import module_channel

    for item in items:
        event = Event(
            event_type="inquiry.updated",
            entity="inquiry",
            entity_id=str(item.id),
            version=None,
            user_id=str(current_user.id),
            changes={"tally_entry_posted": True},
        )
        await dispatcher.publish(module_channel("inquiries"), event, exclude_user_id=current_user.id)
    return build_success_response(data=data, request_id=request.state.request_id, message=f"{len(items)} item(s) marked Posted.")


# ---------------------------------------------------------------------------
# Quotations & RFQs
# ---------------------------------------------------------------------------


@router.get("/products/{product_id}/last-purchase", summary="Get last purchase or quote for a product")
async def get_product_last_purchase(
    product_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.view')),
) -> dict:
    """Return latest approved purchase or quote details for a product."""
    data = await service.get_last_purchase_for_product(product_id)
    return build_success_response(data=data, request_id=request.state.request_id)


@router.get("/items/{item_id}/quotations", summary="List quotations for an inquiry item")
async def list_item_quotations(
    item_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.view')),
) -> dict:
    """Return all supplier quotations received for a specific inquiry line item."""
    quotes = await service.list_quotations_for_item(item_id)
    return build_success_response(data=quotes, request_id=request.state.request_id)


@router.post("/items/{item_id}/quotations", status_code=status.HTTP_201_CREATED, summary="Add a quotation for an inquiry item")
async def create_item_quotation(
    item_id: uuid.UUID,
    payload: QuotationCreate,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.create')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Record a supplier's quotation response for an inquiry item."""
    quote = await service.create_quotation(item_id, payload, user_id=current_user.id)
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.CREATE,
        actor=current_user,
        entity_id=quote.id,
        description=f"Created quotation {quote.quote_number} for inquiry item {item_id}.",
        new_values={"quote_number": quote.quote_number, "supplier_id": str(quote.supplier_id), "total_cost": quote.total_cost},
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="quotation.created",
        entity_id=item_id,
        user_id=current_user.id,
        changes={"quote_number": quote.quote_number},
    )
    return build_success_response(
        data=QuotationRead.model_validate(quote).model_dump(mode="json"),
        request_id=request.state.request_id,
        message=f"Quotation {quote.quote_number} added successfully.",
    )


@router.patch("/quotations/{quotation_id}/status", summary="Update quotation status (approve/reject)")
async def update_quotation_status(
    quotation_id: uuid.UUID,
    payload: QuotationStatusUpdate,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.approve')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Approve or reject a quotation."""
    quote = await service.update_quotation_status(quotation_id, payload.status, user_id=current_user.id)
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.UPDATE,
        actor=current_user,
        entity_id=quote.id,
        description=f"Updated quotation {quote.quote_number} status to {quote.status}.",
        new_values={"status": quote.status.value if hasattr(quote.status, "value") else str(quote.status)},
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="quotation.updated",
        entity_id=quote.inquiry_item_id,
        user_id=current_user.id,
        changes={"quotation_status": str(quote.status)},
    )
    return build_success_response(
        data=QuotationRead.model_validate(quote).model_dump(mode="json"),
        request_id=request.state.request_id,
        message=f"Quotation status updated to {quote.status}.",
    )


@router.patch("/quotations/{quotation_id}", summary="Update quotation commercial details")
async def update_quotation_details(
    quotation_id: uuid.UUID,
    payload: QuotationUpdate,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.update')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Update quotation commercial details (price, quantity, delivery date, currency, terms, remarks)."""
    quote = await service.update_quotation(quotation_id, payload, user_id=current_user.id)
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.UPDATE,
        actor=current_user,
        entity_id=quote.id,
        description=f"Updated quotation {quote.quote_number} commercial details.",
        new_values=payload.model_dump(exclude_unset=True),
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="quotation.updated",
        entity_id=quote.inquiry_item_id,
        user_id=current_user.id,
        changes={"quote_number": quote.quote_number, "quotation_id": str(quote.id)},
    )
    return build_success_response(
        data=QuotationRead.model_validate(quote).model_dump(mode="json"),
        request_id=request.state.request_id,
        message=f"Quotation {quote.quote_number} updated successfully.",
    )


@router.delete("/quotations/{quotation_id}", summary="Delete a quotation")
async def delete_quotation(
    quotation_id: uuid.UUID,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.delete')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Soft delete a quotation and resync line item status."""
    quote = await service.delete_quotation(quotation_id, user_id=current_user.id)
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.DELETE,
        actor=current_user,
        entity_id=quotation_id,
        description=f"Deleted quotation {quote.quote_number}.",
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="quotation.deleted",
        entity_id=quote.inquiry_item_id,
        user_id=current_user.id,
        changes={"quote_number": quote.quote_number, "quotation_id": str(quotation_id)},
    )
    return build_success_response(
        data={"id": str(quotation_id), "quote_number": quote.quote_number},
        request_id=request.state.request_id,
        message=f"Quotation {quote.quote_number} deleted successfully.",
    )


@router.post("/items/{item_id}/rfqs", status_code=status.HTTP_201_CREATED, summary="Create an RFQ for an inquiry item")
async def create_item_rfq(
    item_id: uuid.UUID,
    payload: RFQCreate,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.create')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Create and dispatch a Request For Quotation to suppliers."""
    rfq = await service.create_rfq(item_id, payload, user_id=current_user.id)
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.CREATE,
        actor=current_user,
        entity_id=rfq.id,
        description=f"Created RFQ for inquiry item {item_id}.",
        new_values={"supplier_type": rfq.supplier_type, "supplier_ids": rfq.supplier_ids},
    )
    await _publish_inquiry_event(
        db=db,
        dispatcher=dispatcher,
        event_type="rfq.created",
        entity_id=item_id,
        user_id=current_user.id,
        changes={"rfq_id": str(rfq.id)},
    )

    # Fetch product information (needed both for "all suppliers" category
    # matching below, and for the automated email dispatch that follows).
    item = await service.item_repository.get_by_id(item_id) if service.item_repository else None
    prod = (await db.execute(select(Product).where(Product.id == item.product_id))).scalars().first() if item else None
    product_name = (prod.product_name or prod.product_name_tally) if prod else "Product"
    product_code = prod.product_code if prod else None
    quantity = item.quantity if item else 1

    # Generate public supplier quotation links.
    #
    # supplier_type == "all": resolve every ACTIVE supplier linked to this
    # product's Category and/or Sub-Category (via SupplierCategoryLink /
    # SupplierSubCategoryLink), falling back to every active supplier if
    # the product has no category/sub-category set. This matches the
    # "All Suppliers (Category & Sub-Category)" option in the Request
    # Quotation dialog on the frontend.
    #
    # Otherwise (or if the frontend already resolved and sent explicit
    # supplier_ids): use exactly the suppliers given.
    supplier_uuids = [uuid.UUID(sid) for sid in (rfq.supplier_ids or []) if sid]
    supplier_links = []

    if not supplier_uuids and rfq.supplier_type == "all":
        conditions = []
        if prod and prod.sub_category_id:
            conditions.append(Supplier.sub_category_links.any(SupplierSubCategoryLink.sub_category_id == prod.sub_category_id))
        if prod and prod.category_id:
            conditions.append(Supplier.category_links.any(SupplierCategoryLink.category_id == prod.category_id))
        if conditions:
            suppliers_res = (
                await db.execute(select(Supplier).where(Supplier.is_active == True, Supplier.deleted_at.is_(None), or_(*conditions)))
            ).scalars().all()
        else:
            suppliers_res = (
                await db.execute(select(Supplier).where(Supplier.is_active == True, Supplier.deleted_at.is_(None)))
            ).scalars().all()
        # Persist resolved supplier IDs on the RFQ so public /quote/{token} verification succeeds
        if suppliers_res:
            rfq.supplier_ids = [str(s.id) for s in suppliers_res]
            await db.flush()
    elif supplier_uuids:
        suppliers_res = (
            await db.execute(select(Supplier).where(Supplier.id.in_(supplier_uuids), Supplier.deleted_at.is_(None)))
        ).scalars().all()
    else:
        suppliers_res = []

    for sup in suppliers_res:
        token = generate_rfq_token(rfq.id, item_id, sup.id)
        phone = (sup.contact_whatsapp_number or sup.contact_calling_number or "").strip()
        clean_phone = "".join(ch for ch in phone if ch.isdigit() or ch == "+")
        all_emails = [e.email for e in sup.emails if getattr(e, "email", None)]
        email_str = ", ".join(all_emails)
        supplier_links.append({
            "supplier_id": str(sup.id),
            "company_name": sup.company_name,
            "contact_name": sup.contact_full_name or "Valued Partner",
            "phone": phone,
            "clean_phone": clean_phone,
            "email": email_str,
            "emails": all_emails,
            "token": token,
            "quote_path": f"/quote/{token}",
        })

    # Automatically dispatch emails in the background for suppliers with email addresses
    # Always use server-configured FRONTEND_URL (never untrusted request Origin header - AUD-048)
    base_host = (getattr(settings, "FRONTEND_URL", "") or "").strip().rstrip("/")
    if not base_host:
        base_host = (settings.cors_allowed_origins_list[0] if settings.cors_allowed_origins_list else "").rstrip("/")
    for link in supplier_links:
        if link.get("emails"):
            full_quote_url = f"{base_host}{link['quote_path']}"
            import asyncio
            asyncio.create_task(
                send_rfq_email(
                    to_emails=link["emails"],
                    contact_name=link["contact_name"],
                    company_name=link["company_name"],
                    product_name=product_name,
                    product_code=product_code,
                    quantity=quantity,
                    quote_url=full_quote_url,
                    expected_receiving_date=str(rfq.expected_receiving_date) if rfq.expected_receiving_date else None,
                    notes=rfq.notes,
                )
            )

    rfq_data = RFQRead.model_validate(rfq).model_dump(mode="json")
    rfq_data["supplier_links"] = supplier_links

    return build_success_response(
        data=rfq_data,
        request_id=request.state.request_id,
        message="Request For Quotation dispatched and automated emails sent successfully.",
    )


class RFQManualEmailSendPayload(BaseModel):
    to_emails: list[str]
    contact_name: str
    company_name: str
    product_name: str
    product_code: str | None = None
    quantity: float | int = 1
    quote_url: str
    expected_receiving_date: str | None = None
    notes: str | None = None


@router.post("/rfqs/send-email", status_code=status.HTTP_200_OK, summary="Manually trigger automated RFQ email to supplier")
async def send_rfq_email_manual(
    payload: RFQManualEmailSendPayload,
    request: Request,
    db: AsyncSession = Depends(get_db_session),
    current_user: CurrentUser = Depends(require_permission('inquiry.send_message')),
) -> dict:
    """Send an automated RFQ email with a verified quotation link to registered supplier email(s) via SMTP."""
    from urllib.parse import urlparse
    from app.core.exceptions import BadRequestException
    from app.suppliers.models import Supplier, SupplierContact, SupplierEmail

    # 1. Validate quote_url origin against configured FRONTEND_URL / allowed origins (blocks phishing link injection - AUD-048)
    raw_url = (payload.quote_url or "").strip()
    parsed_url = urlparse(raw_url)
    allowed_origins = {
        o.strip().rstrip("/").lower()
        for o in ([getattr(settings, "FRONTEND_URL", "") or ""] + list(settings.cors_allowed_origins_list))
        if o and o.strip() and o.strip() != "*"
    }
    if parsed_url.scheme:
        if parsed_url.scheme not in ("http", "https") or not parsed_url.netloc:
            raise BadRequestException("Invalid quote_url format.")
        origin_str = f"{parsed_url.scheme}://{parsed_url.netloc}".lower()
        if allowed_origins and origin_str not in allowed_origins:
            raise BadRequestException("quote_url origin is not an authorized ERP frontend origin.")
        if not parsed_url.path.startswith("/quote/"):
            raise BadRequestException("quote_url must point to a valid /quote/ path.")
    elif not raw_url.startswith("/quote/"):
        raise BadRequestException("quote_url must point to a valid /quote/ path.")

    # 2. Validate every recipient belongs to a registered non-deleted supplier (blocks arbitrary SMTP relay - AUD-048)
    clean_recipients = [e.strip().lower() for e in (payload.to_emails or []) if e and e.strip()]
    if not clean_recipients:
        raise BadRequestException("At least one valid supplier email recipient is required.")
    known_sup_emails_rows = (
        await db.execute(
            select(SupplierEmail.email)
            .join(Supplier, Supplier.id == SupplierEmail.supplier_id)
            .where(Supplier.deleted_at.is_(None))
        )
    ).scalars().all()
    known_contact_emails_rows = (
        await db.execute(
            select(SupplierContact.email)
            .join(Supplier, Supplier.id == SupplierContact.supplier_id)
            .where(
                Supplier.deleted_at.is_(None),
                SupplierContact.deleted_at.is_(None),
                SupplierContact.email.is_not(None),
            )
        )
    ).scalars().all()
    registered_emails = {
        e.strip().lower()
        for e in (*known_sup_emails_rows, *known_contact_emails_rows)
        if e and e.strip()
    }
    unauthorized_recipients = [e for e in clean_recipients if e not in registered_emails]
    if unauthorized_recipients:
        raise BadRequestException(
            "All RFQ email recipients must belong to registered active suppliers."
        )

    success = await send_rfq_email(
        to_emails=clean_recipients,
        contact_name=payload.contact_name,
        company_name=payload.company_name,
        product_name=payload.product_name,
        product_code=payload.product_code,
        quantity=payload.quantity,
        quote_url=raw_url,
        expected_receiving_date=payload.expected_receiving_date,
        notes=payload.notes,
    )
    if not success:
        return build_success_response(
            data={"sent": False},
            request_id=request.state.request_id,
            message="Failed to dispatch email. Please verify supplier email addresses.",
        )

    return build_success_response(
        data={"sent": True, "recipients": payload.to_emails},
        request_id=request.state.request_id,
        message=f"RFQ email successfully sent to {', '.join(payload.to_emails)}.",
    )


@router.post("/{inquiry_id}/bulk-rfqs", status_code=status.HTTP_201_CREATED, summary="Create and dispatch bulk RFQs for all or selected items in an inquiry consignment")
async def create_bulk_rfqs(
    inquiry_id: uuid.UUID,
    payload: BulkRFQCreate,
    request: Request,
    service: InquiryService = Depends(get_inquiry_service),
    current_user: CurrentUser = Depends(require_permission('inquiry.create')),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Dispatches a consolidated RFQ email for multiple inquiry items directly to matching suppliers."""
    import asyncio
    from sqlalchemy.orm import selectinload
    from app.inquiries.models import Inquiry, InquiryItem, RFQ, ConsignmentCode
    from app.suppliers.models import SupplierEmail
    
    # 1. Fetch Inquiry and Items
    inquiry = await db.get(Inquiry, inquiry_id)
    if not inquiry or inquiry.deleted_at is not None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Inquiry consignment not found")

    code_res = await db.get(ConsignmentCode, inquiry.consignment_code_id) if inquiry.consignment_code_id else None
    consignment_code_str = code_res.code if code_res else "Inquiry"

    items_query = (
        select(InquiryItem, Product)
        .join(Product, InquiryItem.product_id == Product.id)
        .where(
            InquiryItem.inquiry_id == inquiry_id,
            InquiryItem.deleted_at.is_(None),
        )
    )
    if payload.inquiry_item_ids:
        items_query = items_query.where(InquiryItem.id.in_(payload.inquiry_item_ids))
    
    items_res = await db.execute(items_query)
    inquiry_items = items_res.all()
    if not inquiry_items:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No inquiry items found to request quotation for")

    # 2. Record RFQ rows for each item
    rfq_records = []
    product_summary_list = []
    category_ids = set()
    sub_category_ids = set()

    for itm, prod in inquiry_items:
        exp_d = None
        if payload.expected_receiving_date:
            try:
                exp_d = datetime.strptime(payload.expected_receiving_date, "%Y-%m-%d").date()
            except Exception:
                pass

        rfq = RFQ(
            id=uuid.uuid4(),
            inquiry_item_id=itm.id,
            expected_receiving_date=exp_d,
            supplier_type=payload.supplier_type,
            supplier_ids=[str(s) for s in payload.supplier_ids],
            notes=payload.notes,
            status="sent",
            created_by=current_user.id,
        )
        db.add(rfq)
        rfq_records.append(rfq)

        p_name = prod.product_name or prod.product_name_tally or "Product"
        product_summary_list.append({
            "item_id": str(itm.id),
            "product_name": p_name,
            "product_code": prod.product_code,
            "quantity": itm.quantity,
            "expected_receiving_date": payload.expected_receiving_date,
            "notes": itm.product_specs_remarks or payload.notes,
        })
        if prod.category_id:
            category_ids.add(prod.category_id)
        if prod.sub_category_id:
            sub_category_ids.add(prod.sub_category_id)

    await db.commit()

    # 3. Resolve Suppliers with Eager-Loaded Emails
    supplier_uuids = [sid for sid in payload.supplier_ids if sid]
    if not supplier_uuids and payload.supplier_type == "all":
        conditions = []
        if sub_category_ids:
            conditions.append(Supplier.sub_category_links.any(SupplierSubCategoryLink.sub_category_id.in_(sub_category_ids)))
        if category_ids:
            conditions.append(Supplier.category_links.any(SupplierCategoryLink.category_id.in_(category_ids)))
        
        base_query = select(Supplier).options(selectinload(Supplier.emails)).where(
            Supplier.is_active == True,
            Supplier.deleted_at.is_(None),
        )
        if conditions:
            suppliers_res = (await db.execute(base_query.where(or_(*conditions)))).scalars().all()
        else:
            suppliers_res = (await db.execute(base_query)).scalars().all()
        if suppliers_res:
            resolved_ids = [str(s.id) for s in suppliers_res]
            for rfq_rec in rfq_records:
                rfq_rec.supplier_ids = resolved_ids
            await db.commit()
    elif supplier_uuids:
        suppliers_res = (
            await db.execute(
                select(Supplier).options(selectinload(Supplier.emails)).where(
                    Supplier.id.in_(supplier_uuids),
                    Supplier.deleted_at.is_(None),
                )
            )
        ).scalars().all()
    else:
        suppliers_res = []

    # 4. Dispatch Multi-Channel RFQs (Email and WeChat)
    dispatched_suppliers = []
    channels = payload.channels or ["email", "wechat"]
    wecom = get_wecom_service()

    # --- EMAIL DISPATCH ---
    if "email" in channels:
        single_item_id = (
            payload.inquiry_item_ids[0]
            if (payload.inquiry_item_ids and len(payload.inquiry_item_ids) == 1)
            else (inquiry_items[0][0].id if len(inquiry_items) == 1 else None)
        )
        clean_custom_emails = [e.strip() for e in (payload.custom_recipient_emails or []) if e and "@" in e]
        clean_custom_emails_lower = {e.lower(): e for e in clean_custom_emails}
        handled_emails: set[str] = set()

        # If specific suppliers were selected, dispatch INDIVIDUAL private emails to each supplier
        if suppliers_res:
            for sup in suppliers_res:
                sup_db_emails = [e.email.strip() for e in sup.emails if getattr(e, "email", None) and "@" in e.email]
                # If custom emails were provided from draft modal, match against this supplier's emails
                matched_emails = [e for e in sup_db_emails if e.lower() in clean_custom_emails_lower]
                target_emails = matched_emails if matched_emails else sup_db_emails

                # If only 1 supplier was selected and custom emails were typed/edited, use clean_custom_emails
                if len(suppliers_res) == 1 and clean_custom_emails:
                    target_emails = clean_custom_emails

                if target_emails:
                    for em in target_emails:
                        handled_emails.add(em.lower())
                    asyncio.create_task(
                        send_bulk_rfq_email(
                            to_emails=target_emails,
                            contact_name=sup.contact_full_name or "Valued Partner",
                            company_name=sup.company_name,
                            consignment_code=consignment_code_str,
                            items=product_summary_list,
                            general_notes=payload.notes,
                            custom_subject=payload.custom_subject,
                            custom_body=payload.custom_body,
                        )
                    )
                    email_log = InquiryMessage(
                        id=uuid.uuid4(),
                        inquiry_id=inquiry_id,
                        inquiry_item_id=single_item_id,
                        supplier_id=sup.id,
                        channel="email",
                        direction="outbound",
                        sender_name="Yinglima Procurement",
                        recipient_contact=", ".join(target_emails),
                        message_text=payload.custom_body or f"Consolidated RFQ email sent to {sup.company_name} ({len(product_summary_list)} items).",
                    )
                    db.add(email_log)
                    dispatched_suppliers.append({
                        "supplier_id": str(sup.id),
                        "company_name": sup.company_name,
                        "emails": target_emails,
                        "channel": "email",
                    })

        # If custom emails remain that did not belong to any resolved supplier (e.g. ad-hoc emails or suppliers_res empty)
        remaining_custom = [orig for low, orig in clean_custom_emails_lower.items() if low not in handled_emails]
        if remaining_custom:
            for rem_email in remaining_custom:
                asyncio.create_task(
                    send_bulk_rfq_email(
                        to_emails=[rem_email],
                        contact_name="Valued Partner",
                        company_name="Supplier Partner",
                        consignment_code=consignment_code_str,
                        items=product_summary_list,
                        general_notes=payload.notes,
                        custom_subject=payload.custom_subject,
                        custom_body=payload.custom_body,
                    )
                )
                email_log = InquiryMessage(
                    id=uuid.uuid4(),
                    inquiry_id=inquiry_id,
                    inquiry_item_id=single_item_id,
                    channel="email",
                    direction="outbound",
                    sender_name="Yinglima Procurement",
                    recipient_contact=rem_email,
                    message_text=payload.custom_body or f"Dispatched RFQ for {len(product_summary_list)} products.",
                )
                db.add(email_log)
                dispatched_suppliers.append({
                    "supplier_id": "custom",
                    "company_name": "Selected Recipient",
                    "emails": [rem_email],
                    "channel": "email",
                })

    # --- WECHAT DISPATCH ---
    if "wechat" in channels:
        wechat_recipients: list[str] = []
        if payload.custom_recipient_wechat_numbers:
            wechat_recipients = [w.strip() for w in payload.custom_recipient_wechat_numbers if w.strip()]
        else:
            for sup in suppliers_res:
                wc_num = getattr(sup, "contact_wechat_number", None) or getattr(sup, "wechat_number", None)
                if wc_num and wc_num.strip():
                    wechat_recipients.append(wc_num.strip())

        if wechat_recipients:
            try:
                single_item_id = payload.inquiry_item_ids[0] if (payload.inquiry_item_ids and len(payload.inquiry_item_ids) == 1) else (inquiry_items[0][0].id if len(inquiry_items) == 1 else None)
                wecom_res = wecom.send_rfq_markdown_message(
                    to_users=wechat_recipients,
                    consignment_code=consignment_code_str,
                    items=product_summary_list,
                    general_notes=payload.notes,
                )

                err_code = wecom_res.get("errcode") if isinstance(wecom_res, dict) else -1
                err_msg = wecom_res.get("errmsg", "Unknown error") if isinstance(wecom_res, dict) else str(wecom_res)
                prod_lines = "\n".join(f"• {p.get('product_name')} (Qty: {p.get('quantity')})" for p in product_summary_list)

                if err_code == 0:
                    invalid_users = wecom_res.get("invaliduser", "") if isinstance(wecom_res, dict) else ""
                    status_note = f"\n⚠️ Notice: Tencent reported unregistered WeCom user(s): {invalid_users}" if invalid_users else ""

                    wc_log = InquiryMessage(
                        id=uuid.uuid4(),
                        inquiry_id=inquiry_id,
                        inquiry_item_id=single_item_id,
                        channel="wechat",
                        direction="outbound",
                        sender_name="Yinglima ERP Bot",
                        recipient_contact=", ".join(wechat_recipients),
                        message_text=(
                            f"WeChat RFQ card dispatched to {len(wechat_recipients)} recipient(s) [{', '.join(wechat_recipients)}] for consignment [#{consignment_code_str}].\n\n"
                            f"📦 Products Included ({len(product_summary_list)}):\n{prod_lines}"
                            f"{status_note}"
                        ),
                    )
                    db.add(wc_log)
                    dispatched_suppliers.append({
                        "supplier_id": "wechat_group",
                        "company_name": "WeChat Suppliers",
                        "wechat_recipients": wechat_recipients,
                        "channel": "wechat",
                        "status": "delivered",
                        "wecom_res": wecom_res,
                    })
                else:
                    logger.error("WeCom dispatch failed at Tencent API level: code=%s, msg=%s", err_code, err_msg)
                    wc_log = InquiryMessage(
                        id=uuid.uuid4(),
                        inquiry_id=inquiry_id,
                        inquiry_item_id=single_item_id,
                        channel="wechat",
                        direction="outbound",
                        sender_name="Yinglima ERP Bot [Delivery Failed]",
                        recipient_contact=", ".join(wechat_recipients),
                        message_text=(
                            f"⚠️ [WeChat Delivery Failed - Message Not Sent]\n"
                            f"Tencent WeCom API returned Error {err_code}: {err_msg}\n\n"
                            f"Reason: Server IP is not yet whitelisted in WeCom Admin Console (企业可信IP).\n"
                            f"Intended Recipient(s): {', '.join(wechat_recipients)}\n"
                            f"Consignment: [#{consignment_code_str}]\n\n"
                            f"📦 Products Intended ({len(product_summary_list)}):\n{prod_lines}"
                        ),
                    )
                    db.add(wc_log)
                    dispatched_suppliers.append({
                        "supplier_id": "wechat_group",
                        "company_name": "WeChat Suppliers (Failed)",
                        "wechat_recipients": wechat_recipients,
                        "channel": "wechat",
                        "status": "failed",
                        "error": f"Error {err_code}: {err_msg}",
                        "wecom_res": wecom_res,
                    })
            except Exception as we_err:
                logger.warning("WeChat dispatch encountered note: %s", str(we_err))

    await db.commit()

    # Broadcast Live WebSocket update for Messages Tab
    await dispatcher.publish(
        module_channel("inquiries"),
        Event(
            entity="inquiry",
            entity_id=str(inquiry_id),
            event_type="inquiry.message.created",
            changes={"inquiry_id": str(inquiry_id)},
        ),
    )

    return build_success_response(
        data={
            "item_count": len(product_summary_list),
            "dispatched_count": len(dispatched_suppliers),
            "dispatched_suppliers": dispatched_suppliers,
            "items": product_summary_list,
        },
        request_id=request.state.request_id,
        message=f"Consolidated RFQ for {len(product_summary_list)} items successfully dispatched across selected channels.",
    )


from typing import Literal


class InboundMessageWebhookPayload(BaseModel):
    channel: Literal["email", "whatsapp", "wechat", "zapier"] = Field(
        default="email",
        description="Allowed inbound channel: email, whatsapp, wechat, zapier",
    )
    sender: str = Field(..., min_length=3, max_length=255, description="Sender email or phone number")
    text: str = Field(..., min_length=1, max_length=20000, description="Message text or chat transcript")
    item_id: str | None = Field(default=None, max_length=64)
    rfq_token: str | None = Field(default=None, max_length=2048)

    @field_validator("sender", "text")
    @classmethod
    def _reject_blank_fields(cls, value: str) -> str:
        cleaned = (value or "").strip()
        if not cleaned:
            raise ValueError("Field must not be blank.")
        return cleaned

    @field_validator("item_id")
    @classmethod
    def _validate_item_id(cls, value: str | None) -> str | None:
        if value is None or value == "":
            return None
        try:
            uuid.UUID(value)
        except (ValueError, TypeError) as exc:
            raise ValueError("item_id must be a valid UUID.") from exc
        return value


_WEBHOOK_REPLAY_CACHE: dict[str, float] = {}
_WEBHOOK_REPLAY_CACHE_MAX = 5000


def _prune_webhook_replay_cache(now_ts: float, max_skew: int) -> None:
    cutoff = now_ts - max_skew
    expired = [k for k, ts in _WEBHOOK_REPLAY_CACHE.items() if ts < cutoff]
    for k in expired:
        _WEBHOOK_REPLAY_CACHE.pop(k, None)
    if len(_WEBHOOK_REPLAY_CACHE) > _WEBHOOK_REPLAY_CACHE_MAX:
        overflow = len(_WEBHOOK_REPLAY_CACHE) - _WEBHOOK_REPLAY_CACHE_MAX
        for k, _ in sorted(_WEBHOOK_REPLAY_CACHE.items(), key=lambda kv: kv[1])[:overflow]:
            _WEBHOOK_REPLAY_CACHE.pop(k, None)


async def _verify_inbound_webhook_signature(request: Request) -> None:
    """
    BUG-004: Verify HMAC-SHA256 sender authenticity, timestamp tolerance, and replay protection
    on POST /inquiries/inbound-webhook. Never logs secrets or raw signature digests.
    """
    import hashlib
    import hmac
    import time

    secret = (settings.INBOUND_WEBHOOK_SECRET or "").strip()
    require_sig = bool(settings.INBOUND_WEBHOOK_REQUIRE_SIGNATURE or secret)

    if not secret:
        if require_sig:
            logger.warning(
                "Rejected inbound webhook: signature enforcement active but INBOUND_WEBHOOK_SECRET is not configured.",
                extra={"request_id": getattr(request.state, "request_id", "-")},
            )
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Inbound webhook authentication is required.",
            )
        return

    sig_header = (
        request.headers.get("X-Webhook-Signature")
        or request.headers.get("X-Hub-Signature-256")
        or ""
    ).strip()
    if not sig_header:
        logger.warning(
            "Rejected inbound webhook: missing signature header.",
            extra={"request_id": getattr(request.state, "request_id", "-")},
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing webhook signature.",
        )

    provided_hex = sig_header[7:].strip() if sig_header.lower().startswith("sha256=") else sig_header
    if not provided_hex:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid webhook signature format.",
        )

    raw_body = await request.body()
    ts_header = (request.headers.get("X-Webhook-Timestamp") or "").strip()
    max_skew = max(30, int(getattr(settings, "INBOUND_WEBHOOK_MAX_SKEW_SECONDS", 300)))
    now_ts = time.time()

    if not ts_header:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing webhook timestamp header.",
        )
    try:
        ts_val = float(ts_header)
    except (TypeError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid webhook timestamp.",
        ) from exc
    if abs(now_ts - ts_val) > max_skew:
        logger.warning(
            "Rejected inbound webhook: timestamp outside allowed skew window.",
            extra={"request_id": getattr(request.state, "request_id", "-")},
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Webhook timestamp expired or outside replay window.",
        )

    secret_bytes = secret.encode("utf-8")
    signed_bytes = ts_header.encode("utf-8") + b"." + raw_body
    expected_hex = hmac.new(secret_bytes, signed_bytes, hashlib.sha256).hexdigest()

    if not hmac.compare_digest(expected_hex.lower(), provided_hex.lower()):
        logger.warning(
            "Rejected inbound webhook: HMAC signature verification failed.",
            extra={"request_id": getattr(request.state, "request_id", "-")},
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid webhook signature.",
        )

    delivery_nonce = (request.headers.get("X-Webhook-Id") or request.headers.get("X-Webhook-Nonce") or "").strip()
    replay_key = (
        f"id:{delivery_nonce}"
        if delivery_nonce
        else "body:" + hashlib.sha256(signed_bytes).hexdigest()
    )
    _prune_webhook_replay_cache(now_ts, max_skew)
    if replay_key in _WEBHOOK_REPLAY_CACHE:
        logger.warning(
            "Rejected replayed inbound webhook delivery.",
            extra={"request_id": getattr(request.state, "request_id", "-")},
        )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Duplicate or replayed webhook delivery rejected.",
        )
    _WEBHOOK_REPLAY_CACHE[replay_key] = now_ts


@router.post("/inbound-webhook", summary="Inbound webhook for WhatsApp, WeChat, and Email quotation auto-ingestion")
async def inbound_quotation_webhook(
    payload: InboundMessageWebhookPayload,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    event_dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Accept verified inbound messages from WhatsApp/WeChat/Email webhooks, extract quote with AI, and auto-insert into ERP."""
    from app.common.rate_limit import enforce_rate_limit, webhook_limiter
    from app.inquiries.models import InquiryItem, Quotation, QuotationStatus, RFQ
    from app.inquiries.public_quotes import decode_rfq_token
    from app.suppliers.models import Supplier, SupplierContact, SupplierEmail

    enforce_rate_limit(webhook_limiter, request)
    await _verify_inbound_webhook_signature(request)

    # Match supplier
    supplier: Supplier | None = None
    s_email_res = await session.execute(
        select(SupplierEmail).where(SupplierEmail.email.ilike(payload.sender)).limit(1)
    )
    s_email = s_email_res.scalars().first()
    if s_email:
        supplier = await session.get(Supplier, s_email.supplier_id)
        if supplier and supplier.deleted_at is not None:
            supplier = None

    if not supplier:
        s_contact_res = await session.execute(
            select(SupplierContact).where(SupplierContact.email.ilike(payload.sender)).limit(1)
        )
        s_contact = s_contact_res.scalars().first()
        if s_contact:
            supplier = await session.get(Supplier, s_contact.supplier_id)
            if supplier and supplier.deleted_at is not None:
                supplier = None

    # BUG-004: Match inquiry item strictly via explicit item_id, verified rfq_token, or active supplier RFQ.
    # Never blindly attach unmatched payloads to the most recent InquiryItem.
    matched_item_id = None
    if payload.item_id:
        try:
            matched_item_id = uuid.UUID(payload.item_id)
        except Exception:
            pass

    if not matched_item_id and payload.rfq_token:
        try:
            rfq_data = decode_rfq_token(payload.rfq_token)
            if rfq_data.get("rfq_id"):
                rfq_obj = await session.get(RFQ, uuid.UUID(rfq_data["rfq_id"]))
                if rfq_obj and rfq_obj.deleted_at is None:
                    matched_item_id = rfq_obj.inquiry_item_id
            elif rfq_data.get("inquiry_item_id"):
                matched_item_id = uuid.UUID(rfq_data["inquiry_item_id"])
            if not supplier and rfq_data.get("supplier_id"):
                supplier = await session.get(Supplier, uuid.UUID(rfq_data["supplier_id"]))
        except Exception:
            pass

    if not matched_item_id and supplier:
        rfq_res = await session.execute(select(RFQ).order_by(RFQ.created_at.desc()).limit(10))
        for r in rfq_res.scalars().all():
            if r.supplier_ids and str(supplier.id) in r.supplier_ids:
                matched_item_id = r.inquiry_item_id
                break

    if not matched_item_id:
        return build_success_response(
            data={"created": False},
            request_id=request.state.request_id,
            message="No active inquiry item matched for this supplier message.",
        )

    item_res = await session.execute(select(InquiryItem).where(InquiryItem.id == matched_item_id))
    item = item_res.scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Inquiry line item not found")

    # Same as above: InquiryItem has no product_name/product_code of its
    # own, look them up via the linked Product.
    prod_name = None
    prod_code = None
    if item.product_id:
        p_res = await session.execute(select(Product).where(Product.id == item.product_id))
        p = p_res.scalar_one_or_none()
        if p:
            prod_name = p.product_name_tally or p.product_name
            prod_code = p.product_code

    # 1. Always record Inbound Email/Message in InquiryMessage timeline
    inbound_msg = InquiryMessage(
        id=uuid.uuid4(),
        inquiry_id=item.inquiry_id,
        inquiry_item_id=item.id,
        supplier_id=supplier.id if supplier else None,
        channel=payload.channel or "email",
        direction="inbound",
        sender_name=supplier.company_name if supplier else payload.sender,
        sender_contact=payload.sender,
        recipient_contact="Yinglima Procurement",
        message_text=payload.text,
    )
    session.add(inbound_msg)
    await session.commit()

    # Broadcast Live WebSocket update for Messages/Emails Tab
    await event_dispatcher.publish(
        module_channel("inquiries"),
        Event(
            entity="inquiry",
            entity_id=str(item.inquiry_id),
            event_type="inquiry.message.created",
            changes={"inquiry_id": str(item.inquiry_id)},
        ),
    )

    # 2. Resolve Supplier ID properly — never fall back to item.proposed_by (a User ID) or an arbitrary first Supplier (AUD-036)
    quote_supplier_id = supplier.id if supplier else None
    if not quote_supplier_id:
        logger.warning(
            "Inbound webhook message for item %s could not be matched to a known supplier (sender=%r); skipping quotation creation.",
            item.id,
            payload.sender,
        )
        return build_success_response(
            data={"created": False, "is_quotation_detected": False, "reason": "unmatched_supplier"},
            request_id=request.state.request_id,
            message="Inbound message logged to timeline, but sender could not be matched to a registered supplier.",
        )

    # Check if an initial quote already exists for this (Item, Supplier)
    # Policy: AI extracts quotation ONLY on first conversation. Subsequent talk/negotiations bypass AI.
    existing_quote_res = await session.execute(
        select(Quotation).where(
            Quotation.inquiry_item_id == item.id,
            Quotation.supplier_id == quote_supplier_id,
            Quotation.deleted_at.is_(None),
        )
    )
    existing_quote = existing_quote_res.scalars().first()

    if existing_quote:
        logger.info(
            "Item %s already has an initial quotation (%s) from supplier %s. Recorded subsequent talk to timeline without AI extraction (0 OpenAI tokens).",
            item.id,
            existing_quote.quote_number,
            quote_supplier_id,
        )
        return build_success_response(
            data={"created": False, "is_quotation_detected": True, "quote_number": existing_quote.quote_number},
            request_id=request.state.request_id,
            message=f"Inbound message logged to timeline. Initial quote ({existing_quote.quote_number}) already exists; subsequent conversation chatter recorded without AI re-extraction.",
        )

    # 3. First Conversation: Run AI Extractor Exactly Once
    ai_result = await extract_supplier_quotation(
        text_content=payload.text,
        product_name=prod_name,
        product_code=prod_code,
        target_quantity=item.quantity if item.quantity else None,
    )

    if not ai_result.is_quotation_detected or not ai_result.unit_price or ai_result.unit_price <= 0:
        return build_success_response(
            data={"created": False, "is_quotation_detected": False},
            request_id=request.state.request_id,
            message="Message received and logged, but no commercial quotation price detected.",
        )

    quoted_qty = ai_result.quantity or item.quantity or 1.0
    unit_p = ai_result.unit_price

    quote_count_res = await session.execute(
        select(Quotation).where(
            Quotation.inquiry_item_id == item.id,
            Quotation.deleted_at.is_(None),
        )
    )
    existing_count = len(quote_count_res.scalars().all())
    quote_number = f"QT-AUTO-{existing_count + 1:02d}"

    parsed_exp_date = None
    if ai_result.earliest_available_date:
        try:
            parsed_exp_date = datetime.strptime(ai_result.earliest_available_date.strip()[:10], "%Y-%m-%d").date()
        except ValueError:
            parsed_exp_date = None

    new_quotation = Quotation(
        id=uuid.uuid4(),
        quote_number=quote_number,
        inquiry_item_id=item.id,
        supplier_id=quote_supplier_id,
        quantity=quoted_qty,
        unit_price=unit_p,
        total_cost=round(quoted_qty * unit_p, 2),
        currency=(ai_result.currency or "CNY").upper(),
        expected_receiving_date=parsed_exp_date,
        terms_and_conditions=f"{ai_result.price_terms or ''} • {ai_result.payment_terms or ''}".strip(" •") or None,
        remarks=ai_result.remarks or f"Auto-ingested via {payload.channel} from {payload.sender}",
        status=QuotationStatus.PENDING,
        created_by=item.proposed_by,
    )
    session.add(new_quotation)
    await session.commit()
    quote_id_str = str(new_quotation.id)

    # Broadcast Live WebSocket update to ERP UI
    await event_dispatcher.publish(
        module_channel("inquiries"),
        Event(
            entity="inquiry",
            entity_id=str(item.id),
            event_type="quotation.created",
            changes={
                "id": quote_id_str,
                "inquiry_item_id": str(item.id),
                "quote_number": quote_number,
                "unit_price": unit_p,
                "currency": ai_result.currency,
                "status": "pending",
            },
        ),
    )

    return build_success_response(
        data={
            "created": True,
            "quote_number": quote_number,
            "unit_price": unit_p,
            "currency": ai_result.currency,
            "provider": ai_result.provider_used,
        },
        request_id=request.state.request_id,
        message=f"Quotation {quote_number} automatically created and broadcasted to ERP.",
    )


# ---------------------------------------------------------------------------
# Communication Timeline & Messages Tab Endpoints
# ---------------------------------------------------------------------------

@router.get("/{inquiry_id}/messages", summary="Fetch all communication messages for an inquiry consignment")
async def get_inquiry_messages(
    inquiry_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db_session),
    current_user: CurrentUser = Depends(require_permission('inquiry.view')),
) -> dict:
    """Returns chronological communication messages (WeChat, Email, System) for the Messages tab."""
    stmt = (
        select(InquiryMessage, Supplier.company_name)
        .join(Supplier, InquiryMessage.supplier_id == Supplier.id, isouter=True)
        .where(
            InquiryMessage.inquiry_id == inquiry_id,
            InquiryMessage.deleted_at.is_(None),
        )
        .order_by(InquiryMessage.created_at.asc())
    )
    res = await db.execute(stmt)
    rows = res.all()

    # Pre-fetch supplier emails map for dynamic fallback resolution
    from app.suppliers.models import SupplierEmail
    email_supp_stmt = (
        select(SupplierEmail.email, Supplier.id, Supplier.company_name)
        .join(Supplier, SupplierEmail.supplier_id == Supplier.id)
    )
    email_supp_rows = (await db.execute(email_supp_stmt)).all()
    email_to_supp = {
        r[0].lower().strip(): (str(r[1]), r[2])
        for r in email_supp_rows if r[0]
    }

    import re
    messages_data = []
    for msg, sup_name in rows:
        resolved_supp_id = str(msg.supplier_id) if msg.supplier_id else None
        resolved_supp_name = sup_name

        if not resolved_supp_id or not resolved_supp_name:
            contacts = (msg.recipient_contact or "") + " " + (msg.sender_contact or "")
            extracted_emails = re.findall(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}", contacts)
            for em in extracted_emails:
                em_lower = em.lower().strip()
                if em_lower in email_to_supp:
                    matched_id, matched_name = email_to_supp[em_lower]
                    resolved_supp_id = resolved_supp_id or matched_id
                    resolved_supp_name = resolved_supp_name or matched_name
                    break

        messages_data.append({
            "id": str(msg.id),
            "inquiry_id": str(msg.inquiry_id),
            "inquiry_item_id": str(msg.inquiry_item_id) if msg.inquiry_item_id else None,
            "supplier_id": resolved_supp_id,
            "supplier_name": resolved_supp_name,
            "channel": msg.channel,
            "direction": msg.direction,
            "sender_name": msg.sender_name,
            "sender_contact": msg.sender_contact,
            "recipient_contact": msg.recipient_contact,
            "message_text": msg.message_text,
            "attachment_url": msg.attachment_url,
            "attachment_filename": msg.attachment_filename,
            "created_at": msg.created_at.isoformat() if msg.created_at else None,
        })

    return build_success_response(
        data=messages_data,
        request_id=request.state.request_id,
        message=f"Retrieved {len(messages_data)} communication messages.",
    )


@router.post("/{inquiry_id}/send-email-message", summary="Send an email to supplier from within the Inquiries Emails tab")
async def send_inquiry_email_message(
    inquiry_id: uuid.UUID,
    payload: SendInquiryEmailPayload,
    request: Request,
    db: AsyncSession = Depends(get_db_session),
    event_dispatcher: EventDispatcher = Depends(get_event_dispatcher),
    current_user: CurrentUser = Depends(require_permission('inquiry.send_message')),
) -> dict:
    """Dispatches a direct email to recipient suppliers via SMTP and records it in the communication timeline."""
    clean_recipients = [e.strip() for e in payload.to_emails if e and "@" in e]
    if not clean_recipients:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="At least one valid recipient email address is required.",
        )

    # Verify inquiry exists
    inquiry = await db.get(Inquiry, inquiry_id)
    if not inquiry or inquiry.deleted_at is not None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Inquiry not found.",
        )

    # Find most recent previous email to quote in outbound thread (0 AI cost, standard email client formatting)
    prev_msg_res = await db.execute(
        select(InquiryMessage)
        .where(
            InquiryMessage.inquiry_id == inquiry_id,
            InquiryMessage.channel == "email",
            InquiryMessage.deleted_at.is_(None),
        )
        .order_by(InquiryMessage.created_at.desc())
        .limit(1)
    )
    prev_msg = prev_msg_res.scalar_one_or_none()
    import html as _html

    quoted_html = ""
    if prev_msg and prev_msg.message_text:
        quoted_lines = _html.escape(prev_msg.message_text.strip()).replace("\n", "<br/>")
        sender_disp = _html.escape(prev_msg.sender_name or prev_msg.sender_contact or "Supplier")
        date_disp = prev_msg.created_at.strftime("%b %d, %Y, at %H:%M") if prev_msg.created_at else "earlier"
        quoted_html = f"""
        <br/><br/>
        <div style="border-left: 2px solid #cbd5e1; padding-left: 12px; color: #64748b; font-size: 13px; margin-top: 16px;">
            <p style="margin: 0 0 6px 0; font-size: 12px; color: #94a3b8;">On {date_disp}, {sender_disp} wrote:</p>
            <div style="color: #475569;">{quoted_lines}</div>
        </div>
        """

    # Format email content (HTML-escaped to prevent injection)
    user_name = _html.escape(
        getattr(current_user, "display_name", None) or getattr(current_user, "full_name", None) or current_user.username or "Yinglima Procurement Team"
    )
    safe_body = _html.escape(payload.body or "")
    safe_att_url = _html.escape(payload.attachment_url or "", quote=True)
    safe_att_name = _html.escape(payload.attachment_filename or "Document")
    html_body = f"""
    <div style="font-family: Arial, sans-serif; font-size: 14px; color: #1e293b; line-height: 1.6;">
        <div style="white-space: pre-wrap;">{safe_body}</div>
        {f'<div style="margin-top: 16px; padding: 10px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px;"><a href="{safe_att_url}" target="_blank" style="color: #2563eb; font-weight: bold; text-decoration: underline;">📎 Download Attachment: {safe_att_name}</a></div>' if payload.attachment_url else ''}
        {quoted_html}
        <br/><hr style="border: none; border-top: 1px solid #e2e8f0; margin: 20px 0;" />
        <div style="font-size: 12px; color: #64748b;">
            Sent by <strong>{user_name}</strong> via Yinglima ERP.<br/>
            You can reply directly to this email.
        </div>
    </div>
    """

    # Dispatch email asynchronously
    import asyncio
    asyncio.create_task(
        send_email_async(
            to_emails=clean_recipients,
            subject=payload.subject,
            html_content=html_body,
            text_content=payload.body,
        )
    )

    # Validate item ID if provided
    valid_item_id = payload.inquiry_item_id
    if valid_item_id:
        item_check = await db.get(InquiryItem, valid_item_id)
        if not item_check or item_check.inquiry_id != inquiry_id or item_check.deleted_at is not None:
            valid_item_id = None

    # Resolve supplier if passed or by email
    supplier_id = payload.supplier_id
    if supplier_id:
        supp_check = await db.get(Supplier, supplier_id)
        if not supp_check or supp_check.deleted_at is not None:
            supplier_id = None
    if not supplier_id:
        from app.suppliers.models import SupplierEmail
        email_match = await db.execute(
            select(SupplierEmail.supplier_id)
            .where(SupplierEmail.email.in_(clean_recipients))
            .limit(1)
        )
        supplier_id = email_match.scalar_one_or_none()

    # Log outbound message in InquiryMessage table
    new_msg = InquiryMessage(
        id=uuid.uuid4(),
        inquiry_id=inquiry_id,
        inquiry_item_id=valid_item_id,
        supplier_id=supplier_id,
        channel="email",
        direction="outbound",
        sender_name=getattr(current_user, "display_name", None) or getattr(current_user, "full_name", None) or current_user.username or "Yinglima Procurement",
        sender_contact=settings.SMTP_FROM_EMAIL,
        recipient_contact=", ".join(clean_recipients),
        message_text=f"Subject: {payload.subject}\n\n{payload.body}",
        attachment_url=payload.attachment_url,
        attachment_filename=payload.attachment_filename,
    )
    db.add(new_msg)
    await db.commit()

    # Broadcast Live WebSocket update
    await event_dispatcher.publish(
        module_channel("inquiries"),
        Event(
            entity="inquiry",
            entity_id=str(inquiry_id),
            event_type="inquiry.message.created",
            changes={"inquiry_id": str(inquiry_id), "item_id": str(valid_item_id) if valid_item_id else None},
        ),
    )

    return build_success_response(
        data={
            "id": str(new_msg.id),
            "inquiry_id": str(new_msg.inquiry_id),
            "inquiry_item_id": str(new_msg.inquiry_item_id) if new_msg.inquiry_item_id else None,
            "supplier_id": str(new_msg.supplier_id) if new_msg.supplier_id else None,
            "channel": "email",
            "direction": "outbound",
            "sender_name": new_msg.sender_name,
            "sender_contact": new_msg.sender_contact,
            "recipient_contact": new_msg.recipient_contact,
            "message_text": new_msg.message_text,
            "attachment_url": new_msg.attachment_url,
            "attachment_filename": new_msg.attachment_filename,
            "created_at": new_msg.created_at.isoformat() if new_msg.created_at else None,
        },
        request_id=request.state.request_id,
        message=f"Email successfully sent to {', '.join(clean_recipients)}.",
    )


@router.post("/{inquiry_id}/send-wechat-message", summary="Send a direct WeChat message to supplier from within the Inquiries WeChat Messages tab")
async def send_inquiry_wechat_message(
    inquiry_id: uuid.UUID,
    payload: SendInquiryWeChatMessagePayload,
    request: Request,
    db: AsyncSession = Depends(get_db_session),
    event_dispatcher: EventDispatcher = Depends(get_event_dispatcher),
    current_user: CurrentUser = Depends(require_permission('inquiry.send_message')),
) -> dict:
    """Dispatches a direct chat message to recipient supplier(s) via Tencent WeCom API and records it in the communication timeline."""
    clean_recipients = [w.strip() for w in payload.to_wechat if w and w.strip()]
    if not clean_recipients:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="At least one valid recipient WeChat number or UserID is required.",
        )
    if not payload.message.strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Message content cannot be empty.",
        )

    # Verify inquiry exists
    inquiry = await db.get(Inquiry, inquiry_id)
    if not inquiry or inquiry.deleted_at is not None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Inquiry not found.",
        )

    # Dispatch text message to WeCom
    wecom = get_wecom_service()
    wecom_res = wecom.send_text_message(
        to_users=clean_recipients,
        content=payload.message.strip(),
    )
    err_code = wecom_res.get("errcode") if isinstance(wecom_res, dict) else -1
    err_msg = wecom_res.get("errmsg", "Unknown error") if isinstance(wecom_res, dict) else str(wecom_res)

    if err_code != 0:
        logger.error("WeCom dispatch error: %s (code: %s)", err_msg, err_code)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"WeCom dispatch failed: {err_msg} (errcode: {err_code})",
        )

    # Validate item ID if provided
    valid_item_id = payload.inquiry_item_id
    if valid_item_id:
        item_check = await db.get(InquiryItem, valid_item_id)
        if not item_check or item_check.inquiry_id != inquiry_id or item_check.deleted_at is not None:
            valid_item_id = None

    # Resolve supplier if passed or by wechat phone/contact
    supplier_id = payload.supplier_id
    if supplier_id:
        supp_check = await db.get(Supplier, supplier_id)
        if not supp_check or supp_check.deleted_at is not None:
            supplier_id = None
    if not supplier_id:
        for rec in clean_recipients:
            digits = re.sub(r"\D", "", rec)
            if digits:
                s_res = await db.execute(
                    select(Supplier.id)
                    .outerjoin(SupplierContact, SupplierContact.supplier_id == Supplier.id)
                    .where(
                        (Supplier.contact_wechat_number.contains(digits))
                        | (Supplier.contact_calling_number.contains(digits))
                        | (SupplierContact.wechat_number.contains(digits))
                        | (SupplierContact.calling_number.contains(digits))
                    )
                    .limit(1)
                )
                supp_match = s_res.scalar_one_or_none()
                if supp_match:
                    supplier_id = supp_match
                    break

    sender_display = getattr(current_user, "display_name", None) or getattr(current_user, "full_name", None) or current_user.username or "Salesperson"

    # Log outbound message in InquiryMessage table
    new_msg = InquiryMessage(
        id=uuid.uuid4(),
        inquiry_id=inquiry_id,
        inquiry_item_id=valid_item_id,
        supplier_id=supplier_id,
        channel="wechat",
        direction="outbound",
        sender_name=f"{sender_display} (ERP)",
        sender_contact="Yinglima ERP Bot",
        recipient_contact=", ".join(clean_recipients),
        message_text=payload.message.strip(),
    )
    db.add(new_msg)
    await db.commit()

    # Broadcast Live WebSocket update
    await event_dispatcher.publish(
        module_channel("inquiries"),
        Event(
            entity="inquiry",
            entity_id=str(inquiry_id),
            event_type="inquiry.message.created",
            changes={"inquiry_id": str(inquiry_id), "item_id": str(valid_item_id) if valid_item_id else None},
        ),
    )

    return build_success_response(
        data={
            "id": str(new_msg.id),
            "inquiry_id": str(new_msg.inquiry_id),
            "inquiry_item_id": str(new_msg.inquiry_item_id) if new_msg.inquiry_item_id else None,
            "supplier_id": str(new_msg.supplier_id) if new_msg.supplier_id else None,
            "channel": "wechat",
            "direction": "outbound",
            "sender_name": new_msg.sender_name,
            "sender_contact": new_msg.sender_contact,
            "recipient_contact": new_msg.recipient_contact,
            "message_text": new_msg.message_text,
            "created_at": new_msg.created_at.isoformat() if new_msg.created_at else None,
            "wecom_res": wecom_res,
        },
        request_id=request.state.request_id,
        message=f"WeChat message successfully dispatched to {len(clean_recipients)} recipient(s).",
    )



# ---------------------------------------------------------------------------
# WeCom (WeChat Work) Callback URL Handshake & Decryption (Doc 90556)
# ---------------------------------------------------------------------------

@router.get("/wechat/callback", summary="WeCom Callback URL verification handshake")
async def wechat_callback_handshake(
    msg_signature: str,
    timestamp: str,
    nonce: str,
    echostr: str,
):
    """
    Handles GET verification from Tencent WeCom servers per Doc 90556.
    Decrypts echostr and returns plaintext to confirm callback validity.
    """
    from fastapi.responses import PlainTextResponse

    wecom = get_wecom_service()
    try:
        decrypted_echo = wecom.decrypt_echostr(msg_signature, timestamp, nonce, echostr)
        return PlainTextResponse(content=decrypted_echo, status_code=200)
    except Exception as err:
        logger.error("WeCom URL Handshake Verification Failed: %s", str(err))
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="WeCom Signature Verification Failed")


@router.post("/wechat/callback", summary="WeCom Inbound Message Webhook")
async def wechat_inbound_message_callback(
    msg_signature: str,
    timestamp: str,
    nonce: str,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    event_dispatcher: EventDispatcher = Depends(get_event_dispatcher),
):
    """
    Receives encrypted incoming WeChat replies from suppliers.
    Decrypts XML -> records message in timeline -> runs conversational AI quotation extraction.
    """
    from fastapi.responses import PlainTextResponse
    import re
    from app.inquiries.models import Inquiry, InquiryItem, Quotation, QuotationStatus, ConsignmentCode
    from app.suppliers.models import Supplier, SupplierContact
    from app.users.models import User

    body_bytes = await request.body()
    post_xml = body_bytes.decode("utf-8")

    wecom = get_wecom_service()
    try:
        msg_dict = wecom.decrypt_message(msg_signature, timestamp, nonce, post_xml)
    except Exception as err:
        logger.error("Failed to decrypt incoming WeCom message: %s", str(err))
        return PlainTextResponse(content="success", status_code=200)

    from_user = msg_dict.get("FromUserName", "")  # WeCom UserID / External UserID
    msg_type = msg_dict.get("MsgType", "")
    content = msg_dict.get("Content", "")

    if not content or msg_type != "text":
        # Successfully acknowledge non-text or event packets
        return PlainTextResponse(content="success", status_code=200)

    # 1. Match Supplier via WeCom UserID or WeChat Number
    supplier: Supplier | None = None
    from_user_digits = re.sub(r"\D", "", from_user)
    all_suppliers_res = await session.execute(select(Supplier).where(Supplier.deleted_at.is_(None)).limit(500))
    all_suppliers = list(all_suppliers_res.scalars().all())
    for s in all_suppliers:
        wc_num = getattr(s, "contact_wechat_number", None) or getattr(s, "wechat_number", None)
        if wc_num:
            wc_digits = re.sub(r"\D", "", wc_num)
            if (wc_num.lower() in from_user.lower() or from_user.lower() in wc_num.lower()) or (
                from_user_digits and wc_digits and (from_user_digits in wc_digits or wc_digits in from_user_digits)
            ):
                supplier = s
                break

    if not supplier:
        # Fallback to matching SupplierContact
        contacts_res = await session.execute(select(SupplierContact).limit(100))
        for c in contacts_res.scalars().all():
            if c.wechat_number:
                c_digits = re.sub(r"\D", "", c.wechat_number)
                if (c.wechat_number.lower() in from_user.lower() or from_user.lower() in c.wechat_number.lower()) or (
                    from_user_digits and c_digits and (from_user_digits in c_digits or c_digits in from_user_digits)
                ):
                    supplier = await session.get(Supplier, c.supplier_id)
                    break

    # 2. Match Consignment / Inquiry from Subject / Code (e.g. [#FB1], [SEA 1]) or Product Code or Recent Outbound
    matched_inquiry: Inquiry | None = None
    all_codes_res = await session.execute(
        select(ConsignmentCode).where(ConsignmentCode.deleted_at.is_(None))
    )
    all_codes = list(all_codes_res.scalars().all())
    all_codes.sort(key=lambda c: len(c.code or ""), reverse=True)
    content_lower = content.lower()
    for cc in all_codes:
        if not cc.code:
            continue
        cc_lower = cc.code.lower()
        if (
            f"[{cc_lower}]" in content_lower
            or f"[#{cc_lower}]" in content_lower
            or f"#{cc_lower}" in content_lower
            or (len(cc_lower) >= 3 and cc_lower in content_lower)
        ):
            inq_res = await session.execute(select(Inquiry).where(Inquiry.consignment_code_id == cc.id, Inquiry.deleted_at.is_(None)))
            inq_obj = inq_res.scalars().first()
            if inq_obj:
                matched_inquiry = inq_obj
                break

    if not matched_inquiry:
        code_match = re.search(r"\[#?([^\]]+)\]", content) or re.search(r"#([a-zA-Z0-9_\-]+)", content)
        if code_match:
            found_code = code_match.group(1).strip()
            cc_res = await session.execute(select(ConsignmentCode).where(ConsignmentCode.code.ilike(found_code), ConsignmentCode.deleted_at.is_(None)))
            cc_obj = cc_res.scalars().first()
            if cc_obj:
                inq_res = await session.execute(select(Inquiry).where(Inquiry.consignment_code_id == cc_obj.id, Inquiry.deleted_at.is_(None)))
                matched_inquiry = inq_res.scalars().first()

    # 2b. Match by Product Code mentioned in message text (e.g. #DAR-01849, DAR-01849)
    if not matched_inquiry:
        items_with_products = await session.execute(
            select(InquiryItem.inquiry_id, Product.product_code)
            .join(Product, InquiryItem.product_id == Product.id)
            .where(InquiryItem.deleted_at.is_(None))
        )
        for inq_id, p_code in items_with_products.all():
            if p_code and len(p_code) >= 3:
                clean_pcode = re.sub(r"[^a-zA-Z0-9]", "", p_code).lower()
                clean_content = re.sub(r"[^a-zA-Z0-9]", "", content).lower()
                if clean_pcode in clean_content:
                    matched_inquiry = await session.get(Inquiry, inq_id)
                    if matched_inquiry:
                        break

    # 2c. Match via recent outbound WeChat RFQ message to this sender
    if not matched_inquiry:
        recent_ob_any = await session.execute(
            select(InquiryMessage)
            .where(
                InquiryMessage.direction == "outbound",
                InquiryMessage.channel == "wechat",
            )
            .order_by(InquiryMessage.created_at.desc())
            .limit(20)
        )
        for ob in recent_ob_any.scalars().all():
            if ob.recipient_contact:
                ob_clean = re.sub(r"\D", "", ob.recipient_contact)
                if (from_user.lower() in ob.recipient_contact.lower() or 
                    (from_user_digits and from_user_digits in ob_clean)):
                    matched_inquiry = await session.get(Inquiry, ob.inquiry_id)
                    if matched_inquiry:
                        if not supplier and ob.supplier_id:
                            supplier = await session.get(Supplier, ob.supplier_id)
                        break
                elif len(ob_clean) >= 11:
                    try:
                        resolved_uid = wecom.get_userid_by_mobile(ob.recipient_contact)
                        if resolved_uid and resolved_uid.lower() == from_user.lower():
                            matched_inquiry = await session.get(Inquiry, ob.inquiry_id)
                            if matched_inquiry:
                                if not supplier and ob.supplier_id:
                                    supplier = await session.get(Supplier, ob.supplier_id)
                                break
                    except Exception:
                        pass

    if not matched_inquiry:
        logger.info("WeCom inbound message from %s could not be matched to any active inquiry; skipping blind fallback.", from_user)
        return PlainTextResponse(content="success", status_code=200)

    # If supplier wasn't matched by username/phone, match via company name in message text or outbound message
    if not supplier:
        for s in all_suppliers:
            if s.company_name and len(s.company_name) >= 5:
                norm_s = re.sub(r"[^\w\s]", "", s.company_name.lower())
                norm_c = re.sub(r"[^\w\s]", "", content_lower)
                if norm_s in norm_c or (len(s.company_name) >= 6 and s.company_name.lower() in content_lower):
                    supplier = s
                    break

    if not supplier and matched_inquiry:
        recent_ob_res = await session.execute(
            select(InquiryMessage)
            .where(
                InquiryMessage.inquiry_id == matched_inquiry.id,
                InquiryMessage.direction == "outbound",
                InquiryMessage.channel == "wechat",
            )
            .order_by(InquiryMessage.created_at.desc())
            .limit(10)
        )
        for ob in recent_ob_res.scalars().all():
            if ob.supplier_id:
                supplier = await session.get(Supplier, ob.supplier_id)
                if supplier:
                    break

    # 3. Record Inbound Message in Timeline
    inbound_msg = InquiryMessage(
        id=uuid.uuid4(),
        inquiry_id=matched_inquiry.id,
        supplier_id=supplier.id if supplier else None,
        channel="wechat",
        direction="inbound",
        sender_name=supplier.company_name if supplier else f"WeChat ({from_user})",
        sender_contact=from_user,
        recipient_contact="Yinglima ERP Bot",
        message_text=content,
    )
    session.add(inbound_msg)
    await session.commit()

    # Broadcast Live WebSocket update for Messages Tab
    await event_dispatcher.publish(
        module_channel("inquiries"),
        Event(
            entity="inquiry",
            entity_id=str(matched_inquiry.id),
            event_type="inquiry.message.created",
            changes={"inquiry_id": str(matched_inquiry.id)},
        ),
    )

    # 4. STRICT 1ST-CONVERSATION AI QUOTATION EXTRACTION GATE:
    # Fetch candidate items in consignment
    consignment_items_res = await session.execute(
        select(InquiryItem, Product)
        .join(Product, InquiryItem.product_id == Product.id)
        .where(
            InquiryItem.inquiry_id == matched_inquiry.id,
            InquiryItem.deleted_at.is_(None),
        )
    )
    consignment_items = consignment_items_res.all()
    if not consignment_items:
        return PlainTextResponse(content="success", status_code=200)

    if not supplier:
        logger.info("WeCom inbound message for inquiry %s has no matched supplier; skipping auto-quotation creation.", matched_inquiry.id)
        return PlainTextResponse(content="success", status_code=200)

    quote_supplier_id = supplier.id

    # Query which items in this consignment already have a quotation from this supplier
    item_ids = [ci.id for ci, _ in consignment_items]
    existing_quotes_res = await session.execute(
        select(Quotation.inquiry_item_id).where(
            Quotation.inquiry_item_id.in_(item_ids),
            Quotation.supplier_id == quote_supplier_id,
            Quotation.deleted_at.is_(None),
        )
    )
    quoted_item_ids = set(existing_quotes_res.scalars().all())

    # If all items in this consignment already have an initial quotation from this supplier,
    # all subsequent WeChat messages are negotiation chatter between sales team and supplier.
    # Strict Policy: AI extracts ONLY on the first conversation. Subsequent talk bypasses AI.
    if len(quoted_item_ids) >= len(consignment_items):
        logger.info(
            "All items in consignment %s already have initial quotations from supplier %s. "
            "Recorded WeChat chatter to timeline without AI extraction (0 OpenAI tokens).",
            matched_inquiry.id,
            quote_supplier_id,
        )
        return PlainTextResponse(content="success", status_code=200)

    # Gather last 5 chat messages for context
    history_res = await session.execute(
        select(InquiryMessage)
        .where(
            InquiryMessage.inquiry_id == matched_inquiry.id,
            InquiryMessage.deleted_at.is_(None),
        )
        .order_by(InquiryMessage.created_at.desc())
        .limit(5)
    )
    recent_messages = list(reversed(history_res.scalars().all()))
    combined_chat_context = "\n".join(f"[{m.sender_name or m.channel}]: {m.message_text}" for m in recent_messages)

    candidate_items_list = [
        {
            "item_id": str(ci.id),
            "product_code": cp.product_code or "N/A",
            "product_name": cp.product_name or cp.product_name_tally or "Product",
            "target_quantity": float(ci.quantity or 1.0),
        }
        for ci, cp in consignment_items
    ]

    ai_result = await extract_supplier_quotation(
        text_content=f"{combined_chat_context}\n\nLatest message: {content}",
        candidate_items=candidate_items_list,
    )

    if ai_result.is_quotation_detected:
        quotes_to_process = ai_result.quotes if ai_result.quotes else []
        if not quotes_to_process and ai_result.unit_price:
            quotes_to_process = [{
                "product_name": consignment_items[0][1].product_name,
                "product_code": consignment_items[0][1].product_code,
                "unit_price": ai_result.unit_price,
                "currency": ai_result.currency,
                "quantity": ai_result.quantity,
                "earliest_available_date": ai_result.earliest_available_date,
                "price_terms": ai_result.price_terms,
                "payment_terms": ai_result.payment_terms,
                "remarks": ai_result.remarks,
            }]

        for q_obj in quotes_to_process:
            q_dict = q_obj if isinstance(q_obj, dict) else q_obj.model_dump()
            unit_p = q_dict.get("unit_price")
            if not unit_p or float(unit_p) <= 0:
                continue

            target_item = consignment_items[0][0]
            ai_pcode = re.sub(r"[^a-z0-9]", "", str(q_dict.get("product_code") or "").lower())
            if ai_pcode:
                for c_item, c_prod in consignment_items:
                    cp_code = re.sub(r"[^a-z0-9]", "", str(c_prod.product_code or "").lower())
                    if cp_code and (ai_pcode == cp_code or ai_pcode in cp_code or cp_code in ai_pcode):
                        target_item = c_item
                        break

            # Check if this item already has a quotation from this supplier
            if target_item.id in quoted_item_ids:
                logger.info(
                    "Item %s already has an initial quotation from supplier %s. Skipping subsequent WeChat quote modification.",
                    target_item.id,
                    quote_supplier_id,
                )
                continue

            existing_supp_quote_res = await session.execute(
                select(Quotation).where(
                    Quotation.inquiry_item_id == target_item.id,
                    Quotation.supplier_id == quote_supplier_id,
                    Quotation.deleted_at.is_(None),
                )
            )
            existing_quote = existing_supp_quote_res.scalars().first()
            if existing_quote:
                logger.info(
                    "Item %s already has quotation %s from supplier %s. Preserving original initial quote.",
                    target_item.id,
                    existing_quote.quote_number,
                    quote_supplier_id,
                )
                continue

            quoted_qty = float(q_dict.get("quantity") or target_item.quantity or 1.0)
            quoted_unit_price = float(unit_p)
            quote_currency = q_dict.get("currency") or ai_result.currency or "CNY"
            total_cost = round(quoted_qty * quoted_unit_price, 2)

            t_parts = []
            if q_dict.get("price_terms"):
                t_parts.append(str(q_dict["price_terms"]))
            if q_dict.get("payment_terms"):
                t_parts.append(str(q_dict["payment_terms"]))
            terms_combined = " • ".join(t_parts) if t_parts else None

            exp_date = None
            date_val = q_dict.get("earliest_available_date") or ai_result.earliest_available_date
            if date_val:
                try:
                    exp_date = datetime.strptime(str(date_val), "%Y-%m-%d").date()
                except Exception:
                    pass

            # Create initial quote (Only runs on FIRST quotation conversation)
            quote_count_res = await session.execute(
                select(Quotation).where(
                    Quotation.inquiry_item_id == target_item.id,
                    Quotation.deleted_at.is_(None),
                )
            )
            existing_count = len(quote_count_res.scalars().all())
            quote_number = f"QT-AUTO-{existing_count + 1:02d}"

            new_quotation = Quotation(
                id=uuid.uuid4(),
                quote_number=quote_number,
                inquiry_item_id=target_item.id,
                supplier_id=quote_supplier_id,
                quantity=quoted_qty,
                unit_price=quoted_unit_price,
                total_cost=total_cost,
                currency=quote_currency,
                expected_receiving_date=exp_date,
                terms_and_conditions=terms_combined,
                remarks=f"Auto-extracted via WeChat from {from_user}",
                status=QuotationStatus.PENDING,
                created_by=target_item.proposed_by or (await session.execute(select(User.id).limit(1))).scalar_one(),
            )
            session.add(new_quotation)
            await session.commit()
            await event_dispatcher.publish(
                module_channel("inquiries"),
                Event(
                    entity="inquiry",
                    entity_id=str(target_item.id),
                    event_type="quotation.created",
                    changes={"id": str(new_quotation.id), "quote_number": quote_number},
                ),
            )

    return PlainTextResponse(content="success", status_code=200)
