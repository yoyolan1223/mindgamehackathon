from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Inspection
from app.schemas import InspectionOut
from app.security import require_api_key

router = APIRouter(tags=["inspections"], dependencies=[Depends(require_api_key)])


@router.get("/inspections", response_model=list[InspectionOut])
def list_inspections(db: Session = Depends(get_db)):
    return db.query(Inspection).order_by(Inspection.date).all()
