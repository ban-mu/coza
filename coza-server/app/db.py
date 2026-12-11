"""企业版 Agent 持久化层。

会话、消息、运行、工具调用全部落库，服务端是唯一事实源：
- 桌面端本地 JSON 只作为缓存，断线/换机后从服务端恢复；
- Agent 循环挂起时不保存生成器，只保存状态，重启后可按 run_id 续跑。

默认 SQLite（零依赖本地跑通），生产通过 DATABASE_URL 切 MySQL/PostgreSQL。
"""

import time
import uuid

from sqlalchemy import Float, Integer, String, Text, UniqueConstraint, inspect, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from .config import settings

engine = create_async_engine(settings.database_url, pool_pre_ping=True)
SessionLocal = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


def new_id() -> str:
    return uuid.uuid4().hex


def now() -> float:
    return time.time()


class Base(DeclarativeBase):
    pass


class AgentSession(Base):
    __tablename__ = "agent_sessions"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    username: Mapped[str] = mapped_column(String(128), index=True)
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
    session_id: Mapped[str] = mapped_column(String(64), index=True)
    seq: Mapped[int] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(String(16))  # human / ai / tool / system
    content: Mapped[str] = mapped_column(Text, default="")
    payload: Mapped[str] = mapped_column(Text, default="{}")
    # 客户端生成的提问 ID，用于重试/重复投递的幂等判断；助手消息为空
    client_message_id: Mapped[str | None] = mapped_column(String(64), index=True, default=None)
    created_at: Mapped[float] = mapped_column(Float)


class AgentRun(Base):
    __tablename__ = "agent_runs"

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(64), index=True)
    username: Mapped[str] = mapped_column(String(128), index=True)
    # running / awaiting_tool / completed / failed / cancelled
    status: Mapped[str] = mapped_column(String(24), default="running")
    step: Mapped[int] = mapped_column(Integer, default=0)
    max_steps: Mapped[int] = mapped_column(Integer, default=6)
    use_rag: Mapped[int] = mapped_column(Integer, default=1)
    memory: Mapped[str] = mapped_column(Text, default="")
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
    result: Mapped[str] = mapped_column(Text, default="")
    error: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[float] = mapped_column(Float)
    completed_at: Mapped[float] = mapped_column(Float, default=0)


def _migrate(sync_conn) -> None:
    """轻量迁移：兼容已存在的 SQLite/MySQL 库。"""
    inspector = inspect(sync_conn)
    if "agent_messages" not in set(inspector.get_table_names()):
        return
    columns = {column["name"] for column in inspector.get_columns("agent_messages")}
    if "client_message_id" not in columns:
        sync_conn.execute(
            text("ALTER TABLE agent_messages ADD COLUMN client_message_id VARCHAR(64)")
        )


async def init_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        await conn.run_sync(_migrate)
