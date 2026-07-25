from datetime import datetime

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Review
from app.schemas import ReviewOut
from app.security import require_api_key

router = APIRouter(tags=["reviews"], dependencies=[Depends(require_api_key)])


@router.get("/reviews", response_model=list[ReviewOut])
def list_reviews(
    since: datetime | None = Query(default=None, description="ISO8601 — return reviews created at/after this time"),
    db: Session = Depends(get_db),
):
    q = db.query(Review)
    if since is not None:
        q = q.filter(Review.created_at >= since)
    return q.order_by(Review.created_at).all()
