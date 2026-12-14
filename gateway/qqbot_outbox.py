"""Keep a generated QQ payload while its local outbox write is retried."""
from dataclasses import dataclass
import logging


log = logging.getLogger('gateway.qqbot.outbox')
RETRY_DELAYS = (1, 2, 4, 8, 60)


@dataclass
class PreparedDelivery:
    key: str
    kind: str
    segments: list
    summary: str
    expires: float | None = None
    batch: tuple = ()
    planning_context: dict | None = None
    media_descriptions: dict | None = None
    input_revision: float | None = None
    failures: int = 0
    retry_at: float = 0

    def ready(self, now):
        return now >= self.retry_at and (self.expires is None or now < self.expires)

    async def persist(self, runtime, *, propagate_error=True):
        now = runtime.now()
        if not self.ready(now):
            return False
        attempt = None
        try:
            if self.kind in {'planning','reminder'}:
                attempt = await runtime.db_call(runtime.store.begin_reminder_enqueue,
                                                self.key,runtime.owner,now,self.expires)
                now = runtime.now()
                if attempt is None or now >= self.expires:
                    return False
            return await runtime.db_call(runtime.store.queue,self.key,self.kind,self.segments,
                self.summary,now,self.expires if self.expires is not None else now+86400,
                self.batch,owner=runtime.owner,planning_context=self.planning_context,
                media_descriptions=self.media_descriptions)
        except Exception as exc:
            self.failures = min(self.failures+1,len(RETRY_DELAYS))
            delay = RETRY_DELAYS[max(self.failures,attempt or 0)-1]
            self.retry_at = runtime.now()+delay
            # Reminders stop after five failed writes; private replies retain the
            # original payload and probe recovery at most once a minute.
            log.warning('QQ回复入队失败 key=%s kind=%s failures=%s attempt=%s retry_seconds=%s type=%s',
                self.key,self.kind,self.failures,attempt,
                None if attempt == len(RETRY_DELAYS) else delay,
                type(exc).__name__,exc_info=exc)
            if propagate_error:
                raise
            return False
