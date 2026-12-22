"""
Application Configuration.

All runtime configuration is centralized here and sourced from environment
variables (with a local ``.env`` file supported for development). No module
in this codebase should read ``os.environ`` directly -- everything must flow
through the single :class:`Settings` instance exposed as ``settings``.

Why centralize configuration like this?
----------------------------------------
1. **Single source of truth** - every config value has exactly one
   definition, one type, one default, and one validation rule.
2. **Fail fast** - Pydantic validates types and required fields at process
   startup, not three requests into production.
3. **Testability** - tests can construct a ``Settings`` object directly with
   overrides instead of monkey-patching environment variables everywhere.
4. **Twelve-Factor compliance** - config lives in the environment, not in
   code, which is what allows the same build artifact to run unmodified in
   dev, staging, and production.
"""

from __future__ import annotations

from enum import Enum
from functools import lru_cache

from pydantic import Field, PostgresDsn, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class EnvironmentEnum(str, Enum):
    """Supported deployment environments."""

    LOCAL = "local"
    DEVELOPMENT = "development"
    STAGING = "staging"
    PRODUCTION = "production"
    TEST = "test"


class Settings(BaseSettings):
    """
    Strongly-typed application settings, populated from environment
    variables and/or a ``.env`` file at the project root.

    Grouped by concern for readability. Every field has a sane local-dev
    default EXCEPT secrets and the database URL, which must be supplied
    explicitly so that production can never silently boot with a dev
    default.
    """

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    # -------------------------------------------------------------------
    # Application metadata
    # -------------------------------------------------------------------
    ERP_INSTANCE_ID: str = Field(
        default="erp-02",
        description="Unique machine identifier for this ERP instance across the ecosystem.",
    )
    APP_NAME: str = "ERP Backend"
    APP_VERSION: str = "0.1.0"
    ENVIRONMENT: EnvironmentEnum = EnvironmentEnum.LOCAL
    DEBUG: bool = False

    # -------------------------------------------------------------------
    # API
    # -------------------------------------------------------------------
    API_V1_PREFIX: str = "/api/v1"
    DOCS_URL: str | None = "/docs"
    REDOC_URL: str | None = "/redoc"
    OPENAPI_URL: str | None = "/openapi.json"

    # Absolute path to the built frontend (the React app's `dist/` folder).
    # Unset by default: local development runs the API and the Vite dev
    # server as two separate processes (see frontend/vite.config.ts's proxy).
    # Set this for a same-origin production deploy where this backend also
    # serves the built SPA -- see create_application()'s static mount.
    FRONTEND_DIST_DIR: str | None = None

    # -------------------------------------------------------------------
    # Server & Service URLs
    # -------------------------------------------------------------------
    HOST: str = "0.0.0.0"
    PORT: int = 8001
    BACKEND_URL: str = ""
    FRONTEND_URL: str = ""

    # -------------------------------------------------------------------
    # CORS
    # -------------------------------------------------------------------
    # Stored as raw comma-separated strings from the environment (e.g.
    # "https://a.com,https://b.com" or "*"), and exposed as parsed lists
    # via the properties below. Pydantic Settings would otherwise attempt
    # to JSON-decode `list[str]` fields sourced from the environment,
    # which rejects plain comma-separated values -- so we keep the raw
    # field a `str` and do the splitting ourselves.
    CORS_ALLOWED_ORIGINS: str = (
        "http://localhost:5173,http://127.0.0.1:5173,"
        "http://localhost:5170,http://127.0.0.1:5170,"
        "http://localhost:5174,http://127.0.0.1:5174"
    )
    CORS_ALLOW_CREDENTIALS: bool = True
    CORS_ALLOWED_METHODS: str = "*"
    CORS_ALLOWED_HEADERS: str = "*"

    # -------------------------------------------------------------------
    # Database
    # -------------------------------------------------------------------
    DATABASE_URL: PostgresDsn | str = Field(
        default="postgresql+asyncpg://erp_user:erp_password@localhost:5432/erp_db",
        description="Async SQLAlchemy connection string, e.g. "
        "postgresql+asyncpg://user:pass@host:5432/dbname",
    )
    DIRECT_URL: str | None = Field(
        default=None,
        description="Direct PostgreSQL connection string for LISTEN/NOTIFY or migration scripts (bypassing poolers)",
    )
    # Sized for ~100+ concurrent active users behind a small number of
    # Uvicorn/Gunicorn worker processes. Each worker gets its OWN pool of
    # this size (SQLAlchemy pools are per-process), so with e.g. 4 workers
    # the effective ceiling is roughly 4 * (POOL_SIZE + MAX_OVERFLOW) = 400
    # connections -- keep this in mind alongside PostgreSQL's own
    # `max_connections` (and put PgBouncer in front in production so the
    # database itself isn't holding hundreds of idle connections).
    DATABASE_POOL_SIZE: int = 10
    DATABASE_MAX_OVERFLOW: int = 10
    DATABASE_POOL_TIMEOUT_SECONDS: int = 30
    DATABASE_POOL_RECYCLE_SECONDS: int = 1800
    DATABASE_ECHO: bool = False
    DATABASE_CONNECT_RETRIES: int = 5
    DATABASE_CONNECT_RETRY_DELAY_SECONDS: float = 2.0
    DATABASE_DISABLE_STATEMENT_CACHE: bool = False

    # -------------------------------------------------------------------
    # Logging
    # -------------------------------------------------------------------
    LOG_LEVEL: str = "INFO"
    LOG_JSON: bool = True

    # -------------------------------------------------------------------
    # Timezone
    # -------------------------------------------------------------------
    # The application always stores and processes time in UTC internally.
    # This is not meant to be overridden per-environment; it is exposed as
    # a setting purely so it is documented and testable in one place.
    APP_TIMEZONE: str = "UTC"

    # -------------------------------------------------------------------
    # Future extension points (Redis / Celery-ready, disabled for Phase 1)
    # -------------------------------------------------------------------
    # Set CACHE_BACKEND=redis once running with more than one worker
    # process/instance -- "in_memory" is per-process, so with multiple
    # workers each one has its own disconnected cache, which silently
    # breaks any cache-based invalidation/consistency the app relies on.
    # No call-site code changes needed to flip this; see cache backend
    # wiring in app/core/cache.py (or equivalent).
    CACHE_BACKEND: str = "in_memory"  # switch to "redis" later, no code change needed at call sites
    REDIS_URL: str = "redis://localhost:6379/0"
    QUEUE_BACKEND: str = "in_process"  # switch to "celery" / "rabbitmq" later

    # -------------------------------------------------------------------
    # Built-in Memory Cache (Phase 5)
    # -------------------------------------------------------------------
    CACHE_MAX_SIZE: int = 10_000
    CACHE_DEFAULT_TTL_SECONDS: int | None = None
    CACHE_CLEANUP_INTERVAL_SECONDS: float = 60.0

    # -------------------------------------------------------------------
    # Soft-Delete Retention / Trash Auto-Purge
    # -------------------------------------------------------------------
    # Every user-facing delete across the system is a SOFT delete (sets
    # ``deleted_at``; see app.database.base.SoftDeleteMixin and
    # app.common.base_repository.BaseRepository.delete). A soft-deleted
    # record sits in Trash and can be restored at any time up until it is
    # permanently purged. RETENTION_DAYS controls how long that window is;
    # 365 * 4 = 1460 days ("keep for 4 years") is the default per company
    # policy. Restoring a record at any point resets nothing -- it simply
    # becomes a normal live record again with no ``deleted_at``/purge date,
    # exactly as if it had never been deleted, and stays until a user
    # deletes it again (soft-deleting it a second time starts a fresh
    # 4-year countdown from that new deletion).
    TRASH_RETENTION_DAYS: int = 1460  # 365 * 4
    # How often the background purge worker checks for records past their
    # retention window. Daily is frequent enough for a years-long
    # retention policy and cheap enough to not matter performance-wise.
    TRASH_PURGE_CHECK_INTERVAL_SECONDS: float = 86400.0  # 24 hours

    # -------------------------------------------------------------------
    # Authentication / JWT (Phase 2)
    # -------------------------------------------------------------------
    JWT_SECRET_KEY: str = Field(
        default="CHANGE-ME-IN-PRODUCTION-this-is-a-local-dev-only-secret",
        description="HMAC signing secret for access/refresh tokens. MUST be overridden via env "
        "in every non-local environment.",
    )
    JWT_ALGORITHM: str = "HS256"
    MEMBER_PASSWORD_ENCRYPTION_KEY: str = Field(
        default="CHANGE-ME-IN-PRODUCTION-this-is-a-local-dev-only-secret-2",
        description="Encryption key for the Teams 'Add Member' admin-recoverable password "
        "feature (app.members). MUST be overridden via env, and MUST differ from "
        "JWT_SECRET_KEY, in every non-local environment. Rotating this key makes every "
        "previously-encrypted member password unrecoverable.",
    )
    JWT_ISSUER: str = "erp-backend"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 30
    REFRESH_TOKEN_EXPIRE_DAYS: int = 365  # 1 year; access tokens stay short and renew through it

    @field_validator("ACCESS_TOKEN_EXPIRE_MINUTES", mode="after")
    @classmethod
    def _cap_access_token_ttl(cls, v: int) -> int:
        # BUG-012: Never mint multi-year access tokens even if legacy .env had 5256000.
        if v <= 0 or v > 120:
            return 30
        return v

    @field_validator("REFRESH_TOKEN_EXPIRE_DAYS", mode="after")
    @classmethod
    def _cap_refresh_token_ttl(cls, v: int) -> int:
        if v <= 0 or v > 365:
            return 365
        return v

    # -------------------------------------------------------------------
    # Password policy
    # -------------------------------------------------------------------
    PASSWORD_MIN_LENGTH: int = 10
    PASSWORD_REQUIRE_UPPERCASE: bool = True
    PASSWORD_REQUIRE_LOWERCASE: bool = True
    PASSWORD_REQUIRE_DIGIT: bool = True
    PASSWORD_REQUIRE_SPECIAL: bool = True
    PASSWORD_HISTORY_SIZE: int = 5
    PASSWORD_MAX_AGE_DAYS: int = 90

    # -------------------------------------------------------------------
    # Login security / account lockout / rate limiting
    # -------------------------------------------------------------------
    MAX_FAILED_LOGIN_ATTEMPTS: int = 5
    ACCOUNT_LOCK_MINUTES: int = 15
    LOGIN_RATE_LIMIT_MAX_ATTEMPTS: int = 10
    LOGIN_RATE_LIMIT_WINDOW_SECONDS: int = 300

    # -------------------------------------------------------------------
    # Cookie support (optional secure-cookie delivery of the refresh token)
    # -------------------------------------------------------------------
    AUTH_USE_SECURE_COOKIES: bool = False
    AUTH_REFRESH_COOKIE_NAME: str = "refresh_token"

    # -------------------------------------------------------------------
    # Bootstrap / seed data (used only by scripts/seed.py)
    # -------------------------------------------------------------------
    BOOTSTRAP_ADMIN_USERNAME: str = "admin"
    BOOTSTRAP_ADMIN_EMAIL: str = "admin@example.com"
    BOOTSTRAP_ADMIN_PASSWORD: str = "ChangeMe!12345"

    # -------------------------------------------------------------------
    # Pagination / search / sorting (Phase 2.5: shared list-endpoint framework)
    # -------------------------------------------------------------------
    DEFAULT_PAGE_SIZE: int = 20
    MAX_PAGE_SIZE: int = 10000
    DEFAULT_SORT_ORDER: str = "asc"

    # -------------------------------------------------------------------
    # SMTP / Automated Email Dispatch (BUG-002: env-only, never hardcode)
    # -------------------------------------------------------------------
    SMTP_HOST: str = "smtp.gmail.com"
    SMTP_PORT: int = 587
    SMTP_USER: str = ""
    SMTP_PASSWORD: str = ""
    SMTP_FROM_EMAIL: str = ""
    SMTP_FROM_NAME: str = "Yinglima Procurement Team"
    SMTP_USE_TLS: bool = True

    # -------------------------------------------------------------------
    # ERP Identity (Multi-ERP Platform, Phase 2)
    # -------------------------------------------------------------------
    # This ERP instance's own stable, machine-readable identity within the
    # future multi-ERP ecosystem (ERP_Main's control plane / ERP Registry).
    # Deliberately just configuration -- nothing in this codebase reads
    # ERP_KEY today, and no existing module/route/service depends on it.
    # It exists so a *future* SSO/federation integration point has exactly
    # one place to read "which ERP am I" from, rather than that value
    # being hardcoded or scattered across source files (see Phase 2 Step 7
    # of the Multi-ERP Platform brief).
    #
    # IMPORTANT: this is NOT the same concept as `organizations` (this
    # ERP's own single company profile) or `master_companies` (the group
    # operating-company lookup list referenced by Product/Planning's
    # `organization_id`). Those two existing concepts are completely
    # unrelated to ERP identity and must never be confused with it -- see
    # docs/MULTI_ERP_ARCHITECTURE.md §4 for the full disambiguation.
    ERP_KEY: str = "yinglima"
    ERP_DISPLAY_NAME: str = "Yinglima ERP"

    # -------------------------------------------------------------------
    # Mobile App (Flutter) -- see app/mobile and doc/SYSTEM_DOCUMENTATION.md
    # -------------------------------------------------------------------
    # Versions the mobile app compares itself against on start-up
    # (GET /mobile/bootstrap): below MIN -> forced update, below LATEST ->
    # optional update prompt.  Plain configuration, read from .env locally
    # and from environment variables on Render.
    MOBILE_MIN_APP_VERSION: str = "1.0.0"
    MOBILE_LATEST_APP_VERSION: str = "1.0.0"
    # Push notifications through Firebase Cloud Messaging (HTTP v1).  Off by
    # default: with MOBILE_PUSH_ENABLED=false (or no service account) nothing
    # is sent and nothing else changes.  FCM_SERVICE_ACCOUNT_JSON accepts the
    # service-account JSON itself or the same JSON base64-encoded.
    MOBILE_PUSH_ENABLED: bool = False
    FCM_PROJECT_ID: str = ""
    FCM_SERVICE_ACCOUNT_JSON: str = ""

    # Phase 4 feature flag (Section 59): when true, every call to
    # EventDispatcher.publish_lifecycle_event also writes a durable event
    # (see app.durable_events) in the same transaction as the business
    # write, in addition to the existing in-memory WebSocket broadcast.
    # Defaults to False so this pilot migration is reversible with zero
    # code change -- flip to True only once Phase 3's durable_events
    # tables exist in the target database (migration c3d4e5f6a7b1).
    DURABLE_EVENTS_ENABLED: bool = False

    # -------------------------------------------------------------------
    # Federation / SSO (Multi-ERP Platform, Phase 4)
    #
    # Additive login option alongside the existing direct username/
    # password login above -- see app.federation. Direct login remains
    # fully functional; nothing here replaces app.auth's own JWT/session
    # implementation (Phase 4 Step 28: direct login stays available
    # during rollout).
    # -------------------------------------------------------------------
    YINGLIMA_SSO_ENABLED: bool = True
    ERP_MAIN_ISSUER: str = Field(
        default="",
        description="ERP_Main's OIDC issuer URL. Federation ID tokens with any other `iss` are rejected.",
    )
    ERP_MAIN_JWKS_URL: str = Field(
        default="",
        description="Where this ERP fetches ERP_Main's public signing keys to verify federation ID tokens.",
    )
    ERP_MAIN_API_BASE_URL: str = Field(
        default="",
        description="Base URL for calling ERP_Main's own API (e.g. the internal membership lookup).",
    )
    SSO_HANDOVER_REQUIRE_CENTRAL_VERIFICATION: bool = Field(
        default=True,
        description="When True (default), POST /auth/sso-handover only signs a user in after ERP_Main itself "
        "confirms the caller's central ecosystem session is active, belongs to the same email, and grants access "
        "to THIS ERP. The handover token is created in the browser, so it can never be trusted on its own. "
        "Set False only as a temporary emergency rollback.",
    )
    SSO_HANDOVER_VERIFY_TIMEOUT_SECONDS: float = Field(
        default=40.0,
        description="How long to wait for ERP_Main when verifying a handover (it may be waking from sleep).",
    )
    FEDERATION_CLIENT_ID: str = Field(
        default="",
        description="This ERP's own OIDC client_id, as issued by ERP_Main at federation-client registration "
        "time. The `aud` claim on every federation ID token this ERP accepts must exactly equal this value.",
    )
    FEDERATION_CLIENT_SECRET: str = Field(
        default="",
        description="This ERP's own OIDC client_secret, as issued (once, plaintext) by ERP_Main at "
        "federation-client registration time. Used ONLY server-to-server, by this backend, to call "
        "ERP_Main's POST /federation/token when exchanging a browser-supplied authorization code for a "
        "signed id_token. MUST NEVER be sent to or read by frontend code, and MUST be overridden via env "
        "in every non-local environment.",
    )
    FEDERATION_SERVICE_CREDENTIAL: str = Field(
        default="CHANGE-ME-IN-PRODUCTION-erp-main-service-credential",
        description="This ERP's own service credential (issued by ERP_Main's app.service_identity) for "
        "calling ERP_Main's internal membership-lookup endpoint. MUST be overridden via env in every "
        "non-local environment. Never confused with FEDERATION_CLIENT_ID/secret above, which authenticate "
        "the federation token EXCHANGE, not this separate internal API call.",
    )
    # Phase 9: Incoming Service Credential from ERP_Main with Rotation Support
    ERP_MAIN_SERVICE_CREDENTIAL: str = Field(
        default="",
        description="Service credential expected from ERP_Main for incoming provisioning requests.",
    )
    ERP_MAIN_SERVICE_CREDENTIAL_PREVIOUS: str | None = Field(
        default=None,
        description="Previous service credential from ERP_Main to support zero-downtime rotation.",
    )

    PEER_SERVICE_CREDENTIALS: str = Field(
        default="",
        description="Comma-separated accepted service credentials from peer ERPs and ERP_Main. Must be supplied via environment.",
    )

    def get_expected_erp_main_credentials(self) -> list[str]:
        """Return list of valid incoming credentials from ERP_Main and peer ERPs."""
        creds: list[str] = []
        if self.ERP_MAIN_SERVICE_CREDENTIAL and "CHANGE-ME" not in self.ERP_MAIN_SERVICE_CREDENTIAL:
            creds.append(self.ERP_MAIN_SERVICE_CREDENTIAL)
        if self.ERP_MAIN_SERVICE_CREDENTIAL_PREVIOUS and "CHANGE-ME" not in self.ERP_MAIN_SERVICE_CREDENTIAL_PREVIOUS:
            creds.append(self.ERP_MAIN_SERVICE_CREDENTIAL_PREVIOUS)
        if (
            self.FEDERATION_SERVICE_CREDENTIAL
            and "CHANGE-ME" not in self.FEDERATION_SERVICE_CREDENTIAL
            and self.FEDERATION_SERVICE_CREDENTIAL not in creds
        ):
            creds.append(self.FEDERATION_SERVICE_CREDENTIAL)
        for p in self.PEER_SERVICE_CREDENTIALS.split(","):
            p_clean = p.strip()
            if p_clean and "CHANGE-ME" not in p_clean and p_clean not in creds:
                creds.append(p_clean)
        return creds

    def get_outbound_service_credential(self) -> str:
        """Resolve the active non-placeholder service credential matching peer/ERP_Main auth priority."""
        if self.ERP_MAIN_SERVICE_CREDENTIAL and "CHANGE-ME" not in self.ERP_MAIN_SERVICE_CREDENTIAL:
            return self.ERP_MAIN_SERVICE_CREDENTIAL
        if self.FEDERATION_SERVICE_CREDENTIAL and "CHANGE-ME" not in self.FEDERATION_SERVICE_CREDENTIAL:
            return self.FEDERATION_SERVICE_CREDENTIAL
        expected = self.get_expected_erp_main_credentials()
        if expected:
            return expected[0]
        return self.FEDERATION_SERVICE_CREDENTIAL

    # Inbound Quotation Webhook Security (BUG-004)
    INBOUND_WEBHOOK_SECRET: str = Field(
        default="",
        description="Environment-configured HMAC-SHA256 secret for POST /api/v1/inquiries/inbound-webhook.",
    )
    INBOUND_WEBHOOK_REQUIRE_SIGNATURE: bool = Field(
        default=True,
        description="Enforce HMAC-SHA256 signature and timestamp replay protection on inbound quotation webhooks.",
    )
    INBOUND_WEBHOOK_MAX_SKEW_SECONDS: int = Field(
        default=300,
        description="Maximum allowed timestamp age/skew in seconds for inbound webhook replay protection.",
    )

    ERP_MAIN_URL: str = Field(
        default="",
        description="Optional single public URL of ERP_Main (e.g. https://erp-main-backend.onrender.com). When set it "
        "is tried first for session verification, so one variable is enough on Render.",
    )
    SSO_HANDOVER_STALE_OK_SECONDS: float = Field(
        default=900.0,
        description="If ERP_Main is unreachable, accept a session this ERP verified as active within this many seconds.",
    )

    def federation_config_problems(self) -> list[str]:
        """Human-readable problems that make cross-ERP sign-in impossible in this environment (empty list = fine)."""
        problems: list[str] = []
        if not self.is_production:
            return problems
        local = ("localhost", "127.0.0.1", "0.0.0.0")
        base = (self.ERP_MAIN_API_BASE_URL or "")
        if not (getattr(self, "ERP_MAIN_URL", "") or "").strip() and (not base.strip() or any(h in base for h in local)):
            problems.append(
                "ERP_MAIN_API_BASE_URL still points to localhost. Set ERP_MAIN_API_BASE_URL (or ERP_MAIN_URL) to the "
                "public ERP_Main address, e.g. https://<erp-main-backend>.onrender.com/api/v1"
            )
        if not self.get_expected_erp_main_credentials():
            problems.append("No ERP_Main service credential is configured (ERP_MAIN_SERVICE_CREDENTIAL).")
        if (not (self.ERP_MAIN_ISSUER or "").strip() or any(h in (self.ERP_MAIN_ISSUER or "") for h in local)) and not (getattr(self, "ERP_MAIN_URL", "") or "").strip():
            problems.append("ERP_MAIN_ISSUER still points to localhost.")
        return problems

    FEDERATION_JWKS_CACHE_TTL_SECONDS: int = 300
    ENFORCE_CENTRAL_MEMBERSHIP_ON_LOGIN: bool = Field(
        default=False,
        description="When True, POST /auth/login verifies with ERP_Main that the user holds an ACTIVE membership and GlobalUser is ACTIVE.",
    )

    # Peer ERP Direct Integration Endpoints (Phase 8E - Direct runtime ERP-to-ERP delivery)
    PEER_ERP_ENDPOINTS: str = Field(
        default="",
        description="Comma-separated key=url mapping of peer ERP base URLs for direct runtime sync.",
    )

    @property
    def peer_erp_endpoints_map(self) -> dict[str, str]:
        """Parse PEER_ERP_ENDPOINTS into a key -> url dictionary."""
        mapping: dict[str, str] = {}
        for item in self.PEER_ERP_ENDPOINTS.split(","):
            if "=" in item:
                k, v = item.strip().split("=", 1)
                mapping[k.strip().lower()] = v.strip().rstrip("/")
        return mapping

    # -------------------------------------------------------------------
    # Supabase Storage
    # -------------------------------------------------------------------
    SUPABASE_PROJECT_ID: str = Field(
        default="mpvzjzunkiqchhhvxrza",
        description="Supabase Project ID for storage and REST endpoints",
    )
    SUPABASE_SERVICE_KEY: str | None = Field(
        default=None,
        description="Supabase Service Role Secret Key (with admin storage permissions)",
    )
    SUPABASE_ANON_KEY: str | None = Field(
        default=None,
        description="Supabase Public Anon Key",
    )
    SUPABASE_URL: str | None = Field(
        default=None,
        description="Optional custom Supabase base URL (defaults to https://{SUPABASE_PROJECT_ID}.supabase.co)",
    )

    @property
    def supabase_base_url(self) -> str:
        """Return the effective Supabase base URL."""
        if self.SUPABASE_URL:
            return self.SUPABASE_URL.rstrip("/")
        return f"https://{self.SUPABASE_PROJECT_ID}.supabase.co"

    @property
    def supabase_auth_key(self) -> str | None:
        """Return the preferred key for Supabase API requests (service key preferred)."""
        return self.SUPABASE_SERVICE_KEY or self.SUPABASE_ANON_KEY

    @property
    def cors_allowed_origins_list(self) -> list[str]:
        """Parse CORS_ALLOWED_ORIGINS into a list, splitting on commas."""
        return [item.strip() for item in self.CORS_ALLOWED_ORIGINS.split(",") if item.strip()]

    @property
    def cors_allowed_methods_list(self) -> list[str]:
        """Parse CORS_ALLOWED_METHODS into a list, splitting on commas."""
        return [item.strip() for item in self.CORS_ALLOWED_METHODS.split(",") if item.strip()]

    @property
    def cors_allowed_headers_list(self) -> list[str]:
        """Parse CORS_ALLOWED_HEADERS into a list, splitting on commas."""
        return [item.strip() for item in self.CORS_ALLOWED_HEADERS.split(",") if item.strip()]

    @property
    def is_production(self) -> bool:
        """Return True when running in the production environment."""
        return self.ENVIRONMENT == EnvironmentEnum.PRODUCTION

    def validate_production_secrets(self) -> None:
        """
        Refuse to boot in production with placeholder secrets, wildcard CORS, or SQLite.

        Called explicitly from the application lifespan (not from
        ``__init__``) so that unit tests / local tooling importing
        ``Settings`` never trip this check unexpectedly.
        """
        if self.is_production and "CHANGE-ME" in self.JWT_SECRET_KEY:
            raise RuntimeError(
                "JWT_SECRET_KEY is still set to its placeholder value in a production "
                "environment. Set a strong, random JWT_SECRET_KEY via the environment."
            )
        if self.is_production and "CHANGE-ME" in self.MEMBER_PASSWORD_ENCRYPTION_KEY:
            raise RuntimeError(
                "MEMBER_PASSWORD_ENCRYPTION_KEY is still set to its placeholder value in a "
                "production environment. Set a strong, random MEMBER_PASSWORD_ENCRYPTION_KEY "
                "via the environment."
            )
        if self.is_production and self.JWT_SECRET_KEY == self.MEMBER_PASSWORD_ENCRYPTION_KEY:
            raise RuntimeError(
                "MEMBER_PASSWORD_ENCRYPTION_KEY must not equal JWT_SECRET_KEY in production."
            )
        if self.is_production and ("*" in self.cors_allowed_origins_list or not self.CORS_ALLOWED_ORIGINS.strip()):
            raise RuntimeError(
                "CORS_ALLOWED_ORIGINS cannot be wildcard '*' or empty in production when credentials are enabled."
            )
        if self.is_production and "sqlite" in str(self.DATABASE_URL).lower():
            raise RuntimeError(
                "DATABASE_URL cannot use SQLite in a production environment. Configure PostgreSQL."
            )
        if self.is_production and self.BOOTSTRAP_ADMIN_PASSWORD.strip() in ("", "ChangeMe!12345"):
            raise RuntimeError(
                "BOOTSTRAP_ADMIN_PASSWORD cannot remain empty or the default 'ChangeMe!12345' in production."
            )
        if self.is_production and not self.get_expected_erp_main_credentials():
            raise RuntimeError(
                "Missing or placeholder ERP_MAIN_SERVICE_CREDENTIAL in production environment. "
                "Set ERP_MAIN_SERVICE_CREDENTIAL via the environment."
            )
        for _problem in self.federation_config_problems():
            import logging as _logging

            _logging.getLogger("app.core.config").error("FEDERATION CONFIG PROBLEM: %s", _problem)

    @property
    def sync_database_url(self) -> str:
        """
        Return a synchronous (psycopg2) variant of DATABASE_URL.

        Alembic migrations run synchronously, while the application itself
        uses the async ``asyncpg`` driver. Rather than maintaining two
        separate URLs, we derive the sync URL from the single async source
        of truth.
        """
        url = str(self.DATABASE_URL).replace("postgresql+asyncpg://", "postgresql+psycopg2://")
        if "?ssl=" in url:
            url = url.replace("?ssl=", "?sslmode=")
        elif "&ssl=" in url:
            url = url.replace("&ssl=", "&sslmode=")
        return url


@lru_cache
def get_settings() -> Settings:
    """
    Return a cached, process-wide :class:`Settings` instance.

    ``lru_cache`` ensures the environment is parsed exactly once per
    process, and gives us a single dependency-injectable accessor
    (``Depends(get_settings)``) for use in FastAPI routes/services without
    re-reading the environment on every request.
    """
    return Settings()


# Module-level singleton for convenient direct import (`from app.core.config
# import settings`) in places where FastAPI's DI container is not in play
# (e.g. Alembic's env.py, startup scripts).
settings = get_settings()