"""后台 worker：让 Agent 运行不依赖发起请求的那条 HTTP 连接。

原来的链路是「SSE 连接活着 → 循环推进」，客户端一断线运行就停在原地。
这里在应用进程内起一个轮询 worker：
- 原子抢占 agent_runs.status='queued' 的运行（UPDATE 行级更新当锁）；
- 消费 run_events，把每个事件写入 agent_run_events；
- 运行到 done / awaiting_tool / failed 自然结束，状态由运行时自己落库。

刻意不引入 Redis / Celery：单实例部署下 MySQL 的 status 抢占已经够用，
少一套中间件就少一份运维成本；将来要多实例时再把抢占换成队列即可。
"""

import asyncio
import contextlib
import logging

from . import agent_runtime as runtime

POLL_INTERVAL = 1.0
BATCH_SIZE = 4

logger = logging.getLogger(__name__)

# 正在推进的后台任务，进程退出时统一取消
_tasks: set[asyncio.Task] = set()


async def _drive(run_id: str) -> None:
    """消费一条运行的事件流并落库。"""
    seq = await runtime.next_event_seq(run_id)
    try:
        async for event in runtime.run_events(run_id):
            await runtime.append_run_event(run_id, seq, event)
            seq += 1
    except asyncio.CancelledError:
        raise
    except Exception as error:  # noqa: BLE001 - 单条运行失败不能拖垮 worker
        logger.exception("后台运行 %s 失败", run_id)
        await runtime._update_run(run_id, status="failed", error=type(error).__name__)


async def _loop() -> None:
    while True:
        try:
            for run_id in await runtime.claim_queued_runs(BATCH_SIZE):
                task = asyncio.create_task(_drive(run_id))
                _tasks.add(task)
                task.add_done_callback(_tasks.discard)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - 轮询本身出错也不能让循环退出
            logger.exception("Agent worker 轮询失败")
        await asyncio.sleep(POLL_INTERVAL)


async def start_worker() -> asyncio.Task:
    return asyncio.create_task(_loop(), name="agent-worker")


async def stop_worker(task: asyncio.Task) -> None:
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task
    for pending in list(_tasks):
        pending.cancel()
    for pending in list(_tasks):
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await pending
    _tasks.clear()
