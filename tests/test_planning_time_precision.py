"""Preserve untouched timestamp precision through the actual planning dialogs."""
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("timezone", ["UTC", "Asia/Shanghai", "America/Los_Angeles"])
def test_planning_dialogs_preserve_untouched_timestamp_precision(timezone):
    with tempfile.TemporaryDirectory(prefix="qigate-planning-precision-") as name:
        workspace = Path(name)
        shutil.copytree(ROOT / "admin/js", workspace / "admin/js")
        (workspace / "package.json").write_text(json.dumps({"type": "module"}), encoding="utf-8")
        result = subprocess.run(
            ["node", str(ROOT / "tests/planning_time_precision.test.mjs"), str(workspace)],
            capture_output=True, text=True, encoding="utf-8", timeout=30,
            env=dict(os.environ, TZ=timezone),
        )
    assert result.returncode == 0, result.stdout + result.stderr
    assert f"PASS precision 24 scenarios in {timezone}" in result.stdout
