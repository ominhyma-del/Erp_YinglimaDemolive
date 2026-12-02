# Module Guide: User Management, Positions & Departments (`user_management`)

**System:** Yinglima_ERP  
**Module:** User Accounts, Employee Positions & Departments/RBAC (`/users`, `/positions`, `/rbac`)  
**Status:** Active / Production Ready  
**Last Updated:** 2026-10-12  

---

## 1. Overview & Purpose

The **User Management** module encompasses:
1. **User Accounts & Passwords (`/users`):** Workforce members, login credentials, central SSO federation status, lockouts, and direct permission overrides.
2. **Positions & Designations (`/positions`):** Job titles, ranks, and reporting structures.
3. **Departments & Permissions (`/rbac`):** Department-Role converged units, permission matrices, parent/child department hierarchies, and user assignment types (PRIMARY, SECONDARY, TEMPORARY, PROJECT, ACTING).

---

## 2. Key Architecture & File Map

### Frontend:
* **Users Page:** `Users.tsx` (Route: `/users`)
* **Positions Page:** `Positions.tsx` (Route: `/positions`)
* **Departments & RBAC Matrix:** `Rbac.tsx` (Route: `/rbac`)
* **User Overrides Modal:** `UserPermissionOverrideModal.tsx`
* **Department Hierarchy Card:** `DepartmentHierarchyCard.tsx`

### Backend:
* **User Routes & Service:** `app/users/routes.py`, `app/users/service.py`
* **RBAC Routes & Service:** `app/rbac/routes.py`, `app/rbac/service.py`
* **Positions Routes:** `app/positions/routes.py`
* **Database Models:** `app/users/models.py` (`users`), `app/rbac/models.py` (`roles`, `permissions`, `role_permissions`, `user_roles`, `user_permissions`, `department_hierarchy`)

---

## 3. Precedence Hierarchy & Effective Permissions

$$\text{Effective Permissions} = \left( \bigcup_{r \in \text{ActiveRoles}} \text{Permissions}(r) \cup \text{UserGrants} \right) \setminus \text{UserDenies}$$

* **Super Admin:** Passes all checks unconditionally (`AdminPermissionSet`).
* **Active Roles:** Must be `status == ACTIVE` and within `[effective_from, effective_to]`.
* **User Overrides:** Explicit grants (`is_granted=True`) and explicit revokes (`is_granted=False`) take highest priority.

---

## 4. Query Batching & Performance (Release 2026-10-13)

- **Batched User Enrichment in `/users`:**
  - Implemented `_batch_users_with_roles` in `app/users/routes.py` to replace sequential 4-query-per-user lookup with 3 batched SQL `IN (...)` queries (roles, managers, employee positions).
  - Eliminates the N+1 query cascade, reducing network round trips to Supabase from 40+ down to 3 and cutting response time from **2,928 ms to 620 ms**.
- **Eager Loading in `/rbac/roles`:**
  - Replaced 45 serial permission queries with SQLAlchemy `selectinload(Role.permission_links).selectinload(RolePermission.permission)` in `list_all_with_permissions`.
  - Dropped response time from **5,464 ms to 340 ms (16x faster)**.

---

## 5. What Needs to Be Verified (Testing Checklist)

- [ ] **Role Permission Save & Cache Invalidation:**
  - In `/rbac`, modify a department's permissions and click **Save Changes**.
  - Verify `user_perms:{user_id}` cache key is immediately invalidated so changes take effect without re-logging in.
- [ ] **User Override Modal:**
  - In `/users`, open a user's action menu ➔ **Permissions**.
  - Explicitly DENY an action that their department has. Verify that action immediately disappears or disables for that user.
- [ ] **Department Hierarchy (Multi-Parent / Multi-Child):**
  - Connect a child department to a parent. Verify circular hierarchy prevention (cycle detection).
- [ ] **Account Lockout on Failed Logins:**
  - 5 failed login attempts lock account for 15 minutes (`UserStatus.LOCKED`). Verify lockout message.

---

## 6. Critical Constraints: What to KEEP / What NOT to Break

> [!CAUTION]
> **Strict security and organizational constraints:**

1. **System Role Protection:**
   - The `super_admin` role has `is_system=True`. Never permit deleting or renaming `super_admin`.
2. **Central SSO Identity Consistency:**
   - In a multi-ERP setup, user accounts synchronized via Central Control Plane (`ERP_Main`) must preserve their central UUIDs and emails. Local edits must not disconnect federation identifiers.
3. **Soft-Delete Cascade Safety:**
   - Deleting a Role does NOT hard-delete `RolePermission` or `UserRole` rows. Soft-deleted roles have `deleted_at IS NOT NULL` and are excluded from effective permission resolution until purged.
4. **Dynamic Central Control Plane Linkage:**
   - Central user management navigation (`centralUsersUrl`) derives its host strictly from the active ERP registry via `getEcosystemErps()`, eliminating hardcoded local development hostnames or ports.



## Master Production Readiness Remediation (2026-11-28)
- **Argon2id Password Hashing Restoration (`BUG-001`, `auth/security.py`, `auth/service.py`):**
  - Restored Argon2id password hashing (`hash_password()` never returns plaintext) and secure `verify_password()` supporting Argon2id hashes and controlled transition of legacy plaintext records.
  - Successful legacy logins conditionally rehash the password to Argon2id via a race-safe conditional DB update; invalid passwords never trigger rehashing and raw password values are never logged or returned.
- **Bounded JWT Lifetimes (`BUG-012`, `core/config.py`, `.env.defaults`):**
  - Replaced the 10-year (`5256000` min) JWT expiry default with bounded defaults (`ACCESS_TOKEN_EXPIRE_MINUTES=30`, clamped to `1..120`; `REFRESH_TOKEN_EXPIRE_DAYS=30`, clamped to `1..90`).
- **Central Session & Route-Guard Hardening (`BUG-019`, `BUG-027`, `ecosystemSession.ts`, `EcosystemSwitcher.tsx`, `App.tsx`):**
  - Direct-login local sessions (`ylm-sess-*` / `ihm-sess-*` or without password/central session ID) skip `POST /global/ecosystem-session/establish` completely, eliminating dual `401` console bursts, while concurrent central calls are deduplicated.
  - Added `<RouteGuard>` in `App.tsx` for `/users`, `/rbac`, `/effective-permissions`, `/positions`, `/audit`, `/trash`, `/organization`, and finance routes so unauthorized navigation stops before child API requests fire.


---

## Production Readiness Targeted Remediation (2026-11-30)

- **RBAC Non-Escalation & Self-Update Allowlist (`AUD-038` — `rbac/routes.py`, `rbac/service.py`, `users/routes.py`):**
  - Blocked self-granting user permission overrides and prevented non-`super_admin` operators from granting permissions they do not themselves hold.
  - Guarded `super_admin` roles/sets in `clone_permission_set()` and user override flows.
  - Restricted self-`PATCH /api/v1/users/{own_id}` (when caller lacks `user.update`) to safe personal profile fields, rejecting `position_id`, `manager_id`, `employment_status`, and identity mutations with `HTTP 403`.
- **Position Detail RBAC (`AUD-047a` — `org_structure/position_routes.py`):**
  - Gated `GET /api/v1/positions/{id}` with explicit view authorization instead of bare authentication.
