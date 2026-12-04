"""Read-only summary metrics for the authenticated consultant account."""

from typing import Any

from fastapi import APIRouter

from .deps import State

router = APIRouter(prefix="/api/consultant", tags=["consultant"])


@router.get("/summary")
async def summary(state: State) -> dict[str, Any]:
    """Return BRAIN's consultant summary unchanged; its response schema is undocumented."""
    return await state.endpoints.consultant_summary()