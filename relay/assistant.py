"""One-week public market intent demo. The single Render worker shares a request budget."""
import os
from collections import deque
from datetime import datetime, timezone
from time import monotonic

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from .efunds_intent import IntentParseError, parse_intent

router = APIRouter()
MODEL = "gpt-6.1-sol"
DEMO_END = datetime(2026, 12, 8, 7, tzinfo=timezone.utc)
recent_calls = deque()
daily_calls = deque()


class MarketQuestion(BaseModel):
    page: str = Field(default="", max_length=64)
    previous: str = Field(default="", max_length=560)
    question: str = Field(min_length=1, max_length=160)
    current: str = Field(default="", max_length=48)

    class Config:
        extra = "forbid"


@router.post("/api/ai/intent")
async def intent(body: MarketQuestion):
    if datetime.now(timezone.utc) >= DEMO_END:
        raise HTTPException(410, "本次 AI 演示已结束。")
    key = os.environ.get("EFUNDS_API_KEY")
    if not key:
        raise HTTPException(503, "Render 尚未配置易方达 AI 密钥。")
    if not body.question.strip():
        raise HTTPException(422, "请输入行情问题。")
    now = monotonic()
    for calls, window in ((recent_calls, 60), (daily_calls, 86400)):
        while calls and calls[0] <= now - window:
            calls.popleft()
    if len(recent_calls) >= 10 or len(daily_calls) >= 200:
        raise HTTPException(429, "演示查询次数已达上限，请稍后再试。")
    recent_calls.append(now)
    daily_calls.append(now)
    try:
        result = await parse_intent(body.question, body.current, MODEL, key, body.page, body.previous)
    except IntentParseError as error:
        raise HTTPException(502, str(error)) from None
    return {**result, "model": MODEL}
