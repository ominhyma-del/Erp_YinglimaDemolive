"""Product Routes. Standard CRUD + activate/deactivate + import/export, with audit logging.

Phase 9: added live event publishing on every mutation so ProductMaster and
ProductGallery pages receive real-time updates. Uses the shared ``module:inventory``
channel (entity="product") that ``app.events.channels`` already maps to
``product.view`` -- matching the existing frontend ENTITY_TO_MODULE_CHANNEL
entry for ``"product" -> moduleChannel("inventory")``.
"""

from __future__ import annotations

import asyncio
import uuid

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.constants import AuditAction
from app.audit.dependencies import get_audit_service
from app.audit.service import AuditService
from app.auth.dependencies import get_current_user
from app.auth.service import CurrentUser
from app.common.list_query import ListQueryParams, get_list_query_params
from app.common.pagination import PageMeta
from app.common.storage import save_uploaded_file
from app.core.constants import RecordStatus
from app.core.logging import get_logger
from app.core.responses import build_success_response
from app.database.session import get_db_session
from app.events.dependencies import get_event_dispatcher
from app.events.dispatcher import EventDispatcher
from app.masters.products.dependencies import get_product_service
from app.masters.products.schemas import ImportSummaryRead, ProductCreate, ProductRead, ProductUpdate
from app.masters.products.service import ProductService
from app.planning.ws_manager import refresh_planning_cells_in_background
from app.masters.products.sync_inhyma import (
    is_inhyma_organization,
    sync_product_to_inhyma,
    was_product_synced_to_inhyma,
)
from app.rbac.dependencies import require_any_permission, require_permission

router = APIRouter(prefix="/masters/products", tags=["Masters - Products"])
logger = get_logger(__name__)


async def _publish_product_event(
    *,
    db: AsyncSession,
    dispatcher: EventDispatcher,
    event_type: str,
    product_id: uuid.UUID | str,
    user_id: uuid.UUID,
    changes: dict,
) -> None:
    """
    Commit ``db``, then publish a ``product.*`` live event on ``module:inventory``.

    Phase 9: Products use entity="product" which the frontend
    ENTITY_TO_MODULE_CHANNEL table already maps to moduleChannel("inventory"),
    matching the MODULE_CHANNEL_PERMISSIONS entry ``module:inventory -> product.view``.
    No version field on Product yet -- passed as None (liveEntityStore handles
    missing versions by skipping the staleness check, still applying the event).
    """
    await dispatcher.publish_lifecycle_event(
        db,
        module="inventory",
        entity="product",
        entity_id=product_id,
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
    """Shared helper: record a product action and mark the request as logged."""
    await audit_service.record(
        action=action,
        module="masters.products",
        user_id=actor.id,
        username_snapshot=actor.username,
        entity_type="Product",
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


@router.post("", status_code=status.HTTP_201_CREATED, summary="Create a product")
async def create_product(
    payload: ProductCreate,
    request: Request,
    service: ProductService = Depends(get_product_service),
    current_user: CurrentUser = Depends(require_permission("product.create")),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Create a new product."""
    product = await service.create(**payload.model_dump())
    data = ProductRead.model_validate(product).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.CREATE,
        actor=current_user,
        entity_id=product.id,
        description=f"Created product {product.product_name!r} ({product.product_code}).",
        new_values=payload.model_dump(mode="json"),
    )
    await _publish_product_event(
        db=db,
        dispatcher=dispatcher,
        event_type="product.created",
        product_id=product.id,
        user_id=current_user.id,
        changes=payload.model_dump(mode="json"),
    )
    # Sync to Inhyma Product Master if Organization = Inhyma
    if await is_inhyma_organization(
        db, product=product, organization_ids=payload.organization_ids, organization_id=payload.organization_id
    ):
        await sync_product_to_inhyma(
            db, product, event_type="product.created", actor_id=current_user.id
        )
    return build_success_response(data=data, request_id=request.state.request_id, message="Resource created successfully.")


@router.get("", summary="List products")
async def list_products(
    request: Request,
    query: ListQueryParams = Depends(get_list_query_params),
    service: ProductService = Depends(get_product_service),
    _current_user: CurrentUser = Depends(require_any_permission("product.view", "supplier.view", "supplier.create", "supplier.update", "buyer.view", "buyer.create", "buyer.update", "inquiry.view", "inquiry.create", "inquiry.update", "local_purchase.view", "local_purchase.create", "local_purchase.update", "sale_process.view", "sale_process.create", "sale_process.update", "planning.view", "product_price.view", "productgallery.products.view", "stock_movement.inward.view", "stock_movement.outward.view", "stock_movement.ledger.view", "consignment_overview.view", "vat_return.view")),
    light_list: bool | None = None,
) -> dict:
    """List products, with search/sort/filter/pagination.

    ``light_list=true`` omits the heavy base64 images (see ``images_omitted``).
    Defaults to True for fast table rendering, unless has_images=true is requested (e.g. Gallery).
    """
    has_images_param = request.query_params.get("has_images")
    is_light = light_list if light_list is not None else (not has_images_param)

    products, total = await service.list_paginated(query, light=is_light)
    meta = PageMeta.build(page=query.page.page, page_size=query.page.page_size, total_records=total).as_meta_dict()

    data = [ProductRead.model_validate(p) for p in products]
    return build_success_response(data=data, request_id=request.state.request_id, meta=meta)


@router.get("/export", summary="Export products to CSV/Excel")
async def export_products(
    request: Request,
    format: str = "csv",
    service: ProductService = Depends(get_product_service),
    current_user: CurrentUser = Depends(require_permission("product.export")),
    audit_service: AuditService = Depends(get_audit_service),
) -> Response:
    """Export every product as a CSV or XLSX file."""
    file_format = format.lower()
    if file_format not in ("csv", "xlsx"):
        file_format = "csv"
    content = await service.export_file(file_format)
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.EXPORT,
        actor=current_user,
        entity_id="bulk",
        description=f"Exported products as {file_format}.",
    )
    media_type = "text/csv" if file_format == "csv" else "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    from datetime import datetime, timezone
    today_str = datetime.now(timezone.utc).strftime("%d-%m-%Y")
    filename = f"Product_{today_str}.{file_format}"
    return Response(content=content, media_type=media_type, headers={"Content-Disposition": f"attachment; filename={filename}"})


@router.post("/import", summary="Import products from CSV/Excel")
async def import_products(
    request: Request,
    file: UploadFile = File(...),
    update_existing: bool = Query(False, description="Update existing records matching product code instead of skipping"),
    service: ProductService = Depends(get_product_service),
    current_user: CurrentUser = Depends(require_permission("product.import")),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Import products from an uploaded CSV/XLSX file, validating every row."""
    from app.masters.import_export import MAX_IMPORT_BYTES

    raw_bytes = await file.read(MAX_IMPORT_BYTES + 1)
    if len(raw_bytes) > MAX_IMPORT_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"Import file exceeds maximum allowed size of {MAX_IMPORT_BYTES // (1024 * 1024)} MB.",
        )
    summary = await service.import_file(file.filename or "import.csv", raw_bytes, update_existing=update_existing)
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.IMPORT,
        actor=current_user,
        entity_id="bulk",
        description=f"Imported products: {summary.created} created, {summary.updated} updated, {summary.failed} failed.",
        new_values=summary.as_dict(),
    )
    if summary.created > 0 or summary.updated > 0:
        await _publish_product_event(
            db=db,
            dispatcher=dispatcher,
            event_type="product.updated",
            product_id="bulk",
            user_id=current_user.id,
            changes={"created": summary.created, "updated": summary.updated},
        )
    data = ImportSummaryRead(**summary.as_dict()).model_dump(mode="json")
    return build_success_response(data=data, request_id=request.state.request_id)


@router.post("/upload-image", summary="Upload product image to Supabase Storage")
async def upload_product_image(
    file: UploadFile = File(...),
    _current_user: CurrentUser = Depends(require_any_permission("product.create", "product.update")),
) -> dict:
    """
    Upload a product image to Cloud Storage (bucket 'yinglima-product-images'),
    falling back to local disk (uploads/products/) if cloud storage is unavailable.
    """
    from app.common.storage import RASTER_IMAGE_EXTENSIONS, validate_file_upload

    content = await file.read()
    filename = file.filename or "product_image.jpg"
    validate_file_upload(filename, content, allowed_extensions=RASTER_IMAGE_EXTENSIONS, max_size=10 * 1024 * 1024)
    image_url, _ = await save_uploaded_file(
        content=content,
        original_filename=filename,
        bucket="yinglima-product-images",
        local_subfolder="products",
        content_type=file.content_type,
    )
    return {"success": True, "data": {"url": image_url}}


@router.get("/names-lookup", summary="Lightweight product name suggestions")
async def get_product_names_lookup(
    request: Request,
    search: str | None = None,
    limit: int = 25,
    service: ProductService = Depends(get_product_service),
    _current_user: CurrentUser = Depends(require_any_permission("product.view", "supplier.view", "supplier.create", "supplier.update", "buyer.view", "buyer.create", "buyer.update", "inquiry.view", "inquiry.create", "inquiry.update", "local_purchase.view", "local_purchase.create", "local_purchase.update", "sale_process.view", "sale_process.create", "sale_process.update", "planning.view", "product_price.view", "productgallery.products.view", "stock_movement.inward.view", "stock_movement.outward.view", "stock_movement.ledger.view", "consignment_overview.view", "vat_return.view")),
) -> dict:
    """Return lightweight product name suggestions matching search term anywhere in the name."""
    names = await service.search_product_names(search=search, limit=min(limit, 50))
    return build_success_response(data=names, request_id=request.state.request_id)


@router.get("/lookup", summary="Lightweight active products lookup")
async def get_products_lookup(
    request: Request,
    service: ProductService = Depends(get_product_service),
    _current_user: CurrentUser = Depends(get_current_user),
) -> dict:
    """Return lightweight list of active products {id, name, product_name, product_code} for fast UI lookups."""
    products = await service.list_products_lookup()
    return build_success_response(data=products, request_id=request.state.request_id)


@router.get("/{product_id}", summary="Get a product")
async def get_product(
    product_id: uuid.UUID,
    request: Request,
    service: ProductService = Depends(get_product_service),
    _current_user: CurrentUser = Depends(
        require_any_permission(
            "product.view",
            "supplier.view",
            "buyer.view",
            "inquiry.view",
            "local_purchase.view",
            "sale_process.view",
            "planning.view",
            "planning.read",
            "product_price.view",
            "productgallery.products.view",
            "stock_movement.inward.view",
            "stock_movement.outward.view",
            "stock_movement.ledger.view",
            "consignment_overview.view",
            "vat_return.view",
        )
    ),
) -> dict:
    """Fetch a single product by ID (authenticated lookup)."""
    product = await service.get_by_id_or_raise(product_id)
    data = ProductRead.model_validate(product).model_dump(mode="json")
    return build_success_response(data=data, request_id=request.state.request_id)


@router.patch("/{product_id}", summary="Update a product")
async def update_product(
    product_id: uuid.UUID,
    payload: ProductUpdate,
    request: Request,
    background_tasks: BackgroundTasks,
    service: ProductService = Depends(get_product_service),
    current_user: CurrentUser = Depends(require_any_permission("product.update", "productgallery.delete")),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    patch_data = payload.model_dump(exclude_unset=True)
    if "product.update" not in current_user.permissions:
        if not set(patch_data.keys()).issubset({"images", "image_url", "images_json"}):
            from app.core.exceptions import ForbiddenException
            raise ForbiddenException("This action requires the 'product.update' permission.")
    product = await service.update(product_id, defer_planning_refresh=True, **patch_data)
    data = ProductRead.model_validate(product).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.UPDATE,
        actor=current_user,
        entity_id=product.id,
        description=f"Updated product {product.product_name!r}.",
        new_values=payload.model_dump(exclude_none=True, mode="json"),
    )
    await _publish_product_event(
        db=db,
        dispatcher=dispatcher,
        event_type="product.updated",
        product_id=product.id,
        user_id=current_user.id,
        changes=payload.model_dump(exclude_none=True, mode="json"),
    )
    background_tasks.add_task(refresh_planning_cells_in_background, "product", product.id)
    # Sync update to Inhyma if Inhyma org selected or already mapped
    if await is_inhyma_organization(
        db, product=product, organization_ids=getattr(payload, "organization_ids", None), organization_id=getattr(payload, "organization_id", None)
    ) or await was_product_synced_to_inhyma(db, product.id):
        product_is_active = (product.status == RecordStatus.ACTIVE or str(product.status).lower() == "active")
        await sync_product_to_inhyma(
            db, product, event_type="product.updated", actor_id=current_user.id, is_active=product_is_active
        )
    return build_success_response(data=data, request_id=request.state.request_id)


from pydantic import BaseModel


class BulkStatusPayload(BaseModel):
    ids: list[uuid.UUID]


@router.post("/bulk-activate", summary="Bulk activate products")
async def bulk_activate_products(
    payload: BulkStatusPayload,
    request: Request,
    service: ProductService = Depends(get_product_service),
    current_user: CurrentUser = Depends(require_permission("product.update")),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Set status of multiple products to active in high-speed batch."""
    products = await service.bulk_activate(payload.ids)
    inhyma_products = []
    for product in products:
        await _record_action(
            audit_service=audit_service,
            request=request,
            action=AuditAction.UPDATE,
            actor=current_user,
            entity_id=product.id,
            description=f"Activated product {product.product_name!r}.",
        )
        await _publish_product_event(
            db=db,
            dispatcher=dispatcher,
            event_type="product.updated",
            product_id=product.id,
            user_id=current_user.id,
            changes={"is_active": True},
        )
        if await is_inhyma_organization(db, product=product) or await was_product_synced_to_inhyma(db, product.id):
            inhyma_products.append(product)
    for product in inhyma_products:
        try:
            await sync_product_to_inhyma(
                db, product, event_type="product.updated", actor_id=current_user.id, is_active=True
            )
        except Exception as exc:
            logger.warning("Inhyma sync failed during bulk activate for product %s: %s", product.id, exc)
    return build_success_response(
        data={"count": len(products), "ids": [str(p.id) for p in products]},
        request_id=request.state.request_id,
        message=f"Successfully activated {len(products)} product(s).",
    )


@router.post("/bulk-deactivate", summary="Bulk deactivate products")
async def bulk_deactivate_products(
    payload: BulkStatusPayload,
    request: Request,
    service: ProductService = Depends(get_product_service),
    current_user: CurrentUser = Depends(require_permission("product.update")),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Set status of multiple products to inactive in high-speed batch."""
    products = await service.bulk_deactivate(payload.ids)
    inhyma_products = []
    for product in products:
        await _record_action(
            audit_service=audit_service,
            request=request,
            action=AuditAction.UPDATE,
            actor=current_user,
            entity_id=product.id,
            description=f"Deactivated product {product.product_name!r}.",
        )
        await _publish_product_event(
            db=db,
            dispatcher=dispatcher,
            event_type="product.updated",
            product_id=product.id,
            user_id=current_user.id,
            changes={"is_active": False},
        )
        if await is_inhyma_organization(db, product=product) or await was_product_synced_to_inhyma(db, product.id):
            inhyma_products.append(product)
    for product in inhyma_products:
        try:
            await sync_product_to_inhyma(
                db, product, event_type="product.updated", actor_id=current_user.id, is_active=False
            )
        except Exception as exc:
            logger.warning("Inhyma sync failed during bulk deactivate for product %s: %s", product.id, exc)
    return build_success_response(
        data={"count": len(products), "ids": [str(p.id) for p in products]},
        request_id=request.state.request_id,
        message=f"Successfully deactivated {len(products)} product(s).",
    )


@router.post("/{product_id}/activate", summary="Activate a product")
async def activate_product(
    product_id: uuid.UUID,
    request: Request,
    service: ProductService = Depends(get_product_service),
    current_user: CurrentUser = Depends(require_permission("product.update")),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Set a product's status to active."""
    product = await service.activate(product_id)
    data = ProductRead.model_validate(product).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.UPDATE,
        actor=current_user,
        entity_id=product.id,
        description=f"Activated product {product.product_name!r}.",
    )
    await _publish_product_event(
        db=db,
        dispatcher=dispatcher,
        event_type="product.updated",
        product_id=product.id,
        user_id=current_user.id,
        changes={"is_active": True},
    )
    if await is_inhyma_organization(db, product=product) or await was_product_synced_to_inhyma(db, product.id):
        await sync_product_to_inhyma(
            db, product, event_type="product.updated", actor_id=current_user.id, is_active=True
        )
    return build_success_response(data=data, request_id=request.state.request_id)


@router.post("/{product_id}/deactivate", summary="Deactivate a product")
async def deactivate_product(
    product_id: uuid.UUID,
    request: Request,
    service: ProductService = Depends(get_product_service),
    current_user: CurrentUser = Depends(require_permission("product.update")),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Set a product's status to inactive."""
    product = await service.deactivate(product_id)
    data = ProductRead.model_validate(product).model_dump(mode="json")
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.UPDATE,
        actor=current_user,
        entity_id=product.id,
        description=f"Deactivated product {product.product_name!r}.",
    )
    await _publish_product_event(
        db=db,
        dispatcher=dispatcher,
        event_type="product.updated",
        product_id=product.id,
        user_id=current_user.id,
        changes={"is_active": False},
    )
    # Automatic deactivation in Inhyma
    if await is_inhyma_organization(db, product=product) or await was_product_synced_to_inhyma(db, product.id):
        await sync_product_to_inhyma(
            db, product, event_type="product.updated", actor_id=current_user.id, is_active=False
        )
    return build_success_response(data=data, request_id=request.state.request_id)


@router.delete("/{product_id}", summary="Delete a product")
async def delete_product(
    product_id: uuid.UUID,
    request: Request,
    service: ProductService = Depends(get_product_service),
    current_user: CurrentUser = Depends(require_permission("product.delete")),
    audit_service: AuditService = Depends(get_audit_service),
    db: AsyncSession = Depends(get_db_session),
    dispatcher: EventDispatcher = Depends(get_event_dispatcher),
) -> dict:
    """Soft-delete a product."""
    prod_for_deact = None
    should_sync_inhyma = False
    try:
        prod_for_deact = await service.get_by_id_or_raise(product_id)
        should_sync_inhyma = bool(
            await is_inhyma_organization(db, product=prod_for_deact)
            or await was_product_synced_to_inhyma(db, product_id)
        )
    except Exception:
        prod_for_deact = None

    await service.delete(product_id)

    if prod_for_deact is not None and should_sync_inhyma:
        try:
            await sync_product_to_inhyma(
                db, prod_for_deact, event_type="product.deleted", actor_id=current_user.id, is_active=False
            )
        except Exception as exc:
            logger.warning("Inhyma sync failed after delete for product %s: %s", product_id, exc)
    await _record_action(
        audit_service=audit_service,
        request=request,
        action=AuditAction.DELETE,
        actor=current_user,
        entity_id=product_id,
        description="Deleted product.",
    )
    await _publish_product_event(
        db=db,
        dispatcher=dispatcher,
        event_type="product.deleted",
        product_id=product_id,
        user_id=current_user.id,
        changes={},
    )
    return build_success_response(data={"deleted": True}, request_id=request.state.request_id)