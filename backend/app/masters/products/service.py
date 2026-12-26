"""
Product Service.

Business logic for product CRUD: cross-master foreign-key validation
(category, sub-category consistency, brand, HSN, UOM, secondary UOM),
code uniqueness, cache invalidation, and CSV/Excel import/export
orchestration. The richest service in Master Data, since Product is the
master every other module will ultimately consume.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import case, or_, select

from app.cache.manager import CacheManager
from app.common.list_query import ListQueryParams
from app.core.constants import RecordStatus
from app.core.exceptions import BadRequestException, ConflictException, NotFoundException
from app.masters.brands.repository import BrandRepository
from app.masters.hsn.repository import HsnRepository
from app.masters.import_export import (
    ImportSummary,
    build_csv_export,
    build_excel_export,
    model_to_dict,
    parse_rows_from_file,
    run_import,
    update_record_fields,
)
from app.masters.product_categories.repository import ProductCategoryRepository
from app.masters.product_sub_categories.repository import ProductSubCategoryRepository
from app.masters.products.constants import DROPDOWN_CACHE_NAME, EXPORT_HEADERS
from app.masters.products.models import Product
from app.masters.products.repository import ProductRepository
from app.masters.products.validators import validate_product_row
from app.masters.uom.repository import UomRepository
from app.planning.ws_manager import notify_source_record_changed, refresh_planning_cells_for_record


class ProductService:
    """Orchestrates product management on top of :class:`ProductRepository`."""

    not_found_message = "Product not found."

    def __init__(
        self,
        repository: ProductRepository,
        category_repository: ProductCategoryRepository,
        sub_category_repository: ProductSubCategoryRepository,
        brand_repository: BrandRepository,
        hsn_repository: HsnRepository,
        uom_repository: UomRepository,
        cache_manager: CacheManager,
    ) -> None:
        """Bind this service to its own repository, every referenced master's repository, and the cache manager."""
        self.repository = repository
        self.category_repository = category_repository
        self.sub_category_repository = sub_category_repository
        self.brand_repository = brand_repository
        self.hsn_repository = hsn_repository
        self.uom_repository = uom_repository
        self.cache_manager = cache_manager

    async def get_by_id_or_raise(self, product_id: uuid.UUID) -> Product:
        """Fetch a product by ID or raise :class:`NotFoundException`."""
        product = await self.repository.get_by_id(product_id)
        if product is None:
            raise NotFoundException(self.not_found_message)
        if product.hsn_id:
            hsn = await self.hsn_repository.get_by_id(product.hsn_id)
            if hsn:
                product.hsn_code = hsn.code
        await self.repository.attach_planning_supplier_info([product])
        return product

    async def list_paginated(
        self, query: ListQueryParams, *, light: bool = False
    ) -> tuple[list[Product], int]:
        """Return a page of products matching the given search/sort/filter parameters.

        With ``light=True`` the heavy ``images`` column is deferred (never read
        from the DB) and an ``images_omitted`` flag tells clients whether photos
        exist, to be fetched via the single-product endpoint on demand.
        """
        if light:
            from sqlalchemy import String, cast, func
            from sqlalchemy.orm import defer
            from sqlalchemy.orm.attributes import set_committed_value

            products, total = await self.repository.paginated_list(
                query,
                load_options=(defer(Product.images),),
                extra_columns=(
                    (func.length(cast(Product.images, String)) > 4).label("images_omitted"),
                ),
            )
            for p in products:
                set_committed_value(p, "images", None)
        else:
            products, total = await self.repository.paginated_list(query)
        hsn_ids = {p.hsn_id for p in products if p.hsn_id}
        if hsn_ids:
            from sqlalchemy import select
            from app.masters.hsn.models import HsnCode

            hsn_res = await self.repository.session.execute(
                select(HsnCode.id, HsnCode.code).where(HsnCode.id.in_(hsn_ids))
            )
            hsns_map = {row.id: row.code for row in hsn_res.all()}
            for p in products:
                if p.hsn_id and p.hsn_id in hsns_map:
                    p.hsn_code = hsns_map[p.hsn_id]
        await self.repository.attach_planning_supplier_info(products)
        return products, total

    async def list_all_cached(self) -> list[Product]:
        """Return every active product, using the shared dropdown cache."""
        cached = await self.cache_manager.get_dropdown(DROPDOWN_CACHE_NAME)
        if cached is not None:
            return cached
        products = await self.repository.list_all()
        hsn_ids = {p.hsn_id for p in products if p.hsn_id}
        if hsn_ids:
            from sqlalchemy import select
            from app.masters.hsn.models import HsnCode

            hsn_res = await self.repository.session.execute(
                select(HsnCode.id, HsnCode.code).where(HsnCode.id.in_(hsn_ids))
            )
            hsns_map = {row.id: row.code for row in hsn_res.all()}
            for p in products:
                if p.hsn_id and p.hsn_id in hsns_map:
                    p.hsn_code = hsns_map[p.hsn_id]
        await self.repository.attach_planning_supplier_info(products)
        await self.cache_manager.set_dropdown(DROPDOWN_CACHE_NAME, products)
        return products

    async def search_product_names(self, search: str | None = None, limit: int = 25) -> list[dict[str, str]]:
        """Return lightweight product name suggestions matching search term anywhere in the name/code."""
        from sqlalchemy import or_, select
        stmt = (
            select(Product.id, Product.product_name_tally, Product.product_name, Product.product_code)
            .where(Product.deleted_at.is_(None))
        )
        if search and search.strip():
            term = search.strip()
            pattern = f"%{term}%"
            stmt = stmt.where(
                or_(
                    Product.product_name_tally.ilike(pattern),
                    Product.product_name.ilike(pattern),
                    Product.product_code.ilike(pattern),
                )
            )
        stmt = stmt.order_by(Product.product_name_tally.asc()).limit(limit)
        res = await self.repository.session.execute(stmt)
        rows = res.all()
        return [
            {
                "id": str(r.id),
                "name": r.product_name_tally or r.product_name or "",
                "code": r.product_code or "",
            }
            for r in rows
        ]

    async def list_products_lookup(self, limit: int = 1000) -> list[dict[str, str]]:
        """Return lightweight active products {id, name, product_name, product_code} for fast UI lookups."""
        from sqlalchemy import select
        stmt = (
            select(Product.id, Product.product_name_tally, Product.product_name, Product.product_code)
            .where(Product.deleted_at.is_(None))
            .where(Product.status == "active")
            .order_by(Product.product_name_tally.asc())
            .limit(limit)
        )
        res = await self.repository.session.execute(stmt)
        rows = res.all()
        return [
            {
                "id": str(r.id),
                "name": r.product_name or r.product_name_tally or "",
                "product_name": r.product_name or r.product_name_tally or "",
                "product_code": r.product_code or "",
                "code": r.product_code or "",
            }
            for r in rows
        ]

    async def _invalidate_cache(self) -> None:
        """Invalidate the products dropdown cache after any mutation."""
        await self.cache_manager.invalidate_dropdown(DROPDOWN_CACHE_NAME)

    async def _validate_references(self, field_values: dict[str, Any]) -> None:
        """Validate every foreign key present in ``field_values`` against its owning master."""
        category_id = field_values.get("category_id")
        if category_id is not None:
            if await self.category_repository.get_by_id(category_id) is None:
                raise BadRequestException("The specified product category does not exist.")

        sub_category_id = field_values.get("sub_category_id")
        if sub_category_id is not None:
            sub_category = await self.sub_category_repository.get_by_id(sub_category_id)
            if sub_category is None:
                raise BadRequestException("The specified product sub-category does not exist.")
            if category_id is not None and sub_category.category_id != category_id:
                raise BadRequestException("The specified sub-category does not belong to the specified category.")

        brand_id = field_values.get("brand_id")
        if brand_id is not None and await self.brand_repository.get_by_id(brand_id) is None:
            raise BadRequestException("The specified brand does not exist.")

        hsn_id = field_values.get("hsn_id")
        if hsn_id is not None and await self.hsn_repository.get_by_id(hsn_id) is None:
            raise BadRequestException("The specified HSN code does not exist.")

        uom_id = field_values.get("uom_id")
        if uom_id is not None and await self.uom_repository.get_by_id(uom_id) is None:
            raise BadRequestException("The specified unit of measurement does not exist.")

        secondary_uom_id = field_values.get("secondary_uom_id")
        if secondary_uom_id is not None:
            if await self.uom_repository.get_by_id(secondary_uom_id) is None:
                raise BadRequestException("The specified secondary unit of measurement does not exist.")
            if uom_id is not None and secondary_uom_id == uom_id:
                raise BadRequestException("The secondary unit of measurement must differ from the primary unit.")

        supplier_id = field_values.get("supplier_id")
        if supplier_id is not None:
            from app.suppliers.models import Supplier
            stmt_s = select(Supplier.id).where(Supplier.id == supplier_id).limit(1)
            if (await self.repository.session.execute(stmt_s)).scalar_one_or_none() is None:
                field_values["supplier_id"] = None

    async def create(self, **field_values: Any) -> Product:
        """Create a new product, validating code uniqueness if provided, and foreign-key references."""
        from app.common.trash_conflict import check_trash_or_duplicate
        from app.masters.products.models import Product

        product_code = field_values.get("product_code")
        if product_code and str(product_code).strip():
            clean_code = str(product_code).strip()
            field_values["product_code"] = clean_code
        else:
            clean_code = None
            field_values["product_code"] = None

        p_tally = field_values.get("product_name_tally")
        p_name = field_values.get("product_name")
        if p_tally and not p_name:
            field_values["product_name"] = p_tally
            p_name = p_tally
        elif p_name and not p_tally:
            field_values["product_name_tally"] = p_name

        await check_trash_or_duplicate(
            self.repository.session,
            Product,
            entity_type="Product",
            name=p_name,
            code=clean_code,
            name_field="product_name_tally",
            code_field="product_code",
            name_only_check_trash=True,
        )
        await self._validate_references(field_values)

        # Validate Packaging Gross Weight (kg) is mandatory and > 0
        gross_wt = field_values.get("packaging_gross_weight")
        if gross_wt is None or float(gross_wt) <= 0:
            raise BadRequestException("Packaging Gross Weight (kg) is required and must be greater than 0.")

        if field_values.get("weight") is None:
            field_values["weight"] = gross_wt

        # Auto-compute CBM if dimensions present, or validate explicit CBM
        l = field_values.get("length_cm") or field_values.get("length")
        w = field_values.get("width_cm") or field_values.get("width")
        h = field_values.get("height_cm") or field_values.get("height")
        if (field_values.get("packaging_unit_cbm") is None or float(field_values.get("packaging_unit_cbm", 0) or 0) <= 0) and (
            l is not None and w is not None and h is not None and float(l) > 0 and float(w) > 0 and float(h) > 0
        ):
            field_values["packaging_unit_cbm"] = round((float(l) * float(w) * float(h)) / 1000000.0, 6)

        cbm = field_values.get("packaging_unit_cbm")
        if cbm is None or float(cbm) <= 0:
            raise BadRequestException("Packaging Unit CBM is required (provide Length, Width, Height to calculate automatically or provide Packaging Unit CBM directly).")

        # Auto-inherit refund_vat_percent and purchase_vat_percent from HSN if not explicitly set
        hsn_id = field_values.get("hsn_id")
        hsn_obj = None
        if hsn_id:
            hsn_obj = await self.hsn_repository.get_by_id(hsn_id)
            if hsn_obj:
                if (field_values.get("purchase_vat_percent") is None or float(field_values.get("purchase_vat_percent", 0) or 0) <= 0) and getattr(hsn_obj, "purchase_vat_percent", None) is not None:
                    field_values["purchase_vat_percent"] = hsn_obj.purchase_vat_percent
                if (field_values.get("refund_vat_percent") is None or float(field_values.get("refund_vat_percent", 0) or 0) <= 0) and getattr(hsn_obj, "refund_vat_percent", None) is not None:
                    field_values["refund_vat_percent"] = hsn_obj.refund_vat_percent

        if field_values.get("purchase_vat_percent") is None:
            field_values["purchase_vat_percent"] = 0.0

        if field_values.get("refund_vat_percent") is None:
            field_values["refund_vat_percent"] = 0.0

        if "organization_ids" in field_values and field_values["organization_ids"] is not None:
            field_values["organization_ids"] = [str(x) for x in field_values["organization_ids"]]

        product = await self.repository.create(**field_values)
        if product.supplier_id:
            await self._sync_supplier_link(product.id, product.supplier_id)
        await self._invalidate_cache()
        return product

    async def _sync_supplier_link(self, product_id: uuid.UUID, supplier_id: uuid.UUID | None) -> None:
        """Ensure SupplierProductLink exists for this primary supplier."""
        if not supplier_id:
            return
        from app.suppliers.models import SupplierProductLink, Supplier

        stmt_s = select(Supplier.id).where(Supplier.id == supplier_id).limit(1)
        if (await self.repository.session.execute(stmt_s)).scalar_one_or_none() is None:
            return

        stmt = select(SupplierProductLink).where(
            SupplierProductLink.product_id == product_id,
            SupplierProductLink.supplier_id == supplier_id,
        )
        res = await self.repository.session.execute(stmt)
        if res.scalar_one_or_none() is None:
            link = SupplierProductLink(
                product_id=product_id,
                supplier_id=supplier_id,
            )
            self.repository.session.add(link)
            try:
                await self.repository.session.flush()
            except Exception:
                pass

    async def update(
        self,
        product_id: uuid.UUID,
        *,
        defer_planning_refresh: bool = False,
        **field_values: Any,
    ) -> Product:
        """Update an existing product, validating code uniqueness and every foreign-key reference."""
        from app.common.trash_conflict import check_trash_or_duplicate
        from app.masters.products.models import Product

        product = await self.get_by_id_or_raise(product_id)
        if "product_name_tally" in field_values and "product_name" not in field_values:
            field_values["product_name"] = field_values["product_name_tally"]
        elif "product_name" in field_values and "product_name_tally" not in field_values:
            field_values["product_name_tally"] = field_values["product_name"]

        product_code = field_values.get("product_code")
        p_name = field_values.get("product_name_tally") or field_values.get("product_name")

        code_changed = product_code and product_code.strip().lower() != (product.product_code or "").strip().lower()
        name_changed = p_name and p_name.strip().lower() != (product.product_name_tally or product.product_name or "").strip().lower()

        if code_changed or name_changed:
            await check_trash_or_duplicate(
                self.repository.session,
                Product,
                entity_type="Product",
                name=p_name if name_changed else None,
                code=product_code if code_changed else None,
                name_field="product_name_tally",
                code_field="product_code",
                exclude_id=product_id,
                name_only_check_trash=True,
            )

        # Only validate foreign keys that were actually supplied & changed (while still enforcing
        # cross-field invariants for category/sub_category and uom/secondary_uom).
        fk_to_validate: dict[str, Any] = {}
        cat_changed = "category_id" in field_values and field_values["category_id"] != product.category_id
        sub_changed = "sub_category_id" in field_values and field_values["sub_category_id"] != product.sub_category_id
        if cat_changed:
            fk_to_validate["category_id"] = field_values["category_id"]
        if sub_changed or (cat_changed and product.sub_category_id is not None):
            fk_to_validate["sub_category_id"] = field_values.get("sub_category_id", product.sub_category_id)
            if "category_id" not in fk_to_validate:
                fk_to_validate["category_id"] = field_values.get("category_id", product.category_id)
        for fk_key in ("brand_id", "hsn_id", "supplier_id"):
            if fk_key in field_values and field_values[fk_key] != getattr(product, fk_key):
                fk_to_validate[fk_key] = field_values[fk_key]
        uom_changed = "uom_id" in field_values and field_values["uom_id"] != product.uom_id
        sec_uom_changed = "secondary_uom_id" in field_values and field_values["secondary_uom_id"] != product.secondary_uom_id
        if uom_changed:
            fk_to_validate["uom_id"] = field_values["uom_id"]
        if sec_uom_changed or (uom_changed and product.secondary_uom_id is not None):
            fk_to_validate["secondary_uom_id"] = field_values.get("secondary_uom_id", product.secondary_uom_id)
            if "uom_id" not in fk_to_validate:
                fk_to_validate["uom_id"] = field_values.get("uom_id", product.uom_id)

        if fk_to_validate:
            await self._validate_references(fk_to_validate)
            if "supplier_id" in fk_to_validate:
                field_values["supplier_id"] = fk_to_validate["supplier_id"]

        # Auto-compute CBM only when dimensions are updated and an explicit manual CBM wasn't provided
        dim_keys = ("length_cm", "width_cm", "height_cm", "length", "width", "height")
        if any(k in field_values for k in dim_keys) and not (
            "packaging_unit_cbm" in field_values
            and field_values["packaging_unit_cbm"] is not None
            and float(field_values["packaging_unit_cbm"]) > 0
        ):
            l = field_values.get("length_cm") if "length_cm" in field_values else (field_values.get("length") or product.length_cm or product.length)
            w = field_values.get("width_cm") if "width_cm" in field_values else (field_values.get("width") or product.width_cm or product.width)
            h = field_values.get("height_cm") if "height_cm" in field_values else (field_values.get("height") or product.height_cm or product.height)
            if l is not None and w is not None and h is not None and float(l) > 0 and float(w) > 0 and float(h) > 0:
                field_values["packaging_unit_cbm"] = round((float(l) * float(w) * float(h)) / 1000000.0, 6)

        if "organization_ids" in field_values and field_values["organization_ids"] is not None:
            field_values["organization_ids"] = [str(x) for x in field_values["organization_ids"]]

        if field_values:
            await self.repository.update(product, **field_values)
            if "supplier_id" in field_values and field_values["supplier_id"]:
                await self._sync_supplier_link(product.id, field_values["supplier_id"])
        await self._invalidate_cache()
        if not defer_planning_refresh:
            # Best-effort, never raises: tells any already-open Shipment
            # Planning tab whose ITEM column (or any other LINKED_LOOKUP/
            # AGGREGATE column) is linked to this exact product to refresh it
            # live, instead of only picking up the change on next reload.
            await notify_source_record_changed("product", product.id)
            # Persist the actual recomputed values into every affected
            # Planning cell's stored value (not just notify already-open
            # tabs) -- this is what lets a grid load stay a plain read with
            # zero computation, per the store-on-write architecture (see
            # PlanningService.recompute_and_store_cells_referencing_record).
            # Uses THIS request's own session so the cell refresh commits
            # together with the product edit itself.
            await refresh_planning_cells_for_record(self.repository.session, "product", product.id)
        return product

    async def activate(self, product_id: uuid.UUID) -> Product:
        """Set a product's status to ACTIVE."""
        return await self.update(product_id, status=RecordStatus.ACTIVE)

    async def bulk_activate(self, product_ids: list[uuid.UUID]) -> list[Product]:
        """Bulk activate multiple products in high-speed batch operation."""
        if not product_ids:
            return []
        from sqlalchemy import update
        from app.masters.products.models import Product

        stmt = (
            update(Product)
            .where(Product.id.in_(product_ids), Product.deleted_at.is_(None))
            .values(
                status=RecordStatus.ACTIVE,
                version=Product.version + 1,
                updated_at=datetime.now(timezone.utc),
            )
            .returning(Product)
        )
        res = await self.repository.session.execute(stmt)
        products = list(res.scalars().all())
        for p in products:
            await refresh_planning_cells_for_record(self.repository.session, "product", p.id)
        await self.repository.session.commit()
        await self._invalidate_cache()
        for p in products:
            await notify_source_record_changed("product", p.id)
        return products

    async def deactivate(self, product_id: uuid.UUID) -> Product:
        """Set a product's status to INACTIVE only if stock is zero."""
        product = await self.get_by_id_or_raise(product_id)
        if getattr(product, "current_stock", 0) != 0:
            raise BadRequestException("Product cannot be set to Inactive when current stock is non-zero.")
        return await self.update(product_id, status=RecordStatus.INACTIVE)

    async def bulk_deactivate(self, product_ids: list[uuid.UUID]) -> list[Product]:
        """Bulk deactivate multiple products in high-speed batch operation, ensuring stock is zero."""
        if not product_ids:
            return []
        from sqlalchemy import select, update
        from app.masters.products.models import Product

        # Validate that no selected product has current_stock != 0
        chk_stmt = select(Product.id, Product.product_name, Product.current_stock).where(
            Product.id.in_(product_ids),
            Product.deleted_at.is_(None),
            Product.current_stock != 0,
        )
        has_stock = (await self.repository.session.execute(chk_stmt)).all()
        if has_stock:
            bad_names = ", ".join(f"'{r[1]}' (Stock: {r[2]})" for r in has_stock[:3])
            raise BadRequestException(f"Cannot deactivate products with non-zero stock: {bad_names}")

        stmt = (
            update(Product)
            .where(Product.id.in_(product_ids), Product.deleted_at.is_(None))
            .values(
                status=RecordStatus.INACTIVE,
                version=Product.version + 1,
                updated_at=datetime.now(timezone.utc),
            )
            .returning(Product)
        )
        res = await self.repository.session.execute(stmt)
        products = list(res.scalars().all())
        for p in products:
            await refresh_planning_cells_for_record(self.repository.session, "product", p.id)
        await self.repository.session.commit()
        await self._invalidate_cache()
        for p in products:
            await notify_source_record_changed("product", p.id)
        return products

    async def delete(self, product_id: uuid.UUID) -> None:
        """Soft-delete a product, requiring status to be Inactive and stock = 0."""
        product = await self.get_by_id_or_raise(product_id)
        if product.status != RecordStatus.INACTIVE:
            raise BadRequestException("Product deletion is allowed only if status is Inactive.")
        if getattr(product, "current_stock", 0) != 0:
            raise BadRequestException("Product deletion is allowed only if stock is Zero.")
        if await self.repository.is_referenced(product_id):
            raise ConflictException("This product cannot be deleted because it is referenced elsewhere.")
        await self.repository.delete(product)
        await self._invalidate_cache()
        # A deleted product can still affect Planning: any AGGREGATE
        # column filtering on status (e.g. "count of active products in
        # category X") may need its stored count/sum to drop, and any
        # cell still explicitly linked to this now-deleted product should
        # reflect that it's gone rather than keep showing stale data.
        await notify_source_record_changed("product", product_id)
        await refresh_planning_cells_for_record(self.repository.session, "product", product_id)

    # ------------------------------------------------------------------
    # Import / Export
    # ------------------------------------------------------------------

    async def import_file(self, filename: str, raw_bytes: bytes, *, update_existing: bool = False) -> ImportSummary:
        """Validate and import products from an uploaded CSV/XLSX file."""
        rows = parse_rows_from_file(filename, raw_bytes)

        # Lookup maps for clean human-readable duplicate comparison (resolved names, zero UUIDs)
        categories_map = {str(c.id): c.name for c in await self.category_repository.list(limit=2000)}
        sub_categories_map = {str(sc.id): sc.name for sc in await self.sub_category_repository.list(limit=3000)}
        brands_map = {str(b.id): b.name for b in await self.brand_repository.list(limit=2000)}
        hsns_map = {str(h.id): h.code for h in await self.hsn_repository.list(limit=2000)}
        uoms_map = {str(u.id): (u.short_name or u.name or u.code) for u in await self.uom_repository.list(limit=2000)}

        from app.suppliers.models import Supplier
        sup_rows = (await self.repository.session.execute(select(Supplier.id, Supplier.company_name, Supplier.brand_description).where(Supplier.deleted_at.is_(None)))).all()
        suppliers_map = {
            str(r.id): (r.brand_description.strip() if r.brand_description and r.brand_description.strip() else r.company_name)
            for r in sup_rows
        }

        def _serialize_for_compare(p: Product) -> dict[str, Any]:
            return {
                "Product Name (As Per Tally)": p.product_name_tally or p.product_name or "—",
                "Product Code": p.product_code or "—",
                "Brand": brands_map.get(str(p.brand_id), "—") if p.brand_id else "—",
                "Category": categories_map.get(str(p.category_id), "—") if p.category_id else "—",
                "Sub Category": sub_categories_map.get(str(p.sub_category_id), "—") if p.sub_category_id else "—",
                "Supplier Brand": suppliers_map.get(str(p.supplier_id), "—") if p.supplier_id else "—",
                "HSN Code": hsns_map.get(str(p.hsn_id), "—") if p.hsn_id else "—",
                "UOM": uoms_map.get(str(p.uom_id), "—") if p.uom_id else "—",
                "Pack. Qty": p.packaging_quantity if p.packaging_quantity is not None else "—",
                "Pack. Net Weight": p.packaging_net_weight if p.packaging_net_weight is not None else "—",
                "Pack. Gross Weight": p.packaging_gross_weight if p.packaging_gross_weight is not None else "—",
                "Length (cm)": getattr(p, "length_cm", None) or getattr(p, "length", "—") or "—",
                "Width (cm)": getattr(p, "width_cm", None) or getattr(p, "width", "—") or "—",
                "Height (cm)": getattr(p, "height_cm", None) or getattr(p, "height", "—") or "—",
                "Pack. Unit CBM": p.packaging_unit_cbm if p.packaging_unit_cbm is not None else "—",
                "Refund VAT %": p.refund_vat_percent if p.refund_vat_percent is not None else "—",
                "Compliance & License Requirements": p.license_certificate_required or "—",
                "Status": (p.status.value if hasattr(p.status, "value") else str(p.status or "active")).capitalize(),
            }

        async def _create(field_values: dict[str, Any]) -> Product | tuple[str, Product]:
            category_code = field_values.pop("category_code")
            sub_category_code = field_values.pop("sub_category_code", None)
            brand_code = field_values.pop("brand_code", None)
            hsn_code = field_values.pop("hsn_code", None)
            uom_code = field_values.pop("uom_code")
            secondary_uom_code = field_values.pop("secondary_uom_code", None)

            supplier_name = field_values.pop("supplier_name", None)
            if supplier_name:
                clean_sup = supplier_name.strip()
                stmt_sup = (
                    select(Supplier)
                    .where(
                        or_(
                            Supplier.brand_description.ilike(clean_sup),
                            Supplier.company_name.ilike(clean_sup),
                            Supplier.brand_description.ilike(f"{clean_sup}%"),
                            Supplier.company_name.ilike(f"{clean_sup}%"),
                        ),
                        Supplier.deleted_at.is_(None),
                    )
                    .order_by(
                        case(
                            (Supplier.brand_description.ilike(clean_sup), 1),
                            (Supplier.company_name.ilike(clean_sup), 2),
                            (Supplier.brand_description.ilike(f"{clean_sup}%"), 3),
                            (Supplier.company_name.ilike(f"{clean_sup}%"), 4),
                            else_=5,
                        )
                    )
                )
                res_sup = await self.repository.session.execute(stmt_sup)
                found_supplier = res_sup.scalars().first()
                if found_supplier:
                    field_values["supplier_id"] = found_supplier.id

            category = await self.category_repository.get_by_code(category_code)
            if category is None:
                cat_list = await self.category_repository.list(limit=500)
                category = next((c for c in cat_list if c.code.lower() == category_code.lower() or c.name.lower() == category_code.lower()), None)
            if category is None:
                raise BadRequestException(f"Category '{category_code}' does not exist in Category Master.")
            field_values["category_id"] = category.id

            if sub_category_code:
                sub_cats = await self.sub_category_repository.list(limit=1000)
                # First match under this category
                sub_category = next(
                    (sc for sc in sub_cats if sc.category_id == category.id and (sc.code.lower() == sub_category_code.lower() or sc.name.lower() == sub_category_code.lower())),
                    None
                )
                if sub_category is None:
                    # Fallback to any subcategory by code or name
                    sub_category = await self.sub_category_repository.get_by_code(sub_category_code)
                    if sub_category is None:
                        sub_category = next((sc for sc in sub_cats if sc.code.lower() == sub_category_code.lower() or sc.name.lower() == sub_category_code.lower()), None)
                if sub_category is None:
                    raise BadRequestException(f"Sub Category '{sub_category_code}' does not exist in Sub Category Master.")
                if sub_category.category_id != category.id:
                    existing_sub_under_cat = next(
                        (sc for sc in sub_cats if sc.category_id == category.id and sc.name.lower() == sub_category.name.lower()),
                        None
                    )
                    if existing_sub_under_cat is not None:
                        sub_category = existing_sub_under_cat
                    else:
                        sub_category = await self.sub_category_repository.create(
                            name=sub_category.name,
                            category_id=category.id,
                            status=RecordStatus.ACTIVE,
                        )
                field_values["sub_category_id"] = sub_category.id

            if brand_code:
                brand = await self.brand_repository.get_by_code(brand_code)
                if brand is None:
                    brands = await self.brand_repository.list(limit=500)
                    brand = next((b for b in brands if b.code.lower() == brand_code.lower() or b.name.lower() == brand_code.lower()), None)
                if brand is None:
                    raise BadRequestException(f"Brand '{brand_code}' does not exist in Brand Master.")
                field_values["brand_id"] = brand.id

            if hsn_code:
                hsn = await self.hsn_repository.get_by_code(hsn_code)
                if hsn is None:
                    hsns = await self.hsn_repository.list(limit=1000)
                    hsn = next((h for h in hsns if h.code.lower() == str(hsn_code).lower()), None)
                if hsn is None:
                    raise BadRequestException(f"HSN Code '{hsn_code}' does not exist in HSN Master.")
                field_values["hsn_id"] = hsn.id
                if (field_values.get("purchase_vat_percent") is None or float(field_values.get("purchase_vat_percent", 0) or 0) <= 0) and getattr(hsn, "purchase_vat_percent", None) is not None:
                    field_values["purchase_vat_percent"] = hsn.purchase_vat_percent
                if (field_values.get("refund_vat_percent") is None or float(field_values.get("refund_vat_percent", 0) or 0) <= 0) and getattr(hsn, "refund_vat_percent", None) is not None:
                    field_values["refund_vat_percent"] = hsn.refund_vat_percent

            uom = await self.uom_repository.get_by_code(uom_code)
            if uom is None:
                uoms = await self.uom_repository.list(limit=500)
                uom = next((u for u in uoms if u.code.lower() == uom_code.lower() or u.name.lower() == uom_code.lower() or (u.short_name and u.short_name.lower() == uom_code.lower())), None)
            if uom is None:
                raise BadRequestException(f"UOM '{uom_code}' does not exist in UOM Master.")
            field_values["uom_id"] = uom.id

            raw_product_code = field_values.get("product_code")
            product_name = (field_values.get("product_name_tally") or field_values.get("product_name") or "").strip()
            clean_name_key = product_name.lower().replace(" ", "").replace("-", "")
            clean_code_key = (raw_product_code or "").strip().lower()

            if clean_name_key in seen_names:
                raise ConflictException(
                    f"Product '{product_name}' appears multiple times in the import file (in-file duplicate)."
                )
            if clean_code_key and clean_code_key in seen_codes:
                raise ConflictException(
                    f"Product Code '{raw_product_code}' appears multiple times in the import file (in-file duplicate)."
                )

            # Check if Product Code already exists in DB (including Trash)
            existing_code = None
            if raw_product_code:
                code_res = await self.repository.session.execute(
                    select(Product).where(Product.product_code == raw_product_code)
                )
                existing_code = code_res.scalars().first()
                if existing_code is not None and existing_code.deleted_at is not None:
                    if raw_product_code.startswith("AUTO-"):
                        raw_product_code = f"AUTO-{uuid.uuid4().hex[:8].upper()}"
                        field_values["product_code"] = raw_product_code
                        clean_code_key = raw_product_code.lower()
                        existing_code = None
                    else:
                        raise ConflictException(
                            f"Product Code '{raw_product_code}' already exists in Trash — restore or purge it first."
                        )

            # Check if active Product Name already exists in DB (exclude soft-deleted Trash rows)
            existing_dup = None
            if product_name:
                stmt_dup = select(Product).where(
                    Product.deleted_at.is_(None),
                    or_(
                        Product.product_name_tally.ilike(product_name),
                        Product.product_name.ilike(product_name),
                    ),
                )
                res_dup = await self.repository.session.execute(stmt_dup)
                existing_dup = res_dup.scalars().first()

            # UPDATE EXISTING MODE:
            target_prod = existing_code if existing_code is not None else existing_dup
            if update_existing and target_prod is not None:
                skip_keys = set()
                if raw_product_code and raw_product_code.startswith("AUTO-"):
                    skip_keys.add("product_code")
                has_changes, update_kwargs = update_record_fields(target_prod, field_values, skip_fields=skip_keys)
                if has_changes and update_kwargs:
                    await self.repository.update(target_prod, **update_kwargs)
                    if "supplier_id" in update_kwargs and update_kwargs["supplier_id"]:
                        await self._sync_supplier_link(target_prod.id, update_kwargs["supplier_id"])
                    await notify_source_record_changed("product", target_prod.id)
                    await refresh_planning_cells_for_record(self.repository.session, "product", target_prod.id)
                seen_names.add(clean_name_key)
                if clean_code_key:
                    seen_codes.add(clean_code_key)
                if not has_changes:
                    return ("unchanged", target_prod)
                return ("updated", target_prod)

            if existing_dup is not None:
                raise ConflictException(
                    f"Product '{product_name}' already exists in Product Master (Code: {existing_dup.product_code}) — duplicate skipped.",
                    details={"existing": _serialize_for_compare(existing_dup)},
                )

            if existing_code is not None:
                raise ConflictException(
                    f"Product Code '{raw_product_code}' already exists in Product Master (used by '{existing_code.product_name_tally or existing_code.product_name}') — duplicate skipped.",
                    details={"existing": _serialize_for_compare(existing_code)},
                )

            if not field_values.get("packaging_quantity"):
                field_values["packaging_quantity"] = 1
            if not field_values.get("packaging_gross_weight"):
                field_values["packaging_gross_weight"] = 1.0
            if not field_values.get("weight"):
                field_values["weight"] = field_values["packaging_gross_weight"]
            if not field_values.get("packaging_unit_cbm"):
                field_values["packaging_unit_cbm"] = 0.001

            created_prod = await self.repository.create(**field_values)
            if "supplier_id" in field_values and field_values["supplier_id"]:
                await self._sync_supplier_link(created_prod.id, field_values["supplier_id"])
            seen_names.add(clean_name_key)
            if clean_code_key:
                seen_codes.add(clean_code_key)
            return created_prod

        seen_names: set[str] = set()
        seen_codes: set[str] = set()
        summary = await run_import(
            rows,
            row_validator=validate_product_row,
            row_creator=_create,
            session=self.repository.session,
        )
        await self._invalidate_cache()
        return summary

    async def export_file(self, file_format: str) -> bytes:
        """Export every product (active and inactive) to CSV or XLSX bytes with clean, resolved business headers matching UI sequence."""
        from app.masters.company_list.models import MasterCompany

        products = await self.repository.list_all(active_only=False)

        # Batch resolve lookup names
        categories = {str(c.id): c.name for c in await self.category_repository.list(limit=2000)}
        sub_categories = {str(sc.id): sc.name for sc in await self.sub_category_repository.list(limit=3000)}
        brands = {str(b.id): b.name for b in await self.brand_repository.list(limit=2000)}
        hsns = {str(h.id): h.code for h in await self.hsn_repository.list(limit=2000)}
        uoms = {str(u.id): (u.short_name or u.name or u.code) for u in await self.uom_repository.list(limit=2000)}

        # Suppliers lookup for Primary Supplier
        from app.suppliers.models import Supplier
        sup_res = await self.repository.session.execute(
            select(Supplier.id, Supplier.company_name, Supplier.brand_description).where(Supplier.deleted_at.is_(None))
        )
        suppliers_export_map = {
            str(row.id): (row.brand_description.strip() if row.brand_description and row.brand_description.strip() else row.company_name)
            for row in sup_res
        }

        # Organizations
        org_res = await self.repository.session.execute(select(MasterCompany.id, MasterCompany.name, MasterCompany.branches))
        orgs: dict[str, str] = {}
        branch_map: dict[str, str] = {}
        for row in org_res:
            orgs[str(row.id)] = row.name
            if row.branches and isinstance(row.branches, list):
                for b in row.branches:
                    if isinstance(b, dict) and "id" in b:
                        branch_map[str(b["id"])] = b.get("name", "")

        rows = []
        for p in products:
            l = getattr(p, "length_cm", None) or getattr(p, "length", None)
            w = getattr(p, "width_cm", None) or getattr(p, "width", None)
            h = getattr(p, "height_cm", None) or getattr(p, "height", None)
            status_str = p.status.value if hasattr(p.status, "value") else str(p.status)

            org_ids = p.organization_ids if (p.organization_ids and isinstance(p.organization_ids, list)) else ([str(p.organization_id)] if p.organization_id else [])
            org_names = [orgs.get(str(oid), "") for oid in org_ids if orgs.get(str(oid))]
            branch_ids = p.branch_ids if (p.branch_ids and isinstance(p.branch_ids, list)) else []
            branch_names = [branch_map.get(str(bid), "") for bid in branch_ids if branch_map.get(str(bid))]

            cbm_val = p.packaging_unit_cbm
            if cbm_val is None and l is not None and w is not None and h is not None:
                cbm_val = round((float(l) * float(w) * float(h)) / 1000000.0, 6)

            gross_wt = p.packaging_gross_weight if p.packaging_gross_weight is not None else p.weight

            rows.append({
                "Product Name (As Per Tally)": p.product_name_tally or p.product_name or "",
                "Product Code": p.product_code or "",
                "Brand": brands.get(str(p.brand_id), "") if p.brand_id else "",
                "Category": categories.get(str(p.category_id), "") if p.category_id else "",
                "Sub Category": sub_categories.get(str(p.sub_category_id), "") if p.sub_category_id else "",
                "Supplier Brand": suppliers_export_map.get(str(p.supplier_id), "") if p.supplier_id else "",
                "HSN Code": hsns.get(str(p.hsn_id), "") if p.hsn_id else "",
                "UOM": uoms.get(str(p.uom_id), "") if p.uom_id else "",
                "Organization": ", ".join(org_names),
                "Branches": ", ".join(branch_names),
                "Pack. Qty": float(p.packaging_quantity) if p.packaging_quantity is not None else "",
                "Pack. Net Weight": float(p.packaging_net_weight) if p.packaging_net_weight is not None else "",
                "Pack. Gross Weight": float(gross_wt) if gross_wt is not None else "",
                "Length (cm)": float(l) if l is not None else "",
                "Width (cm)": float(w) if w is not None else "",
                "Height (cm)": float(h) if h is not None else "",
                "Pack. Unit CBM": float(cbm_val) if cbm_val is not None else "",
                "Purchase VAT %": float(p.purchase_vat_percent) if p.purchase_vat_percent is not None else "",
                "Refund VAT %": float(p.refund_vat_percent) if p.refund_vat_percent is not None else "",
                "Compliance & License Requirements": p.license_certificate_required or "",
                "Specification": p.specification or p.description or "",
                "Status": status_str,
            })

        if file_format == "csv":
            return build_csv_export(EXPORT_HEADERS, rows)
        return build_excel_export(EXPORT_HEADERS, rows, sheet_title="Products")