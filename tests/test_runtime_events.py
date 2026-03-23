from pathlib import Path

from armorer import db as armorer_db


def test_runtime_events_are_stored_in_sqlite(tmp_path: Path):
    armorer_db.insert_runtime_event(
        tmp_path,
        {
            "ts": 1710000000.0,
            "agent_alias": "openclaw",
            "agent_id": "openclaw",
            "event_type": "ebpf",
            "subtype": "connect",
            "severity": "warn",
            "dst_host": "api.openai.com",
            "dst_port": 443,
            "verdict": "observed",
            "raw": {"proto": "tcp"},
        },
    )

    rows = armorer_db.list_runtime_events(tmp_path, limit=10)
    assert len(rows) == 1
    assert rows[0]["agent_alias"] == "openclaw"
    assert rows[0]["event_type"] == "ebpf"
    assert rows[0]["dst_host"] == "api.openai.com"
