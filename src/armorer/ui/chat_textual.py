import json
import time
import uuid
from pathlib import Path
from threading import Thread

from rich.markdown import Markdown
from textual.app import App, ComposeResult
from textual.containers import Horizontal, Vertical
from textual.widgets import Footer, Header, Input, RichLog, Static


class ArmorerChatApp(App):
    """Textual chat UI for Armorer Core."""

    TITLE = "Armorer Chat"
    SUB_TITLE = "Secure Agent Orchestrator"
    BINDINGS = [
        ("ctrl+l", "clear_chat", "Clear"),
        ("ctrl+r", "focus_input", "Input"),
        ("ctrl+c", "quit", "Quit"),
    ]

    CSS = """
    Screen {
        layout: vertical;
        background: #0b0f14;
        color: #d2dae3;
    }
    Header {
        background: #111923;
        color: #8fd3ff;
    }
    Footer {
        background: #111923;
        color: #7fb1d6;
    }
    #hero {
        padding: 1 2;
        margin: 0 1 1 1;
        background: #101720;
        color: #8fd3ff;
        border: round #1d3348;
    }
    #main {
        height: 1fr;
        margin: 0 1;
    }
    #chatlog {
        height: 1fr;
        min-width: 60;
        border: round #2c4f6d;
        padding: 1;
        background: #0e141c;
    }
    #sidebar {
        width: 34;
        min-width: 28;
        border: round #2a3d52;
        background: #0e141c;
        padding: 1;
        color: #9fb4c8;
    }
    #statusbar {
        margin: 1 1 0 1;
        padding: 0 1;
        background: #101720;
        border: round #2a3d52;
        color: #b8c7d6;
    }
    #input {
        margin: 1 1 1 1;
        border: round #2c4f6d;
        background: #0e141c;
        color: #e7f1fb;
    }
    #input:focus {
        border: round #59b8ff;
    }
    """

    def compose(self) -> ComposeResult:
        yield Header(show_clock=True, icon="🛡")
        with Vertical():
            yield Static(
                "[bold #8fd3ff]Armorer Core[/bold #8fd3ff]  "
                "[#7fb1d6]Secure interactive session[/#7fb1d6]\n"
                "[dim]Type requests naturally. Use 'yes'/'no' for approvals. Ctrl+L clears chat.[/dim]",
                id="hero",
            )
            with Horizontal(id="main"):
                yield RichLog(id="chatlog", wrap=True, highlight=True, markup=True)
                yield Static(
                    "[bold]Session Guide[/bold]\n\n"
                    "[#8fd3ff]•[/#8fd3ff] [bold]Onboard[/bold]: first-time account/channel setup\n"
                    "[#8fd3ff]•[/#8fd3ff] [bold]Configure[/bold]: provider/model/env setup\n"
                    "[#8fd3ff]•[/#8fd3ff] [bold]Doctor[/bold]: diagnostics and quick fixes\n\n"
                    "[bold]Commands[/bold]\n"
                    "[dim]exit[/dim]  quit chat\n"
                    "[dim]yes/no[/dim]  approval replies\n"
                    "[dim]Ctrl+R[/dim]  focus input\n"
                    "[dim]Ctrl+L[/dim]  clear log",
                    id="sidebar",
                )
            yield Static("Status: Ready", id="statusbar")
            yield Input(placeholder="Type a message (or 'exit')...", id="input")
        yield Footer()

    def on_mount(self) -> None:
        self.config_dir = Path.home() / ".armorer"
        self.inbox = self.config_dir / "inbox"
        self.outbox = self.config_dir / "outbox"
        self.status_dir = self.config_dir / "status"
        self.inbox.mkdir(exist_ok=True)
        self.outbox.mkdir(exist_ok=True)
        self.status_dir.mkdir(exist_ok=True)
        self.busy = False
        log = self.query_one("#chatlog", RichLog)
        log.write("[bold #8fd3ff]Welcome to Armorer Chat[/bold #8fd3ff]")
        log.write("[dim]Connected to Armorer Core. Ask for install, run, repair, or hardening tasks.[/dim]\n")
        self.query_one("#input", Input).focus()

    def _append(self, role: str, text: str) -> None:
        log = self.query_one("#chatlog", RichLog)
        role_style = {
            "user": "[black on #8fd3ff] YOU [/black on #8fd3ff]",
            "assistant": "[black on #7cf1c4] ARMORER [/black on #7cf1c4]",
            "system": "[black on #ffd580] SYSTEM [/black on #ffd580]",
        }.get(role, "[bold] INFO [/bold]")
        log.write(f"{role_style}:")
        if role == "assistant":
            log.write(Markdown(text))
        else:
            log.write(text)
        log.write("")
        log.scroll_end(animate=False)

    def _set_busy(self, busy: bool, placeholder: str = "") -> None:
        self.busy = busy
        inp = self.query_one("#input", Input)
        status = self.query_one("#statusbar", Static)
        inp.disabled = busy
        if placeholder:
            inp.placeholder = placeholder
            status.update(f"Status: {placeholder}")
        if not busy:
            inp.placeholder = "Type a message (or 'exit')..."
            status.update("Status: Ready")
            inp.focus()

    def action_clear_chat(self) -> None:
        self.query_one("#chatlog", RichLog).clear()
        self._append("system", "Chat log cleared.")

    def action_focus_input(self) -> None:
        self.query_one("#input", Input).focus()

    def on_input_submitted(self, event: Input.Submitted) -> None:
        if self.busy:
            return
        text = (event.value or "").strip()
        self.query_one("#input", Input).value = ""
        if not text:
            return
        if text.lower() in {"exit", "quit", "bye"}:
            self.exit()
            return
        self._append("user", text)
        self._set_busy(True, "Armorer is thinking...")
        Thread(target=self._process_prompt, args=(text,), daemon=True).start()

    def _process_prompt(self, prompt: str) -> None:
        task_id = str(uuid.uuid4())
        task = {"id": task_id, "prompt": prompt, "source": "cli", "timestamp": time.time()}
        (self.inbox / f"{task_id}.json").write_text(json.dumps(task))

        result_path = self.outbox / f"{task_id}.json"
        status_path = self.status_dir / f"{task_id}.json"
        last_status = ""

        waited = 0.0
        max_wait = 300.0
        while waited < max_wait and not result_path.exists():
            if status_path.exists():
                try:
                    msg = json.loads(status_path.read_text()).get("message", "")
                    if msg and msg != last_status:
                        last_status = msg
                        self.call_from_thread(self._set_busy, True, f"{msg[:120]}")
                except Exception:
                    pass
            time.sleep(0.5)
            waited += 0.5

        if not result_path.exists():
            self.call_from_thread(self._append, "system", "Core timed out. Check `armorer core logs`.")
            self.call_from_thread(self._set_busy, False)
            return

        try:
            result = json.loads(result_path.read_text())
            raw = result.get("response", "{}")
            try:
                parsed = json.loads(raw)
                message = parsed.get("message", raw)
                requires_confirmation = bool(parsed.get("requires_confirmation"))
            except Exception:
                message = str(raw)
                requires_confirmation = False
            self.call_from_thread(self._append, "assistant", message)
            if requires_confirmation:
                self.call_from_thread(
                    self._append,
                    "system",
                    "This action requires confirmation. Reply with 'yes' to proceed or 'no' to cancel.",
                )
        except Exception as e:
            self.call_from_thread(self._append, "system", f"Failed to read Core response: {e}")
        finally:
            try:
                result_path.unlink(missing_ok=True)
            except Exception:
                pass
            self.call_from_thread(self._set_busy, False)
