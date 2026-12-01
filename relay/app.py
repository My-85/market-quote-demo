from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse

from .stream import HeatmapHub, market_ids


@asynccontextmanager
async def lifespan(app):
    async with httpx.AsyncClient() as http:
        app.state.hub = HeatmapHub(market_ids(), http)
        try:
            yield
        finally:
            await app.state.hub.aclose()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(CORSMiddleware, allow_origins=["https://my-85.github.io"], allow_methods=["GET"])


@app.get("/healthz")
async def health():
    return {"status": "ok"}


@app.get("/api/heatmap/stream")
async def stream():
    return StreamingResponse(app.state.hub.events(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})
