import json
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace


def test_collect_daily_report_stats_ignores_uninstalled_agent_history(tmp_path, monkeypatch):
    from armorer.core import daily_report
    from armorer.core import openclaw_setup

    history_dir = tmp_path / "conversation_history"
    history_dir.mkdir(parents=True)
    end_time = datetime(2026, 3, 29, 12, 0, 0)
    ts = end_time.timestamp() - 60

    (history_dir / "agent:openclaw.jsonl").write_text(
        json.dumps({"ts": ts, "role": "agent_runtime", "text": "healthy"}) + "\n"
    )
    (history_dir / "agent:old-agent.jsonl").write_text(
        json.dumps({"ts": ts, "role": "agent_runtime", "text": "stale"}) + "\n"
    )

    monkeypatch.setattr(
        openclaw_setup,
        "_list_apps_with_openclaw_fallback",
        lambda handler: [SimpleNamespace(name="openclaw")],
    )

    handler = SimpleNamespace(config_dir=tmp_path)
    _start, by_agent, snippets = daily_report._collect_daily_report_stats(
        handler, end_time=end_time, window_hours=24
    )

    assert set(by_agent) == {"openclaw"}
    assert by_agent["openclaw"]["events"] == 1
    assert snippets["openclaw"] == ["healthy"]

