"""Staff-facing visual dashboard. Not part of the §5 platform API — this is
an internal read-only view of current state, so it does not require
X-Api-Key (a real staff member logging into the POS wouldn't use the
extension credential either)."""

from datetime import date, timedelta
from pathlib import Path

from fastapi import APIRouter, Depends, Request
from fastapi.templating import Jinja2Templates
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import (
    Action,
    BenefitsProfile,
    Inspection,
    InventoryItem,
    MenuItem,
    Order,
    Restaurant,
    Review,
    Shift,
    Staff,
)

router = APIRouter(tags=["dashboard"])
templates = Jinja2Templates(directory=str(Path(__file__).resolve().parent.parent / "templates"))


@router.get("/dashboard")
def dashboard(request: Request, db: Session = Depends(get_db)):
    restaurant = db.query(Restaurant).first()
    menu_items = db.query(MenuItem).order_by(MenuItem.category, MenuItem.id).all()
    staff = db.query(Staff).order_by(Staff.role, Staff.name).all()
    inventory = db.query(InventoryItem).order_by(InventoryItem.name).all()
    orders = db.query(Order).all()
    reviews = db.query(Review).order_by(Review.created_at.desc()).limit(12).all()
    inspection = db.query(Inspection).order_by(Inspection.date.desc()).first()
    benefits = db.query(BenefitsProfile).first()
    actions = db.query(Action).order_by(Action.created_at.desc()).limit(20).all()

    recent_cutoff = date.today() - timedelta(days=3)
    recent_shifts = (
        db.query(Shift)
        .filter(Shift.start_at >= recent_cutoff)
        .order_by(Shift.start_at.desc())
        .all()
    )
    staff_by_id = {s.id: s for s in staff}

    completed = [o for o in orders if o.status == "completed"]
    voided = [o for o in orders if o.status == "voided"]
    total_revenue = sum(o.total for o in completed)
    avg_ticket = total_revenue / len(completed) if completed else 0.0
    avg_rating = sum(r.rating for r in reviews) / len(reviews) if reviews else 0.0
    negative_reviews = sum(1 for r in reviews if r.rating <= 2)
    low_stock = [i for i in inventory if i.stock_qty < i.reorder_threshold]

    channel_counts = {}
    for o in completed:
        channel_counts[o.channel] = channel_counts.get(o.channel, 0) + 1

    days_to_renewal = (benefits.renewal_date.date() - date.today()).days if benefits else None

    return templates.TemplateResponse(
        request,
        "dashboard.html",
        {
            "restaurant": restaurant,
            "menu_items": menu_items,
            "staff": staff,
            "inventory": inventory,
            "low_stock_ids": {i.id for i in low_stock},
            "reviews": reviews,
            "inspection": inspection,
            "benefits": benefits,
            "days_to_renewal": days_to_renewal,
            "recent_shifts": recent_shifts,
            "staff_by_id": staff_by_id,
            "actions": actions,
            "kpis": {
                "total_orders": len(orders),
                "completed_orders": len(completed),
                "voided_orders": len(voided),
                "total_revenue": round(total_revenue, 2),
                "avg_ticket": round(avg_ticket, 2),
                "avg_rating": round(avg_rating, 1),
                "negative_reviews": negative_reviews,
                "low_stock_count": len(low_stock),
                "channel_counts": channel_counts,
            },
        },
    )
