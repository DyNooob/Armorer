from armorer.runtime_capabilities import armorer_guard_available


def test_armorer_guard_runtime_has_scanner_backend():
    assert armorer_guard_available() is True
