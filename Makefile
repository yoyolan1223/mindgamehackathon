VENV := .venv/bin

.PHONY: setup seed run

setup:
	python3.11 -m venv .venv
	$(VENV)/pip install --quiet --upgrade pip
	$(VENV)/pip install --quiet -r requirements.txt

seed:
	$(VENV)/python -m seed.seed --reset

run:
	$(VENV)/uvicorn app.main:app --reload --port 8000
