import json
import pytest

textual = pytest.importorskip("textual")

from armorer.ui.chat_textual import ArmorerChatApp


def test_chat_sidebar_can_render_before_mount():
    app = ArmorerChatApp()

    rendered = app._render_sidebar()

    assert "Session Guide" in rendered
    assert "No activity yet" in rendered


def test_chat_app_has_stable_session_id():
    app = ArmorerChatApp()

    assert app.chat_session_id.startswith("chat-")


def test_chat_sidebar_renders_tracked_jobs():
    app = ArmorerChatApp()
    app._set_job_state("job-12345678", "running: Installing openclaw")

    rendered = app._render_sidebar()

    assert "Jobs" in rendered
    assert "job-1234" in rendered
    assert "Installing openclaw" in rendered


def test_chat_writes_session_id_into_task(tmp_path):
    app = ArmorerChatApp()
    app.config_dir = tmp_path / ".armorer"
    app.inbox = app.config_dir / "inbox"
    app.outbox = app.config_dir / "outbox"
    app.status_dir = app.config_dir / "status"
    app.jobs_dir = app.config_dir / "jobs"
    for path in (app.inbox, app.outbox, app.status_dir, app.jobs_dir):
        path.mkdir(parents=True, exist_ok=True)

    app._append = lambda *args, **kwargs: None
    app._set_busy = lambda *args, **kwargs: None
    app.call_from_thread = lambda fn, *args, **kwargs: fn(*args, **kwargs)

    task_path = app.inbox / "stub.json"
    outbox_path = app.outbox / "stub.json"

    import uuid
    original_uuid4 = uuid.uuid4
    uuid.uuid4 = lambda: "stub"
    try:
        outbox_path.write_text(json.dumps({"id": "stub", "response": "{\"message\":\"ok\"}", "timestamp": 0}))
        app._process_prompt("hi")
    finally:
        uuid.uuid4 = original_uuid4

    task = json.loads(task_path.read_text())
    assert task["session_id"] == app.chat_session_id
