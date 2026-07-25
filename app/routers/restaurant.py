from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Restaurant
from app.schemas import RestaurantOut
from app.security import require_api_key

router = APIRouter(tags=["restaurant"], dependencies=[Depends(require_api_key)])


@router.get("/restaurant", response_model=RestaurantOut)
def get_restaurant(db: Session = Depends(get_db)):
    restaurant = db.query(Restaurant).first()
    if restaurant is None:
        raise HTTPException(status_code=404, detail="No restaurant seeded")
    return restaurant
