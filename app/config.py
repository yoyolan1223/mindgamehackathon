import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

DB_PATH = os.getenv("SIMRESTO_DB_PATH", str(BASE_DIR / "data" / "simresto.db"))
# The parent directory may not exist on a fresh clone, and on serverless the only
# writable path is /tmp — create it either way so the first connect doesn't fail
# with "unable to open database file".
Path(DB_PATH).parent.mkdir(parents=True, exist_ok=True)
DATABASE_URL = f"sqlite:///{DB_PATH}"

# Platform -> extension credential. In the real MenuSifu integration this
# is issued per-extension via /v1/extensions/register; for the MVP we seed
# one fixed key so REST endpoints are reachable without the registration
# flow (added in a later phase).
PLATFORM_API_KEY = os.getenv("SIMRESTO_API_KEY", "simresto_dev_key_change_me")

SCENARIO = os.getenv("SIMRESTO_SCENARIO", "struggling")

# Seed on startup when the database is empty. Off by default so local runs keep
# using the explicit `python -m seed.seed --reset` step; set to 1 on serverless,
# where each cold start begins with an empty /tmp and there is no deploy hook.
# The seed is deterministic (fixed seed), so every cold start yields identical data.
AUTOSEED = os.getenv("SIMRESTO_AUTOSEED", "0") == "1"

