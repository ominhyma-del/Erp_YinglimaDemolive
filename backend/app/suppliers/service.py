"""
Supplier Service.

Business logic for supplier CRUD, encoding every rule from the "Supplier
Profile" specification document's Notes section:

- Duplicate detection: Company Name + City match is rejected as a duplicate.
- Current Status may only move NEW -> EXISTING, never back.
- Delete is only permitted when Current Status is New/unset AND Potential
  is No/unset; otherwise the record can only be deactivated (is_active=False).
- The First Data Form's contact fields are mirrored into a primary
  SupplierContact row automatically, so "First Form contact details should
  appear in the Contact list also."
- Visit Remarks only makes sense when Visited Factory/Office is True.
"""

from __future__ import annotations

import inspect
import re
import uuid
from typing import Any

from sqlalchemy import select

from app.cache.manager import CacheManager
from app.common.list_query import ListQueryParams
from app.core.exceptions import BadRequestException, ConflictException, NotFoundException
from app.masters.cities.repository import CityRepository
from app.masters.countries.repository import CountryRepository
from app.masters.product_categories.repository import ProductCategoryRepository
from app.masters.product_sub_categories.repository import ProductSubCategoryRepository
from app.masters.products.repository import ProductRepository
from app.masters.states.repository import StateRepository
from app.planning.ws_manager import notify_source_record_changed, refresh_planning_cells_for_record
from app.suppliers.constants import EXPORT_HEADERS
from app.suppliers.models import Supplier, SupplierContact, SupplierCurrentStatus
from app.suppliers.repository import SupplierContactRepository, SupplierRepository
from app.suppliers.validators import validate_supplier_row
from app.masters.import_export import (
    ImportSummary,
    build_csv_export,
    build_excel_export,
    model_to_dict,
    parse_rows_from_file,
    run_import,
)

DROPDOWN_CACHE_NAME = "suppliers"


class SupplierService:
    """Orchestrates supplier profile management on top of :class:`SupplierRepository`."""

    not_found_message = "Supplier not found."

    def __init__(
        self,
        repository: SupplierRepository,
        contact_repository: SupplierContactRepository,
        country_repository: CountryRepository,
        state_repository: StateRepository,
        city_repository: CityRepository,
        category_repository: ProductCategoryRepository,
        sub_category_repository: ProductSubCategoryRepository,
        cache_manager: CacheManager,
        product_repository: ProductRepository | None = None,
    ) -> None:
        """Bind this service to its repository, every referenced master's repository, and the cache manager."""
        self.repository = repository
        self.contact_repository = contact_repository
        self.country_repository = country_repository
        self.state_repository = state_repository
        self.city_repository = city_repository
        self.category_repository = category_repository
        self.sub_category_repository = sub_category_repository
        self.cache_manager = cache_manager
        self.product_repository = product_repository

    # ------------------------------------------------------------------
    # Reads
    # ------------------------------------------------------------------

    async def get_by_id_or_raise(self, supplier_id: uuid.UUID) -> Supplier:
        """Fetch a supplier by ID or raise :class:`NotFoundException`."""
        supplier = await self.repository.get_with_relations(supplier_id)
        if supplier is None:
            raise NotFoundException(self.not_found_message)
        return supplier

    async def list_paginated(
        self,
        query: ListQueryParams,
        *,
        category_id: uuid.UUID | None = None,
        sub_category_id: uuid.UUID | None = None,
        product_id: uuid.UUID | None = None,
    ) -> tuple[list[Supplier], int]:
        """
        Return a page of suppliers matching search/sort/filter, plus the
        document's Top Filter Fields for Product Category and Key Strength
        Product Sub Category, plus a Product filter ("which suppliers
        supply this exact SKU") -- all three are many-to-many, so handled
        outside the generic single-value filter framework.
        """
        if category_id is None and sub_category_id is None and product_id is None:
            return await self.repository.paginated_list(query)

        # Category/sub-category/product filters require a custom
        # EXISTS-based WHERE clause the generic BaseRepository.paginated_list
        # doesn't support, so we replicate its search/sort/paginate steps
        # here with the additional predicate(s) applied.
        base_stmt = self.repository._base_select()
        base_stmt = self.repository._apply_search(base_stmt, query.search.normalized)
        base_stmt = self.repository._apply_dynamic_filters(base_stmt, query.filters)
        if category_id is not None:
            base_stmt = self.repository.apply_category_filter(base_stmt, category_id)
        if sub_category_id is not None:
            base_stmt = self.repository.apply_sub_category_filter(base_stmt, sub_category_id)
        if product_id is not None:
            base_stmt = self.repository.apply_product_filter(base_stmt, product_id)

        from sqlalchemy import func, select

        count_stmt = select(func.count()).select_from(base_stmt.subquery())
        total = (await self.repository.session.execute(count_stmt)).scalar_one()

        list_stmt = self.repository._apply_sort(base_stmt, query.sort)
        list_stmt = list_stmt.offset(query.page.offset).limit(query.page.limit)
        result = await self.repository.session.execute(list_stmt)
        items = list(result.scalars().unique().all())
        return items, total

    async def get_category_ids(self, supplier_id: uuid.UUID) -> list[uuid.UUID]:
        """Return every product-category ID linked to a supplier."""
        return await self.repository.list_all_category_ids(supplier_id)

    async def get_sub_category_ids(self, supplier_id: uuid.UUID) -> list[uuid.UUID]:
        """Return every product-sub-category ID linked to a supplier."""
        return await self.repository.list_all_sub_category_ids(supplier_id)

    async def get_product_ids(self, supplier_id: uuid.UUID) -> list[uuid.UUID]:
        """Return every Product ID linked to a supplier (the specific SKUs this supplier supplies)."""
        return await self.repository.list_all_product_ids(supplier_id)

    async def list_contacts(self, supplier_id: uuid.UUID) -> list[SupplierContact]:
        """Return every contact person for a supplier."""
        return await self.contact_repository.list_for_supplier(supplier_id)

    # ------------------------------------------------------------------
    # Validation helpers
    # ------------------------------------------------------------------

    async def _validate_geography(self, country_id: uuid.UUID, state_id: uuid.UUID, city_id: uuid.UUID) -> None:
        """Ensure country/state/city exist and are mutually consistent."""
        if await self.country_repository.get_by_id(country_id) is None:
            raise BadRequestException("The specified country does not exist.")
        state = await self.state_repository.get_by_id(state_id)
        if state is None:
            raise BadRequestException("The specified state/province does not exist.")
        if state.country_id != country_id:
            raise BadRequestException("The specified state does not belong to the specified country.")
        city = await self.city_repository.get_by_id(city_id)
        if city is None:
            raise BadRequestException("The specified city does not exist.")
        if city.state_id != state_id:
            raise BadRequestException("The specified city does not belong to the specified state.")

    async def _validate_categories(self, category_ids: list[uuid.UUID]) -> None:
        """
        Ensure every given product category exists, in ONE query.

        Phase 3 N+1 fix: this used to call ``get_by_id`` in a loop, one
        round trip per category ID, on every single create/update. See
        ``app.buyers.service.BuyerService._validate_categories`` for the
        identical fix applied there.
        """
        if not category_ids:
            return
        found = await self.category_repository.get_by_ids(category_ids)
        missing = [str(cid) for cid in category_ids if cid not in found]
        if missing:
            raise BadRequestException(f"Product category {missing[0]} does not exist.")

    async def _validate_sub_categories(self, sub_category_ids: list[uuid.UUID]) -> None:
        """Ensure every given product sub-category exists, in ONE query -- see ``_validate_categories``."""
        if not sub_category_ids:
            return
        found = await self.sub_category_repository.get_by_ids(sub_category_ids)
        missing = [str(sid) for sid in sub_category_ids if sid not in found]
        if missing:
            raise BadRequestException(f"Product sub-category {missing[0]} does not exist.")

    async def _validate_products(self, product_ids: list[uuid.UUID]) -> None:
        """Ensure every given product exists (Products is the central item master; see its module docstring), in ONE query."""
        if not product_ids:
            return
        if self.product_repository is None:
            raise BadRequestException("Product linking is not available in this context.")
        found = await self.product_repository.get_by_ids(product_ids)
        missing = [str(pid) for pid in product_ids if pid not in found]
        if missing:
            raise BadRequestException(f"Product {missing[0]} does not exist.")

    def _validate_visit_remarks(self, visited: bool, visit_remarks: str | None) -> None:
        """
        Document: "Visit Remarks (if in above yes, then only this field opens)".

        Interpreted as: remarks are only meaningful/storable when
        visited_factory_office is True. Rather than silently dropping
        data the user may have typed before toggling the switch back to
        No, we reject the combination explicitly so the user corrects it.
        """
        if visit_remarks and not visited:
            raise BadRequestException(
                "Visit Remarks can only be set when 'Visited Factory/Office' is Yes."
            )

    def _validate_status_transition(self, existing_status: SupplierCurrentStatus | None, new_status: Any) -> None:
        """
        Document Notes: "once changed from 'New' to 'Existing', then cannot
        edit back to 'New' (only 1 way can change -- new to existing)".
        Also blocks clearing 'Existing' back to None/Select so delete protection cannot be bypassed.
        """
        existing_val = existing_status.value if hasattr(existing_status, "value") else str(existing_status or "").lower()
        new_val = new_status.value if hasattr(new_status, "value") else str(new_status or "").lower()
        if existing_val == "existing" and new_val != "existing":
            raise ConflictException(
                "Current Status cannot be changed once set to 'Existing'."
            )

    def _can_delete(self, supplier: Supplier) -> bool:
        """
        Document Notes: "If Current Status is 'New or Select' and Potential
        is 'No or Select', then only to allow Delete. If Current Status is
        'Existing' or Potential is 'Yes' (any one), cannot DELETE that data.
        However, can make it 'Inactive'".
        """
        status_blocks_delete = supplier.current_status == SupplierCurrentStatus.EXISTING
        potential_blocks_delete = supplier.potential is not None and supplier.potential.value == "yes"
        return not (status_blocks_delete or potential_blocks_delete)

    async def list_suppliers_lookup(self, search: str | None = None) -> list[dict[str, Any]]:
        """Return lightweight list of active suppliers {id, company_name, brand_description, supplier_type}, cached in CacheManager."""
        cached = await self.cache_manager.get_dropdown(DROPDOWN_CACHE_NAME)
        if cached is None:
            stmt = (
                select(Supplier.id, Supplier.company_name, Supplier.brand_description, Supplier.supplier_type)
                .where(Supplier.deleted_at.is_(None), Supplier.is_active.is_(True))
                .order_by(Supplier.company_name.asc())
            )
            res = await self.repository.session.execute(stmt)
            cached = [
                {
                    "id": str(r.id),
                    "company_name": r.company_name,
                    "brand_description": r.brand_description or "",
                    "supplier_type": r.supplier_type or "",
                }
                for r in res.all()
            ]
            await self.cache_manager.set_dropdown(DROPDOWN_CACHE_NAME, cached)

        if not search:
            return cached

        clean = search.strip().lower()
        return [
            s
            for s in cached
            if clean in s["company_name"].lower()
            or clean in s["brand_description"].lower()
            or clean in (s.get("supplier_type") or "").lower()
        ]

    async def _invalidate_cache(self) -> None:
        """Invalidate the suppliers dropdown cache and paginated list cache after any mutation."""
        await self.cache_manager.invalidate_dropdown(DROPDOWN_CACHE_NAME)
        del_ns = getattr(self.cache_manager, "delete_namespace", None)
        if callable(del_ns):
            res = del_ns("suppliers")
            if inspect.isawaitable(res):
                await res

    # ------------------------------------------------------------------
    # Create / Update
    # ------------------------------------------------------------------

    async def create(self, **field_values: Any) -> Supplier:
        """
        Create a new supplier profile.

        Validates geography consistency, category/sub-category existence,
        the Company-Name+City duplicate rule, and the visit-remarks rule;
        mirrors the First-Data-Form contact into a primary SupplierContact
        row; and persists emails/category/sub-category links.
        """
        company_name = field_values["company_name"]
        country_id = field_values["country_id"]
        state_id = field_values["state_id"]
        city_id = field_values["city_id"]
        category_ids = field_values.pop("category_ids", []) or []
        sub_category_ids = field_values.pop("sub_category_ids", []) or []
        product_ids = field_values.pop("product_ids", []) or []
        emails = field_values.pop("emails", []) or []

        await self._validate_geography(country_id, state_id, city_id)
        await self._validate_categories(category_ids)
        await self._validate_sub_categories(sub_category_ids)
        await self._validate_products(product_ids)
        self._validate_visit_remarks(
            field_values.get("visited_factory_office", False), field_values.get("visit_remarks")
        )

        existing_match = await self.repository.get_any_by_company_name(company_name)
        if existing_match is not None:
            if existing_match.deleted_at is not None:
                raise ConflictException(
                    f"Supplier '{company_name}' already exists in the Trash.",
                    details={
                        "in_trash": True,
                        "trash_id": str(existing_match.id),
                        "entity_type": "Supplier",
                        "name": existing_match.company_name,
                    },
                )
            raise ConflictException(
                f"Supplier '{company_name}' already exists in Supplier Master.",
                details={"existing": model_to_dict(existing_match)},
            )

        supplier = await self.repository.create(**field_values)

        await self.repository.replace_category_links(supplier.id, category_ids)
        await self.repository.replace_sub_category_links(supplier.id, sub_category_ids)
        await self.repository.replace_product_links(supplier.id, product_ids)
        await self.repository.replace_emails(supplier.id, emails)

        # Mirror the First Data Form's contact into the contacts list, per
        # the document's Note. Only created if a contact name was actually
        # provided on the first form.
        if field_values.get("contact_full_name"):
            await self.contact_repository.create(
                supplier_id=supplier.id,
                salutation=field_values.get("contact_salutation"),
                person_name=field_values["contact_full_name"],
                designation=field_values.get("contact_designation"),
                handling_territory=None,
                country_id=country_id,
                calling_number=field_values.get("contact_calling_number"),
                whatsapp_number=field_values.get("contact_whatsapp_number"),
                wechat_number=field_values.get("contact_wechat_number"),
                email=emails[0] if emails else None,
                is_primary=True,
            )

        await self._invalidate_cache()
        return await self.get_by_id_or_raise(supplier.id)

    async def update(self, supplier_id: uuid.UUID, **field_values: Any) -> Supplier:
        """Update an existing supplier profile, enforcing every document business rule."""
        supplier = await self.get_by_id_or_raise(supplier_id)

        category_ids = field_values.pop("category_ids", None)
        sub_category_ids = field_values.pop("sub_category_ids", None)
        product_ids = field_values.pop("product_ids", None)
        emails = field_values.pop("emails", None)

        country_id = field_values.get("country_id") or supplier.country_id
        state_id = field_values.get("state_id") or supplier.state_id
        city_id = field_values.get("city_id") or supplier.city_id
        if any(k in field_values for k in ("country_id", "state_id", "city_id")):
            await self._validate_geography(country_id, state_id, city_id)

        if category_ids is not None:
            await self._validate_categories(category_ids)
        if sub_category_ids is not None:
            await self._validate_sub_categories(sub_category_ids)
        if product_ids is not None:
            await self._validate_products(product_ids)

        new_company_name = field_values.get("company_name")
        if new_company_name is not None and new_company_name.strip():
            existing_match = await self.repository.get_any_by_company_name(
                new_company_name, exclude_id=supplier_id
            )
            if existing_match is not None:
                if existing_match.deleted_at is not None:
                    raise ConflictException(
                        f"Supplier '{new_company_name}' already exists in the Trash.",
                        details={
                            "in_trash": True,
                            "trash_id": str(existing_match.id),
                            "entity_type": "Supplier",
                            "name": existing_match.company_name,
                        },
                    )
                raise ConflictException(
                    f"Supplier '{new_company_name}' already exists in Supplier Master.",
                    details={"existing": model_to_dict(existing_match)},
                )

        visited = field_values.get("visited_factory_office")
        visited = supplier.visited_factory_office if visited is None else visited
        if "visit_remarks" in field_values:
            visit_remarks = field_values["visit_remarks"]
        elif not visited:
            visit_remarks = None
            field_values["visit_remarks"] = None
        else:
            visit_remarks = supplier.visit_remarks
        self._validate_visit_remarks(visited, visit_remarks)

        if "current_status" in field_values:
            self._validate_status_transition(supplier.current_status, field_values["current_status"])

        old_company_name = supplier.company_name
        old_city_id = supplier.city_id
        old_brand_description = supplier.brand_description
        old_current_status = supplier.current_status
        old_supplier_grade = supplier.supplier_grade

        changes = dict(field_values)
        if changes.get("version") is None:
            changes.pop("version", None)
        if changes:
            await self.repository.update(supplier, **changes)

        # Collect affected product IDs so Shipment Planning stays in sync ONLY if
        # company name, city, brand, or product links actually changed
        company_name_changed = (
            "company_name" in field_values
            and field_values["company_name"] != old_company_name
        )
        city_changed = (
            "city_id" in field_values
            and field_values["city_id"] != old_city_id
        )
        brand_changed = (
            "brand_description" in field_values
            and field_values["brand_description"] != old_brand_description
        )
        current_status_changed = (
            "current_status" in field_values
            and field_values["current_status"] != old_current_status
        )
        supplier_grade_changed = (
            "supplier_grade" in field_values
            and field_values["supplier_grade"] != old_supplier_grade
        )

        old_product_ids = await self.repository.list_all_product_ids(supplier_id)
        old_product_set = set(old_product_ids)
        new_product_set = set(product_ids) if product_ids is not None else old_product_set
        products_changed = (new_product_set != old_product_set)

        affected_product_ids: set[uuid.UUID] = set()
        if company_name_changed or city_changed or brand_changed:
            affected_product_ids.update(new_product_set | old_product_set)
            from app.masters.products.models import Product
            stmt_prods = select(Product.id).where(Product.supplier_id == supplier_id, Product.deleted_at.is_(None))
            res_prods = await self.repository.session.execute(stmt_prods)
            affected_product_ids.update(res_prods.scalars().all())
        elif products_changed:
            affected_product_ids.update(new_product_set ^ old_product_set)

        if category_ids is not None:
            await self.repository.replace_category_links(supplier_id, category_ids)
        if sub_category_ids is not None:
            await self.repository.replace_sub_category_links(supplier_id, sub_category_ids)
        if product_ids is not None:
            await self.repository.replace_product_links(supplier_id, product_ids)
        if emails is not None:
            await self.repository.replace_emails(supplier_id, emails)

        # Keep the mirrored primary contact in sync if First-Data-Form
        # contact fields were edited.
        primary_contact_fields = {
            "contact_salutation",
            "contact_full_name",
            "contact_designation",
            "contact_calling_number",
            "contact_whatsapp_number",
            "contact_wechat_number",
        }
        if primary_contact_fields.intersection(field_values.keys()):
            primary = await self.contact_repository.get_primary_contact(supplier_id)
            new_name = field_values.get("contact_full_name")
            if new_name:
                if primary is not None:
                    contact_updates: dict[str, Any] = {"person_name": new_name}
                    if "contact_salutation" in field_values:
                        contact_updates["salutation"] = field_values["contact_salutation"]
                    if "contact_designation" in field_values:
                        contact_updates["designation"] = field_values["contact_designation"]
                    if "contact_calling_number" in field_values:
                        contact_updates["calling_number"] = field_values["contact_calling_number"]
                    if "contact_whatsapp_number" in field_values:
                        contact_updates["whatsapp_number"] = field_values["contact_whatsapp_number"]
                    if "contact_wechat_number" in field_values:
                        contact_updates["wechat_number"] = field_values["contact_wechat_number"]
                    await self.contact_repository.update(primary, **contact_updates)
                else:
                    await self.contact_repository.create(
                        supplier_id=supplier_id,
                        salutation=field_values.get("contact_salutation"),
                        person_name=new_name,
                        designation=field_values.get("contact_designation"),
                        handling_territory=None,
                        country_id=country_id,
                        calling_number=field_values.get("contact_calling_number"),
                        whatsapp_number=field_values.get("contact_whatsapp_number"),
                        wechat_number=field_values.get("contact_wechat_number"),
                        email=None,
                        is_primary=True,
                    )
            elif "contact_full_name" in field_values and not new_name:
                # User explicitly cleared the primary contact name from the main form
                if primary is not None:
                    await self.contact_repository.delete(primary)
            elif primary is not None:
                contact_updates = {}
                if "contact_salutation" in field_values:
                    contact_updates["salutation"] = field_values["contact_salutation"]
                if "contact_designation" in field_values:
                    contact_updates["designation"] = field_values["contact_designation"]
                if "contact_calling_number" in field_values:
                    contact_updates["calling_number"] = field_values["contact_calling_number"]
                if "contact_whatsapp_number" in field_values:
                    contact_updates["whatsapp_number"] = field_values["contact_whatsapp_number"]
                if "contact_wechat_number" in field_values:
                    contact_updates["wechat_number"] = field_values["contact_wechat_number"]
                if contact_updates:
                    await self.contact_repository.update(primary, **contact_updates)

        await self._invalidate_cache()
        # Same store-on-write hook as Products.update -- Suppliers is a
        # registered Shipment Planning source module too (see
        # app.planning.source_registry's supplier module), so any
        # LINKED_LOOKUP/AGGREGATE cell pulling from this supplier needs
        # its stored value refreshed after an edit.
        await notify_source_record_changed("supplier", supplier_id)
        if company_name_changed or city_changed or brand_changed or current_status_changed or supplier_grade_changed:
            await refresh_planning_cells_for_record(self.repository.session, "supplier", supplier_id)
        for pid in affected_product_ids:
            await notify_source_record_changed("product", pid)
            await refresh_planning_cells_for_record(self.repository.session, "product", pid)
        return await self.get_by_id_or_raise(supplier_id)

    async def update_current_status(self, supplier_id: uuid.UUID, current_status: Any) -> Supplier:
        """List-view inline "editable dropdown" for Current Status."""
        supplier = await self.get_by_id_or_raise(supplier_id)
        self._validate_status_transition(supplier.current_status, current_status)
        await self.repository.update(supplier, current_status=current_status)
        await self._invalidate_cache()
        await notify_source_record_changed("supplier", supplier_id)
        await refresh_planning_cells_for_record(self.repository.session, "supplier", supplier_id)
        return supplier

    async def update_grade(self, supplier_id: uuid.UUID, supplier_grade: Any) -> Supplier:
        """List-view inline "editable dropdown" for Supplier's Grade."""
        supplier = await self.get_by_id_or_raise(supplier_id)
        await self.repository.update(supplier, supplier_grade=supplier_grade)
        await self._invalidate_cache()
        # Bypasses update() above, but supplier_grade is itself a
        # registered Planning source field (see source_registry's
        # supplier module) -- needs the same refresh hook.
        await notify_source_record_changed("supplier", supplier_id)
        await refresh_planning_cells_for_record(self.repository.session, "supplier", supplier_id)
        return supplier

    async def update_potential(self, supplier_id: uuid.UUID, potential: Any) -> Supplier:
        """List-view inline "editable dropdown" for Potential."""
        supplier = await self.get_by_id_or_raise(supplier_id)
        await self.repository.update(supplier, potential=potential)
        await self._invalidate_cache()
        return supplier

    async def deactivate(self, supplier_id: uuid.UUID) -> Supplier:
        """Set a supplier's is_active flag to False (always permitted, per the document's Notes)."""
        supplier = await self.get_by_id_or_raise(supplier_id)
        await self.repository.update(supplier, is_active=False)
        await self._invalidate_cache()
        return supplier

    async def activate(self, supplier_id: uuid.UUID) -> Supplier:
        """Set a supplier's is_active flag back to True."""
        supplier = await self.get_by_id_or_raise(supplier_id)
        await self.repository.update(supplier, is_active=True)
        await self._invalidate_cache()
        return supplier

    async def delete(self, supplier_id: uuid.UUID) -> None:
        """
        Soft-delete a supplier, enforcing the document's delete-eligibility rule.

        Only permitted when Current Status is New/unset AND Potential is
        No/unset. Otherwise raises; the caller should deactivate instead.
        """
        supplier = await self.get_by_id_or_raise(supplier_id)
        if not self._can_delete(supplier):
            raise ConflictException(
                "This supplier cannot be deleted because its Current Status is 'Existing' or "
                "Potential is 'Yes'. Set it to Inactive instead."
            )
        await self.repository.delete(supplier)
        await self._invalidate_cache()

    # ------------------------------------------------------------------
    # Contacts
    # ------------------------------------------------------------------

    async def _sync_supplier_primary_fields(
        self,
        supplier: Supplier,
        *,
        salutation: str | None,
        full_name: str | None,
        designation: str | None,
        calling_number: str | None,
        whatsapp_number: str | None,
        wechat_number: str | None,
        email: str | None,
    ) -> None:
        """Sync primary contact fields into the supplier profile row and its email roster."""
        await self.repository.update(
            supplier,
            contact_salutation=salutation,
            contact_full_name=full_name,
            contact_designation=designation,
            contact_calling_number=calling_number,
            contact_whatsapp_number=whatsapp_number,
            contact_wechat_number=wechat_number,
        )
        if email and email.strip():
            clean_email = email.strip()
            existing_emails = [e.email for e in supplier.emails] if supplier.emails else []
            if clean_email not in existing_emails:
                await self.repository.replace_emails(supplier.id, [clean_email] + existing_emails)
            else:
                reordered = [clean_email] + [e for e in existing_emails if e != clean_email]
                await self.repository.replace_emails(supplier.id, reordered)
            await self.repository.session.refresh(supplier, ["emails"])

    async def add_contact(self, supplier_id: uuid.UUID, **field_values: Any) -> SupplierContact:
        """Add a contact person to a supplier (document: "Add Contacts Form")."""
        supplier = await self.get_by_id_or_raise(supplier_id)
        if field_values.get("country_id"):
            if await self.country_repository.get_by_id(field_values["country_id"]) is None:
                raise BadRequestException("The specified country does not exist.")

        explicit_is_primary = field_values.pop("is_primary", None)
        existing_primary = await self.contact_repository.get_primary_contact(supplier_id)

        # Auto-promote to primary if explicitly requested OR if supplier currently has no primary contact
        # or supplier.contact_full_name is empty/blank
        should_be_primary = False
        if explicit_is_primary is True:
            should_be_primary = True
        elif explicit_is_primary is None and (
            existing_primary is None or not (supplier.contact_full_name and supplier.contact_full_name.strip())
        ):
            should_be_primary = True

        if should_be_primary:
            if existing_primary is not None:
                await self.contact_repository.update(existing_primary, is_primary=False)

            await self._sync_supplier_primary_fields(
                supplier,
                salutation=field_values.get("salutation"),
                full_name=field_values.get("person_name"),
                designation=field_values.get("designation"),
                calling_number=field_values.get("calling_number"),
                whatsapp_number=field_values.get("whatsapp_number"),
                wechat_number=field_values.get("wechat_number"),
                email=field_values.get("email"),
            )

        contact = await self.contact_repository.create(
            supplier_id=supplier_id,
            is_primary=should_be_primary,
            **field_values,
        )
        await self._invalidate_cache()
        await notify_source_record_changed("supplier", supplier_id)
        return contact

    async def get_contact_or_raise(self, supplier_id: uuid.UUID, contact_id: uuid.UUID) -> SupplierContact:
        """Fetch a single contact by ID, scoped to its supplier, or raise :class:`NotFoundException`."""
        contact = await self.contact_repository.get_by_id(contact_id)
        if contact is None or contact.supplier_id != supplier_id:
            raise NotFoundException("Supplier contact not found.")
        return contact

    async def update_contact(self, supplier_id: uuid.UUID, contact_id: uuid.UUID, **field_values: Any) -> SupplierContact:
        """Update an existing contact person."""
        supplier = await self.get_by_id_or_raise(supplier_id)
        contact = await self.get_contact_or_raise(supplier_id, contact_id)
        if field_values.get("country_id"):
            if await self.country_repository.get_by_id(field_values["country_id"]) is None:
                raise BadRequestException("The specified country does not exist.")

        explicit_is_primary = field_values.get("is_primary")
        if explicit_is_primary is True and not contact.is_primary:
            existing_primary = await self.contact_repository.get_primary_contact(supplier_id)
            if existing_primary and existing_primary.id != contact.id:
                await self.contact_repository.update(existing_primary, is_primary=False)

        changes = {
            k: v
            for k, v in field_values.items()
            if not (k in ("person_name", "is_primary") and v is None)
        }
        if changes:
            await self.contact_repository.update(contact, **changes)

        # If this contact is primary (or just became primary), or if supplier currently has no contact_full_name, sync to supplier profile
        if contact.is_primary or explicit_is_primary is True or not (supplier.contact_full_name and supplier.contact_full_name.strip()):
            await self._sync_supplier_primary_fields(
                supplier,
                salutation=contact.salutation,
                full_name=contact.person_name,
                designation=contact.designation,
                calling_number=contact.calling_number,
                whatsapp_number=contact.whatsapp_number,
                wechat_number=contact.wechat_number,
                email=contact.email,
            )

        await self._invalidate_cache()
        await notify_source_record_changed("supplier", supplier_id)
        return contact

    async def set_primary_contact(self, supplier_id: uuid.UUID, contact_id: uuid.UUID) -> SupplierContact:
        """Promote a contact person to be the supplier's Primary Contact and sync to the supplier profile row."""
        supplier = await self.get_by_id_or_raise(supplier_id)
        contact = await self.get_contact_or_raise(supplier_id, contact_id)

        existing_primary = await self.contact_repository.get_primary_contact(supplier_id)
        if existing_primary and existing_primary.id != contact.id:
            await self.contact_repository.update(existing_primary, is_primary=False)

        await self.contact_repository.update(contact, is_primary=True)
        await self._sync_supplier_primary_fields(
            supplier,
            salutation=contact.salutation,
            full_name=contact.person_name,
            designation=contact.designation,
            calling_number=contact.calling_number,
            whatsapp_number=contact.whatsapp_number,
            wechat_number=contact.wechat_number,
            email=contact.email,
        )
        await self._invalidate_cache()
        await notify_source_record_changed("supplier", supplier_id)
        return contact

    async def delete_contact(self, supplier_id: uuid.UUID, contact_id: uuid.UUID) -> None:
        """
        Remove a contact person from a supplier.

        Refuses to delete the auto-mirrored primary contact directly --
        that one is edited through the supplier's own First-Data-Form
        contact fields (via ``update()``), or promoted to another contact
        first, since deleting it would desynchronize the supplier record itself.
        """
        contact = await self.get_contact_or_raise(supplier_id, contact_id)
        if contact.is_primary:
            raise ConflictException(
                "The primary contact (mirrored to the supplier's main profile) cannot be "
                "deleted directly. Make another contact Primary first or edit the supplier profile."
            )
        await self.contact_repository.delete(contact)

    # ------------------------------------------------------------------
    # Import / Export
    # ------------------------------------------------------------------

    async def import_file(self, filename: str, raw_bytes: bytes, *, update_existing: bool = False) -> ImportSummary:
        """
        Validate and import suppliers from an uploaded CSV/XLSX file.

        Skips duplicate company names safely or updates them if update_existing is True.
        """
        rows = parse_rows_from_file(filename, raw_bytes)

        # Pre-fetch existing active and trashed suppliers for O(1) duplicate detection
        existing_suppliers = await self.repository.list_all()
        existing_map = {s.company_name.strip().lower(): s for s in existing_suppliers}

        trashed_res = await self.repository.session.execute(
            select(Supplier.id, Supplier.company_name).where(Supplier.deleted_at.is_not(None))
        )
        trashed_map = {
            r.company_name.strip().lower(): (r.id, r.company_name)
            for r in trashed_res.all()
            if r.company_name
        }

        all_countries = await self.country_repository.list_all()
        all_states = await self.state_repository.list_all()
        all_cities = await self.city_repository.list_all()
        all_cats = await self.category_repository.list_all()
        all_sub_cats = await self.sub_category_repository.list_all()

        all_products: list[Any] = []
        if self.product_repository:
            try:
                all_products = list(await self.product_repository.list_all())
            except Exception:
                all_products = []

        country_by_key: dict[str, Any] = {}
        for c in all_countries:
            if c.code:
                country_by_key[c.code.strip().lower()] = c
            if c.name:
                country_by_key[c.name.strip().lower()] = c

        state_by_country_key: dict[tuple[uuid.UUID, str], Any] = {}
        state_by_id = {s.id: s for s in all_states}
        for s in all_states:
            if s.name:
                state_by_country_key[(s.country_id, s.name.strip().lower())] = s
            if s.code:
                state_by_country_key[(s.country_id, s.code.strip().lower())] = s

        city_by_state_key: dict[tuple[uuid.UUID, str], Any] = {}
        city_by_id = {ct.id: ct for ct in all_cities}
        for ct in all_cities:
            if ct.name:
                city_by_state_key[(ct.state_id, ct.name.strip().lower())] = ct

        cat_by_name = {c.name.strip().lower(): c for c in all_cats if c.name}
        sub_cat_by_name = {sc.name.strip().lower(): sc for sc in all_sub_cats if sc.name}
        prod_by_key: dict[str, Any] = {}
        for p in all_products:
            for attr in ("product_name_tally", "product_name", "product_code"):
                val = getattr(p, attr, None)
                if val and str(val).strip():
                    prod_by_key[str(val).strip().lower()] = p

        country_name_map = {str(c.id): c.name for c in all_countries}
        state_name_map = {str(s.id): s.name for s in all_states}
        city_name_map = {str(ct.id): ct.name for ct in all_cities}

        def _serialize_supplier_for_compare(s: Supplier) -> dict[str, Any]:
            return {
                "Company Name": s.company_name,
                "Country": country_name_map.get(str(s.country_id), "—"),
                "State": state_name_map.get(str(s.state_id), "—"),
                "City": city_name_map.get(str(s.city_id), "—"),
                "Calling Number": s.contact_calling_number or "—",
                "WhatsApp Number": s.contact_whatsapp_number or "—",
                "WeChat Number": s.contact_wechat_number or "—",
                "Email": s.emails[0].email if s.emails else (getattr(s, "email", "—") or "—"),
                "Tax ID Number": s.tax_id_number or "—",
                "Status": (
                    s.current_status.value
                    if s.current_status is not None and hasattr(s.current_status, "value")
                    else str(s.current_status or "active")
                ).capitalize(),
            }

        seen_in_batch: set[str] = set()
        planning_refresh_supplier_ids: set[uuid.UUID] = set()

        async def _create(field_values: dict[str, Any]) -> Supplier | tuple[str, Supplier]:
            company_name = field_values["company_name"].strip()
            batch_key = company_name.lower()

            country_raw = field_values.pop("country_code", "").strip()
            state_raw = field_values.pop("state_name", "").strip()
            city_raw = field_values.pop("city_name", "").strip()
            email = field_values.pop("email", None)
            cat_names_raw = field_values.pop("category_names_raw", None)
            sub_cat_names_raw = field_values.pop("sub_category_names_raw", None)
            prod_names_raw = field_values.pop("product_names_raw", None)

            contact_salutation = field_values.pop("contact_salutation", None)
            contact_name = field_values.pop("contact_full_name", None)
            contact_desig = field_values.pop("contact_designation", None)
            contact_call = field_values.pop("contact_calling_number", None)
            contact_wa = field_values.pop("contact_whatsapp_number", None)
            contact_wc = field_values.pop("contact_wechat_number", None)
            contact_2 = field_values.pop("contact_2", None)

            # ----------------------------------------------------------
            # UPDATE EXISTING MODE: Validate everything BEFORE mutating
            # ----------------------------------------------------------
            if update_existing and batch_key in existing_map:
                target_supplier = existing_map[batch_key]
                update_kwargs: dict[str, Any] = {}
                has_changes = False

                # 1. Strict Country / State / City hierarchy validation
                target_country_id = target_supplier.country_id
                if country_raw:
                    c_match = country_by_key.get(country_raw.lower())
                    if c_match is None:
                        raise BadRequestException(f"Country '{country_raw}' does not exist in Country Master.")
                    if target_supplier.country_id != c_match.id:
                        update_kwargs["country_id"] = c_match.id
                        has_changes = True
                    target_country_id = c_match.id

                target_state_id = target_supplier.state_id
                if state_raw:
                    s_match = state_by_country_key.get((target_country_id, state_raw.lower()))
                    if s_match is None:
                        raise BadRequestException(
                            f"State '{state_raw}' does not exist in State Master for the selected Country."
                        )
                    if target_supplier.state_id != s_match.id:
                        update_kwargs["state_id"] = s_match.id
                        has_changes = True
                    target_state_id = s_match.id
                else:
                    existing_state = state_by_id.get(target_state_id)
                    if existing_state is not None and existing_state.country_id != target_country_id:
                        raise BadRequestException("The supplier's existing State does not belong to the new Country.")

                target_city_id = target_supplier.city_id
                if city_raw:
                    ct_match = city_by_state_key.get((target_state_id, city_raw.lower()))
                    if ct_match is None:
                        raise BadRequestException(
                            f"City '{city_raw}' does not exist in City Master for the selected State."
                        )
                    if target_supplier.city_id != ct_match.id:
                        update_kwargs["city_id"] = ct_match.id
                        has_changes = True
                    target_city_id = ct_match.id
                else:
                    existing_city = city_by_id.get(target_city_id)
                    if existing_city is not None and existing_city.state_id != target_state_id:
                        raise BadRequestException("The supplier's existing City does not belong to the new State.")

                # 2. Validate categories, sub-categories, products BEFORE mutating any DB link
                new_cat_ids: list[uuid.UUID] | None = None
                if cat_names_raw and str(cat_names_raw).strip():
                    cat_ids: list[uuid.UUID] = []
                    for cn in cat_names_raw.split(","):
                        cn_clean = cn.strip().lower()
                        if not cn_clean:
                            continue
                        matched_cat = cat_by_name.get(cn_clean)
                        if not matched_cat:
                            raise BadRequestException(f"Product Category '{cn.strip()}' does not exist in Category Master.")
                        if matched_cat.id not in cat_ids:
                            cat_ids.append(matched_cat.id)
                    curr_cat_ids = {link.category_id for link in getattr(target_supplier, "category_links", [])}
                    if set(cat_ids) != curr_cat_ids:
                        new_cat_ids = cat_ids

                new_sub_ids: list[uuid.UUID] | None = None
                if sub_cat_names_raw and str(sub_cat_names_raw).strip():
                    sub_ids: list[uuid.UUID] = []
                    for scn in sub_cat_names_raw.split(","):
                        scn_clean = scn.strip().lower()
                        if not scn_clean:
                            continue
                        matched_sc = sub_cat_by_name.get(scn_clean)
                        if not matched_sc:
                            raise BadRequestException(f"Product Sub Category '{scn.strip()}' does not exist in Sub Category Master.")
                        if matched_sc.id not in sub_ids:
                            sub_ids.append(matched_sc.id)
                    curr_sub_ids = {link.sub_category_id for link in getattr(target_supplier, "sub_category_links", [])}
                    if set(sub_ids) != curr_sub_ids:
                        new_sub_ids = sub_ids

                new_prod_ids: list[uuid.UUID] | None = None
                if prod_names_raw and str(prod_names_raw).strip() and prod_by_key:
                    prod_ids_parsed: list[uuid.UUID] = []
                    for pn in prod_names_raw.split(","):
                        pn_clean = pn.strip().lower()
                        if not pn_clean:
                            continue
                        matched_prod = prod_by_key.get(pn_clean)
                        if matched_prod and matched_prod.id not in prod_ids_parsed:
                            prod_ids_parsed.append(matched_prod.id)
                    if prod_ids_parsed:
                        curr_prod_ids = {link.product_id for link in getattr(target_supplier, "product_links", [])}
                        if set(prod_ids_parsed) != curr_prod_ids:
                            new_prod_ids = prod_ids_parsed

                # 3. Direct field comparison + business rule checks BEFORE writing
                skip_fields = {
                    "company_name", "country_id", "state_id", "city_id", "category_ids", "sub_category_ids",
                    "category_names_raw", "sub_category_names_raw", "product_names_raw", "country_code",
                    "state_name", "city_name", "product_names", "email", "contact_full_name", "contact_designation",
                    "contact_salutation", "contact_calling_number", "contact_whatsapp_number", "contact_wechat_number",
                    "contact_2",
                }
                for k, v in field_values.items():
                    if k not in skip_fields and v is not None:
                        cur_v = getattr(target_supplier, k, None)
                        cur_s = str(cur_v.value if hasattr(cur_v, "value") else (cur_v if cur_v is not None else "")).strip().lower()
                        new_s = str(v.value if hasattr(v, "value") else (v if v is not None else "")).strip().lower()
                        if new_s != "" and cur_s != new_s:
                            update_kwargs[k] = v
                            has_changes = True

                if "current_status" in update_kwargs:
                    self._validate_status_transition(target_supplier.current_status, update_kwargs["current_status"])

                eff_visited = update_kwargs.get("visited_factory_office", target_supplier.visited_factory_office)
                eff_remarks = update_kwargs.get("visit_remarks", target_supplier.visit_remarks)
                if not eff_visited and "visited_factory_office" in update_kwargs and "visit_remarks" not in update_kwargs:
                    eff_remarks = None
                    update_kwargs["visit_remarks"] = None
                self._validate_visit_remarks(bool(eff_visited), eff_remarks)

                if contact_salutation and str(contact_salutation).strip():
                    if (target_supplier.contact_salutation or "").strip() != str(contact_salutation).strip():
                        update_kwargs["contact_salutation"] = str(contact_salutation).strip()
                        has_changes = True
                if contact_name and str(contact_name).strip():
                    if (target_supplier.contact_full_name or "").strip() != str(contact_name).strip():
                        update_kwargs["contact_full_name"] = str(contact_name).strip()
                        has_changes = True
                if contact_desig and str(contact_desig).strip():
                    if (target_supplier.contact_designation or "").strip() != str(contact_desig).strip():
                        update_kwargs["contact_designation"] = str(contact_desig).strip()
                        has_changes = True
                if contact_call and str(contact_call).strip():
                    clean_call = re.sub(r"\D", "", contact_call)
                    clean_cur = re.sub(r"\D", "", getattr(target_supplier, "contact_calling_number", "") or "")
                    if clean_call != clean_cur:
                        update_kwargs["contact_calling_number"] = str(contact_call).strip()
                        has_changes = True
                if contact_wa and str(contact_wa).strip():
                    clean_wa = re.sub(r"\D", "", contact_wa)
                    clean_cur_wa = re.sub(r"\D", "", getattr(target_supplier, "contact_whatsapp_number", "") or "")
                    if clean_wa != clean_cur_wa:
                        update_kwargs["contact_whatsapp_number"] = str(contact_wa).strip()
                        has_changes = True
                if contact_wc and str(contact_wc).strip():
                    clean_wc = str(contact_wc).strip()
                    clean_cur_wc = str(getattr(target_supplier, "contact_wechat_number", "") or "").strip()
                    if clean_wc != clean_cur_wc:
                        update_kwargs["contact_wechat_number"] = clean_wc
                        has_changes = True

                # 4. Now apply validated mutations atomically (inside row SAVEPOINT)
                if new_cat_ids is not None:
                    has_changes = True
                    await self.repository.replace_category_links(target_supplier.id, new_cat_ids)
                if new_sub_ids is not None:
                    has_changes = True
                    await self.repository.replace_sub_category_links(target_supplier.id, new_sub_ids)
                if new_prod_ids is not None:
                    has_changes = True
                    await self.repository.replace_product_links(target_supplier.id, new_prod_ids)

                if update_kwargs:
                    await self.repository.update(target_supplier, **update_kwargs)
                    if any(
                        k in update_kwargs
                        for k in ("company_name", "city_id", "brand_description", "supplier_grade", "current_status")
                    ):
                        planning_refresh_supplier_ids.add(target_supplier.id)

                if email and str(email).strip():
                    curr_emails = [e.email.strip().lower() for e in getattr(target_supplier, "emails", []) if getattr(e, "email", None)]
                    new_emails = [e.strip().lower() for e in email.split(",") if e.strip()]
                    if sorted(curr_emails) != sorted(new_emails):
                        has_changes = True
                        await self.repository.replace_emails(target_supplier.id, [e.strip() for e in email.split(",") if e.strip()])

                active_contacts = [
                    c for c in getattr(target_supplier, "contacts", []) if getattr(c, "deleted_at", None) is None
                ]

                if contact_name and str(contact_name).strip():
                    primary_c = next((c for c in active_contacts if c.is_primary), None)
                    if primary_c:
                        c_up: dict[str, Any] = {}
                        if contact_salutation and (primary_c.salutation or "").strip() != str(contact_salutation).strip():
                            c_up["salutation"] = str(contact_salutation).strip()
                        if (primary_c.person_name or "").strip() != str(contact_name).strip():
                            c_up["person_name"] = str(contact_name).strip()
                        if contact_desig and (primary_c.designation or "").strip() != str(contact_desig).strip():
                            c_up["designation"] = str(contact_desig).strip()
                        if contact_call:
                            call_clean = re.sub(r"\D", "", contact_call)
                            cur_c_call = re.sub(r"\D", "", primary_c.calling_number or "")
                            if call_clean != cur_c_call:
                                c_up["calling_number"] = str(contact_call).strip()
                        if contact_wa:
                            wa_clean = re.sub(r"\D", "", contact_wa)
                            cur_c_wa = re.sub(r"\D", "", primary_c.whatsapp_number or "")
                            if wa_clean != cur_c_wa:
                                c_up["whatsapp_number"] = str(contact_wa).strip()
                        if contact_wc and (primary_c.wechat_number or "").strip() != str(contact_wc).strip():
                            c_up["wechat_number"] = str(contact_wc).strip()
                        if c_up:
                            has_changes = True
                            await self.contact_repository.update(primary_c, **c_up)
                    else:
                        has_changes = True
                        new_primary = await self.contact_repository.create(
                            supplier_id=target_supplier.id,
                            salutation=contact_salutation,
                            person_name=str(contact_name).strip(),
                            designation=contact_desig,
                            handling_territory=None,
                            country_id=target_country_id,
                            calling_number=contact_call,
                            whatsapp_number=contact_wa,
                            wechat_number=contact_wc,
                            email=email.split(",")[0].strip() if email else None,
                            is_primary=True,
                        )
                        active_contacts.append(new_primary)

                if contact_2 and contact_2.get("person_name"):
                    c2_name = str(contact_2["person_name"]).strip()
                    sec_c = next(
                        (c for c in active_contacts if not c.is_primary and (c.person_name or "").strip().lower() == c2_name.lower()),
                        None,
                    )
                    if sec_c is None:
                        non_primaries = [c for c in active_contacts if not c.is_primary]
                        if len(non_primaries) == 1:
                            sec_c = non_primaries[0]

                    if sec_c:
                        c2_up: dict[str, Any] = {}
                        if (sec_c.person_name or "").strip() != c2_name:
                            c2_up["person_name"] = c2_name
                        if contact_2.get("designation") and (sec_c.designation or "").strip() != str(contact_2["designation"]).strip():
                            c2_up["designation"] = str(contact_2["designation"]).strip()
                        if contact_2.get("calling_number"):
                            call2_clean = re.sub(r"\D", "", contact_2["calling_number"])
                            cur_c2_call = re.sub(r"\D", "", sec_c.calling_number or "")
                            if call2_clean != cur_c2_call:
                                c2_up["calling_number"] = str(contact_2["calling_number"]).strip()
                        if contact_2.get("whatsapp_number"):
                            wa2_clean = re.sub(r"\D", "", contact_2["whatsapp_number"])
                            cur_c2_wa = re.sub(r"\D", "", sec_c.whatsapp_number or "")
                            if wa2_clean != cur_c2_wa:
                                c2_up["whatsapp_number"] = str(contact_2["whatsapp_number"]).strip()
                        if contact_2.get("wechat_number") and (sec_c.wechat_number or "").strip() != str(contact_2["wechat_number"]).strip():
                            c2_up["wechat_number"] = str(contact_2["wechat_number"]).strip()
                        if contact_2.get("email") and (sec_c.email or "").strip().lower() != str(contact_2["email"]).strip().lower():
                            c2_up["email"] = str(contact_2["email"]).strip()
                        if c2_up:
                            has_changes = True
                            await self.contact_repository.update(sec_c, **c2_up)
                    else:
                        has_changes = True
                        await self.contact_repository.create(
                            supplier_id=target_supplier.id,
                            salutation=None,
                            person_name=c2_name,
                            designation=contact_2.get("designation"),
                            handling_territory=None,
                            country_id=target_country_id,
                            calling_number=contact_2.get("calling_number"),
                            whatsapp_number=contact_2.get("whatsapp_number"),
                            wechat_number=contact_2.get("wechat_number"),
                            email=contact_2.get("email"),
                            is_primary=False,
                        )

                seen_in_batch.add(batch_key)
                if not has_changes:
                    return ("unchanged", target_supplier)
                return ("updated", target_supplier)

            # ----------------------------------------------------------
            # INSERT MODE (fast bulk path reusing pre-fetched master maps)
            # ----------------------------------------------------------
            if batch_key in existing_map:
                dup_supplier = existing_map[batch_key]
                raise ConflictException(
                    f"Supplier '{company_name}' already exists in Supplier Master (duplicate company name).",
                    details={"existing": _serialize_supplier_for_compare(dup_supplier)},
                )
            if batch_key in trashed_map:
                trash_id, trash_name = trashed_map[batch_key]
                raise ConflictException(
                    f"Supplier '{company_name}' already exists in the Trash.",
                    details={
                        "in_trash": True,
                        "trash_id": str(trash_id),
                        "entity_type": "Supplier",
                        "name": trash_name,
                    },
                )

            # 1. Strict Country -> State -> City hierarchy validation (O(1) dict lookup)
            country = country_by_key.get(country_raw.lower())
            if country is None:
                raise BadRequestException(f"Country '{country_raw}' does not exist in Country Master.")

            state = state_by_country_key.get((country.id, state_raw.lower()))
            if state is None:
                raise BadRequestException(f"State '{state_raw}' does not exist in State Master for Country '{country.name}'.")

            city = city_by_state_key.get((state.id, city_raw.lower()))
            if city is None:
                raise BadRequestException(f"City '{city_raw}' does not exist in City Master for State '{state.name}'.")

            field_values["country_id"] = country.id
            field_values["state_id"] = state.id
            field_values["city_id"] = city.id

            # Strict Category validation
            category_ids: list[uuid.UUID] = []
            if cat_names_raw:
                for cn in cat_names_raw.split(","):
                    cn_clean = cn.strip().lower()
                    if not cn_clean:
                        continue
                    matched_cat = cat_by_name.get(cn_clean)
                    if not matched_cat:
                        raise BadRequestException(f"Product Category '{cn.strip()}' does not exist in Category Master.")
                    if matched_cat.id not in category_ids:
                        category_ids.append(matched_cat.id)

            # Strict Sub-Category validation
            sub_category_ids: list[uuid.UUID] = []
            if sub_cat_names_raw:
                for scn in sub_cat_names_raw.split(","):
                    scn_clean = scn.strip().lower()
                    if not scn_clean:
                        continue
                    matched_sc = sub_cat_by_name.get(scn_clean)
                    if not matched_sc:
                        raise BadRequestException(f"Product Sub Category '{scn.strip()}' does not exist in Sub Category Master.")
                    if matched_sc.id not in sub_category_ids:
                        sub_category_ids.append(matched_sc.id)

            # Product links (best-effort match against Product Master)
            product_ids: list[uuid.UUID] = []
            if prod_names_raw and prod_by_key:
                for pn in prod_names_raw.split(","):
                    pn_clean = pn.strip().lower()
                    if not pn_clean:
                        continue
                    matched_prod = prod_by_key.get(pn_clean)
                    if matched_prod and matched_prod.id not in product_ids:
                        product_ids.append(matched_prod.id)

            self._validate_visit_remarks(
                field_values.get("visited_factory_office", False), field_values.get("visit_remarks")
            )

            # Always preserve contact phone/wechat/salutation/designation even if contact_name is empty
            field_values["contact_salutation"] = contact_salutation
            field_values["contact_full_name"] = contact_name
            field_values["contact_designation"] = contact_desig
            field_values["contact_calling_number"] = contact_call
            field_values["contact_whatsapp_number"] = contact_wa
            field_values["contact_wechat_number"] = contact_wc

            emails_list = [e.strip() for e in email.split(",") if e.strip()] if email else []

            supplier = await self.repository.create(**field_values)
            if category_ids:
                await self.repository.replace_category_links(supplier.id, category_ids)
            if sub_category_ids:
                await self.repository.replace_sub_category_links(supplier.id, sub_category_ids)
            if product_ids:
                await self.repository.replace_product_links(supplier.id, product_ids)
            if emails_list:
                await self.repository.replace_emails(supplier.id, emails_list)

            if contact_name:
                await self.contact_repository.create(
                    supplier_id=supplier.id,
                    salutation=contact_salutation,
                    person_name=contact_name,
                    designation=contact_desig,
                    handling_territory=None,
                    country_id=country.id,
                    calling_number=contact_call,
                    whatsapp_number=contact_wa,
                    wechat_number=contact_wc,
                    email=emails_list[0] if emails_list else None,
                    is_primary=True,
                )

            if contact_2 and contact_2.get("person_name"):
                await self.contact_repository.create(
                    supplier_id=supplier.id,
                    salutation=None,
                    person_name=contact_2["person_name"].strip(),
                    designation=contact_2.get("designation"),
                    handling_territory=None,
                    country_id=country.id,
                    calling_number=contact_2.get("calling_number"),
                    whatsapp_number=contact_2.get("whatsapp_number"),
                    wechat_number=contact_2.get("wechat_number"),
                    email=contact_2.get("email"),
                    is_primary=False,
                )

            # Prevent duplicate within the same batch file
            existing_map[batch_key] = supplier
            return supplier

        summary = await run_import(
            rows,
            row_validator=validate_supplier_row,
            row_creator=_create,
            dedupe_keys=("company_name",),
            session=self.repository.session,
        )
        await self._invalidate_cache()
        for sid in planning_refresh_supplier_ids:
            await notify_source_record_changed("supplier", sid)
            await refresh_planning_cells_for_record(self.repository.session, "supplier", sid)
        return summary

    async def export_file(self, file_format: str) -> bytes:
        """Export suppliers to CSV or XLSX with clean human-readable business headers."""
        suppliers = await self.repository.list_all()

        countries = {c.id: c.name for c in await self.country_repository.list_all()}
        states = {s.id: s.name for s in await self.state_repository.list_all()}
        cities = {c.id: c.name for c in await self.city_repository.list_all()}
        categories = {c.id: c.name for c in await self.category_repository.list_all()}
        sub_categories = {sc.id: sc.name for sc in await self.sub_category_repository.list_all()}

        products = {}
        if self.product_repository:
            try:
                all_prods = await self.product_repository.list_all()
                products = {p.id: (p.product_name_tally or p.product_name or p.product_code) for p in all_prods}
            except Exception:
                pass

        rows = []
        for s in suppliers:
            emails = [e.email for e in s.emails]
            cat_names = [categories.get(link.category_id, "") for link in s.category_links if link.category_id in categories]
            sub_cat_names = [sub_categories.get(link.sub_category_id, "") for link in s.sub_category_links if link.sub_category_id in sub_categories]
            prod_names = [products.get(link.product_id, "") for link in s.product_links if link.product_id in products]

            sec_c = next(
                (c for c in getattr(s, "contacts", []) if not c.is_primary and getattr(c, "deleted_at", None) is None),
                None,
            )
            sec_name = sec_c.person_name if sec_c else ""
            sec_desig = sec_c.designation if sec_c else ""
            sec_call = sec_c.calling_number if sec_c else ""
            sec_wa = sec_c.whatsapp_number if sec_c else ""
            sec_wc = sec_c.wechat_number if sec_c else ""

            rows.append(
                {
                    "Company Name": s.company_name,
                    "Product Categories": ", ".join(filter(None, cat_names)),
                    "Key Strength Sub-Categories": ", ".join(filter(None, sub_cat_names)),
                    "Products Supplied": ", ".join(filter(None, prod_names)),
                    "Secondary Products": s.secondary_products_description or "",
                    "Country": countries.get(s.country_id, ""),
                    "State / Province": states.get(s.state_id, ""),
                    "City": cities.get(s.city_id, ""),
                    "Address": s.address or "",
                    "Brand Description": s.brand_description or "",
                    "Supplier Type": s.supplier_type or "",
                    "Current Status": s.current_status.value.capitalize() if s.current_status else "",
                    "Supplier Grade": f"Grade {s.supplier_grade.value.upper()}" if s.supplier_grade else "",
                    "Potential": s.potential.value.capitalize() if s.potential else "",
                    "Potential Reason": s.potential_reason or "",
                    "Contact Person": s.contact_full_name or "",
                    "Designation": s.contact_designation or "",
                    "Calling Number": s.contact_calling_number or "",
                    "WhatsApp Number": s.contact_whatsapp_number or "",
                    "WeChat Number": s.contact_wechat_number or "",
                    "Contact Person 2": sec_name,
                    "Designation 2": sec_desig,
                    "Calling Number 2": sec_call,
                    "WhatsApp Number 2": sec_wa,
                    "WeChat Number 2": sec_wc,
                    "Emails": ", ".join(emails),
                    "Tax ID / GST Number": s.tax_id_number or "",
                    "Primary Website": s.primary_website or "",
                    "Secondary Website": s.secondary_website or "",
                    "Visited Factory/Office": "Yes" if s.visited_factory_office else "No",
                    "Visit Remarks": s.visit_remarks or "",
                    "Overall Remarks": s.overall_remarks or "",
                    "Status": "active" if s.is_active else "inactive",
                }
            )
        if file_format == "csv":
            return build_csv_export(EXPORT_HEADERS, rows)
        return build_excel_export(EXPORT_HEADERS, rows, sheet_title="Suppliers")