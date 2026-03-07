import pytest

textual = pytest.importorskip("textual")

from armorer.ui.chat_textual import ArmorerChatApp


def test_chat_sidebar_can_render_before_mount():
    app = ArmorerChatApp()

    rendered = app._render_sidebar()

    assert "Session Guide" in rendered
    assert "No activity yet" in rendered
