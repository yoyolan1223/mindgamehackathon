"""Vercel entrypoint.

Re-exports the FastAPI ASGI app so the platform API is reachable at the
deployment root. Nothing app-specific lives here on purpose — local runs still
use `uvicorn app.main:app`, so there is one source of truth for the API.
"""

from app.main import app

__all__ = ["app"]
