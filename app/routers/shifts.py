from datetime import date, datetime, timedelta

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Shift
from app.schemas import ShiftOut
from app.security import require_api_key

router = APIRouter(tags=["shifts"], dependencies=[Depends(require_api_key)])


@router.get("/shifts", response_model=list[ShiftOut])
def list_shifts(
    date: date | None = Query(default=None, description="YYYY-MM-DD — shifts starting on this day"),
    db: Session = Depends(get_db),
):
    q = db.query(Shift)
    if date is not None:
        day_start = datetime.combine(date, datetime.min.time())
        day_end = day_start + timedelta(days=1)
        q = q.filter(Shift.start_at >= day_start, Shift.start_at < day_end)
    return q.order_by(Shift.start_at).all()
