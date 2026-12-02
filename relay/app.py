from contextlib import asynccontextmanager
from datetime import date

import httpx
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import StreamingResponse

from .replay import ReplayArchive, compressed_json
from .stream import HeatmapHub, market_ids
from .assistant import router as assistant_router
from .world import WorldHub, router as world_router
from .chart_data import router as chart_router
from .company_data import router as company_router, start_company_data, stop_company_data
from .market_screen import router as screen_router
from .research_assistant import router as research_router


@asynccontextmanager
async def lifespan(app):
    async with httpx.AsyncClient(follow_redirects=True, headers={"User-Agent": "Mozilla/5.0"}) as http:
        app.state.world = WorldHub(http)
        app.state.replay = ReplayArchive(http)
        app.state.hub = HeatmapHub(market_ids(), http)
        try:
            await start_company_data(app)
            yield
        finally:
            await stop_company_data(app)
            await app.state.hub.aclose()
            if hasattr(app.state, "_chart_data"):
                await app.state._chart_data.client.aclose()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(GZipMiddleware, minimum_size=8192, compresslevel=3)
app.add_middleware(CORSMiddleware, allow_origins=["https://my-85.github.io"], allow_methods=["GET", "POST"])
app.include_router(assistant_router)
app.include_router(world_router)
app.include_router(chart_router)
app.include_router(company_router)
app.include_router(screen_router)
app.include_router(research_router)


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
