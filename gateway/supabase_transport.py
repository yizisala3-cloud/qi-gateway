"""PostgREST transport for the gateway's shared synchronous Supabase client."""

from httpx import Timeout
from postgrest import SyncPostgrestClient
from postgrest.utils import SyncClient
from supabase import Client
from supabase.lib.client_options import DEFAULT_POSTGREST_CLIENT_TIMEOUT
from .supabase_usage import ObservedSyncClient


class _PostgrestHTTP11Client(SyncPostgrestClient):
    def create_session(
        self,
        base_url: str,
        headers: dict[str, str],
        timeout: int | float | Timeout,
        verify: bool = True,
        proxy: str | None = None,
    ) -> SyncClient:
        # PostgREST 1.0.2 enables HTTP/2 by default. Its shared sync connection can
        # hit the header-encoding race in https://github.com/encode/httpx/issues/3566.
        return ObservedSyncClient(
            base_url=base_url,
            headers=headers,
            timeout=timeout,
            verify=verify,
            proxy=proxy,
            follow_redirects=True,
            http2=False,
        )

    def schema(self, schema: str) -> "_PostgrestHTTP11Client":
        # The SDK's schema() constructs a stock client, which would re-enable HTTP/2.
        return type(self)(
            base_url=self.base_url,
            schema=schema,
            headers=self.headers,
            timeout=self.timeout,
            verify=self.verify,
            proxy=self.proxy,
        )


class SupabaseHTTP11Client(Client):
    @staticmethod
    def _init_postgrest_client(
        rest_url: str,
        headers: dict[str, str],
        schema: str,
        timeout: int | float | Timeout = DEFAULT_POSTGREST_CLIENT_TIMEOUT,
        verify: bool = True,
        proxy: str | None = None,
    ) -> SyncPostgrestClient:
        return _PostgrestHTTP11Client(
            rest_url, headers=headers, schema=schema, timeout=timeout, verify=verify, proxy=proxy,
        )
