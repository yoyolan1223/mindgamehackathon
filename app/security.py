"""API key auth — stands in for the credential MenuSifu issues a third-party
extension via /v1/extensions/register (added in a later phase)."""

from fastapi import Header, HTTPException, status

from app.config import PLATFORM_API_KEY


def require_api_key(x_api_key: str = Header(default="")) -> None:
    if x_api_key != PLATFORM_API_KEY:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing X-Api-Key",
        )
