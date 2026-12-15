"""FastAPI 应用入口。

启动：uvicorn app.main:app --reload --port 8000
"""

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .config import settings
from .db import init_db
from .llm import has_llm
from .routers import agent, assistant, auth, chat, rag
from .worker import start_worker, stop_worker


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings.ensure_dirs()
    await init_db()
    # 后台 worker 负责推进 background=true 的运行，应用关闭时一起收掉
    worker = await start_worker()
    try:
        yield
    finally:
        await stop_worker(worker)


app = FastAPI(title=settings.app_name, version="0.1.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(chat.router)
app.include_router(assistant.router)
app.include_router(rag.router)
app.include_router(agent.router)


@app.get("/api/health", tags=["health"])
def health() -> dict[str, object]:
    return {
        "status": "ok",
        "app": settings.app_name,
        "model": settings.llm_model,
        "llmConfigured": has_llm(),
        "embeddingModel": settings.embedding_model,
    }
