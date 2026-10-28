"""Local acceptance server with actual admin assets/API and synthetic data only."""
from __future__ import annotations

import os
import sys
from pathlib import Path

os.environ["PYTHON_DOTENV_DISABLED"] = "1"
ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]

from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route, Mount
from starlette.staticfiles import StaticFiles

from gateway import channel_persona, admin_api, db
from gateway.config import cfg
from support.persona_store import Store

store = Store()
cfg.GATEWAY_TOKEN = "local-persona-preview"
db.get_client = lambda: store


async def auth(request):
    return JSONResponse({"authenticated": True}) if admin_api._authorized(request) else JSONResponse({"error": "unauthorized"}, status_code=401)


async def fixture_control(request):
    body = await request.json()
    if body.get("reset"):
        store.rows = Store().rows
    store.fail = bool(body.get("fail"))
    return JSONResponse({"configured": True})


app = Starlette(routes=[Route("/admin/api/auth", auth),
    Route("/_test/control", fixture_control, methods=["POST"]),
    *channel_persona.channel_persona_routes, *admin_api.admin_api_routes,
    Mount("/admin", StaticFiles(directory=ROOT / "admin"))])

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]) if len(sys.argv) > 1 else 8878)
