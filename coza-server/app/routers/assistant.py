"""Desktop 对话协议。模型细节和上下文装配由服务端管理。"""

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import aclosing
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from langchain_openai import ChatOpenAI
from pydantic import BaseModel, Field

from ..agent import stream_agent
from ..config import settings
from ..llm import has_llm
from ..security import CurrentUser, get_internal_or_user
from ..sse import SSE_HEADERS, sse
from .chat import _rag_context

router = APIRouter(tags=["assistant"])
logger = logging.getLogger(__name__)


class HistoryMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class AssistantRequest(BaseModel):
    message: str = Field(min_length=1, max_length=200_000)
    history: list[HistoryMessage] = Field(default_factory=list)
    memory: str = ""
    # 桌面端可关闭知识库与工具调用；关闭后直接走模型自身知识
    use_rag: bool = True


async def prepare_context(body: AssistantRequest) -> list[dict[str, str]]:
    history = [turn.model_dump() for turn in body.history if turn.content.strip()]
    system = []
    if body.memory.strip():
        system.append("用户偏好与项目背景：\n" + body.memory.strip()[:4000])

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
    return [*context, *history, {"role": "user", "content": body.message}]


async def assistant_events(body: AssistantRequest) -> AsyncIterator[dict[str, Any]]:
    yield {"type": "status", "stage": "preparing"}
    try:
        turns = await prepare_context(body)
        rag_context = await _rag_context(turns, body.use_rag and settings.agent_use_rag)
        yield {"type": "status", "stage": "generating"}
        has_text = False
        output_chars = 0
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
    _user: CurrentUser = Depends(get_internal_or_user),
) -> StreamingResponse:
    if not body.message.strip():
        raise HTTPException(status_code=400, detail="消息不能为空")

    async def event_stream() -> AsyncIterator[str]:
        async with aclosing(assistant_events(body)) as events:
            async for event in events:
                yield sse(event)

    return StreamingResponse(event_stream(), media_type="text/event-stream", headers=SSE_HEADERS)
