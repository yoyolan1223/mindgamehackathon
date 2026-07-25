"""§5.3 — the write-back channel a connected agent uses to inject its
output (alerts, recommendations, drafts, reports) back into the platform."""

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Action
from app.schemas import ActionIn, ActionOut
from app.security import require_api_key

router = APIRouter(tags=["actions"], dependencies=[Depends(require_api_key)])


@router.post("/actions", response_model=ActionOut, status_code=201)
def create_action(body: ActionIn, db: Session = Depends(get_db)):
    action = Action(type=body.type, source=body.source, payload=body.payload)
    db.add(action)
    db.commit()
    db.refresh(action)
    return action


@router.get("/actions", response_model=list[ActionOut])
def list_actions(limit: int = 50, db: Session = Depends(get_db)):
    return (
        db.query(Action)
        .order_by(Action.created_at.desc())
        .limit(limit)
        .all()
    )
