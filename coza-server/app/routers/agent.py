"""企业版 Agent API：会话/运行由服务端持久化，客户端通过 tool-result 回传本地工具结果。

通信采用「SSE 下行 + POST 回传」，每个请求推进到完成或 awaiting_tool 即结束，
不依赖长连接挂起，服务端可随时重启。后续如需 WebSocket，可复用同一套运行时。
"""

import json
import logging
from typing import AsyncIterator

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .. import agent_runtime as runtime
from ..db import AgentRun
from ..security import CurrentUser, get_internal_or_user
from ..sse import SSE_HEADERS, sse

router = APIRouter(prefix="/api/agent", tags=["agent"])
logger = logging.getLogger(__name__)


class CreateSessionRequest(BaseModel):
    """id 由客户端传入时按该 ID 建会话（幂等），便于和桌面端本地会话一一对应。"""

    id: str | None = Field(default=None, min_length=1, max_length=64)
    title: str = Field(default="新会话", max_length=64)


class CreateRunRequest(BaseModel):
    message: str = Field(min_length=1, max_length=200_000)
    use_rag: bool = True
    memory: str = ""
    max_steps: int | None = Field(default=None, ge=1, le=20)
    # true：只落库排队并立即返回 runId，由后台 worker 推进（长任务不占连接）
    background: bool = False
    # plan：只读，产出改动方案；execute：用户确认方案后放开写工具
    mode: str = Field(default="plan", pattern="^(plan|execute)$")
    # 客户端生成的提问 ID：同一条提问重发时命中即复用原运行，不重复执行
    client_message_id: str | None = Field(default=None, max_length=64)
    # 两阶段改造：执行运行指回它对应的方案运行
    parent_run_id: str | None = Field(default=None, max_length=32)


class ToolResultRequest(BaseModel):
    call_id: str = Field(min_length=1)
    result: str = ""
    error: str = ""
    # 审核结果：敏感工具由客户端弹窗确认，false 表示用户拒绝执行
    approved: bool | None = None
    # 执行阶段长任务：回传后重新排队，由 worker 继续推进，客户端拉事件
    background: bool = False


def _stream(run_id: str) -> StreamingResponse:
    async def event_stream() -> AsyncIterator[str]:
        seq = await runtime.next_event_seq(run_id)
        try:
            async for event in runtime.run_events(run_id):
                # SSE 路径也落事件，前端重进后 /runs/{id}/events 能完整重放
                await runtime.append_run_event(run_id, seq, event)
                seq += 1
                yield sse(event)
        except Exception as error:  # noqa: BLE001
            logger.exception("Agent 运行失败")
            await runtime._update_run(run_id, status="failed", error=type(error).__name__)
            yield sse({"type": "error", "code": "generation_failed"})

    return StreamingResponse(event_stream(), media_type="text/event-stream", headers=SSE_HEADERS)


def _run_view(run: AgentRun, pending: list | None = None) -> dict:
    return {
        "id": run.id,
        "sessionId": run.session_id,
        "status": run.status,
        "step": run.step,
        "maxSteps": run.max_steps,
        "mode": run.mode,
        "error": run.error,
        "pendingTools": [
            {
                "callId": call.id,
                "name": call.name,
                "args": json.loads(call.args_json or "{}"),
                "requiresApproval": call.requires_approval == 1,
                "approval": call.approval,
            }
            for call in (pending or [])
        ],
    }


@router.post("/sessions")
async def create_session(
    body: CreateSessionRequest | None = None,
    user: CurrentUser = Depends(get_internal_or_user),
) -> dict:
    try:
        session = await runtime.create_session(
            user.username,
            body.title if body else "新会话",
            body.id if body else None,
        )
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return {"id": session.id, "title": session.title, "createdAt": session.created_at}


@router.get("/sessions")
async def list_sessions(user: CurrentUser = Depends(get_internal_or_user)) -> dict:
    sessions = await runtime.list_sessions(user.username)
    return {
        "sessions": [
            {"id": s.id, "title": s.title, "updatedAt": s.updated_at} for s in sessions
        ]
    }


@router.get("/sessions/{session_id}")
async def get_session(
    session_id: str,
    after_seq: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    user: CurrentUser = Depends(get_internal_or_user),
) -> dict:
    """按会话 ID 读取消息，游标为 seq：after_seq 之后、最多 limit 条。"""
    session = await runtime.get_session(session_id, user.username)
    if session is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    rows = await runtime.get_session_messages(session_id, after_seq=after_seq, limit=limit + 1)
    has_more = len(rows) > limit
    return {
        "id": session.id,
        "title": session.title,
        "messages": [
            {
                "seq": m.seq,
                "kind": m.kind,
                "content": m.content,
                "clientMessageId": m.client_message_id,
                "createdAt": m.created_at,
                "toolCalls": json.loads(m.payload).get("tool_calls") or [],
            }
            for m in rows[:limit]
        ],
        "page": {"afterSeq": after_seq, "limit": limit, "hasMore": has_more},
    }


@router.delete("/sessions/{session_id}")
async def delete_session(
    session_id: str, user: CurrentUser = Depends(get_internal_or_user)
) -> dict:
    deleted = await runtime.delete_session(session_id, user.username)
    if not deleted:
        raise HTTPException(status_code=404, detail="会话不存在")
    return {"id": session_id, "deleted": True}


@router.post("/sessions/{session_id}/runs", response_model=None)
async def create_run(
    session_id: str,
    body: CreateRunRequest,
    user: CurrentUser = Depends(get_internal_or_user),
) -> StreamingResponse | dict:
    """创建运行。

    默认返回 SSE 流（请求连接驱推进一步）；background=true 时只落库排队并
    立即返回 runId，由后台 worker 推进，客户端用 /runs/{id}/events 重放事件。
    """
    session = await runtime.get_session(session_id, user.username)
    if session is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    try:
        run, reused = await runtime.start_run(
            session,
            user.username,
            body.message,
            use_rag=body.use_rag,
            memory=body.memory,
            max_steps=body.max_steps,
            background=body.background,
            mode=body.mode,
            client_message_id=body.client_message_id,
            parent_run_id=body.parent_run_id,
        )
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    if reused:
        # 同一条提问重发：复用原运行。SSE 驱动的运行可能已随连接中断，
        # 这里重新排队交给 worker，客户端按游标重放事件即可接上。
        if run.status == "running":
            await runtime._update_run(run.id, status="queued")
            run = await runtime.get_run(run.id) or run
        pending = await runtime.pending_client_calls(run.id)
        return {
            "runId": run.id,
            "sessionId": run.session_id,
            "status": run.status,
            "mode": run.mode,
            "reused": True,
            "pendingTools": _run_view(run, pending)["pendingTools"],
        }
    if body.background:
        return {"runId": run.id, "sessionId": run.session_id, "status": run.status}
    return _stream(run.id)


@router.post("/runs/{run_id}/tool-result", response_model=None)
async def submit_tool_result(
    run_id: str,
    body: ToolResultRequest,
    user: CurrentUser = Depends(get_internal_or_user),
) -> StreamingResponse | dict:
    run = await runtime.get_run(run_id)
    if run is None or run.username != user.username:
        raise HTTPException(status_code=404, detail="运行不存在")
    try:
        await runtime.submit_tool_result(
            run_id, body.call_id, body.result, body.error, body.approved, body.background
        )
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    if body.background:
        return {"runId": run_id, "sessionId": run.session_id, "status": "queued"}
    return _stream(run_id)


@router.get("/runs/{run_id}")
async def get_run(run_id: str, user: CurrentUser = Depends(get_internal_or_user)) -> dict:
    run = await runtime.get_run(run_id)
    if run is None or run.username != user.username:
        raise HTTPException(status_code=404, detail="运行不存在")
    pending = await runtime.pending_client_calls(run_id)
    return _run_view(run, pending)


@router.get("/runs/{run_id}/events")
async def get_run_events(
    run_id: str,
    after: int = Query(default=0, ge=0),
    limit: int = Query(default=200, ge=1, le=1000),
    user: CurrentUser = Depends(get_internal_or_user),
) -> dict:
    """后台运行的事件重放：按 seq 游标补齐，长任务重进页面后不必从头再跑。"""
    run = await runtime.get_run(run_id)
    if run is None or run.username != user.username:
        raise HTTPException(status_code=404, detail="运行不存在")
    events = await runtime.get_run_events(run_id, after=after, limit=limit)
    return {
        "runId": run_id,
        "status": run.status,
        "step": run.step,
        "error": run.error,
        "events": [{"seq": seq, "payload": payload} for seq, payload in events],
        "nextAfter": events[-1][0] if events else after,
    }


@router.post("/runs/{run_id}/cancel")
async def cancel_run(run_id: str, user: CurrentUser = Depends(get_internal_or_user)) -> dict:
    run = await runtime.cancel_run(run_id, user.username)
    if run is None:
        raise HTTPException(status_code=404, detail="运行不存在")
    return _run_view(run)


@router.post("/runs/{run_id}/resume")
async def resume_run(run_id: str, user: CurrentUser = Depends(get_internal_or_user)) -> StreamingResponse:
    """断线恢复：已完成直接返回 done，awaiting_tool 返回待执行工具，否则继续推进。"""
    run = await runtime.get_run(run_id)
    if run is None or run.username != user.username:
        raise HTTPException(status_code=404, detail="运行不存在")
    return _stream(run_id)
