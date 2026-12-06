"""服务端 Agent 循环：LangChain bind_tools + 多步工具调用。

对外只暴露 stream_agent()，产出与 llm.stream_answer() 同构的事件：
    {"type": "text", "content": "..."}
    {"type": "tool_call", "name": "...", "args": {...}}
    {"type": "tool_result", "name": "...", "preview": "..."}
    {"type": "metrics", "inputTokens": n, "outputTokens": n, "tokens": n, "timeCost": s, "steps": k}

未配置 LLM Key 时直接回落 llm.stream_answer()（Mock 流），保证链路可演示。
"""

import asyncio
import time
import urllib.parse
import urllib.request
from typing import Any, AsyncIterator

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import StructuredTool

from . import rag
from .config import settings
from .llm import (
    MetricsCollector,
    _chunk_text,
    _chunk_usage,
    _with_rag_context,
    build_model,
    has_llm,
    stream_answer,
)

SYSTEM_PROMPT = """你是部署在企业内网的服务端 AI 助手，可以调用工具获取事实。
工作要求：
1. 通用技术概念、代码示例和创作可以直接回答。
2. 用户询问团队文档或内部规范时，先调用 search_knowledge_base。
3. 用户明确要求访问指定内部 API 时，可向 fetch_internal_api 传入该 http/https 绝对地址。
4. 引用知识库时标注来源。内部资料不可用时说明限制，并继续回答问题中可独立解释的部分。
5. 用简洁的中文回答，不要暴露工具名称以外的内部实现细节。"""

SYSTEM_PROMPT_PLAIN = """你是部署在企业内网的服务端 AI 助手。
当前对话已关闭知识库与工具调用，请直接依据模型自身知识回答。
不要声称查询了知识库，也不要引用不存在的内部文档；无法确定时直接说明限制。
用简洁的中文回答。"""


# ---------------------------------------------------------------- 服务端工具
def _search_knowledge_base(query: str) -> str:
    """在企业知识库中做语义检索，返回相关文档片段。query 用自然语言描述要查的内容。"""
    context = rag.retrieve(query)
    return context or "知识库未检索到相关内容。"


def _fetch_internal_api(url: str) -> str:
    """GET 一个内网 HTTP 接口并返回状态码与正文前 2000 字符。url 必须是 http/https 绝对地址。"""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return "只支持 http/https 绝对地址。"
    try:
        with urllib.request.urlopen(url, timeout=settings.agent_tool_timeout) as response:
            body = response.read(2000).decode("utf-8", errors="replace")
            return f"HTTP {response.status}\n{body}"
    except Exception as exc:  # noqa: BLE001 - 工具失败要把原因回给模型
        return f"请求失败：{exc}"


TOOLS = [
    StructuredTool.from_function(_search_knowledge_base, name="search_knowledge_base"),
    StructuredTool.from_function(_fetch_internal_api, name="fetch_internal_api"),
]
_TOOL_MAP = {tool.name: tool for tool in TOOLS}


async def _run_tool(name: str, args: dict[str, Any]) -> str:
    tool = _TOOL_MAP.get(name)
    if tool is None:
        return f"未知工具：{name}"
    try:
        result = await asyncio.wait_for(
            tool.ainvoke(args), timeout=settings.agent_tool_timeout
        )
        return str(result)
    except asyncio.TimeoutError:
        return f"工具 {name} 执行超时（超过 {settings.agent_tool_timeout} 秒）"
    except Exception as exc:  # noqa: BLE001
        return f"工具 {name} 执行失败：{exc}"


# ---------------------------------------------------------------- 消息转换
def _to_lc_messages(messages: list[dict[str, str]], system_prompt: str = SYSTEM_PROMPT) -> list[Any]:
    result: list[Any] = [SystemMessage(content=system_prompt)]
    for message in messages:
        role = message.get("role")
        content = message.get("content") or ""
        if role == "system":
            result.append(SystemMessage(content=content))
        elif role == "assistant":
            result.append(AIMessage(content=content))
        else:
            result.append(HumanMessage(content=content))
    return result


def _merge_chunk(current: Any, chunk: Any) -> Any:
    return chunk if current is None else current + chunk


# ---------------------------------------------------------------- 主循环
async def stream_agent(
    messages: list[dict[str, str]],
    rag_context: str = "",
    max_tokens: int | None = None,
    allow_tools: bool = True,
) -> AsyncIterator[dict[str, Any]]:
    if not has_llm():
        async for event in stream_answer(messages, rag_context=rag_context):
            yield event
        return

    started = time.perf_counter()
    lc_messages = _to_lc_messages(
        _with_rag_context(messages, rag_context),
        SYSTEM_PROMPT if allow_tools else SYSTEM_PROMPT_PLAIN,
    )
    input_tokens = 0
    output_tokens = 0
    answer_chars = 0
    steps = 0
    finish_reason = None
    tool_calls = []

    for step in range(1, settings.agent_max_steps + 1):
        steps = step
        collector = MetricsCollector()
        finish_reason = None
        merged: Any = None
        model = build_model()
        if allow_tools:
            model = model.bind_tools(TOOLS)
        if max_tokens is not None:
            model = model.bind(max_tokens=max_tokens)
        async for chunk in model.astream(
            lc_messages, config={"callbacks": [collector]}
        ):
            collector.apply_usage(_chunk_usage(chunk))
            finish_reason = chunk.response_metadata.get('finish_reason') or finish_reason
            merged = _merge_chunk(merged, chunk)
            text = _chunk_text(chunk)
            if text:
                answer_chars += len(text)
                yield {"type": "text", "content": text}

        input_tokens += collector.input_tokens
        output_tokens += collector.output_tokens

        tool_calls = list(getattr(merged, "tool_calls", []) or []) if merged is not None else []
        if not tool_calls:
            break

        lc_messages.append(merged)
        for call in tool_calls:
            name = call.get("name") or ""
            args = call.get("args") or {}
            yield {"type": "tool_call", "name": name, "args": args}
            result = await _run_tool(name, args)
            lc_messages.append(
                ToolMessage(content=result, tool_call_id=call.get("id") or name)
            )
            yield {"type": "tool_result", "name": name, "preview": result[:300]}

    prompt_chars = sum(
        len(message.content) for message in lc_messages if isinstance(message.content, str)
    )
    input_tokens = input_tokens or max(1, prompt_chars // 4)
    output_tokens = output_tokens or max(1, answer_chars // 4)
    yield {
        "type": "metrics",
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "tokens": input_tokens + output_tokens,
        "timeCost": round(time.perf_counter() - started, 3),
        "steps": steps,
    }
    if max_tokens is not None and (tool_calls or finish_reason in {'length', 'content_filter'}):
        yield {'type': 'incomplete'}
