from armorer.core.openclaw_setup import _looks_like_openclaw_setup_request


def test_openclaw_setup_intent_does_not_hijack_free_form_requests():
    assert not _looks_like_openclaw_setup_request("install openclaw and configure telegram")
    assert not _looks_like_openclaw_setup_request("set up my OpenClaw")
    assert not _looks_like_openclaw_setup_request("OpenClaw setup")


def test_openclaw_setup_intent_ignores_dependency_install_on_existing_runtime():
    assert not _looks_like_openclaw_setup_request(
        "can you install chromium on my openclaw. look at its conversation to understand what i want to do"
    )
    assert not _looks_like_openclaw_setup_request("install playwright inside OpenClaw")
    assert not _looks_like_openclaw_setup_request("add the browser skill to my openclaw")
