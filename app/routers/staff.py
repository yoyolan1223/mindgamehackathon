from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Staff
from app.schemas import StaffOut
from app.security import require_api_key

router = APIRouter(tags=["staff"], dependencies=[Depends(require_api_key)])


@router.get("/staff", response_model=list[StaffOut])
def list_staff(db: Session = Depends(get_db)):
    return db.query(Staff).order_by(Staff.id).all()
