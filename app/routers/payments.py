from datetime import datetime

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Payment
from app.schemas import PaymentOut
from app.security import require_api_key

router = APIRouter(tags=["payments"], dependencies=[Depends(require_api_key)])


@router.get("/payments", response_model=list[PaymentOut])
def list_payments(
    since: datetime | None = Query(default=None, description="ISO8601 — return payments settled at/after this time"),
    db: Session = Depends(get_db),
):
    q = db.query(Payment)
    if since is not None:
        q = q.filter(Payment.settled_at >= since)
    return q.order_by(Payment.settled_at).all()
