from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session, selectinload

from app.database import get_db
from app.models import Order
from app.schemas import OrderOut
from app.security import require_api_key

router = APIRouter(tags=["orders"], dependencies=[Depends(require_api_key)])


@router.get("/orders", response_model=list[OrderOut])
def list_orders(
    status: str | None = Query(default=None),
    since: datetime | None = Query(default=None, description="ISO8601 — return orders created at/after this time"),
    db: Session = Depends(get_db),
):
    q = db.query(Order).options(selectinload(Order.lines))
    if status is not None:
        q = q.filter(Order.status == status)
    if since is not None:
        q = q.filter(Order.created_at >= since)
    return q.order_by(Order.created_at).all()


@router.get("/orders/{order_id}", response_model=OrderOut)
def get_order(order_id: int, db: Session = Depends(get_db)):
    order = (
        db.query(Order)
        .options(selectinload(Order.lines))
        .filter(Order.id == order_id)
        .first()
    )
    if order is None:
        raise HTTPException(status_code=404, detail="Order not found")
    return order
