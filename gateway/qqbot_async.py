"""Tracked SQLite work: cancellation never closes a ledger under a worker."""
import asyncio
import logging
from functools import wraps

log = logging.getLogger('gateway.qqbot.storage')


def runtime_operation(function):
    @wraps(function)
    async def run(runtime, *args, **kwargs):
        if runtime.stopped or runtime.closed:
            return
        task = asyncio.current_task()
        runtime.operation_jobs.add(task)
        try:
            return await function(runtime,*args,**kwargs)
        finally:
            runtime.operation_jobs.discard(task)
    return run


async def database_call(runtime, function, *args, **kwargs):
    if runtime.closed:
        raise ValueError('QQ运行时已关闭')
    job = asyncio.create_task(asyncio.to_thread(function, *args, **kwargs))
    runtime.database_jobs.add(job)

    def finished(task):
        runtime.database_jobs.discard(task)
        if not task.cancelled() and (error := task.exception()) is not None:
            log.error('QQ账本操作失败 function=%s', getattr(function, '__name__', 'callback'),
                      exc_info=(type(error), error, error.__traceback__))

    job.add_done_callback(finished)
    try:
        return await asyncio.shield(job)
    except asyncio.CancelledError:
        # Transactions must finish before their caller can release a batch or
        # settle a send. Other event-loop tasks continue while SQLite waits.
        await asyncio.shield(job)
        raise
