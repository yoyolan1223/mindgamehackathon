"""SQLAlchemy models for the simresto schema (brief §3).

Table names mostly mirror the brief 1:1. Two exceptions: `order` and
`order_line` are reserved/awkward in SQL, so the physical tables are
`orders` / `order_lines`. The REST resource is still `/v1/orders` per §5.1,
so this is purely an internal naming choice.
"""

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Float, ForeignKey, Integer, String
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


class Restaurant(Base):
    __tablename__ = "restaurant"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String, nullable=False)
    name_zh: Mapped[str | None] = mapped_column(String, nullable=True)
    cuisine: Mapped[str] = mapped_column(String, default="Asian")
    city: Mapped[str] = mapped_column(String, nullable=False)
    seats: Mapped[int] = mapped_column(Integer, nullable=False)
    opening_hours: Mapped[dict] = mapped_column(JSON, default=dict)
    headcount: Mapped[int] = mapped_column(Integer, nullable=False)


class MenuItem(Base):
    __tablename__ = "menu_item"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name_en: Mapped[str] = mapped_column(String, nullable=False)
    name_zh: Mapped[str | None] = mapped_column(String, nullable=True)
    category: Mapped[str] = mapped_column(String, nullable=False)
    price: Mapped[float] = mapped_column(Float, nullable=False)
    food_cost: Mapped[float] = mapped_column(Float, nullable=False)
    is_available: Mapped[bool] = mapped_column(Boolean, default=True)
    modifiers: Mapped[list] = mapped_column(JSON, default=list)


class Order(Base):
    __tablename__ = "orders"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    channel: Mapped[str] = mapped_column(String, nullable=False)  # dine_in|online|doordash
    status: Mapped[str] = mapped_column(String, nullable=False)  # open|in_kitchen|ready|completed|voided
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    table_no: Mapped[int | None] = mapped_column(Integer, nullable=True)
    subtotal: Mapped[float] = mapped_column(Float, nullable=False)
    tax: Mapped[float] = mapped_column(Float, nullable=False)
    tip: Mapped[float] = mapped_column(Float, default=0.0)
    total: Mapped[float] = mapped_column(Float, nullable=False)

    lines: Mapped[list["OrderLine"]] = relationship(back_populates="order")
    payments: Mapped[list["Payment"]] = relationship(back_populates="order")


class OrderLine(Base):
    __tablename__ = "order_lines"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    order_id: Mapped[int] = mapped_column(ForeignKey("orders.id"), nullable=False)
    menu_item_id: Mapped[int] = mapped_column(ForeignKey("menu_item.id"), nullable=False)
    qty: Mapped[int] = mapped_column(Integer, nullable=False)
    modifiers: Mapped[list] = mapped_column(JSON, default=list)

    order: Mapped["Order"] = relationship(back_populates="lines")
    menu_item: Mapped["MenuItem"] = relationship()


class Payment(Base):
    __tablename__ = "payment"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    order_id: Mapped[int] = mapped_column(ForeignKey("orders.id"), nullable=False)
    amount: Mapped[float] = mapped_column(Float, nullable=False)
    tip: Mapped[float] = mapped_column(Float, default=0.0)
    method: Mapped[str] = mapped_column(String, nullable=False)  # card|cash|wallet
    processor: Mapped[str] = mapped_column(String, nullable=False)
    settled_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)

    order: Mapped["Order"] = relationship(back_populates="payments")


class Staff(Base):
    __tablename__ = "staff"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String, nullable=False)
    role: Mapped[str] = mapped_column(String, nullable=False)  # server|cook|manager|cashier
    hourly_wage: Mapped[float] = mapped_column(Float, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)

    shifts: Mapped[list["Shift"]] = relationship(back_populates="staff")


class Shift(Base):
    __tablename__ = "shift"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    staff_id: Mapped[int] = mapped_column(ForeignKey("staff.id"), nullable=False)
    start_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    end_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    sales_attributed: Mapped[float] = mapped_column(Float, default=0.0)

    staff: Mapped["Staff"] = relationship(back_populates="shifts")


class InventoryItem(Base):
    __tablename__ = "inventory_item"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String, nullable=False)
    unit: Mapped[str] = mapped_column(String, nullable=False)
    stock_qty: Mapped[float] = mapped_column(Float, nullable=False)
    reorder_threshold: Mapped[float] = mapped_column(Float, nullable=False)
    unit_cost: Mapped[float] = mapped_column(Float, nullable=False)


class Review(Base):
    __tablename__ = "review"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    source: Mapped[str] = mapped_column(String, nullable=False)  # yelp|google|first_party
    rating: Mapped[int] = mapped_column(Integer, nullable=False)
    text: Mapped[str] = mapped_column(String, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    sentiment: Mapped[str | None] = mapped_column(String, nullable=True)  # left null for the agent to fill


class Inspection(Base):
    __tablename__ = "inspection"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    date: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    score: Mapped[int] = mapped_column(Integer, nullable=False)
    grade: Mapped[str] = mapped_column(String, nullable=False)
    violations: Mapped[list] = mapped_column(JSON, default=list)


class BenefitsProfile(Base):
    __tablename__ = "benefits_profile"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    plan_type: Mapped[str] = mapped_column(String, nullable=False)
    carrier: Mapped[str] = mapped_column(String, nullable=False)
    monthly_premium: Mapped[float] = mapped_column(Float, nullable=False)
    enrolled_count: Mapped[int] = mapped_column(Integer, nullable=False)
    renewal_date: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class Action(Base):
    """Write-back channel for a connected extension/agent (brief §5.3).

    `type` is a free string — the brief lists examples (alert.create,
    reorder.suggest, review.reply_draft, report.attach,
    staffing.recommend) but any external agent is free to introduce its
    own. `source` identifies which extension/agent wrote it, for display.
    """

    __tablename__ = "action"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    type: Mapped[str] = mapped_column(String, nullable=False)
    source: Mapped[str] = mapped_column(String, default="agent")
    payload: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
