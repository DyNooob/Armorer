from armorer.runtime_capabilities import armorer_guard_available


def test_armorer_guard_is_built_in():
    assert armorer_guard_available() is True
