from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import BenefitsProfile
from app.schemas import BenefitsProfileOut
from app.security import require_api_key

router = APIRouter(tags=["benefits"], dependencies=[Depends(require_api_key)])


@router.get("/benefits", response_model=list[BenefitsProfileOut])
def list_benefits(db: Session = Depends(get_db)):
    return db.query(BenefitsProfile).order_by(BenefitsProfile.id).all()
