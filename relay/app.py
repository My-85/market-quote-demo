from contextlib import asynccontextmanager
from datetime import date

import httpx
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse

from .replay import ReplayArchive, compressed_json
from .stream import HeatmapHub, market_ids
from .assistant import router as assistant_router


@asynccontextmanager
async def lifespan(app):
    async with httpx.AsyncClient() as http:
        app.state.replay = ReplayArchive(http)
        app.state.hub = HeatmapHub(market_ids(), http)
        try:
            yield
        finally:
            await app.state.hub.aclose()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(CORSMiddleware, allow_origins=["https://my-85.github.io"], allow_methods=["GET", "POST"])
app.include_router(assistant_router)


@app.get("/healthz")
async def health():
    return {"status": "ok"}


@app.get("/api/heatmap/stream")
async def stream():
    return StreamingResponse(app.state.hub.events(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})

@app.get("/api/heatmap/replay/days")
async def replay_days():
    return compressed_json(await app.state.replay.days())


@app.get("/api/heatmap/replay/{day}/{slot}")
async def replay_frame(day: date, slot: str):
    return compressed_json(await app.state.replay.frame(day, slot))
