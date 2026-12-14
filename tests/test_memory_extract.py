"""Shared memory helpers retained after the legacy executor retirement."""
import unittest
from unittest.mock import MagicMock, patch

from gateway.config import cfg
from gateway.memory_extract import (
    DigestPipelineError, _clean_message_content, _get_embedding_sync,
    _claim_slot, _update_heartbeat, resolve_assistant_id,
)

MODULE = "gateway.memory_extract"


def _http_client_returning(response):
    client = MagicMock()
    client.__enter__.return_value.post.return_value = response
    return client


class SharedMemoryHelpersTests(unittest.TestCase):
    def test_explicit_identity_does_not_require_database(self):
        with patch.object(cfg, "MEMORY_ASSISTANT_ID", " assistant-a "), patch(f"{MODULE}.get_client") as client:
            self.assertEqual(resolve_assistant_id(), "assistant-a")
        client.assert_not_called()

    def test_identity_discovery_skips_placeholder_and_blank_rows(self):
        client = MagicMock()
        client.table.return_value.select.return_value.order.return_value.limit.return_value.execute.return_value.data = [
            {"assistant_id": "test"}, {"assistant_id": " "}, {"assistant_id": " assistant-b "}]
        with patch.object(cfg, "MEMORY_ASSISTANT_ID", ""), patch(f"{MODULE}.get_client", return_value=client):
            self.assertEqual(resolve_assistant_id(), "assistant-b")
        client.table.assert_called_once_with("chat_messages")

    def test_identity_discovery_reports_missing_database(self):
        with patch.object(cfg, "MEMORY_ASSISTANT_ID", ""), patch(f"{MODULE}.get_client", return_value=None):
            with self.assertRaises(DigestPipelineError) as error:
                resolve_assistant_id()
        self.assertEqual(error.exception.code, "database_unavailable")

    def test_shared_content_cleaner_removes_hidden_markup_and_duplicate_time(self):
        text = "<think>hidden</think>\n26.11.06 12:30\n约好周末散步。<<delay:2>>"
        self.assertEqual(_clean_message_content("user", text), "约好周末散步。")
        self.assertEqual(_clean_message_content("assistant", "I cannot fulfill this request"), "")
        self.assertEqual(len(_clean_message_content("assistant", "a" * 900)), 400)

    def test_lock_and_heartbeat_keep_shared_rpc_protocol(self):
        client = MagicMock()
        client.rpc.return_value.execute.return_value.data = {"status": "claimed", "run_id": 12}
        with patch(f"{MODULE}.get_client", return_value=client):
            self.assertEqual(_claim_slot("a", "continuity_manual", "execute")["run_id"], 12)
            _update_heartbeat(12)
        self.assertEqual(client.rpc.call_args_list[0].args, ("claim_digest_slot", {
            "p_assistant_id": "a", "p_trigger": "continuity_manual", "p_mode": "execute"}))
        self.assertEqual(client.rpc.call_args_list[1].args, ("update_digest_heartbeat", {"p_run_id": 12}))

    def test_heartbeat_failure_remains_best_effort_and_is_logged(self):
        with patch(f"{MODULE}.get_client", side_effect=RuntimeError("synthetic failure")):
            with self.assertLogs(MODULE, level="WARNING") as logs:
                _update_heartbeat(12)
        self.assertIn("run_id=12", logs.output[0])

    def setUp(self):
        for name, value in {"ANALYSIS_BASE_URL": "https://embedding.invalid/v1",
                            "ANALYSIS_API_KEY": "synthetic-key", "ANALYSIS_MODEL": "compatibility-model"}.items():
            item = patch.object(cfg, name, value)
            item.start()
            self.addCleanup(item.stop)

    def test_embedding_http_error_is_not_silently_ignored(self):
        response = MagicMock(status_code=503, text="embedding unavailable")
        with (
            patch.object(cfg, "ANALYSIS_API_KEY", "configured"),
            patch(f"{MODULE}.httpx.Client", return_value=_http_client_returning(response)),
        ):
            with self.assertRaises(DigestPipelineError) as raised:
                _get_embedding_sync("durable memory")

        self.assertEqual(raised.exception.code, "embedding_http_error")
        self.assertEqual(raised.exception.model_output, "embedding unavailable")

    def test_embedding_request_uses_supported_model_and_database_dimension(self):
        response = MagicMock(status_code=200, text="provider response")
        response.json.return_value = {"data": [{"embedding": [0.1, 0.2]}]}
        client = _http_client_returning(response)
        with (
            patch.object(cfg, "ANALYSIS_API_KEY", "configured"),
            patch(f"{MODULE}.httpx.Client", return_value=client),
        ):
            self.assertEqual(_get_embedding_sync("durable memory"), [0.1, 0.2])

        request = client.__enter__.return_value.post.call_args.kwargs
        self.assertEqual(request["json"]["model"], "Qwen/Qwen3-Embedding-0.6B")
        self.assertEqual(request["json"]["dimensions"], 1024)
