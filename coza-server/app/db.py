"""企业版 Agent 持久化层。

会话、消息、运行、工具调用全部落库，服务端是唯一事实源：
- 桌面端本地 JSON 只作为缓存，断线/换机后从服务端恢复；
- Agent 循环挂起时不保存生成器，只保存状态，重启后可按 run_id 续跑。

配置 DB_HOST/DB_USER 等环境变量连接 MySQL。
"""

import time
import uuid

from sqlalchemy import Float, Index, Integer, String, Text, UniqueConstraint, inspect, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from .config import settings

engine = create_async_engine(
    settings.database_dsn,
    pool_pre_ping=True,
    # SSE 请求期间连接会一直占用，池要留余量并定期回收，避免 MySQL 侧 wait_timeout 断连
    pool_size=10,
    max_overflow=20,
    pool_recycle=1800,
    pool_timeout=30,
    isolation_level="READ COMMITTED",
)
SessionLocal = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


def new_id() -> str:
    return uuid.uuid4().hex


def now() -> float:
    return time.time()


class Base(DeclarativeBase):
    pass


class AgentSession(Base):
    __tablename__ = "agent_sessions"
    __table_args__ = (Index("ix_agent_sessions_user_updated", "username", "updated_at"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    username: Mapped[str] = mapped_column(String(128))
    title: Mapped[str] = mapped_column(String(200), default="新会话")
    created_at: Mapped[float] = mapped_column(Float)
    updated_at: Mapped[float] = mapped_column(Float)


class AgentMessage(Base):
    """一条对话消息。payload 保存 LangChain 消息的完整 JSON，供恢复循环使用。"""

    __tablename__ = "agent_messages"
    __table_args__ = (
        UniqueConstraint("session_id", "seq", name="uq_agent_messages_seq"),
        UniqueConstraint(
            "session_id", "client_message_id", name="uq_agent_messages_client"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    # session_id 的查询由下面两个唯一索引的最左前缀覆盖，不再单独建单列索引
    session_id: Mapped[str] = mapped_column(String(64))
    seq: Mapped[int] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(String(16))  # human / ai / tool / system
    content: Mapped[str] = mapped_column(Text, default="")
    payload: Mapped[str] = mapped_column(Text, default="{}")
    # 客户端生成的提问 ID，用于重试/重复投递的幂等判断；助手消息为空
    client_message_id: Mapped[str | None] = mapped_column(String(64), default=None)
    created_at: Mapped[float] = mapped_column(Float)


class AgentRun(Base):
    __tablename__ = "agent_runs"
    __table_args__ = (
        Index("ix_agent_runs_session_status", "session_id", "status"),
        UniqueConstraint("session_id", "client_message_id", name="uq_agent_runs_client"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(64))
    # 客户端生成的请求键：同一条提问重发时命中即复用原运行，不再重复执行
    client_message_id: Mapped[str | None] = mapped_column(String(64), default=None)
    # 两阶段改造：执行运行指回它对应的方案运行
    parent_run_id: Mapped[str | None] = mapped_column(String(32), default=None)
    username: Mapped[str] = mapped_column(String(128), index=True)
    # running / awaiting_tool / completed / failed / cancelled
    status: Mapped[str] = mapped_column(String(24), default="running")
    step: Mapped[int] = mapped_column(Integer, default=0)
    max_steps: Mapped[int] = mapped_column(Integer, default=6)
    use_rag: Mapped[int] = mapped_column(Integer, default=1)
    memory: Mapped[str] = mapped_column(Text, default="")
    # plan：只读，产出改动方案；execute：用户确认后放开写工具
    mode: Mapped[str] = mapped_column(String(16), default="plan")
    error: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[float] = mapped_column(Float)
    updated_at: Mapped[float] = mapped_column(Float)


class AgentToolCall(Base):
    __tablename__ = "agent_tool_calls"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)  # 模型的 tool_call id
    run_id: Mapped[str] = mapped_column(String(32), index=True)
    session_id: Mapped[str] = mapped_column(String(64), index=True)
    name: Mapped[str] = mapped_column(String(128))
    args_json: Mapped[str] = mapped_column(Text, default="{}")
    source: Mapped[str] = mapped_column(String(16), default="client")  # server / client
    status: Mapped[str] = mapped_column(String(24), default="pending")  # pending/succeeded/failed
    # 敏感工具（读文件 / 执行命令）必须由用户在桌面端确认后才能执行
    requires_approval: Mapped[int] = mapped_column(Integer, default=0)
    # not_required / pending / approved / rejected
    approval: Mapped[str] = mapped_column(String(24), default="not_required")
    result: Mapped[str] = mapped_column(Text, default="")
    error: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[float] = mapped_column(Float)
    completed_at: Mapped[float] = mapped_column(Float, default=0)


class AgentRunEvent(Base):
    """后台 worker 推进运行时产生的事件流。

    事件落库后前端断线重进可以按 seq 游标重放，不必让循环依赖某条 HTTP 连接。
    """

    __tablename__ = "agent_run_events"
    __table_args__ = (UniqueConstraint("run_id", "seq", name="uq_agent_run_events_seq"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    run_id: Mapped[str] = mapped_column(String(32), index=True)
    seq: Mapped[int] = mapped_column(Integer)
    payload: Mapped[str] = mapped_column(Text, default="{}")
    created_at: Mapped[float] = mapped_column(Float)


def _migrate(sync_conn) -> None:
    """轻量迁移：兼容已存在的库（补列）。"""
    inspector = inspect(sync_conn)
    tables = set(inspector.get_table_names())
    if "agent_messages" in tables:
        columns = {column["name"] for column in inspector.get_columns("agent_messages")}
        if "client_message_id" not in columns:
            sync_conn.execute(
                text("ALTER TABLE agent_messages ADD COLUMN client_message_id VARCHAR(64)")
            )
    if "agent_runs" in tables:
        columns = {column["name"] for column in inspector.get_columns("agent_runs")}
        if "mode" not in columns:
            sync_conn.execute(
                text("ALTER TABLE agent_runs ADD COLUMN mode VARCHAR(16) NOT NULL DEFAULT 'plan'")
            )
        if "client_message_id" not in columns:
            sync_conn.execute(
                text("ALTER TABLE agent_runs ADD COLUMN client_message_id VARCHAR(64)")
            )
        if "parent_run_id" not in columns:
            sync_conn.execute(text("ALTER TABLE agent_runs ADD COLUMN parent_run_id VARCHAR(32)"))
        indexes = {index["name"] for index in inspector.get_indexes("agent_runs")}
        if "uq_agent_runs_client" not in indexes:
            sync_conn.execute(
                text(
                    "CREATE UNIQUE INDEX uq_agent_runs_client "
                    "ON agent_runs (session_id, client_message_id)"
                )
            )
    if "agent_tool_calls" in tables:
        columns = {column["name"] for column in inspector.get_columns("agent_tool_calls")}
        if "requires_approval" not in columns:
            sync_conn.execute(
                text(
                    "ALTER TABLE agent_tool_calls "
                    "ADD COLUMN requires_approval INT NOT NULL DEFAULT 0"
                )
            )
        if "approval" not in columns:
            sync_conn.execute(
                text(
                    "ALTER TABLE agent_tool_calls "
                    "ADD COLUMN approval VARCHAR(24) NOT NULL DEFAULT 'not_required'"
                )
            )


async def init_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        await conn.run_sync(_migrate)
