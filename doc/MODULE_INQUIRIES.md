# Module Guide: Inquiries, RFQs & Quotations (`inquiries`)

**System:** Yinglima_ERP  
**Module:** Inquiries & Quotation Lifecycle (`/inquiries`)  
**Status:** Active / Production Ready  
**Last Updated:** 2026-12-10  

---

## 1. Overview & Purpose

The **Inquiries** module governs the customer quoting lifecycle: receiving buyer RFQs, comparing multi-vendor factory quotes, running AI bill/quote extraction, generating proforma invoices, manager approval workflows, and sending finalized quotations to buyers via Email or WeChat.

---

## 2. Key Architecture & File Map

### Frontend:
* **List Page:** `Inquiries.tsx` (Route: `/inquiries`)
* **Detail & Quotation Builder:** `InquiryDetail.tsx` (Route: `/inquiries/:id`)
* **RFQ Comparison Modal:** `RfqComparisonModal.tsx`
* **AI Quote Extractor Widget:** `AiQuotationExtractor.tsx`

### Backend:
* **Routes:** `app/inquiries/routes.py`
* **Service:** `app/inquiries/service.py`
* **AI Extraction Worker:** `app/inquiries/extractor.py` (LLM-driven parser)
* **Inbound Email Poller:** `app/inquiries/email_inbound_worker.py` (Background IMAP worker)
* **Models:** `app/inquiries/models.py` (`inquiries`, `inquiry_items`, `inquiry_vendor_quotes`, `email_inbound_processed`)

---

## 3. The Inquiry & RFQ Lifecycle

```
[Buyer RFQ Created] ──> [Vendor Quotes Logged] ──> [AI Extraction / Comparison]
                                                           │
[Email / WeChat Sent] <── [Manager Approval] <── [Profit Margins Calculated]
```

---

## 4. Inbound Email Poller & Atomic Database Deduplication

To eliminate duplicate AI quotation extraction and double-billing of OpenAI/Gemini tokens during server restarts or concurrent worker loops:

1. **Relational Deduplication Ledger (`email_inbound_processed`):**
   - Stores processed message IDs, UIDs, and timestamps in PostgreSQL.
   - Guarded by unique constraint on `(message_id, uid, inquiry_id, supplier_id)`.
2. **Deduplication Check Cycle:**
   - Before downloading attachments or sending text to the LLM extraction prompt, the worker queries `SELECT 1 FROM email_inbound_processed WHERE message_id = :mid`.
   - If found, the message is skipped immediately with zero LLM API cost.
3. **Atomic Transaction Insertion:**
   - Insertion into `email_inbound_processed` is committed inside the same transaction that creates the quotation row, preventing race conditions.
4. **30-Minute Historical Baseline:**
   - Upon poller startup, a 30-minute window cutoff (`utcnow() - 30m`) stamps older historical inbox emails into the deduplication ledger so only fresh incoming supplier replies trigger extraction.
5. **Zero-Cost Follow-up Conversations:**
   - First valid supplier quote reply triggers AI parsing (`QT-AUTO-01`).
   - All subsequent replies, delivery discussions, and negotiation emails append to the thread timeline with **0 OpenAI API calls**.

---

## 5. Automated Event Notifications

Whenever a buyer submits or an operator logs a new inquiry:
* **Event Hook:** `inquiry_created`
* **Trigger Payload:** `{ "inquiry_id": inquiry.id, "inquiry_code": inquiry.inquiry_code, "buyer_name": buyer.company_name, "buyer_id": buyer.id }`
* **Notification Delivery:** Real-time in-app notification delivered to sales and procurement coordinators configured in Notification Settings.
* **Direct Navigation:** Clicking the topbar alert navigates directly to `/inquiries/{inquiry_id}`.

---

## 6. What Needs to Be Verified (Testing Checklist)

- [ ] **Creation & Item Entry:**
  - Create an Inquiry for an active Buyer. Add 3 target products with required quantities.
- [ ] **Vendor Quote Comparison:**
  - Enter quotes from 2 different suppliers for the same inquiry item. Verify comparison matrix highlights lowest unit cost.
- [ ] **Approval Workflow Gate:**
  - Verify that only users with `inquiry.approve` permission can click the **Approve Quotation** button.
  - Non-approvers must see the button disabled or hidden.
- [ ] **Quotation Dispatch:**
  - Gated by `inquiry.send_message`. Verify PDF generation and email/wechat dialog.
- [ ] **Email Deduplication Verification:**
  - Restart the backend and verify that `email_inbound_processed` prevents re-extracting previously processed supplier quotes.

---

## 7. Critical Constraints: What to KEEP / What NOT to Break

> [!CAUTION]
> **Strict rules to observe when modifying Inquiries:**

1. **Permission Separation:**
   - Standard sales reps can create and edit inquiries (`inquiry.create`, `inquiry.update`), but only managers can approve quotes (`inquiry.approve`). Never combine these two into a single permission.
2. **Approved Status Lock:**
   - Once an inquiry is marked `APPROVED`, line items and pricing must be locked from accidental editing unless an administrator explicitly resets status to `DRAFT`.
3. **Currency Conversion Consistency:**
   - Always record the exchange rate used at quote creation time so historical quotes remain mathematically immutable when current market rates fluctuate.
4. **Deduplication Integrity:**
   - Never bypass the `email_inbound_processed` lookup; doing so will cause repeated OpenAI GPT calls on every poller loop iteration.

---

## 8. Type-Ahead & Product Master Search Specifications

### Smart Focus Dropdown Handling:
- Product dropdowns format items as `Product Name (Product Code)` (e.g. `FR400 Band Sealer MSH (DAR-00063)`).
- When a user places cursor/focus or clicks on an already-selected product item (`inputValue === label`), the dropdown automatically queries with `""` to display all active master products, highlighting the currently selected product with a green checkmark (`✓`).
- When a user types or pastes a query into the field, the input switches to active search mode (`isUserTyping = true`).
---

## 9. License & Certificate Compliance Warning Highlighting (Release 2026-10-26)

### Purpose & Architecture
To prevent shipping delays, customs rejections, or port demurrage when exporting regulated industrial items (e.g. boilers, cooling towers, chemicals, electrical equipment requiring BIS/WPC/special licenses):

1. **Master Field Linkage (`license_certificate_required`):**
   - In Product Master (`Product.license_certificate_required`), products can be tagged with specific mandatory compliance certificates.
   - Any product requiring a certificate displays a red badge `⚠️ LICENSE NEEDED` and pink background in the Product Master list.
2. **Automated Flagging in Inquiries (`requires_license`):**
   - The moment a product is added to an Inquiry consignment (via Quick Add, Single Add, or Excel Import), the inquiry system reads `license_certificate_required` from the Product Master.
3. **High-Visibility RED Highlighting on Inquiry List Cards (`Inquiries.tsx`):**
   - In the left-side product cards list (`ItemsView`), any item requiring a license is highlighted with:
     - Soft red background (`#fef2f2`).
     - Distinct red border (`#fca5a5` / `2.5px solid #ef4444` when selected).
     - Dedicated `⚠️ LICENSE NEEDED` badge in the header.
     - Red item title (`#991b1b`).
4. **Prominent Remark in List:**
   - On the item card itself, a dedicated remark banner is rendered:
     `⚠️ License Needed: [License Details from Product Master]`
   - In the right-side detail view header, a compliance warning banner is prominently displayed so sales and procurement teams never miss mandatory export/import licenses.





## Master Production Readiness Remediation (2026-11-28)
- **Signed Inbound Webhook Hardening (`BUG-004`, `inquiries/routes.py`):**
  - Hardened `POST /api/v1/inquiries/inbound-webhook` with mandatory HMAC-SHA256 verification (`X-Webhook-Signature` / `X-Signature-256` with `hmac.compare_digest`), timestamp tolerance (`X-Webhook-Timestamp`), replay protection (`409 Conflict` via nonce/signature cache), per-client rate limiting (`429 Too Many Requests`), and strict Pydantic payload validation (`422`).
  - Removed unsafe fallback logic that blindly attached arbitrary inbound payloads to the latest `InquiryItem` or created unverified quotations.
- **SMTP Secret Scrubbing (`BUG-002`, `core/config.py`, `common/email.py`, `email_inbound_worker.py`):**
  - Removed all hardcoded Gmail App Password / SMTP credential defaults from source and `.env.defaults`; SMTP credentials load strictly from environment variables, fail safely when unconfigured, and redact credentials from error logs.


---

## Production Readiness Targeted Remediation (2026-11-30)

- **Signed Expiring Public RFQ Tokens (`AUD-036` — `inquiries/public_quotes.py`, `inquiries/routes.py`, `inquiries/email_inbound_worker.py`):**
  - Replaced unsigned `{rfq_hex}_{supplier_hex}` public quote links with HS256-signed expiring JWT tokens (`aud`, `iss`, `exp`, `jti`, `rfq_id`, `supplier_id`).
  - Public quote endpoints verify `supplier_id` belongs to the RFQ's invited `supplier_ids`, enforce `RFQ.deleted_at IS NULL`, rate-limit submissions, block duplicate submissions (`HTTP 409`), and return generic `HTTP 400` errors without leaking PyJWT internals.
  - Inbound email/webhook quotation matching resolves `rfq_id` and `supplier_id` strictly from the verified token and no longer falls back to `item.proposed_by` (a user UUID) or an arbitrary first `Supplier` record.
- **WeCom Integration Hardening (`AUD-051` — `inquiries/wechat_service.py`):**
  - Removed all 4 hardcoded default WeCom credentials (`WECOM_CORP_ID`, `WECOM_SECRET`, `WECOM_TOKEN`, `WECOM_ENCODING_AES_KEY` now default to `""` and must be injected via environment variables).
  - Fails closed when no recipient user IDs resolve (removed `@all` company-wide broadcast fallback).
  - Enforced constant-time `hmac.compare_digest` signature checks, timestamp skew validation, nonce replay protection, strict PKCS7 padding + `receiveid == corp_id` verification, and DTD/entity-safe XML parsing.
- **Route Ordering & Mailer Origin Controls (`AUD-041`, `AUD-048` — `inquiries/routes.py`):**
  - Moved `GET /api/v1/inquiries/sample-template` above `GET /api/v1/inquiries/{inquiry_id}` so CSV template download returns `200 text/csv` instead of `422`.
  - Built outbound RFQ links from trusted `settings.FRONTEND_URL` (ignoring untrusted `Origin` headers) and validated `quote_url` origin and registered supplier recipient emails in manual RFQ sends.
- **Mutually Exclusive KPI & Tab Filters (`AUD-049` — `frontend/src/pages/Inquiries.tsx`):**
  - Updated Inquiries KPI buckets and tab filters so `Pending` (proposed only), `Ongoing` (partial only), and `Completed` (fully approved) are mutually exclusive and sum cleanly to `Total Order`.

---

## UI Header Cleanup (2026-12-10)
- **Company-Wise Inquiries Header (`frontend/src/pages/Inquiries.tsx`):** Removed the muted helper subtitle (`Select a buyer company to see its consignments (e.g. FB1, FB2, ING1…).`) beneath the `Inquiries — Company Wise` heading for a cleaner header layout.

## Comprehensive Inquiries Bug-Fix & Hardening Pass (2026-12-16)
- **Public RFQ & `"All Suppliers"` Fix (`routes.py`, `public_quotes.py`):** Persisted resolved `rfq.supplier_ids` when dispatching `"all"`-supplier single/bulk RFQs so suppliers clicking `/quote/{token}` never hit `403 Forbidden`; added token `item_id` verification, bounded rate-limit bucket eviction, snapshot `item.uom_id` lookup, safe `Buyer.company_name` fallback, and redacted internal `procurement_remarks` from the public response.
- **RBAC, Status & Data Integrity (`service.py`, `repository.py`, `routes.py`):** Enforced `inquiry.approve` on pre-approved item create/bulk/import; counted `PO_CREATED` alongside `APPROVED` in `count_approved_for_item` so moving a quote to `po_created` or deleting a pending quote never un-approves the item; cascaded soft-delete from consignment to child items/quotations/RFQs and filtered deleted items/inquiries out of gallery & last-purchase queries; wrapped `import_items` per-row writes in `SAVEPOINT` (`begin_nested()`); persisted `attachment_url`/`attachment_filename` in `create_quotation`, fixed trash-revival lookup by ID, allowed clearing optional text fields via `exclude_unset=True`, forwarded `branch_id`, and made `generate_quote_number()` collision-safe.
- **Inbound Email / WeCom / AI / Email Security (`routes.py`, `wechat_service.py`, `email_inbound_worker.py`, `ai_extractor.py`):** Escaped all HTML in `send_inquiry_email_message`; fixed WeCom exhausted supplier cursor, removed blind fallback to arbitrary Inquiry/Supplier, and moved nonce tracking after SHA1 signature verification; guarded `email_inbound_worker` with `is_quotation_detected`, fixed multi-item `c_item.quantity` calculation, and removed hardcoded developer email substrings; guarded `ai_extractor` JSON parsing and `inbound_quotation_webhook` `.scalars().first()` / date parsing.
- **Frontend Fixes (`Inquiries.tsx`, `PublicSupplierQuotePage.tsx`):** Fixed `/suppliers?page_size=` & `/buyers?is_active=true` pagination params (removing the 20-supplier cap), stabilized RFQ draft template `useEffect` dependencies so 15s polling never wipes user draft edits, fixed email/WeChat-only draft validation, fixed race conditions & composer state leaks across product switches, fixed multi-currency USD conversion (`CNY`/`INR`/`EUR`/`USD`), removed hardcoded fake product codes (`#PC1093W40`/`#PC10956df`), reset stale items in `QuickInquiryDrawer` when switching to `"__NEW__"`, and aligned `PublicSupplierQuotePage.tsx` with `VITE_API_ORIGIN` and safe error parsing.
