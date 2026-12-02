"""
Wave 4 Regression Tests for Yinglima_ERP Log-Storm Prevention.

Covers:
- AUD-046: get_db_session suppresses logger.exception on expected HTTPException / AppException / RequestValidationError
"""

from __future__ import annotations

from unittest.mock import patch

import pytest
from fastapi import HTTPException
from fastapi.exceptions import RequestValidationError

from app.core.exceptions import NotFoundException
from app.database.session import get_db_session


@pytest.mark.asyncio
async def test_aud046_db_session_suppresses_traceback_for_expected_http_errors():
    with patch("app.database.session.logger.exception") as mock_log_exc:
        for exc in (
            HTTPException(status_code=401, detail="Unauthorized"),
            NotFoundException("missing"),
            RequestValidationError([]),
        ):
            gen = get_db_session()
            await anext(gen)
            with pytest.raises(type(exc)):
                await gen.athrow(exc)
        assert mock_log_exc.call_count == 0

        # Unexpected RuntimeError SHOULD still log traceback
        gen = get_db_session()
        await anext(gen)
        with pytest.raises(RuntimeError):
            await gen.athrow(RuntimeError("unexpected crash"))
        assert mock_log_exc.call_count == 1
