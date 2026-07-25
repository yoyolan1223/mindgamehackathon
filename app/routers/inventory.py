from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import InventoryItem
from app.schemas import InventoryItemOut
from app.security import require_api_key

router = APIRouter(tags=["inventory"], dependencies=[Depends(require_api_key)])


@router.get("/inventory", response_model=list[InventoryItemOut])
def list_inventory(db: Session = Depends(get_db)):
    return db.query(InventoryItem).order_by(InventoryItem.id).all()
