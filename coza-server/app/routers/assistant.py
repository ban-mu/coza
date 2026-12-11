"""Desktop 对话协议。

历史消息不再由客户端随请求携带：客户端只传 session_id、当前提问、
client_message_id 和时间，服务端按 session_id 从 agent_messages 读取历史并拼装上下文。
"""

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from contextlib import aclosing
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from langchain_openai import ChatOpenAI
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select

from ..agent import stream_agent
from ..config import settings
from ..db import AgentMessage, AgentSession, SessionLocal, now
from ..llm import has_llm
from ..security import CurrentUser, get_internal_or_user
from ..sse import SSE_HEADERS, sse
from .chat import _rag_context

router = APIRouter(tags=["assistant"])
logger = logging.getLogger(__name__)

MAX_SESSION_ID = 64
MAX_CLIENT_MESSAGE_ID = 64


class AssistantRequest(BaseModel):
    session_id: str = Field(min_length=1, max_length=MAX_SESSION_ID)
    message: str = Field(min_length=1, max_length=200_000)
    client_message_id: str = Field(min_length=1, max_length=MAX_CLIENT_MESSAGE_ID)
    # 客户端时间（Unix 毫秒或秒），仅用于落库展示，排序仍以 seq 为准
    created_at: float | None = Field(default=None, ge=0)
    memory: str = ""
    use_rag: bool = True


def _title(text: str) -> str:
    clean = " ".join(text.split())
    if not clean:
        return "新会话"
    return clean[:24] + "…" if len(clean) > 24 else clean


def _timestamp(value: float | None) -> float:
    if value is None:
        return now()
    return value / 1000 if value > 10_000_000_000 else value


async def _ensure_session(session_id: str, username: str, first_message: str) -> AgentSession:
    async with SessionLocal() as db:
        session = await db.get(AgentSession, session_id)
        if session is None:
            session = AgentSession(
                id=session_id,
                username=username,
                title=_title(first_message),
                created_at=now(),
                updated_at=now(),
            )
            db.add(session)
        elif session.username != username:
            raise HTTPException(status_code=403, detail="会话不属于当前用户")
        else:
            if session.title == "新会话":
                session.title = _title(first_message)
            session.updated_at = now()
        await db.commit()
        await db.refresh(session)
        return session


async def _save_user_message(
    session_id: str,
    client_message_id: str,
    content: str,
    created_at: float | None,
) -> None:
    """幂等写入用户提问；重复投递时删掉这条提问之后的旧回复。"""
    async with SessionLocal() as db:
        existing = await db.scalar(
            select(AgentMessage).where(
                AgentMessage.session_id == session_id,
                AgentMessage.client_message_id == client_message_id,
            )
        )
        if existing is not None:
            await db.execute(
                delete(AgentMessage).where(
                    AgentMessage.session_id == session_id,
                    AgentMessage.seq > existing.seq,
                )
            )
            await db.commit()
            return

        seq = await db.scalar(
            select(func.max(AgentMessage.seq)).where(AgentMessage.session_id == session_id)
        )
        db.add(
            AgentMessage(
                session_id=session_id,
                seq=(seq or 0) + 1,
                kind="human",
                content=content,
                payload=json.dumps(
                    {"kind": "human", "content": content}, ensure_ascii=False
                ),
                client_message_id=client_message_id,
                created_at=_timestamp(created_at),
            )
        )
        session = await db.get(AgentSession, session_id)
        if session is not None:
            session.updated_at = now()
        await db.commit()


async def _load_history(
    session_id: str, current_client_message_id: str
) -> list[dict[str, str]]:
    async with SessionLocal() as db:
        rows = await db.execute(
            select(AgentMessage)
            .where(AgentMessage.session_id == session_id)
            .order_by(AgentMessage.seq.asc())
        )
        messages = list(rows.scalars())

    history: list[dict[str, str]] = []
    for message in messages:
        if message.client_message_id == current_client_message_id:
            continue
        if message.kind == "human":
            role = "user"
        elif message.kind == "ai":
            role = "assistant"
        else:
            continue
        if message.content.strip():
            history.append({"role": role, "content": message.content})
    return history


async def _save_assistant_message(session_id: str, content: str) -> None:
    async with SessionLocal() as db:
        seq = await db.scalar(
            select(func.max(AgentMessage.seq)).where(AgentMessage.session_id == session_id)
        )
        db.add(
            AgentMessage(
                session_id=session_id,
                seq=(seq or 0) + 1,
                kind="ai",
                content=content,
                payload=json.dumps({"kind": "ai", "content": content}, ensure_ascii=False),
                client_message_id=None,
                created_at=now(),
            )
        )
        session = await db.get(AgentSession, session_id)
        if session is not None:
            session.updated_at = now()
        await db.commit()


async def prepare_context(
    history: list[dict[str, str]], message: str, memory: str
) -> list[dict[str, str]]:
    history = [turn for turn in history if turn["content"].strip()]
    system = []
    if memory.strip():
        system.append("用户偏好与项目背景：\n" + memory.strip()[:4000])

    if sum(len(turn["content"]) for turn in history) > 12_000:
        older, history = history[:-6], history[-6:]
        excerpt = "\n".join(
            f'{turn["role"]}: {turn["content"][:4000]}' for turn in older[-24:]
        )[-24_000:]
        if excerpt and has_llm():
            try:
                summarizer = ChatOpenAI(
                    model=settings.summary_model or settings.llm_model,
                    api_key=settings.llm_api_key,
                    base_url=settings.llm_base_url,
                    temperature=0,
                    max_tokens=600,
                    max_retries=0,
                )
                result = await asyncio.wait_for(
                    summarizer.ainvoke([
                        ("system", "用简体中文总结历史对话，保留目标、决定、文件路径和待办。仅输出摘要。"),
                        ("user", excerpt),
                    ]),
                    timeout=settings.summary_timeout,
                )
                if isinstance(result.content, str) and result.content.strip():
                    system.append("早期对话摘要：\n" + result.content.strip()[:1500])
            except Exception as error:
                logger.warning("对话摘要失败，回退到近期原文 (%s)", type(error).__name__)
        history = [{**turn, "content": turn["content"][:4000]} for turn in history]

    context = [{"role": "system", "content": "\n\n".join(system)}] if system else []
    return [*context, *history, {"role": "user", "content": message}]


async def assistant_events(body: AssistantRequest) -> AsyncIterator[dict[str, Any]]:
    yield {"type": "status", "stage": "preparing"}
    try:
        history = await _load_history(body.session_id, body.client_message_id)
        turns = await prepare_context(history, body.message, body.memory)
        rag_context = await _rag_context(turns, body.use_rag and settings.agent_use_rag)
        yield {"type": "status", "stage": "generating"}
        has_text = False
        output_chars = 0
        answer: list[str] = []
        async with aclosing(
            stream_agent(
                turns,
                rag_context,
                settings.assistant_max_tokens,
                allow_tools=body.use_rag,
            )
        ) as events:
            async for event in events:
                match event["type"]:
                    case "text":
                        delta = event["content"]
                        has_text = has_text or bool(delta.strip())
                        output_chars += len(delta)
                        if output_chars > 100_000:
                            yield {"type": "error", "code": "output_limit"}
                            return
                        answer.append(delta)
                        yield {"type": "delta", "text": delta}
                    case "tool_call":
                        yield {"type": "status", "stage": "working"}
                    case "tool_result":
                        yield {"type": "status", "stage": "generating"}
                    case "metrics":
                        yield event
                    case "incomplete":
                        yield {"type": "error", "code": "output_limit"}
                        return

        if has_text:
            try:
                await _save_assistant_message(body.session_id, "".join(answer))
            except Exception:
                # 落库失败不影响已经生成的内容，只记录日志
                logger.exception("保存助手消息失败 session=%s", body.session_id)
            yield {"type": "done"}
        else:
            yield {"type": "error", "code": "empty_output"}
    except asyncio.CancelledError:
        raise
    except Exception as error:
        logger.error("桌面对话生成失败 (%s)", type(error).__name__)
        yield {"type": "error", "code": "generation_failed"}


@router.post("/api/assistant/stream")
async def assistant_stream(
    body: AssistantRequest,
    user: CurrentUser = Depends(get_internal_or_user),
) -> StreamingResponse:
    if not body.message.strip():
        raise HTTPException(status_code=400, detail="消息不能为空")

    try:
        await _ensure_session(body.session_id, user.username, body.message)
        await _save_user_message(
            body.session_id, body.client_message_id, body.message, body.created_at
        )
    except HTTPException:
        raise
    except Exception as error:
        logger.exception("准备会话失败 session=%s", body.session_id)
        raise HTTPException(status_code=500, detail="会话准备失败") from error

    async def event_stream() -> AsyncIterator[str]:
        async with aclosing(assistant_events(body)) as events:
            async for event in events:
                yield sse(event)

    return StreamingResponse(event_stream(), media_type="text/event-stream", headers=SSE_HEADERS)
