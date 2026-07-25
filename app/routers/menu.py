from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import MenuItem
from app.schemas import MenuItemOut
from app.security import require_api_key

router = APIRouter(tags=["menu"], dependencies=[Depends(require_api_key)])


@router.get("/menu", response_model=list[MenuItemOut])
def list_menu(db: Session = Depends(get_db)):
    return db.query(MenuItem).order_by(MenuItem.category, MenuItem.id).all()
