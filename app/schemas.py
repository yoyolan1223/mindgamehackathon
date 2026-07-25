"""Pydantic response schemas — the public shape of the platform API (§5.1)."""

from datetime import datetime

from pydantic import BaseModel, ConfigDict


class RestaurantOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    name_zh: str | None
    cuisine: str
    city: str
    seats: int
    opening_hours: dict
    headcount: int


class MenuItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name_en: str
    name_zh: str | None
    category: str
    price: float
    food_cost: float
    is_available: bool
    modifiers: list


class OrderLineOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    menu_item_id: int
    qty: int
    modifiers: list


class OrderOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    channel: str
    status: str
    created_at: datetime
    completed_at: datetime | None
    table_no: int | None
    subtotal: float
    tax: float
    tip: float
    total: float
    lines: list[OrderLineOut] = []


class PaymentOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    order_id: int
    amount: float
    tip: float
    method: str
    processor: str
    settled_at: datetime


class StaffOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    role: str
    hourly_wage: float
    is_active: bool


class ShiftOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    staff_id: int
    start_at: datetime
    end_at: datetime | None
    sales_attributed: float


class InventoryItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    unit: str
    stock_qty: float
    reorder_threshold: float
    unit_cost: float


class ReviewOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    source: str
    rating: int
    text: str
    created_at: datetime
    sentiment: str | None


class InspectionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    date: datetime
    score: int
    grade: str
    violations: list


class BenefitsProfileOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    plan_type: str
    carrier: str
    monthly_premium: float
    enrolled_count: int
    renewal_date: datetime


class ActionIn(BaseModel):
    type: str
    payload: dict = {}
    source: str = "agent"


class ActionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    type: str
    source: str
    payload: dict
    created_at: datetime
