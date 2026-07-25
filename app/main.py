from fastapi import FastAPI

from app.config import AUTOSEED
from app.database import Base, SessionLocal, engine
from app.routers import (
    actions,
    benefits,
    dashboard,
    inspections,
    inventory,
    menu,
    orders,
    payments,
    restaurant,
    reviews,
    shifts,
    staff,
)

app = FastAPI(
    title="simresto — Platform API",
    description=(
        "Simulated restaurant platform integration surface (shaped after "
        "MenuSifu's third-party extension API). REST reads implemented "
        "per brief §5.1; webhooks, extension registration, and actions "
        "land in a later phase."
    ),
    version="0.1.0",
)


@app.on_event("startup")
def on_startup():
    Base.metadata.create_all(bind=engine)
    if AUTOSEED:
        _seed_if_empty()


def _seed_if_empty() -> None:
    """Populate an empty database once, in-process.

    Needed on serverless: the writable filesystem is /tmp, which starts empty on
    every cold start, and there is no deploy step that can run the seed script.
    Deterministic seed means the data is identical on each cold start.

    Caveat worth knowing: rows written after boot (notably POST /v1/actions) live
    only for the lifetime of that instance.
    """
    from app.models import Restaurant

    session = SessionLocal()
    try:
        if session.query(Restaurant).first() is not None:
            return
    finally:
        session.close()

    from seed.seed import run as run_seed

    run_seed("struggling", reset=False)
    print("[simresto] seeded empty database (struggling scenario)")


app.include_router(restaurant.router, prefix="/v1")
app.include_router(menu.router, prefix="/v1")
app.include_router(orders.router, prefix="/v1")
app.include_router(payments.router, prefix="/v1")
app.include_router(staff.router, prefix="/v1")
app.include_router(shifts.router, prefix="/v1")
app.include_router(inventory.router, prefix="/v1")
app.include_router(reviews.router, prefix="/v1")
app.include_router(inspections.router, prefix="/v1")
app.include_router(benefits.router, prefix="/v1")
app.include_router(actions.router, prefix="/v1")
app.include_router(dashboard.router)


@app.get("/health", tags=["meta"])
def health():
    return {"status": "ok"}
