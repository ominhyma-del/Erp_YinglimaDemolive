"""
Supplier Validators.

Phone-number digit-count validation (the document's "7 to 11 digit
allowed" rule) and row-level validation for CSV/Excel import.
"""

from __future__ import annotations

import re
from typing import Any

from app.core.exceptions import BadRequestException
from app.suppliers.constants import PHONE_MAX_DIGITS, PHONE_MIN_DIGITS
from app.suppliers.models import SupplierCurrentStatus, SupplierGrade, SupplierPotential, SupplierType

_DIGITS_ONLY = re.compile(r"\D+")


def validate_phone_number(value: str | None, *, field_label: str) -> str | None:
    """
    Validate a phone/WhatsApp/WeChat number against the document's digit-count rule.

    Accepts an optional leading "+" and country code. If multiple phone numbers
    are entered (separated by comma, slash, semicolon, or newline), each individual
    number is validated against the 7-15 digit rule.
    """
    if value is None or not value.strip():
        return None
    cleaned_val = value.strip()
    if cleaned_val.startswith("'+"):
        cleaned_val = cleaned_val[1:].strip()
    segments = [s.strip() for s in re.split(r"[,/;\n]+", cleaned_val) if s.strip()]
    for segment in segments:
        if segment.startswith("'+"):
            segment = segment[1:].strip()
        digit_count = len(_DIGITS_ONLY.sub("", segment))
        if digit_count < PHONE_MIN_DIGITS or digit_count > PHONE_MAX_DIGITS:
            raise BadRequestException(
                f"{field_label} ({segment}) must have between {PHONE_MIN_DIGITS} and {PHONE_MAX_DIGITS} digits "
                f"(including country code); got {digit_count}."
            )
    return cleaned_val


def validate_email_format(value: str) -> str:
    """Minimal, dependency-free email shape check; supports multiple comma-separated emails."""
    value = value.strip()
    emails = [e.strip() for e in value.split(",") if e.strip()]
    for e in emails:
        if "@" not in e or e.startswith("@") or e.endswith("@"):
            raise BadRequestException(f"{e!r} is not a valid email address.")
    return value


def _get_field(row: dict[str, Any], *aliases: str, default: str = "") -> str:
    """Retrieve a value by trying exact keys, lowercase keys, and normalized keys."""
    for a in aliases:
        if a in row and row[a] is not None:
            v = str(row[a]).strip()
            if v:
                return v
        norm_a = a.lower().replace(" ", "_").replace("-", "_").replace("/", "_").replace("?", "")
        for k, v in row.items():
            if v is not None and k.strip().lower().replace(" ", "_").replace("-", "_").replace("/", "_").replace("?", "") == norm_a:
                val = str(v).strip()
                if val:
                    return val
    return default


def validate_supplier_row(raw_row: dict[str, Any], row_number: int) -> dict[str, Any]:
    """
    Validate one raw import row and return clean field kwargs, or raise on bad data.

    Supports both human-readable UI table column names and backend model keys.
    """
    company_name = _get_field(raw_row, "Company Name", "company_name", "Supplier Name", "supplier_name")
    country_code = _get_field(raw_row, "Country", "country_code", "country_name", "Country Code")
    state_name = _get_field(raw_row, "State / Province", "State", "Province", "state_name", "province")
    city_name = _get_field(raw_row, "City", "city_name")

    if not company_name:
        raise BadRequestException(f"Row {row_number}: 'Company Name' is required.")
    if len(company_name) > 255:
        raise BadRequestException(f"Row {row_number}: 'Company Name' exceeds maximum length of 255 characters.")
    if not country_code:
        raise BadRequestException(f"Row {row_number}: 'Country' is required.")
    if not state_name:
        raise BadRequestException(f"Row {row_number}: 'State / Province' is required.")
    if not city_name:
        raise BadRequestException(f"Row {row_number}: 'City' is required.")

    supplier_type_raw = _get_field(raw_row, "Supplier Type", "supplier_type")
    supplier_type = supplier_type_raw or None

    grade_raw = _get_field(raw_row, "Supplier Grade", "Grade", "supplier_grade").upper()
    if grade_raw.startswith("GRADE "):
        grade_raw = grade_raw.replace("GRADE ", "").strip()
    grade = None
    if grade_raw and grade_raw not in ("SELECT", "-- SELECT --", "-- SELECT GRADE --"):
        try:
            grade = SupplierGrade(grade_raw)
        except ValueError as exc:
            raise BadRequestException(
                f"Row {row_number}: Invalid Supplier Grade '{grade_raw}'. Allowed values: A, B, C."
            ) from exc

    status_raw = _get_field(raw_row, "Current Status", "current_status").lower()
    current_status = None
    if status_raw and status_raw not in ("select", "-- select --", "-- select status --"):
        try:
            current_status = SupplierCurrentStatus(status_raw)
        except ValueError as exc:
            raise BadRequestException(
                f"Row {row_number}: Invalid Current Status '{status_raw}'. Allowed values: New, Existing."
            ) from exc

    potential_raw = _get_field(raw_row, "Potential", "potential").lower()
    potential = None
    if potential_raw and potential_raw not in ("select", "-- select --", "-- select potential --"):
        try:
            potential = SupplierPotential(potential_raw)
        except ValueError as exc:
            raise BadRequestException(
                f"Row {row_number}: Invalid Potential '{potential_raw}'. Allowed values: Yes, No."
            ) from exc

    visited_raw = _get_field(raw_row, "Visited Factory/Office", "Visited Factory/Office?", "visited_factory_office").lower()
    visited_factory_office = visited_raw in ("true", "yes", "1", "y")

    status_str = _get_field(raw_row, "Status", "is_active", default="active").lower()
    is_active = status_str in ("active", "true", "yes", "1", "y")

    # --- Contact 1 (Primary Contact) ---
    calling_number_raw = _get_field(
        raw_row, "Calling Number", "Calling Number 1", "Contact Calling Number", "Contact Calling Number 1",
        "contact_calling_number", "Phone", "Phone 1", "Mobile", "Mobile 1"
    )
    whatsapp_number_raw = _get_field(
        raw_row, "WhatsApp Number", "WhatsApp Number 1", "Contact WhatsApp Number", "Contact WhatsApp Number 1",
        "contact_whatsapp_number", "WhatsApp", "WhatsApp 1"
    )
    wechat_number_raw = _get_field(
        raw_row, "WeChat Number", "WeChat Number 1", "Contact WeChat Number", "Contact WeChat Number 1",
        "contact_wechat_number", "WeChat", "WeChat 1"
    )

    calling_number = validate_phone_number(
        calling_number_raw, field_label=f"Row {row_number}: Calling Number"
    ) if calling_number_raw else None

    whatsapp_number = validate_phone_number(
        whatsapp_number_raw, field_label=f"Row {row_number}: WhatsApp Number"
    ) if whatsapp_number_raw else None

    # WeChat IDs can be alphanumeric (e.g. 'zhangwei_sales') or phone numbers; unescape leading '+ if exported
    wechat_clean = wechat_number_raw[1:].strip() if wechat_number_raw.startswith("'+") else wechat_number_raw
    wechat_number = wechat_clean or None

    email_raw = _get_field(raw_row, "Emails", "Email", "email", "emails")
    email = validate_email_format(email_raw) if email_raw else None

    brand_desc = _get_field(
        raw_row,
        "Brand of Supplier's Products",
        "Brand of Suppliers Products",
        "Brand of Supplier",
        "Supplier Brand",
        "Brand Description",
        "Brand Name",
        "Brand",
        "brand_description",
    )
    contact_salutation = _get_field(raw_row, "Salutation", "Contact Salutation", "contact_salutation")
    contact_name = _get_field(
        raw_row, "Contact Person", "Contact Person 1", "Contact Person Name", "Contact Person Name 1",
        "Primary Contact Person", "contact_full_name", "contact_person"
    )
    designation = _get_field(raw_row, "Designation", "Designation 1", "Primary Designation", "contact_designation")

    # --- Contact 2 (Secondary Contact) ---
    contact_name_2 = _get_field(
        raw_row, "Contact Person 2", "Contact Person Name 2", "Secondary Contact Person",
        "contact_full_name_2", "contact_person_2"
    )
    designation_2 = _get_field(raw_row, "Designation 2", "Secondary Designation", "contact_designation_2")
    calling_number_raw_2 = _get_field(
        raw_row, "Calling Number 2", "Contact Calling Number 2", "Secondary Calling Number",
        "contact_calling_number_2", "Phone 2", "Mobile 2"
    )
    whatsapp_number_raw_2 = _get_field(
        raw_row, "WhatsApp Number 2", "Contact WhatsApp Number 2", "Secondary WhatsApp Number",
        "contact_whatsapp_number_2", "WhatsApp 2"
    )
    wechat_number_raw_2 = _get_field(
        raw_row, "WeChat Number 2", "Contact WeChat Number 2", "Secondary WeChat Number",
        "contact_wechat_number_2", "WeChat 2"
    )
    email_raw_2 = _get_field(raw_row, "Email 2", "Contact Email 2", "Secondary Email", "email_2")

    calling_number_2 = validate_phone_number(
        calling_number_raw_2, field_label=f"Row {row_number}: Calling Number 2"
    ) if calling_number_raw_2 else None

    whatsapp_number_2 = validate_phone_number(
        whatsapp_number_raw_2, field_label=f"Row {row_number}: WhatsApp Number 2"
    ) if whatsapp_number_raw_2 else None

    wechat_clean_2 = wechat_number_raw_2[1:].strip() if wechat_number_raw_2.startswith("'+") else wechat_number_raw_2
    wechat_number_2 = wechat_clean_2 or None

    email_2 = validate_email_format(email_raw_2) if email_raw_2 else None

    contact_2_data = None
    if contact_name_2 or calling_number_2 or whatsapp_number_2 or wechat_number_2 or email_2:
        contact_2_data = {
            "person_name": (contact_name_2 or "Contact Person 2")[:150],
            "designation": (designation_2[:150] if designation_2 else None),
            "calling_number": (calling_number_2[:150] if calling_number_2 else None),
            "whatsapp_number": (whatsapp_number_2[:150] if whatsapp_number_2 else None),
            "wechat_number": (wechat_number_2[:150] if wechat_number_2 else None),
            "email": (email_2[:255] if email_2 else None),
        }

    tax_id = _get_field(raw_row, "Tax ID / GST Number", "Tax ID Number", "tax_id_number", "GST")
    if tax_id and len(tax_id) > 100:
        raise BadRequestException(f"Row {row_number}: 'Tax ID / GST Number' exceeds maximum length of 100 characters.")
    if contact_salutation and len(contact_salutation) > 10:
        raise BadRequestException(f"Row {row_number}: 'Salutation' exceeds maximum length of 10 characters.")
    for fld_label, fld_val in (
        ("Contact Person", contact_name),
        ("Designation", designation),
        ("Calling Number", calling_number),
        ("WhatsApp Number", whatsapp_number),
        ("WeChat Number", wechat_number),
    ):
        if fld_val and len(fld_val) > 150:
            raise BadRequestException(f"Row {row_number}: '{fld_label}' exceeds maximum length of 150 characters.")

    address = _get_field(raw_row, "Address", "address")
    primary_website = _get_field(raw_row, "Primary Website", "Website", "primary_website")
    secondary_website = _get_field(raw_row, "Secondary Website", "secondary_website")
    potential_reason = _get_field(raw_row, "Potential Reason", "potential_reason")
    secondary_products = _get_field(raw_row, "Secondary Products", "secondary_products_description")
    visit_remarks = _get_field(raw_row, "Visit Remarks", "visit_remarks")
    overall_remarks = _get_field(raw_row, "Overall Remarks", "overall_remarks")

    category_names_raw = _get_field(raw_row, "Product Categories", "Category", "Categories", "category_names")
    sub_category_names_raw = _get_field(raw_row, "Key Strength Sub-Categories", "Sub-Category", "Sub Categories", "sub_category_names")
    product_names_raw = _get_field(raw_row, "Products Supplied", "Products", "product_names")

    return {
        "company_name": company_name,
        "supplier_type": supplier_type,
        "brand_description": brand_desc or None,
        "country_code": country_code,
        "state_name": state_name,
        "city_name": city_name,
        "contact_salutation": contact_salutation or None,
        "contact_full_name": contact_name or None,
        "contact_designation": designation or None,
        "contact_calling_number": calling_number,
        "contact_whatsapp_number": whatsapp_number,
        "contact_wechat_number": wechat_number,
        "email": email,
        "contact_2": contact_2_data,
        "tax_id_number": tax_id or None,
        "address": address or None,
        "primary_website": primary_website or None,
        "secondary_website": secondary_website or None,
        "supplier_grade": grade,
        "current_status": current_status,
        "potential": potential,
        "potential_reason": potential_reason or None,
        "secondary_products_description": secondary_products or None,
        "visited_factory_office": visited_factory_office,
        "visit_remarks": visit_remarks or None,
        "overall_remarks": overall_remarks or None,
        "is_active": is_active,
        "category_names_raw": category_names_raw or None,
        "sub_category_names_raw": sub_category_names_raw or None,
        "product_names_raw": product_names_raw or None,
    }
