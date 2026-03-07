import json
from unittest.mock import patch

from armorer.core import ArmorerCoreHandler


@patch("armorer.core.BaseAgent")
@patch("armorer.core.AppRegistry")
def test_core_passes_install_prompt_to_agent(mock_registry_cls, mock_agent_cls, tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir()
    inbox = config_dir / "inbox"
    inbox.mkdir()
    outbox = config_dir / "outbox"
    outbox.mkdir()
    (config_dir / "status").mkdir()

    registry = mock_registry_cls.return_value
    registry.list_apps.return_value = []
    agent = mock_agent_cls.return_value
    agent.run.return_value = {
        "message": "Installing openclaw... Started in the background.",
        "ui_action": {
            "type": "track_job",
            "job_id": "job-123",
            "message": "Installing openclaw...",
        },
    }

    handler = ArmorerCoreHandler(config_dir)
    task_path = inbox / "task.json"
    task_path.write_text(json.dumps({"id": "task-1", "prompt": "install openclaw", "source": "cli"}))

    handler._process_inbox_task(str(task_path))

    _, kwargs = agent.run.call_args
    assert kwargs["user_input"] == [{"role": "user", "content": "install openclaw"}]
    result = json.loads((outbox / "task-1.json").read_text())
    payload = json.loads(result["response"])
    assert "background" in payload["message"].lower()
    assert payload["ui_action"]["type"] == "track_job"
    assert payload["ui_action"]["job_id"] == "job-123"
    init_kwargs = agent.init_agent.call_args.kwargs
    assert "`ui_action` is part of your final JSON response, not a tool." in init_kwargs["system_prompt"]
    assert "Never call tools named `track_job`, `job_response`" in init_kwargs["system_prompt"]


@patch("armorer.core.BaseAgent")
@patch("armorer.core.AppRegistry")
def test_core_persists_session_history_across_tasks(mock_registry_cls, mock_agent_cls, tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir()
    inbox = config_dir / "inbox"
    outbox = config_dir / "outbox"
    status = config_dir / "status"
    for path in (inbox, outbox, status):
        path.mkdir()

    registry = mock_registry_cls.return_value
    registry.list_apps.return_value = []

    run_inputs = []
    agent = mock_agent_cls.return_value

    def fake_run(*, user_input, status_file=None):
        run_inputs.append(user_input)
        return {"message": f"echo:{len(run_inputs)}"}

    agent.run.side_effect = fake_run

    handler = ArmorerCoreHandler(config_dir)
    session_id = "chat-123"

    task1 = inbox / "task1.json"
    task1.write_text(json.dumps({"id": "task-1", "session_id": session_id, "prompt": "hi", "source": "cli"}))
    handler._process_inbox_task(str(task1))

    task2 = inbox / "task2.json"
    task2.write_text(json.dumps({"id": "task-2", "session_id": session_id, "prompt": "what agents?", "source": "cli"}))
    handler._process_inbox_task(str(task2))

    assert run_inputs[0] == [{"role": "user", "content": "hi"}]
    assert run_inputs[1] == [
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "echo:1"},
        {"role": "user", "content": "what agents?"},
    ]

    session_file = config_dir / "sessions" / f"{session_id}.json"
    saved = json.loads(session_file.read_text())
    assert saved["messages"][-1] == {"role": "assistant", "content": "echo:2"}
