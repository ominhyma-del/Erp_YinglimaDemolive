"""Product Repository. Query-specific extensions for ``products``."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import Any

from sqlalchemy import Select
from sqlalchemy.ext.asyncio import AsyncSession

from app.common.base_repository import BaseRepository
from app.masters.products.models import Product


class ProductRepository(BaseRepository[Product]):
    """Repository for product rows."""

    searchable_fields = ("product_code", "product_name", "product_name_tally", "product_name_invoice", "barcode")
    sortable_fields = ("product_code", "product_name", "created_at", "updated_at", "standard_price")
    filterable_fields = ("status", "category_id", "sub_category_id", "brand_id", "hsn_id", "uom_id", "organization_id", "has_images", "is_spare")

    def __init__(self, session: AsyncSession) -> None:
        """Bind to a DB session, operating on the ``Product`` model."""
        super().__init__(session, Product)

    def _apply_search(self, stmt: Select, term: str | None) -> Select:
        """
        Deep search matching product identity (code, name, tally, invoice, barcode,
        spec, description), space/hyphen normalized variants, linked category,
        linked sub-category, linked brand, linked HSN code, and primary/secondary
        supplier company name and brand description.
        """
        if not term:
            return stmt
        clean = term.strip()
        if not clean:
            return stmt
        pattern = f"%{clean}%"
        clean_norm = clean.replace(" ", "").replace("-", "").lower()
        clean_pattern = f"%{clean_norm}%"

        from sqlalchemy import exists, func, or_
        from app.masters.product_categories.models import ProductCategory
        from app.masters.product_sub_categories.models import ProductSubCategory
        from app.masters.brands.models import Brand
        from app.masters.hsn.models import HsnCode
        from app.masters.uom.models import UnitOfMeasurement
        from app.suppliers.models import Supplier, SupplierProductLink

        direct_columns = [
            Product.product_code,
            Product.product_name,
            Product.product_name_tally,
            Product.product_name_invoice,
            Product.barcode,
            Product.specification,
            Product.description,
        ]
        conditions: list[Any] = [col.ilike(pattern) for col in direct_columns]

        # Space/hyphen normalized matching on code and names
        conditions.append(func.lower(func.replace(func.replace(Product.product_code, " ", ""), "-", "")).like(clean_pattern))
        conditions.append(func.lower(func.replace(func.replace(Product.product_name, " ", ""), "-", "")).like(clean_pattern))
        conditions.append(func.lower(func.replace(func.replace(Product.product_name_tally, " ", ""), "-", "")).like(clean_pattern))

        # 1. Linked Category (Name / Code)
        conditions.append(
            exists().where(
                ProductCategory.id == Product.category_id,
                or_(ProductCategory.name.ilike(pattern), ProductCategory.code.ilike(pattern)),
            )
        )

        # 2. Linked Sub-Category (Name / Code)
        conditions.append(
            exists().where(
                ProductSubCategory.id == Product.sub_category_id,
                or_(ProductSubCategory.name.ilike(pattern), ProductSubCategory.code.ilike(pattern)),
            )
        )

        # 3. Linked Brand (Name / Code)
        conditions.append(
            exists().where(
                Brand.id == Product.brand_id,
                or_(Brand.name.ilike(pattern), Brand.code.ilike(pattern)),
            )
        )

        # 4. Linked HSN (Code / Description)
        conditions.append(
            exists().where(
                HsnCode.id == Product.hsn_id,
                or_(HsnCode.code.ilike(pattern), HsnCode.description.ilike(pattern)),
            )
        )

        # 5. Linked UOM (Name / Code / Short Name)
        conditions.append(
            exists().where(
                UnitOfMeasurement.id == Product.uom_id,
                or_(
                    UnitOfMeasurement.name.ilike(pattern),
                    UnitOfMeasurement.code.ilike(pattern),
                    UnitOfMeasurement.short_name.ilike(pattern),
                ),
            )
        )

        # 6. Primary Supplier (active / non-deleted)
        conditions.append(
            exists().where(
                Supplier.id == Product.supplier_id,
                Supplier.deleted_at.is_(None),
                or_(Supplier.company_name.ilike(pattern), Supplier.brand_description.ilike(pattern)),
            )
        )

        # 7. Secondary Quoting Suppliers (active / non-deleted)
        conditions.append(
            exists().where(
                SupplierProductLink.product_id == Product.id,
                Supplier.id == SupplierProductLink.supplier_id,
                Supplier.deleted_at.is_(None),
                or_(Supplier.company_name.ilike(pattern), Supplier.brand_description.ilike(pattern)),
            )
        )

        return stmt.where(or_(*conditions))

    def _apply_dynamic_filters(self, stmt: Select, filters: Any) -> Select:
        """Apply filters, matching organization_id against both single and multi-org fields, has_images, and is_spare."""
        if not filters:
            return stmt
        from sqlalchemy import String, and_, case, cast, func, or_, select
        from app.common.filtering import FilterParams
        from app.masters.product_categories.models import ProductCategory
        from app.masters.product_sub_categories.models import ProductSubCategory

        exact_copy = dict(filters.exact)
        org_id = exact_copy.pop("organization_id", None)
        has_images = exact_copy.pop("has_images", None)
        is_spare = exact_copy.pop("is_spare", None)

        filters_copy = FilterParams(exact=exact_copy, ranges=filters.ranges)
        stmt = super()._apply_dynamic_filters(stmt, filters_copy)

        if org_id is not None:
            org_str = str(org_id)
            stmt = stmt.where(
                or_(
                    Product.organization_id == org_id,
                    Product.organization_ids.cast(String).ilike(f"%{org_str}%"),
                )
            )
        if has_images is not None:
            is_true = str(has_images).lower() in ("true", "1", "yes")
            img_len = case(
                (
                    and_(
                        Product.images.is_not(None),
                        func.json_typeof(Product.images) == "array",
                    ),
                    func.json_array_length(Product.images),
                ),
                else_=0,
            )
            if is_true:
                stmt = stmt.where(img_len > 0)
            else:
                stmt = stmt.where(img_len == 0)
        if is_spare is not None:
            is_spare_bool = str(is_spare).lower() in ("true", "1", "yes")
            spare_cat_subq = select(ProductCategory.id).where(
                or_(ProductCategory.name.ilike("%spare%"), ProductCategory.name.ilike("%spae%"))
            )
            spare_subcat_subq = select(ProductSubCategory.id).where(
                or_(ProductSubCategory.name.ilike("%spare%"), ProductSubCategory.name.ilike("%spae%"))
            )
            spare_condition = or_(
                Product.category_id.in_(spare_cat_subq),
                and_(Product.sub_category_id.is_not(None), Product.sub_category_id.in_(spare_subcat_subq)),
                func.coalesce(Product.product_name, "").ilike("%spare%"),
                func.coalesce(Product.product_name, "").ilike("%spae%"),
                func.coalesce(Product.product_name_tally, "").ilike("%spare%"),
                func.coalesce(Product.product_name_invoice, "").ilike("%spare%"),
            )
            if is_spare_bool:
                stmt = stmt.where(spare_condition)
            else:
                stmt = stmt.where(~spare_condition)
        return stmt

    async def get_by_id(self, id_: uuid.UUID) -> Product | None:
        """Fetch a single product by primary key, with its primary supplier's name/city attached."""
        product = await super().get_by_id(id_)
        if product is not None:
            await self.attach_planning_supplier_info([product])
        return product

    async def get_by_ids(self, ids: list[uuid.UUID]) -> dict[uuid.UUID, Product]:
        """Fetch many products by primary key, with each one's primary supplier's name/city attached."""
        records_by_id = await super().get_by_ids(ids)
        if records_by_id:
            await self.attach_planning_supplier_info(list(records_by_id.values()))
        return records_by_id

    async def attach_planning_supplier_info(self, products: Sequence[Product]) -> None:
        """
        Attach each product's primary supplier's name/city from Product Master.

        Strictly respects ``Product.supplier_id`` set directly in Product Master.
        If a product does not have an explicit primary supplier assigned in Product
        Master (``supplier_id`` is None), it leaves ``_planning_supplier_name``,
        ``_planning_supplier_city``, and ``supplier_name`` as None (blank in Shipment
        Planning), strictly ignoring any secondary or supplier-side links.
        """
        if not products:
            return

        for product in products:
            setattr(product, "_planning_supplier_name", None)
            setattr(product, "_planning_supplier_city", None)
            setattr(product, "supplier_name", None)

        from sqlalchemy import select
        from app.masters.cities.models import City
        from app.suppliers.models import Supplier

        # Only for products with an explicit product.supplier_id in Product Master
        direct_supplier_ids = [p.supplier_id for p in products if p.supplier_id]
        supplier_info_by_supplier_id: dict[uuid.UUID, tuple[str, str | None]] = {}
        if direct_supplier_ids:
            stmt_direct = (
                select(Supplier.id, Supplier.company_name, Supplier.brand_description, City.name.label("city_name"))
                .outerjoin(City, City.id == Supplier.city_id)
                .where(Supplier.id.in_(direct_supplier_ids))
            )
            res_direct = await self.session.execute(stmt_direct)
            supplier_info_by_supplier_id = {
                row.id: (
                    (row.brand_description.strip() if row.brand_description and row.brand_description.strip() else row.company_name),
                    row.city_name,
                )
                for row in res_direct.all()
            }

        # Attach info to products strictly when product.supplier_id matches
        for product in products:
            if product.supplier_id and product.supplier_id in supplier_info_by_supplier_id:
                info = supplier_info_by_supplier_id[product.supplier_id]
                setattr(product, "supplier_name", info[0])
                setattr(product, "_planning_supplier_name", info[0])
                setattr(product, "_planning_supplier_city", info[1])

    async def get_by_code(self, product_code: str) -> Product | None:
        """Fetch a product by its unique code."""
        stmt = self._base_select().where(Product.product_code == product_code)
        result = await self.session.execute(stmt)
        return result.scalar_one_or_none()

    async def code_exists(self, product_code: str, *, exclude_id: uuid.UUID | None = None) -> bool:
        """Return True if another product already uses this code."""
        from sqlalchemy import select
        stmt = select(Product.id).where(Product.product_code == product_code)
        if exclude_id is not None:
            stmt = stmt.where(Product.id != exclude_id)
        result = await self.session.execute(stmt)
        return result.scalar_one_or_none() is not None

    async def list_all(self, *, active_only: bool = True) -> list[Product]:
        """Return products, optionally filtering to active only, ordered by name."""
        stmt = self._base_select()
        if active_only:
            stmt = stmt.where(Product.status == "active")
        stmt = stmt.order_by(Product.product_name)
        result = await self.session.execute(stmt)
        return list(result.scalars().all())

    async def is_referenced(self, product_id: uuid.UUID) -> bool:
        """
        Return True if any other module references this product (Supplier links,
        active Inquiries, Local Purchases, or Sale Orders).
        """
        from sqlalchemy import exists, or_, select

        from app.inquiries.models import InquiryItem
        from app.purchases.local.models import LocalPurchase, LocalPurchaseItem
        from app.sales.models import SaleOrder, SaleOrderItem
        from app.suppliers.models import SupplierProductLink

        stmt = select(
            or_(
                exists().where(SupplierProductLink.product_id == product_id),
                exists().where(InquiryItem.product_id == product_id, InquiryItem.deleted_at.is_(None)),
                exists().where(
                    LocalPurchaseItem.product_id == product_id,
                    LocalPurchase.id == LocalPurchaseItem.local_purchase_id,
                    LocalPurchase.deleted_at.is_(None),
                ),
                exists().where(
                    SaleOrderItem.product_id == product_id,
                    SaleOrder.id == SaleOrderItem.sale_order_id,
                    SaleOrder.deleted_at.is_(None),
                ),
            )
        )
        result = await self.session.execute(stmt)
        return bool(result.scalar())