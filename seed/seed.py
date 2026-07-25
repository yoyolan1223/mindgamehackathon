"""Seed script for simresto — brief §4/§10 ('struggling' scenario, MVP).

Populates a plausible ~10-day operating history for a single struggling
Asian restaurant: thin margins, an understaffed dinner rush on a couple of
days, negative reviews clustered right after those days, a food item or two
below reorder threshold, a mediocre health inspection, and pricier-than-
typical benefits nearing renewal. This is the exact story the reference
agent (built in a later phase) is meant to notice and act on.

Timestamps are anchored to "today" at run time so the demo always looks
fresh, but every random choice comes from a fixed-seed RNG, so the shape
of the data (which days are bad, which items are low, review sentiment
mix, etc.) is identical on every run.

Only the `struggling` scenario is implemented for the MVP per §10; other
scenarios are deferred until the brief author signs off on schema/step 1.

Usage:
    python -m seed.seed [--scenario struggling] [--reset]
"""

from __future__ import annotations

import argparse
import random
from datetime import date, datetime, time, timedelta

from app.database import Base, SessionLocal, engine
from app.models import (
    BenefitsProfile,
    Inspection,
    InventoryItem,
    MenuItem,
    Order,
    OrderLine,
    Payment,
    Restaurant,
    Review,
    Shift,
    Staff,
)
from seed.reviews_seed import NEGATIVE, NEUTRAL, POSITIVE, render

SEED = 20240717  # fixed seed -> reproducible scenario shape
HISTORY_DAYS = 10  # full days of history, ending yesterday
TAX_RATE = 0.08875  # NYC combined sales tax, for flavor


def seed_restaurant(session) -> Restaurant:
    restaurant = Restaurant(
        name="Golden Wok",
        name_zh="金旺炒鍋",
        cuisine="Asian",
        city="Flushing, Queens, NY",
        seats=38,
        opening_hours={
            "mon": "11:00-22:00",
            "tue": "11:00-22:00",
            "wed": "11:00-22:00",
            "thu": "11:00-22:00",
            "fri": "11:00-23:00",
            "sat": "11:00-23:00",
            "sun": "12:00-21:30",
        },
        headcount=14,
    )
    session.add(restaurant)
    session.flush()
    return restaurant


MENU_SEED = [
    # (name_en, name_zh, category, price, food_cost, modifiers)
    ("Spring Rolls", "春捲", "Appetizer", 6.95, 1.80, ["extra_sauce"]),
    ("Dumplings (Pork)", "豬肉水餃", "Appetizer", 8.95, 2.60, ["steamed", "fried"]),
    ("Scallion Pancake", "蔥油餅", "Appetizer", 6.50, 1.50, []),
    ("Hot & Sour Soup", "酸辣湯", "Soup", 4.95, 1.10, []),
    ("Wonton Soup", "餛飩湯", "Soup", 5.50, 1.30, []),
    ("Beef Noodle Soup", "牛肉麵", "Noodle", 13.95, 4.60, ["spice_level"]),
    ("Pad See Ew", "金邊粉", "Noodle", 12.95, 4.10, ["protein_choice"]),
    ("Lo Mein (Chicken)", "雞肉撈麵", "Noodle", 11.95, 3.70, ["protein_choice"]),
    ("Fried Rice (House Special)", "招牌炒飯", "Rice", 11.50, 3.40, ["protein_choice"]),
    ("Egg Fried Rice", "蛋炒飯", "Rice", 8.95, 2.30, []),
    ("General Tso's Chicken", "左宗雞", "Entree", 15.95, 4.90, ["spice_level"]),
    ("Orange Chicken", "香橙雞", "Entree", 15.50, 4.75, []),
    ("Mapo Tofu", "麻婆豆腐", "Entree", 13.50, 3.60, ["spice_level"]),
    ("Kung Pao Shrimp", "宮保蝦", "Entree", 17.95, 6.80, ["spice_level"]),
    ("Sesame Chicken", "芝麻雞", "Entree", 15.50, 4.70, []),
    ("Broccoli Beef", "西蘭花牛肉", "Entree", 16.50, 5.90, []),
    ("Mango Pudding", "芒果布丁", "Dessert", 5.50, 1.20, []),
    ("Fried Banana", "炸香蕉", "Dessert", 5.95, 1.30, []),
    ("Thai Iced Tea", "泰式奶茶", "Drink", 4.50, 0.90, []),
    ("Jasmine Tea", "茉莉花茶", "Drink", 2.50, 0.30, []),
]


def seed_menu(session) -> list[MenuItem]:
    items = []
    for name_en, name_zh, category, price, food_cost, modifiers in MENU_SEED:
        item = MenuItem(
            name_en=name_en,
            name_zh=name_zh,
            category=category,
            price=price,
            food_cost=food_cost,
            is_available=True,
            modifiers=modifiers,
        )
        session.add(item)
        items.append(item)
    session.flush()
    return items


STAFF_SEED = [
    ("Maria Lopez", "manager", 26.00),
    ("Wei Chen", "cook", 20.50),
    ("Tommy Nguyen", "cook", 19.00),
    ("Ana Reyes", "cook", 19.50),
    ("Jenny Wu", "server", 15.50),
    ("David Kim", "server", 15.50),
    ("Sofia Ortiz", "server", 15.50),
    ("Leo Zhang", "server", 15.50),
    ("Grace Park", "cashier", 16.00),
    ("Ben Torres", "cashier", 16.00),
]


def seed_staff(session) -> list[Staff]:
    staff = []
    for name, role, wage in STAFF_SEED:
        s = Staff(name=name, role=role, hourly_wage=wage, is_active=True)
        session.add(s)
        staff.append(s)
    session.flush()
    return staff


INVENTORY_SEED = [
    # (name, unit, stock_qty, reorder_threshold, unit_cost) — the first three are deliberately low
    ("Shrimp", "lb", 4.0, 10.0, 7.50),
    ("Chicken Breast", "lb", 8.0, 20.0, 3.20),
    ("Napa Cabbage", "lb", 3.0, 8.0, 1.10),
    ("Jasmine Rice", "lb", 85.0, 25.0, 0.90),
    ("Ground Beef", "lb", 22.0, 15.0, 4.80),
    ("Egg Noodles", "lb", 30.0, 12.0, 1.60),
    ("Firm Tofu", "block", 40.0, 15.0, 1.20),
    ("Scallion", "bunch", 18.0, 10.0, 0.80),
    ("Soy Sauce", "gal", 6.0, 2.0, 9.50),
    ("Cooking Oil", "gal", 9.0, 3.0, 14.00),
    ("Sesame Oil", "bottle", 12.0, 4.0, 6.20),
    ("Take-out Container (Large)", "case", 5.0, 5.0, 32.00),
]


def seed_inventory(session) -> list[InventoryItem]:
    items = []
    for name, unit, stock_qty, reorder_threshold, unit_cost in INVENTORY_SEED:
        item = InventoryItem(
            name=name,
            unit=unit,
            stock_qty=stock_qty,
            reorder_threshold=reorder_threshold,
            unit_cost=unit_cost,
        )
        session.add(item)
        items.append(item)
    session.flush()
    return items


CHANNELS = ["dine_in", "online", "doordash"]
CHANNEL_WEIGHTS = [0.55, 0.30, 0.15]


def _weighted_choice(rng: random.Random, options, weights):
    return rng.choices(options, weights=weights, k=1)[0]


def _make_order_lines(session, order: Order, menu_items: list[MenuItem], rng: random.Random) -> float:
    n_lines = rng.randint(1, 4)
    subtotal = 0.0
    chosen = rng.sample(menu_items, k=min(n_lines, len(menu_items)))
    for item in chosen:
        qty = rng.randint(1, 3)
        modifiers = []
        if item.modifiers and rng.random() < 0.4:
            modifiers = [rng.choice(item.modifiers)]
        line = OrderLine(order_id=order.id, menu_item_id=item.id, qty=qty, modifiers=modifiers)
        session.add(line)
        subtotal += item.price * qty
    return round(subtotal, 2)


def _generate_orders_for_window(
    session,
    day: date,
    window_start: time,
    window_end: time,
    count: int,
    menu_items: list[MenuItem],
    rng: random.Random,
    delay_multiplier: float = 1.0,
) -> list[Order]:
    orders = []
    start_dt = datetime.combine(day, window_start)
    end_dt = datetime.combine(day, window_end)
    span_seconds = int((end_dt - start_dt).total_seconds())

    for _ in range(count):
        created_at = start_dt + timedelta(seconds=rng.randint(0, span_seconds))
        channel = _weighted_choice(rng, CHANNELS, CHANNEL_WEIGHTS)
        voided = rng.random() < 0.03

        order = Order(
            channel=channel,
            status="voided" if voided else "completed",
            created_at=created_at,
            completed_at=None,
            table_no=rng.randint(1, 14) if channel == "dine_in" else None,
            subtotal=0.0,
            tax=0.0,
            tip=0.0,
            total=0.0,
        )
        session.add(order)
        session.flush()

        subtotal = _make_order_lines(session, order, menu_items, rng)
        tax = round(subtotal * TAX_RATE, 2)

        if voided:
            order.subtotal = subtotal
            order.tax = tax
            order.tip = 0.0
            order.total = 0.0
            orders.append(order)
            continue

        base_delay_min = {"dine_in": 20, "online": 25, "doordash": 30}[channel]
        delay_min = base_delay_min * delay_multiplier + rng.randint(-5, 10)
        order.completed_at = created_at + timedelta(minutes=max(8, delay_min))

        tip_rate = rng.uniform(0.12, 0.22) if channel in ("dine_in", "online") else 0.0
        tip = round(subtotal * tip_rate, 2)

        order.subtotal = subtotal
        order.tax = tax
        order.tip = tip
        order.total = round(subtotal + tax + tip, 2)
        orders.append(order)

    session.flush()
    return orders


def _make_payment(session, order: Order, rng: random.Random) -> None:
    if order.status != "completed":
        return
    if order.channel == "doordash":
        method, processor = "wallet", "DOORDASH"
    else:
        method = _weighted_choice(rng, ["card", "wallet", "cash"], [0.68, 0.20, 0.12])
        processor = "USEZPAY"
    payment = Payment(
        order_id=order.id,
        amount=order.total,
        tip=order.tip,
        method=method,
        processor=processor,
        settled_at=order.completed_at + timedelta(seconds=rng.randint(5, 120)),
    )
    session.add(payment)


def seed_operations(session, staff: list[Staff], menu_items: list[MenuItem], rng: random.Random):
    servers = [s for s in staff if s.role == "server"]
    cooks = [s for s in staff if s.role == "cook"]
    cashiers = [s for s in staff if s.role == "cashier"]
    manager = next(s for s in staff if s.role == "manager")

    today = date.today()
    days = [today - timedelta(days=offset) for offset in range(HISTORY_DAYS, 0, -1)]

    # Two incident dinner shifts, deterministically chosen -> understaffed +
    # slow service -> this is the signal the reference agent should find.
    incident_days = set(rng.sample(days, k=2))

    all_reviews_context: list[tuple[date, float]] = []  # (day, badness 0..1) for review generation

    for day in days:
        is_incident = day in incident_days

        # --- shifts ---
        lunch_servers = rng.sample(servers, k=2)
        lunch_cooks = rng.sample(cooks, k=2)
        for s in lunch_servers + lunch_cooks + [rng.choice(cashiers)]:
            session.add(
                Shift(
                    staff_id=s.id,
                    start_at=datetime.combine(day, time(11, 0)),
                    end_at=datetime.combine(day, time(15, 0)),
                    sales_attributed=0.0,
                )
            )

        dinner_server_count = 1 if is_incident else rng.choice([2, 3])
        dinner_servers = rng.sample(servers, k=dinner_server_count)
        dinner_cooks = rng.sample(cooks, k=2)
        for s in dinner_servers + dinner_cooks + [manager, rng.choice(cashiers)]:
            session.add(
                Shift(
                    staff_id=s.id,
                    start_at=datetime.combine(day, time(17, 30)),
                    end_at=datetime.combine(day, time(21, 30)),
                    sales_attributed=0.0,
                )
            )
        session.flush()

        # --- orders: lunch / dinner / off-peak ---
        lunch_orders = _generate_orders_for_window(
            session, day, time(11, 30), time(13, 30),
            rng.randint(12, 20), menu_items, rng,
        )
        dinner_orders = _generate_orders_for_window(
            session, day, time(18, 0), time(20, 30),
            rng.randint(20, 30), menu_items, rng,
            delay_multiplier=1.9 if is_incident else 1.0,
        )
        offpeak_orders = _generate_orders_for_window(
            session, day, time(13, 30), time(17, 30),
            rng.randint(4, 9), menu_items, rng,
        ) + _generate_orders_for_window(
            session, day, time(20, 30), time(22, 0),
            rng.randint(3, 7), menu_items, rng,
        )

        for order in lunch_orders + dinner_orders + offpeak_orders:
            _make_payment(session, order, rng)

        # --- sales attribution: split each window's completed revenue across on-shift servers ---
        lunch_revenue = sum(o.total for o in lunch_orders if o.status == "completed")
        if lunch_servers:
            per_server = round(lunch_revenue / len(lunch_servers), 2)
            for s in lunch_servers:
                shift = (
                    session.query(Shift)
                    .filter(Shift.staff_id == s.id, Shift.start_at == datetime.combine(day, time(11, 0)))
                    .first()
                )
                shift.sales_attributed = per_server

        dinner_revenue = sum(o.total for o in dinner_orders if o.status == "completed")
        if dinner_servers:
            per_server = round(dinner_revenue / len(dinner_servers), 2)
            for s in dinner_servers:
                shift = (
                    session.query(Shift)
                    .filter(Shift.staff_id == s.id, Shift.start_at == datetime.combine(day, time(17, 30)))
                    .first()
                )
                shift.sales_attributed = per_server

        # badness score feeds review generation below: incident days, and the
        # day right after (word-of-mouth lag), skew negative
        all_reviews_context.append((day, 0.85 if is_incident else 0.15))

    session.flush()
    return all_reviews_context


def seed_reviews(session, review_context: list[tuple[date, float]], rng: random.Random):
    sources = ["yelp", "google", "first_party"]
    source_weights = [0.4, 0.4, 0.2]

    for day, badness in review_context:
        n_reviews = rng.randint(1, 4)
        for _ in range(n_reviews):
            roll = rng.random()
            if roll < badness:
                rating = rng.choice([1, 1, 2, 2, 3])
                text = render(rng.choice(NEGATIVE), rng)
            elif roll < badness + (1 - badness) * 0.3:
                rating = 3
                text = render(rng.choice(NEUTRAL), rng)
            else:
                rating = rng.choice([4, 4, 5, 5])
                text = render(rng.choice(POSITIVE), rng)

            created_at = datetime.combine(day, time(rng.randint(19, 23), rng.randint(0, 59)))
            session.add(
                Review(
                    source=_weighted_choice(rng, sources, source_weights),
                    rating=rating,
                    text=text,
                    created_at=created_at,
                    sentiment=None,  # left for the agent to fill, per brief §3
                )
            )
    session.flush()


def seed_inspection(session, rng: random.Random):
    inspection_date = datetime.combine(date.today() - timedelta(days=6), time(10, 30))
    session.add(
        Inspection(
            date=inspection_date,
            score=rng.randint(20, 27),  # NYC DOHMH: lower is better; 20-27 -> Grade B
            grade="B",
            violations=[
                "Food not held at or below 41F (cold holding).",
                "Non-food contact surface improperly maintained, making cleaning difficult.",
                "Evidence of mice in food storage area.",
            ],
        )
    )
    session.flush()


def seed_benefits(session):
    session.add(
        BenefitsProfile(
            plan_type="PPO",
            carrier="Empire BlueCross BlueShield",
            monthly_premium=712.50,  # above metro benchmark for this headcount band -> agent should flag this
            enrolled_count=9,
            renewal_date=datetime.combine(date.today() + timedelta(days=41), time(0, 0)),
        )
    )
    session.flush()


def reset_db():
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)


def run(scenario: str, reset: bool):
    if scenario != "struggling":
        raise NotImplementedError(
            f"Scenario '{scenario}' is not implemented yet — only 'struggling' ships in the MVP (brief §10)."
        )

    if reset:
        reset_db()
    else:
        Base.metadata.create_all(bind=engine)

    rng = random.Random(SEED)
    session = SessionLocal()
    try:
        seed_restaurant(session)
        menu_items = seed_menu(session)
        staff = seed_staff(session)
        seed_inventory(session)
        review_context = seed_operations(session, staff, menu_items, rng)
        seed_reviews(session, review_context, rng)
        seed_inspection(session, rng)
        seed_benefits(session)
        session.commit()
        print(f"Seeded '{scenario}' scenario ({HISTORY_DAYS} days of history, seed={SEED}).")
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Seed the simresto database.")
    parser.add_argument("--scenario", default="struggling")
    parser.add_argument("--reset", action="store_true", help="Drop and recreate all tables before seeding.")
    args = parser.parse_args()
    run(args.scenario, args.reset)
