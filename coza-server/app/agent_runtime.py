"""企业版 Agent 运行时：服务端持有循环与消息拼接，客户端只执行本地工具。

每次 HTTP 请求只推进到“完成 / 需要客户端工具 / 失败”之一，状态全部落库。
因此服务端不保存挂起的生成器，重启后仍能按 run_id 继续。
"""

import asyncio
import json
import logging
import re
import time
from typing import Any, AsyncIterator

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import StructuredTool
from langchain_openai import ChatOpenAI
from sqlalchemy import delete, func, select, update
from sqlalchemy.exc import IntegrityError

from . import rag
from .agent import SYSTEM_PROMPT, TOOLS, _run_tool
from .config import settings
from .db import (
    AgentMessage,
    AgentRun,
    AgentRunEvent,
    AgentSession,
    AgentToolCall,
    SessionLocal,
    new_id,
    now,
)
from .llm import MetricsCollector, _chunk_text, _chunk_usage, build_model, has_llm


# ---------------------------------------------------------------- 客户端工具声明
# 这些工具只在服务端“声明”给模型，真正执行发生在桌面端主进程。
def _list_workspace_dir(path: str = "", depth: int = 2) -> str:
    """列出用户本地工作区的目录结构。path 为相对工作区根目录的路径，空串表示根目录；depth 为递归深度(1-3)。"""
    return "由客户端执行"


def _read_workspace_file(path: str, start_line: int = 1, end_line: int = 400) -> str:
    """读取用户本地工作区内某个文本文件的内容。path 为相对路径；start_line/end_line 为行号区间(含端点)，单次最多 400 行。"""
    return "由客户端执行"


def _search_workspace(query: str, path: str = "", max_results: int = 20) -> str:
    """在用户本地工作区内按关键词搜索文件内容，返回文件路径、行号与所在行。path 可限定子目录，max_results 限制命中条数(1-50)。"""
    return "由客户端执行"


def _run_shell_command(command: str, cwd: str = "") -> str:
    """在用户本机的 PowerShell 中执行一条命令并返回输出，用于构建、测试、查看 git 状态等。command 为完整命令；cwd 为相对工作区根目录的工作目录，空串表示根目录。执行前需要用户手动确认。"""
    return "由客户端执行"


def _replace_in_file(path: str, old_string: str, new_string: str) -> str:
    """修改用户本地工作区中已有文件的内容：把 old_string 精确替换为 new_string。
    old_string 必须从刚读取到的文件原文里逐字复制，且在文件中唯一出现，否则会被拒绝。
    只会修改文件里这一段，其余内容保持不变；执行前会向用户展示 diff 并等待确认。
    """
    return "由客户端执行"


def _write_workspace_file(path: str, content: str) -> str:
    """在用户本地工作区内新建一个文本文件。path 为相对路径，目标文件必须不存在（覆盖已有文件请改用 replace_in_file）。执行前会向用户展示 diff 并等待确认。"""
    return "由客户端执行"


READONLY_CLIENT_TOOLS = [
    StructuredTool.from_function(_list_workspace_dir, name="list_workspace_dir"),
    StructuredTool.from_function(_read_workspace_file, name="read_workspace_file"),
    StructuredTool.from_function(_search_workspace, name="search_workspace"),
    StructuredTool.from_function(_run_shell_command, name="run_shell_command"),
]

# 写工具：只在执行阶段注入。方案阶段模型看不到它们，从协议层面杜绝“没确认就改代码”。
WRITE_CLIENT_TOOLS = [
    StructuredTool.from_function(_replace_in_file, name="replace_in_file"),
    StructuredTool.from_function(_write_workspace_file, name="write_workspace_file"),
]

CLIENT_TOOLS = [*READONLY_CLIENT_TOOLS, *WRITE_CLIENT_TOOLS]
CLIENT_TOOL_NAMES = {tool.name for tool in CLIENT_TOOLS}


def _submit_code_plan(plan: str) -> str:
    """提交代码改动方案，等待用户确认后再执行。需要修改或新增代码时必须调用本工具，不要用普通文字回复代替。
    plan 为 Markdown 文本：逐条列出要改的文件、改动位置、改动内容与理由，以及改完如何验证。
    用户只是提问、不需要修改任何代码时，不要调用本工具，直接回答即可。
    """
    return "方案已提交"


PLAN_TOOL = StructuredTool.from_function(_submit_code_plan, name="submit_code_plan")
PLAN_TOOL_NAMES = {PLAN_TOOL.name}


def tools_for_mode(mode: str) -> list:
    """按运行阶段裁剪工具集：方案阶段只读，执行阶段才放开写盘。"""
    if mode == EXECUTE_MODE:
        return [*TOOLS, *CLIENT_TOOLS]
    return [*TOOLS, *READONLY_CLIENT_TOOLS, PLAN_TOOL]


# 敏感工具：执行前必须由用户在桌面端显式批准（类似 IDE 的权限提示）。
# 列目录、搜索这类只读且低风险的工具不弹窗，否则多步循环会被确认框打断。
APPROVAL_REQUIRED_TOOLS = {
    "read_workspace_file",
    "run_shell_command",
    "replace_in_file",
    "write_workspace_file",
}
APPROVAL_REASONS = {
    "read_workspace_file": "即将读取你本机工作区中的文件内容",
    "run_shell_command": "即将在你本机的 PowerShell 中执行命令",
    "replace_in_file": "即将修改你本机工作区中的文件",
    "write_workspace_file": "即将在你本机工作区中新建文件",
}

MAX_TOOL_RESULT_CHARS = 16_000

# 两阶段运行：方案阶段只看不改，用户确认计划后才进入执行阶段。
PLAN_MODE = "plan"
EXECUTE_MODE = "execute"
RUN_MODES = (PLAN_MODE, EXECUTE_MODE)

# 上下文压缩：历史超过阈值就把较早的轮次折叠成摘要，只保留最近几轮原文。
# 目的：多步 Agent 每一步都会把全部历史重新发给模型，工具结果若不折叠会成倍放大开销。
MAX_CONTEXT_CHARS = 24_000
KEEP_RECENT_ROUNDS = 4
SUMMARY_EXCERPT_CHARS = 24_000
SUMMARY_CACHE_MAX_ENTRIES = 128
_summary_cache: dict[tuple[str, int], str] = {}

# 改代码时的关键补偿：被折叠的轮次里，read_workspace_file 的原文必须留下，
# 否则模型会拿着摘要去改代码，改出来的东西必然对不上真实文件。
PINNED_MAX_FILES = 6
PINNED_MAX_CHARS = 18_000
PINNED_TOOL_NAME = "read_workspace_file"
_PINNED_HEADER = re.compile(r"^# (.+?)（\d+ 字节，语言 ")

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------- 消息序列化
def _content_str(content: Any) -> str:
    if isinstance(content, str):
        return content
    return json.dumps(content, ensure_ascii=False)


def serialize_message(message: Any) -> dict[str, Any]:
    if isinstance(message, HumanMessage):
        return {"kind": "human", "content": _content_str(message.content)}
    if isinstance(message, ToolMessage):
        return {
            "kind": "tool",
            "content": _content_str(message.content),
            "tool_call_id": message.tool_call_id,
            "name": message.name,
        }
    if isinstance(message, AIMessage):
        return {
            "kind": "ai",
            "content": _content_str(message.content),
            "tool_calls": list(getattr(message, "tool_calls", []) or []),
        }
    return {"kind": "system", "content": _content_str(message.content)}


def deserialize_message(data: dict[str, Any]) -> Any:
    kind = data.get("kind")
    content = data.get("content") or ""
    if kind == "human":
        return HumanMessage(content=content)
    if kind == "tool":
        return ToolMessage(
            content=content,
            tool_call_id=data.get("tool_call_id") or "",
            name=data.get("name"),
        )
    if kind == "ai":
        return AIMessage(content=content, tool_calls=data.get("tool_calls") or [])
    return SystemMessage(content=content)


# ---------------------------------------------------------------- 持久化操作
async def create_session(
    username: str, title: str = "新会话", session_id: str | None = None
) -> AgentSession:
    """创建或复用会话。

    session_id 由客户端传入时按主键 upsert：桌面端本地会话 ID 与服务端保持一致，
    避免本地/服务端各存一套 ID 需要额外维护映射表。
    """
    async with SessionLocal() as db:
        if session_id:
            existing = await db.get(AgentSession, session_id)
            if existing is not None:
                if existing.username != username:
                    raise ValueError("会话不属于当前用户")
                return existing
            session = AgentSession(
                id=session_id,
                username=username,
                title=title or "新会话",
                created_at=now(),
                updated_at=now(),
            )
        else:
            session = AgentSession(
                id=new_id(), username=username, title=title, created_at=now(), updated_at=now()
            )
        db.add(session)
        await db.commit()
        return session


async def list_sessions(username: str) -> list[AgentSession]:
    async with SessionLocal() as db:
        rows = await db.execute(
            select(AgentSession)
            .where(AgentSession.username == username)
            .order_by(AgentSession.updated_at.desc())
            .limit(100)
        )
        return list(rows.scalars())


async def get_session(session_id: str, username: str) -> AgentSession | None:
    async with SessionLocal() as db:
        session = await db.get(AgentSession, session_id)
        if session is None or session.username != username:
            return None
        return session


async def get_session_messages(
    session_id: str, after_seq: int = 0, limit: int | None = None
) -> list[AgentMessage]:
    async with SessionLocal() as db:
        statement = (
            select(AgentMessage)
            .where(AgentMessage.session_id == session_id, AgentMessage.seq > after_seq)
            .order_by(AgentMessage.seq.asc())
        )
        if limit:
            statement = statement.limit(limit)
        rows = await db.execute(statement)
        return list(rows.scalars())


async def delete_session(session_id: str, username: str) -> bool:
    """删会话及其消息、运行和工具调用；归属不匹配视为不存在。"""
    async with SessionLocal() as db:
        session = await db.get(AgentSession, session_id)
        if session is None or session.username != username:
            return False
        await db.execute(delete(AgentMessage).where(AgentMessage.session_id == session_id))
        await db.execute(delete(AgentToolCall).where(AgentToolCall.session_id == session_id))
        await db.execute(delete(AgentRun).where(AgentRun.session_id == session_id))
        await db.delete(session)
        await db.commit()
        return True


async def append_message(
    session_id: str, message: Any, client_message_id: str | None = None
) -> None:
    """追加一条消息。client_message_id 只写在用户提问上，供重发幂等判断。"""
    data = serialize_message(message)
    async with SessionLocal() as db:
        if client_message_id:
            existing = await db.scalar(
                select(AgentMessage.id).where(
                    AgentMessage.session_id == session_id,
                    AgentMessage.client_message_id == client_message_id,
                )
            )
            # 同一条提问只落一条：assistant 链路可能已经写过这条提问
            if existing is not None:
                return
        seq = await db.scalar(
            select(func.max(AgentMessage.seq)).where(AgentMessage.session_id == session_id)
        )
        db.add(
            AgentMessage(
                session_id=session_id,
                seq=(seq or 0) + 1,
                kind=data["kind"],
                content=data.get("content") or "",
                payload=json.dumps(data, ensure_ascii=False),
                client_message_id=client_message_id,
                created_at=now(),
            )
        )
        session = await db.get(AgentSession, session_id)
        if session is not None:
            session.updated_at = now()
        try:
            await db.commit()
        except IntegrityError:
            # 并发重投时由唯一索引兜底，已有记录即视为成功
            await db.rollback()


async def get_run(run_id: str) -> AgentRun | None:
    async with SessionLocal() as db:
        return await db.get(AgentRun, run_id)


async def _update_run(run_id: str, **fields: Any) -> None:
    async with SessionLocal() as db:
        run = await db.get(AgentRun, run_id)
        if run is None:
            return
        for key, value in fields.items():
            setattr(run, key, value)
        run.updated_at = now()
        await db.commit()


async def pending_client_calls(run_id: str) -> list[AgentToolCall]:
    async with SessionLocal() as db:
        rows = await db.execute(
            select(AgentToolCall).where(
                AgentToolCall.run_id == run_id,
                AgentToolCall.source == "client",
                AgentToolCall.status == "pending",
            )
        )
        return list(rows.scalars())


async def start_run(
    session: AgentSession,
    username: str,
    message: str,
    use_rag: bool = True,
    memory: str = "",
    max_steps: int | None = None,
    background: bool = False,
    mode: str = PLAN_MODE,
    client_message_id: str | None = None,
    parent_run_id: str | None = None,
) -> tuple[AgentRun, bool]:
    """创建一次运行，返回 (运行, 是否为复用)。

    带 client_message_id 时先按唯一键查：命中说明是同一条提问重发，
    直接返回原运行而不重跑（Agent 有写盘等副作用，不能重算）。
    """
    if mode not in RUN_MODES:
        raise ValueError(f"不支持的运行模式：{mode}")
    async with SessionLocal() as db:
        if client_message_id:
            existing = await db.scalar(
                select(AgentRun).where(
                    AgentRun.session_id == session.id,
                    AgentRun.client_message_id == client_message_id,
                )
            )
            if existing is not None:
                return existing, True

        active = await db.execute(
            select(AgentRun).where(
                AgentRun.session_id == session.id,
                AgentRun.status.in_(["queued", "running", "awaiting_tool"]),
            )
        )
        if active.scalars().first() is not None:
            raise ValueError("该会话已有进行中的运行，请先完成或取消")

    run = AgentRun(
        id=new_id(),
        session_id=session.id,
        client_message_id=client_message_id,
        parent_run_id=parent_run_id,
        username=username,
        # 后台运行只落库排队，由 worker 抢占推进，不依赖发起请求的那条连接
        status="queued" if background else "running",
        step=0,
        max_steps=max_steps or settings.agent_max_steps,
        use_rag=1 if use_rag else 0,
        memory=memory[:4000],
        mode=mode,
        created_at=now(),
        updated_at=now(),
    )
    async with SessionLocal() as db:
        db.add(run)
        stored = await db.get(AgentSession, session.id)
        if stored is not None:
            if stored.title == "新会话":
                stored.title = message.strip().replace("\n", " ")[:24] or stored.title
            stored.updated_at = now()
        try:
            await db.commit()
        except IntegrityError:
            # 并发重投时由唯一索引兜底：改回读已存在的那条运行
            await db.rollback()
            if not client_message_id:
                raise
            duplicated = await db.scalar(
                select(AgentRun).where(
                    AgentRun.session_id == session.id,
                    AgentRun.client_message_id == client_message_id,
                )
            )
            if duplicated is None:
                raise
            return duplicated, True
    await append_message(
        session.id, HumanMessage(content=message), client_message_id=client_message_id
    )
    return run, False


async def cancel_run(run_id: str, username: str) -> AgentRun | None:
    run = await get_run(run_id)
    if run is None or run.username != username:
        return None
    await _update_run(run_id, status="cancelled", error="用户取消")
    async with SessionLocal() as db:
        rows = await db.execute(
            select(AgentToolCall).where(
                AgentToolCall.run_id == run_id, AgentToolCall.status == "pending"
            )
        )
        for call in rows.scalars():
            call.status = "failed"
            call.error = "运行已取消"
            call.completed_at = now()
        await db.commit()
    return await get_run(run_id)


async def submit_tool_result(
    run_id: str,
    call_id: str,
    result: str,
    error: str = "",
    approved: bool | None = None,
    background: bool = False,
) -> None:
    """回传客户端工具结果。

    approved 由桌面端的审批弹窗给出：False 表示用户拒绝执行，
    此时按失败落库并把拒绝说明写回上下文，让模型换一种不需要授权的做法。
    background=True 时回传完只把运行重新排队，由后台 worker 继续推进，
    客户端靠 /runs/{id}/events 拉进度，长任务不必挂在一条 HTTP 连接上。
    """
    run = await get_run(run_id)
    if run is None:
        raise ValueError("运行不存在")
    async with SessionLocal() as db:
        call = await db.get(AgentToolCall, call_id)
        if call is None or call.run_id != run_id:
            raise ValueError("工具调用不存在或不属于该运行")
        if call.status != "pending":
            return  # 幂等：重复回传直接忽略
        name = call.name
        if approved is False:
            call.approval = "rejected"
            call.status = "failed"
            call.error = error or "用户拒绝执行"
            call.completed_at = now()
            await db.commit()
        else:
            if call.requires_approval:
                call.approval = "approved"
            call.status = "failed" if error else "succeeded"
            call.result = result[:MAX_TOOL_RESULT_CHARS]
            call.error = error
            call.completed_at = now()
            await db.commit()

    if approved is False:
        rejected = f"用户拒绝执行工具 {name}：{error or '用户拒绝执行'}。"
        await append_message(
            run.session_id,
            ToolMessage(
                content=rejected + "请不要重复请求同一操作，改为说明原因或提供不需要授权的替代方案。",
                tool_call_id=call_id,
                name=name,
            ),
        )
    else:
        content = f"工具执行失败：{error}" if error else result
        await append_message(
            run.session_id,
            ToolMessage(content=content[:MAX_TOOL_RESULT_CHARS], tool_call_id=call_id, name=name),
        )
    if not await pending_client_calls(run_id):
        await _update_run(run_id, status="queued" if background else "running")


# ---------------------------------------------------------------- 系统提示与上下文
_WORKSPACE_RULES = (
    "你可以使用 list_workspace_dir / read_workspace_file / search_workspace / run_shell_command 操作用户本地工作区。"
    "这些工具由用户电脑执行，路径必须是相对工作区根目录的相对路径，不要编造绝对路径。"
    "先列目录或搜索，再读取关键文件；每次只读必要行区间，避免一次读取整个项目。"
    "run_shell_command 会在用户本机的 PowerShell 中执行一条命令，适合查看 git 状态、跑构建或测试；"
    "它和读取文件一样需要用户手动确认，被拒绝时不要重复请求，改为说明原因或换个方案。"
)

_PLAN_PHASE_RULES = (
    "当前处于【方案阶段】：你只能读取和检索，没有任何修改文件的工具。"
    "如果用户只是提问、解释或排查，直接回答，不要提交方案。"
    "如果用户要求修改或新增代码：先用只读工具确认现状，然后**必须调用 submit_code_plan 提交改动方案**——"
    "方案要逐条列出要改的文件路径、改动位置（函数或行号区间）、改动内容以及理由，并说明改完如何验证。"
    "不要把方案写成普通回复：只有通过 submit_code_plan 提交的方案才会展示给用户确认；"
    "如果你已经用文字描述过方案，请紧接着调用 submit_code_plan 把它再提交一次。"
    "方案提交后本轮即结束，等用户确认；不要在方案里假装已经改好了代码。"
)

_EXECUTE_PHASE_RULES = (
    "当前处于【执行阶段】：用户已确认上一轮的改动方案，你现在可以真正修改文件。"
    "用 replace_in_file 做最小改动：old_string 必须从刚读取到的文件原文里逐字复制，并保证在文件中唯一出现，"
    "不要凭记忆改写，也不要一次替换整份文件；只有新增文件时才用 write_workspace_file。"
    "每次写操作都会向用户展示 diff 并要求确认，被拒绝时不要重复同样的改动，先说明原因或换方案。"
    "改完用 run_shell_command 跑类型检查、构建或测试验证，失败就根据输出继续修，"
    "直到通过或明确说明哪些部分无法自动验证。"
)


def _build_system(run: AgentRun) -> str:
    parts = [SYSTEM_PROMPT, _WORKSPACE_RULES]
    if run.mode == EXECUTE_MODE:
        parts.append(_EXECUTE_PHASE_RULES)
    else:
        parts.append(_PLAN_PHASE_RULES)
    if run.memory.strip():
        parts.append("用户偏好与项目背景：\n" + run.memory.strip())
    return "\n\n".join(parts)


def _plain_text(message: Any) -> str:
    content = message.content
    if isinstance(content, str):
        return content
    try:
        return json.dumps(content, ensure_ascii=False)
    except TypeError:
        return str(content)


def _split_rounds(messages: list[Any]) -> list[list[Any]]:
    """按 HumanMessage 切分轮次，保证 ToolMessage 不会和它对应的 AIMessage 被拆到两边。"""
    rounds: list[list[Any]] = []
    for message in messages:
        if isinstance(message, HumanMessage) or not rounds:
            rounds.append([message])
        else:
            rounds[-1].append(message)
    return rounds


def _summary_excerpt(rounds: list[list[Any]]) -> str:
    """把被折叠的轮次压成一段供摘要模型阅读的文本，逐条限长，总量再兜一次底。"""
    lines: list[str] = []
    used = 0
    for message in [item for round_ in rounds for item in round_][-24:]:
        if isinstance(message, HumanMessage):
            label = "用户"
        elif isinstance(message, ToolMessage):
            label = f"工具[{message.name or '结果'}]"
        else:
            label = "助手"
        text = _plain_text(message).strip()
        if not text:
            continue
        line = f"{label}: {text[:2000]}"
        if used + len(line) > SUMMARY_EXCERPT_CHARS:
            break
        used += len(line)
        lines.append(line)
    return "\n".join(lines)


async def _summarize_rounds(excerpt: str) -> str:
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
            summarizer.ainvoke(
                [
                    (
                        "system",
                        "用简体中文总结以上对话，保留用户目标、已确认的结论、涉及的文件路径与代码位置，"
                        "以及还没完成的待办。只输出摘要，不要寒暄。",
                    ),
                    ("user", excerpt),
                ]
            ),
            timeout=settings.summary_timeout,
        )
    except Exception as error:  # noqa: BLE001 - 摘要失败不能阻断对话
        logger.warning("agent 上下文摘要失败，本次保留原文 (%s)", type(error).__name__)
        return ""
    if isinstance(result.content, str):
        return result.content.strip()[:1500]
    return ""


def _pinned_files(rounds: list[list[Any]]) -> str:
    """把被折叠轮次里读过的文件原文挑出来。

    摘要只保留“改了什么”的结论，代码细节一定会丢；模型随后基于摘要改代码必然改错。
    所以这里按路径去重（后读的覆盖先读的），保留原文并限定总量。
    """
    latest: dict[str, str] = {}
    for message in (item for round_ in rounds for item in round_):
        if not isinstance(message, ToolMessage) or message.name != PINNED_TOOL_NAME:
            continue
        text = _plain_text(message)
        matched = _PINNED_HEADER.match(text)
        if not matched:
            continue
        path = matched.group(1).strip()
        latest.pop(path, None)
        latest[path] = text

    if not latest:
        return ""
    picked = list(latest.items())[-PINNED_MAX_FILES:]
    blocks: list[str] = []
    used = 0
    # 从最近读到的往前取，超预算就丢更早的
    for path, text in reversed(picked):
        block = f"### {path}\n{text}"
        if used + len(block) > PINNED_MAX_CHARS:
            break
        blocks.append(block)
        used += len(block)
    return "\n\n".join(reversed(blocks))


async def _compress_context(
    session_id: str, messages: list[Any]
) -> tuple[list[Any], str, str]:
    """超长历史折叠：较早轮次压成一条摘要，最近几轮保留原文。

    返回 (要发给模型的消息, 摘要文本, 已读文件原文)，
    后两者都由调用方拼进 system，避免出现多个 system 消息。
    """
    if sum(len(_plain_text(message)) for message in messages) <= MAX_CONTEXT_CHARS:
        return messages, "", ""

    rounds = _split_rounds(messages)
    if len(rounds) <= KEEP_RECENT_ROUNDS:
        return messages, "", ""

    older = rounds[:-KEEP_RECENT_ROUNDS]
    kept = [message for round_ in rounds[-KEEP_RECENT_ROUNDS:] for message in round_]
    dropped = sum(len(round_) for round_ in older)

    cache_key = (session_id, dropped)
    summary = _summary_cache.get(cache_key, "")
    if not summary:
        excerpt = _summary_excerpt(older)
        summary = await _summarize_rounds(excerpt) if excerpt else ""
        if not summary:
            # 摘要失败时宁可多带一些原文，也不能悄悄丢掉上下文
            return messages, "", ""
        if len(_summary_cache) >= SUMMARY_CACHE_MAX_ENTRIES:
            _summary_cache.clear()
        _summary_cache[cache_key] = summary

    return kept, summary, _pinned_files(older)


async def _load_lc_messages(session_id: str) -> tuple[list[Any], str, str]:
    rows = await get_session_messages(session_id)
    messages = [deserialize_message(json.loads(row.payload)) for row in rows]
    return await _compress_context(session_id, messages)


async def _maybe_rag_context(run: AgentRun, lc_messages: list[Any]) -> str:
    if not run.use_rag or not settings.agent_use_rag:
        return ""
    if any(isinstance(message, AIMessage) for message in lc_messages):
        return ""  # 只在首轮注入，避免重复
    query = next(
        (m.content for m in reversed(lc_messages) if isinstance(m, HumanMessage)), ""
    )
    if not query.strip():
        return ""
    try:
        return await asyncio.to_thread(rag.retrieve, query[:1000])
    except Exception:  # noqa: BLE001 - 检索失败不阻断对话
        return ""


# ---------------------------------------------------------------- 运行循环
async def run_events(run_id: str) -> AsyncIterator[dict[str, Any]]:
    run = await get_run(run_id)
    if run is None:
        yield {"type": "error", "code": "run_not_found"}
        return
    if run.status == "completed":
        yield {"type": "done", "runId": run_id, "status": "completed"}
        return
    if run.status in ("failed", "cancelled"):
        yield {"type": "error", "code": run.status, "message": run.error}
        return

    yield {"type": "run:start", "runId": run.id, "sessionId": run.session_id}

    pending = await pending_client_calls(run_id)
    if pending:
        # 断线重进：把还没回传的工具（含可否执行、是否要审批）重新推给客户端
        await _update_run(run_id, status="awaiting_tool")
        yield {
            "type": "awaiting_tool",
            "runId": run_id,
            "pending": [
                {
                    "callId": c.id,
                    "name": c.name,
                    "requiresApproval": c.requires_approval == 1,
                    "approval": c.approval,
                }
                for c in pending
            ],
        }
        for call in pending:
            if call.requires_approval == 1 and call.approval == "pending":
                yield {
                    "type": "approval_request",
                    "runId": run_id,
                    "callId": call.id,
                    "name": call.name,
                    "args": json.loads(call.args_json or "{}"),
                    "reason": APPROVAL_REASONS.get(call.name, "该工具需要你的确认"),
                }
        return

    started = time.perf_counter()
    input_tokens = 0
    output_tokens = 0
    answer_chars = 0

    if not has_llm():
        text = "（服务端未配置模型密钥，已跳过真实调用）"
        await append_message(run.session_id, AIMessage(content=text))
        await _update_run(run_id, status="completed")
        yield {"type": "delta", "text": text}
        yield {"type": "done", "runId": run_id, "status": "completed"}
        return

    while True:
        fresh = await get_run(run_id)
        if fresh is None or fresh.status == "cancelled":
            yield {"type": "done", "runId": run_id, "status": "cancelled"}
            return
        if fresh.step >= fresh.max_steps:
            await _update_run(run_id, status="failed", error="达到最大步数")
            yield {"type": "error", "code": "max_steps"}
            return

        step = fresh.step + 1
        await _update_run(run_id, step=step, status="running")
        yield {"type": "status", "stage": "generating", "step": step}

        history, early_summary, pinned = await _load_lc_messages(fresh.session_id)
        system = _build_system(fresh)
        if early_summary:
            system += "\n\n早期对话摘要（较早的消息已折叠）：\n" + early_summary
        if pinned:
            system += (
                "\n\n以下是本轮已经读取过的文件原文，修改代码时必须以此为准，不要凭记忆改写：\n" + pinned
            )
        rag_context = await _maybe_rag_context(fresh, history)
        if rag_context:
            system += "\n\n知识库检索结果：\n" + rag_context[:6000]
        lc_messages = [SystemMessage(content=system), *history]

        collector = MetricsCollector()
        merged: Any = None
        model = (
            build_model()
            .bind_tools(tools_for_mode(fresh.mode))
            .bind(max_tokens=settings.assistant_max_tokens)
        )
        async for chunk in model.astream(lc_messages, config={"callbacks": [collector]}):
            collector.apply_usage(_chunk_usage(chunk))
            merged = chunk if merged is None else merged + chunk
            text = _chunk_text(chunk)
            if text:
                answer_chars += len(text)
                yield {"type": "delta", "text": text}

        input_tokens += collector.input_tokens
        output_tokens += collector.output_tokens

        tool_calls = list(getattr(merged, "tool_calls", []) or []) if merged is not None else []
        await append_message(fresh.session_id, merged if merged is not None else AIMessage(content=""))

        if not tool_calls:
            await _update_run(run_id, status="completed")
            yield {
                "type": "metrics",
                "inputTokens": input_tokens,
                "outputTokens": output_tokens,
                "tokens": input_tokens + output_tokens,
                "timeCost": round(time.perf_counter() - started, 3),
                "steps": step,
            }
            yield {"type": "done", "runId": run_id, "status": "completed"}
            return

        # 方案闸门：模型主动提交改动方案时，本轮立即结束，等用户确认后再开执行阶段。
        plan_calls = [call for call in tool_calls if (call.get("name") or "") in PLAN_TOOL_NAMES]
        if plan_calls:
            plan_text = ""
            for call in plan_calls:
                call_id = call.get("id") or PLAN_TOOL.name
                plan_text = str((call.get("args") or {}).get("plan") or "").strip()
                yield {
                    "type": "tool_call",
                    "callId": call_id,
                    "name": PLAN_TOOL.name,
                    "args": call.get("args") or {},
                    "source": "server",
                }
                await append_message(
                    fresh.session_id,
                    ToolMessage(
                        content="方案已提交，等待用户确认后执行。",
                        tool_call_id=call_id,
                        name=PLAN_TOOL.name,
                    ),
                )
                yield {
                    "type": "tool_result",
                    "callId": call_id,
                    "name": PLAN_TOOL.name,
                    "preview": "方案已提交",
                    "source": "server",
                }
            await _update_run(run_id, status="completed")
            yield {"type": "plan_ready", "runId": run_id, "plan": plan_text}
            yield {
                "type": "metrics",
                "inputTokens": input_tokens,
                "outputTokens": output_tokens,
                "tokens": input_tokens + output_tokens,
                "timeCost": round(time.perf_counter() - started, 3),
                "steps": step,
            }
            yield {"type": "done", "runId": run_id, "status": "completed"}
            return

        # 先执行服务端工具，再处理需要客户端执行的调用
        client_calls = []
        for call in tool_calls:
            name = call.get("name") or ""
            args = call.get("args") or {}
            call_id = call.get("id") or name
            if name in CLIENT_TOOL_NAMES:
                client_calls.append(call)
                continue
            yield {"type": "status", "stage": "working", "step": step}
            yield {"type": "tool_call", "callId": call_id, "name": name, "args": args, "source": "server"}
            result = await _run_tool(name, args)
            await append_message(
                fresh.session_id,
                ToolMessage(content=result[:MAX_TOOL_RESULT_CHARS], tool_call_id=call_id, name=name),
            )
            yield {
                "type": "tool_result",
                "callId": call_id,
                "name": name,
                "preview": result[:300],
                "source": "server",
            }

        if client_calls:
            async with SessionLocal() as db:
                for call in client_calls:
                    name = call.get("name") or ""
                    requires = 1 if name in APPROVAL_REQUIRED_TOOLS else 0
                    db.add(
                        AgentToolCall(
                            id=call.get("id") or new_id(),
                            run_id=run_id,
                            session_id=fresh.session_id,
                            name=name,
                            args_json=json.dumps(call.get("args") or {}, ensure_ascii=False),
                            source="client",
                            status="pending",
                            requires_approval=requires,
                            approval="pending" if requires else "not_required",
                            created_at=now(),
                        )
                    )
                await db.commit()
            await _update_run(run_id, status="awaiting_tool")
            for call in client_calls:
                name = call.get("name") or ""
                requires = name in APPROVAL_REQUIRED_TOOLS
                yield {
                    "type": "tool_request",
                    "runId": run_id,
                    "callId": call.get("id"),
                    "name": name,
                    "args": call.get("args") or {},
                    "requiresApproval": requires,
                }
                if requires:
                    # 单独一条审批事件：客户端据此弹确认框，而不是自己去维护一份敏感工具名单
                    yield {
                        "type": "approval_request",
                        "runId": run_id,
                        "callId": call.get("id"),
                        "name": name,
                        "args": call.get("args") or {},
                        "reason": APPROVAL_REASONS.get(name, "该工具需要你的确认"),
                    }
            yield {
                "type": "awaiting_tool",
                "runId": run_id,
                "pending": [
                    {
                        "callId": c.get("id"),
                        "name": c.get("name"),
                        "requiresApproval": (c.get("name") or "") in APPROVAL_REQUIRED_TOOLS,
                    }
                    for c in client_calls
                ],
            }
            return


# ---------------------------------------------------------------- 后台运行支持
async def claim_queued_runs(limit: int = 4) -> list[str]:
    """原子抢占排队中的后台运行。

    用 UPDATE ... WHERE status='queued' 的行级更新当锁：多实例/多 worker 并发时
    rowcount 只会有一个赢家，不需要 Redis 分布式锁这类额外组件。
    """
    claimed: list[str] = []
    async with SessionLocal() as db:
        rows = await db.execute(
            select(AgentRun.id)
            .where(AgentRun.status == "queued")
            .order_by(AgentRun.created_at.asc())
            .limit(limit)
        )
        for run_id in rows.scalars():
            result = await db.execute(
                update(AgentRun)
                .where(AgentRun.id == run_id, AgentRun.status == "queued")
                .values(status="running", updated_at=now())
            )
            if result.rowcount:
                claimed.append(run_id)
        await db.commit()
    return claimed


async def next_event_seq(run_id: str) -> int:
    async with SessionLocal() as db:
        current = await db.scalar(
            select(func.max(AgentRunEvent.seq)).where(AgentRunEvent.run_id == run_id)
        )
    return (current or 0) + 1


async def append_run_event(run_id: str, seq: int, event: dict[str, Any]) -> None:
    async with SessionLocal() as db:
        db.add(
            AgentRunEvent(
                run_id=run_id,
                seq=seq,
                payload=json.dumps(event, ensure_ascii=False),
                created_at=now(),
            )
        )
        await db.commit()


async def get_run_events(
    run_id: str, after: int = 0, limit: int = 200
) -> list[tuple[int, dict[str, Any]]]:
    """按 seq 游标读取已落库的事件，供客户端断线重进后重放。"""
    async with SessionLocal() as db:
        rows = await db.execute(
            select(AgentRunEvent.seq, AgentRunEvent.payload)
            .where(AgentRunEvent.run_id == run_id, AgentRunEvent.seq > after)
            .order_by(AgentRunEvent.seq.asc())
            .limit(limit)
        )
        return [(seq, json.loads(payload)) for seq, payload in rows.all()]
