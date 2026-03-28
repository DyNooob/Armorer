import time

from armorer.core.memory_retrieval import promote_runtime_snapshot_facts, recall_relevant_memory
from armorer.core.memory_store import list_memory_records, upsert_memory_record
from armorer.core.memory_schema import DurableMemoryRecord, MemoryKind


def test_upsert_and_list_memory_records():
    record = DurableMemoryRecord(
        kind=MemoryKind.RUNTIME_FACT,
        subject="url:openclaw_dashboard",
        value={"url": "https://example.ts.net/native/openclaw/openclaw/"},
        source="test",
        verified=True,
        created_at=time.time(),
        expires_at=time.time() + 3600,
        scope="global",
        tags=["runtime_access", "openclaw"],
    )
    upsert_memory_record(record)
    records = list_memory_records()
    assert any(item.subject == "url:openclaw_dashboard" for item in records)


def test_recall_relevant_memory_filters_by_task_type_and_app():
    record = DurableMemoryRecord(
        kind=MemoryKind.RUNTIME_FACT,
        subject="url:openclaw_dashboard",
        value={"url": "https://example.ts.net/native/openclaw/openclaw/"},
        source="test",
        verified=True,
        created_at=time.time(),
        expires_at=time.time() + 3600,
        scope="global",
        tags=["runtime_access", "openclaw"],
    )
    upsert_memory_record(record)
    items = recall_relevant_memory(
        prompt="give me the openclaw dashboard url",
        installed_agents=[{"alias": "openclaw", "agent_id": "openclaw"}],
    )
    assert any(item["subject"] == "url:openclaw_dashboard" for item in items)


def test_promote_runtime_snapshot_facts_stores_urls():
    promote_runtime_snapshot_facts(
        snapshot={
            "urls": {
                "items": [
                    {
                        "label": "openclaw dashboard",
                        "url": "https://example.ts.net/native/openclaw/openclaw/#token=abc",
                        "access": "remote_tailscale",
                        "ready": True,
                        "note": "Ready",
                    }
                ]
            }
        },
        prompt="what is the openclaw dashboard url",
    )
    assert any(item.subject == "url:openclaw_dashboard" for item in list_memory_records())
