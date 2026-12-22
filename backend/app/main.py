"""
Application Entry Point.

Defines :func:`create_application`, the single FastAPI app factory used by
both the ASGI server (``uvicorn app.main:app``) and the test suite (which
can call ``create_application()`` directly to get a fresh app instance with
overridden settings/dependencies).

Startup/shutdown behavior, middleware order, CORS, exception handlers, and
router mounting are all wired together here and ONLY here, so the
composition root of the application is easy to find and reason about.
"""

from __future__ import annotations

import asyncio
import os
os.environ.setdefault("WEBSOCKETS_MAX_LINE_LENGTH", "65536")
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.api.v1.router import api_router
from app.auth.dependencies import get_current_user
from app.auth.service import CurrentUser
from app.cache.dependency import get_cleanup_worker
from app.common.storage import sanitize_filename
from app.core.config import settings
from app.core.dns_resilience import install_dns_resilience
from app.core.exception_handlers import register_exception_handlers
from app.core.logging import configure_logging, get_logger
from app.database.engine import dispose_engine, get_engine

install_dns_resilience()
from app.integration import jobs as _integration_jobs  # noqa: F401 - import registers the dispatch_integration_event handler
from app.integration import handlers as _integration_handlers  # noqa: F401 - import registers consumer handlers
from app.middleware.audit_middleware import AuditMiddleware
from app.middleware.logging_middleware import AccessLogMiddleware
from app.middleware.request_id import RequestIdMiddleware
from app.middleware.security_headers import SecurityHeadersMiddleware
from app.queue.worker import get_worker
from app.mobile.push import register_push_hooks
from app.notifications.service import register_notification_live_hooks

register_push_hooks()  # mobile push after notification commits; inert unless MOBILE_PUSH_ENABLED
register_notification_live_hooks()  # real-time WebSocket bell updates after notification commits
from app.trash.purge_worker import TrashPurgeWorker

logger = get_logger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    """
    Manage application startup and shutdown.

    Startup:
        - Configure structured logging before anything else logs.
        - Refuse to boot in production with a placeholder JWT secret.
        - Eagerly create the database engine (rather than lazily on first
          request) so connectivity problems surface immediately at boot,
          not on a random user's first request.
        - Start the background queue worker so jobs are processed immediately.
        - Start the background cache cleanup worker so expired cache
          entries are reclaimed even if nothing ever reads them again.
        - Start the background trash auto-purge worker so soft-deleted
          records past the 4-year retention window are permanently
          removed automatically, without anyone needing to trigger it.

    Shutdown:
        - Gracefully stop the background queue worker (waits for the
          currently-executing job to finish before stopping).
        - Stop the background cache cleanup worker.
        - Stop the background trash auto-purge worker.
        - Dispose of the database engine's connection pool cleanly.

    This is the correct, modern replacement for FastAPI's deprecated
    ``@app.on_event("startup")`` / ``@app.on_event("shutdown")`` decorators.
    """
    configure_logging()
    logger.info(
        "Application starting up.",
        extra={"environment": settings.ENVIRONMENT.value, "version": settings.APP_VERSION},
    )

    # Refuse to boot in production with a placeholder JWT secret. This was
    # previously defined but never invoked anywhere -- a real security gap,
    # since it meant a production deployment could silently run with the
    # well-known default signing key.
    settings.validate_production_secrets()

    # Eagerly initialize the engine to fail fast on misconfiguration.
    engine = get_engine()
    if engine.dialect.name != "sqlite":
        try:
            from sqlalchemy import text

            async with engine.begin() as _schema_conn:
                await _schema_conn.execute(
                    text("ALTER TABLE organizations ADD COLUMN IF NOT EXISTS logo_data TEXT;")
                )
        except Exception:
            logger.warning("Startup logo_data column check skipped or deferred.", exc_info=True)

    # Reliability fallback: guarantee the bootstrap admin account exists
    # every time this backend starts, with zero manual steps. Previously
    # `scripts/seed.py` had to be run by hand against this app's own
    # database (each of the three ERPs has its own, separate database --
    # see app.core.config's Supabase settings), and nothing here ever
    # reminded anyone to do it. A database that was freshly created,
    # migrated, or reset without a manual reseed had no admin account at
    # all, so every login attempt failed with a plain "Invalid
    # username/email/phone number or password." -- indistinguishable
    # from a real typo, which is exactly what made this confusing to
    # diagnose from the login screen alone.
    #
    # Calls `seed_with_session()`, NOT `scripts.seed.seed()` -- the latter
    # disposes the shared database engine when it finishes (correct for a
    # one-shot CLI script, wrong here: this app's own engine must stay
    # alive for the rest of startup and for serving requests). Gated on
    # an existence check first purely as an optimization (skips redoing
    # ~250 permission/role lookups on every single restart); it is not a
    # safety requirement, since `seed_with_session()` is itself fully
    # idempotent and -- as of this fix -- never touches an existing
    # admin's password/status either way.
    try:
        from app.users.repository import UserRepository
        from app.database.engine import get_sessionmaker

        async with get_sessionmaker()() as _bootstrap_session:
            from scripts.seed import seed_with_session as _run_bootstrap_seed

            await _run_bootstrap_seed(_bootstrap_session)
            await _bootstrap_session.commit()
    except Exception:
        # Fail-open on purpose: if this check itself can't run for any
        # reason (e.g. a migration hasn't created the users table yet on
        # a brand-new database), that is a separate, louder problem that
        # will surface clearly on the very next request anyway -- this
        # safety net must never be the thing that prevents the server
        # from starting.
        logger.warning("Bootstrap admin existence check failed; continuing startup regardless.", exc_info=True)

    # Phase 3: bootstrap the built-in durable-events consumer registry BEFORE starting
    # background workers so consumers exist and startup DDL/bootstrap does not race workers.
    from app.database.engine import get_sessionmaker as _get_sessionmaker_p3
    from app.durable_events.service import bootstrap_default_consumers
    from app.durable_events.worker import get_durable_event_worker

    async with _get_sessionmaker_p3()() as _p3_session:
        await bootstrap_default_consumers(_p3_session)
        await _p3_session.commit()

    # Start the background queue worker (Phase 4).
    worker = get_worker()
    await worker.start()

    durable_events_worker = get_durable_event_worker()
    await durable_events_worker.start()

    # Kick off the Phase 6 integration inbox polling loop. The job
    # re-enqueues itself on every run (see
    # app.integration.jobs.poll_integration_inbox), so this is a
    # one-time seed at startup, not a recurring scheduler call.
    from app.database.engine import get_sessionmaker as _get_sessionmaker
    from app.integration.jobs import enqueue_poll
    from app.queue.service import QueueService

    async with _get_sessionmaker()() as _startup_session:
        await enqueue_poll(QueueService(_startup_session))
        await _startup_session.commit()

    # Start the background cache cleanup worker (Phase 5).
    cleanup_worker = get_cleanup_worker()
    await cleanup_worker.start()

    # Start the background trash auto-purge worker: permanently deletes
    # soft-deleted records once they're older than
    # settings.TRASH_RETENTION_DAYS (4 years) and still sitting
    # un-restored in Trash. See app.trash.purge_worker for the full
    # policy this enforces.
    trash_purge_worker = TrashPurgeWorker()
    await trash_purge_worker.start()

    # Start the automated inbound email quotation worker: polls the
    # procurement inbox (SMTP_USER/SMTP_PASSWORD env vars) for supplier
    # reply emails, extracts pricing via AI, and auto-creates Quotation
    # records with zero manual clicks. No-ops silently if those env vars
    # aren't set (see EmailInboundWorker._check_inbox_and_process), so
    # this is safe to always start even on a backend instance that
    # hasn't configured a mailbox.
    from app.inquiries.email_inbound_worker import email_inbound_worker
    await email_inbound_worker.start()

    from app.common.currency import run_daily_currency_worker
    currency_task = asyncio.create_task(run_daily_currency_worker())

    yield

    logger.info("Application shutting down.")
    currency_task.cancel()

    # Gracefully drain the queue worker before closing the DB pool.
    await worker.stop()

    # Stop the durable events worker (Phase 3).
    await durable_events_worker.stop()

    # Stop the cache cleanup worker.
    await cleanup_worker.stop()

    # Stop the trash auto-purge worker.
    await trash_purge_worker.stop()

    # Stop the email inbound worker.
    await email_inbound_worker.stop()

    await dispose_engine()


def create_application() -> FastAPI:
    """
    Build and configure the FastAPI application instance.

    Kept as a factory function (rather than a bare module-level ``app =
    FastAPI()``) so tests and future entry points (e.g. a management CLI)
    can construct isolated app instances on demand.
    """
    app = FastAPI(
        title=settings.APP_NAME,
        version=settings.APP_VERSION,
        docs_url=settings.DOCS_URL,
        redoc_url=settings.REDOC_URL,
        openapi_url=settings.OPENAPI_URL,
        lifespan=lifespan,
    )

    # ---------------------------------------------------------------
    # Middleware registration.
    #
    # Starlette wraps middleware in the order added, so the LAST one
    # added runs FIRST on the way in (and last on the way out). We add
    # CORS last so it is the outermost layer, correctly handling
    # preflight requests before anything else executes. AuditMiddleware
    # is added before RequestIdMiddleware so the request ID is already
    # set on request.state by the time the audit entry is written.
    # ---------------------------------------------------------------
    from fastapi.middleware.gzip import GZipMiddleware
    app.add_middleware(GZipMiddleware, minimum_size=1000)
    app.add_middleware(AccessLogMiddleware)
    app.add_middleware(AuditMiddleware)
    app.add_middleware(RequestIdMiddleware)
    app.add_middleware(SecurityHeadersMiddleware)
    cors_origins = settings.cors_allowed_origins_list
    cors_allow_credentials = settings.CORS_ALLOW_CREDENTIALS and "*" not in cors_origins
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins,
        allow_credentials=cors_allow_credentials,
        allow_methods=settings.cors_allowed_methods_list,
        allow_headers=settings.cors_allowed_headers_list,
    )

    register_exception_handlers(app)

    app.include_router(api_router, prefix=settings.API_V1_PREFIX)

    uploads_dir = Path("uploads")
    uploads_dir.mkdir(exist_ok=True)
    (uploads_dir / "products").mkdir(exist_ok=True)
    (uploads_dir / "suppliers").mkdir(exist_ok=True)
    (uploads_dir / "private").mkdir(exist_ok=True)
    (uploads_dir / "private" / "quotations").mkdir(parents=True, exist_ok=True)

    _PRIVATE_SUBFOLDER_PERMS: dict[str, set[str]] = {
        "quotations": {"inquiry.view", "sale_process.view", "local_purchase.view"},
        "purchase_bills": {"local_purchase.view", "finance_report.view", "consignment_overview.view"},
        "consignment_documents": {"consignment_overview.view", "consignment_overview.gallery.view", "finance_report.view"},
        "finance": {"finance_report.view", "consignment_overview.view", "vat_return.view"},
    }

    @app.get("/uploads/quotations/{filename}", summary="Download quotation attachment (authenticated)")
    async def download_quotation_attachment(
        filename: str,
        current_user: CurrentUser = Depends(get_current_user),
    ):
        perms = set(current_user.permissions or ())
        if not (current_user.is_super_admin or "*" in perms or (perms & _PRIVATE_SUBFOLDER_PERMS["quotations"])):
            raise HTTPException(status_code=403, detail="Insufficient permissions to access quotation attachments.")
        clean = sanitize_filename(filename)
        target = uploads_dir / "private" / "quotations" / clean
        if not target.is_file():
            target = uploads_dir / "quotations" / clean
        if not target.is_file():
            raise HTTPException(status_code=404, detail="Quotation attachment not found.")
        base_path = uploads_dir.resolve()
        if not target.resolve().is_relative_to(base_path):
            raise HTTPException(status_code=400, detail="Invalid path traversal.")
        return FileResponse(
            target,
            headers={
                "Cache-Control": "private, no-store",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
            },
        )

    @app.get("/uploads/private/{subfolder}/{filename}", summary="Download private file (authenticated)")
    async def download_private_file(
        subfolder: str,
        filename: str,
        current_user: CurrentUser = Depends(get_current_user),
    ):
        clean_sub = sanitize_filename(subfolder)
        clean_file = sanitize_filename(filename)
        required_perms = _PRIVATE_SUBFOLDER_PERMS.get(clean_sub)
        if required_perms is None:
            raise HTTPException(status_code=403, detail="Access to this private attachment folder is not permitted.")
        perms = set(current_user.permissions or ())
        if not (current_user.is_super_admin or "*" in perms or (perms & required_perms)):
            raise HTTPException(status_code=403, detail="Insufficient permissions to access this private file.")
        target = (uploads_dir / "private" / clean_sub / clean_file).resolve()
        base_path = (uploads_dir / "private").resolve()
        if not target.is_relative_to(base_path):
            raise HTTPException(status_code=400, detail="Invalid path traversal.")
        if not target.is_file():
            raise HTTPException(status_code=404, detail="Private file not found.")
        return FileResponse(
            target,
            headers={
                "Cache-Control": "private, no-store",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
            },
        )

    # Public static uploads for product images, supplier media, and branding logos
    (uploads_dir / "branding").mkdir(exist_ok=True)
    app.mount("/uploads/products", StaticFiles(directory=uploads_dir / "products"), name="uploads_products")
    app.mount("/uploads/suppliers", StaticFiles(directory=uploads_dir / "suppliers"), name="uploads_suppliers")
    app.mount("/uploads/branding", StaticFiles(directory=uploads_dir / "branding"), name="uploads_branding")
    app.mount("/static/uploads", StaticFiles(directory=uploads_dir / "products"), name="static_uploads")

    # ---------------------------------------------------------------
    # Optional same-origin frontend serving.
    #
    # Off unless FRONTEND_DIST_DIR is set, so local development (API and
    # Vite dev server as two separate processes, see
    # frontend/vite.config.ts's proxy) is completely unaffected. Registered
    # last, after every API route, so a same-origin deploy still can't have
    # the SPA fallback shadow an API path -- FastAPI resolves routes in
    # registration order, and the mount below only ever answers requests
    # that fell through everything above it.
    # ---------------------------------------------------------------
    _mount_frontend(app)

    return app


def _mount_frontend(app: FastAPI) -> None:
    """
    Serve the built React app from the same origin as the API, if configured.

    Two pieces:
      - `/assets` (Vite's hashed JS/CSS output) mounted as plain static files,
        so the browser can cache them aggressively.
      - a catch-all GET route that returns `index.html` for any other
        unmatched path, which is what makes client-side routes like
        `/masters/products` survive a hard refresh -- without this, the
        browser asks the server for that exact path, the server has no such
        route, and the SPA never gets a chance to load and take over routing.

    Silently does nothing if `FRONTEND_DIST_DIR` is unset or the directory
    doesn't exist, so a misconfigured path fails at first request (a clear
    404) rather than at import time.
    """
    if not settings.FRONTEND_DIST_DIR:
        return

    dist_dir = Path(settings.FRONTEND_DIST_DIR)
    index_file = dist_dir / "index.html"
    assets_dir = dist_dir / "assets"

    if not dist_dir.is_dir() or not index_file.is_file():
        logger.warning(
            "FRONTEND_DIST_DIR is set but no built frontend was found there; "
            "the API will run without serving the SPA.",
            extra={"frontend_dist_dir": str(dist_dir)},
        )
        return

    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=assets_dir), name="frontend-assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_spa(request: Request, full_path: str) -> FileResponse:
        """
        Serve a specific static file if one exists at this path (favicon,
        manifest, etc.), otherwise fall back to `index.html` so the SPA's own
        router can resolve the URL client-side. Never intercepts `/api/*`,
        `/docs`, `/redoc`, `/openapi.json`, or `/health/*` -- those are all
        registered above and matched first.
        """
        candidate = dist_dir / full_path
        if full_path and candidate.is_file():
            return FileResponse(candidate)

        if not index_file.is_file():
            raise HTTPException(status_code=404, detail="Not Found")

        return FileResponse(index_file)


app = create_application()
