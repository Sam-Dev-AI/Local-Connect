import base64
import importlib.util
import sys
from pathlib import Path
from uuid import uuid4

import pytest


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration")
def test_explorer_batch_and_webview_chunk_spool(tmp_path):
    path = Path(__file__).resolve().parents[2] / "apps/windows-host/integration.py"
    spec = importlib.util.spec_from_file_location("desktop_integration", path)
    integration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(integration)
    bridge = integration.DesktopIntegration(tmp_path, packaged=False)

    class Window:
        def get_current_url(self):
            return "https://127.0.0.1:8443/#owner"

    bridge.window = Window()
    bridge.origin = "https://127.0.0.1:8443"
    first = tmp_path / "Test file one.txt"
    second = tmp_path / "Test file two.txt"
    first.write_bytes(b"alpha")
    second.write_bytes(b"beta")
    assert bridge._stage([str(first), str(second)]) == []
    jobs = bridge.queued_files()
    assert {job["name"] for job in jobs} == {first.name, second.name}
    assert len({job["batch"] for job in jobs}) == 1
    staged = next(job for job in jobs if job["name"] == first.name)
    assert base64.b64decode(bridge.read_chunk(staged["id"], 1, 3)) == b"lph"

    upload = str(uuid4())
    encoded = base64.b64encode(b"chunk").decode()
    assert not bridge.stage_browser_chunk(upload, 3, 5, encoded)
    assert bridge.stage_browser_chunk(upload, 0, 5, encoded)
    assert bridge.stage_browser_file({"id": upload, "size": 5, "name": "from web view"})
    assert base64.b64decode(bridge.read_chunk(upload, 0, 5)) == b"chunk"
    bridge.remove_queued_file(upload)
    assert bridge.read_chunk(upload, 0, 5) == ""

    bridge.origin = "https://different.example"
    with pytest.raises(PermissionError):
        bridge.queued_files()

