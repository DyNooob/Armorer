import json
import shlex
import subprocess
import time
import uuid
from collections import deque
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
    _SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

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

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.config_dir = Path.home() / ".armorer"
        self.inbox = self.config_dir / "inbox"
        self.outbox = self.config_dir / "outbox"
        self.status_dir = self.config_dir / "status"
        self.busy = False
        self._busy_started_at = 0.0
        self._busy_message = ""
        self._spinner_idx = 0
        self._activity_lines: deque[str] = deque(maxlen=8)
        self.pending_ui_action: dict | None = None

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
                yield Static(self._render_sidebar(), id="sidebar")
            yield Static("Status: Ready", id="statusbar")
            yield Input(placeholder="Type a message (or 'exit')...", id="input")
        yield Footer()

    def on_mount(self) -> None:
        self.inbox.mkdir(exist_ok=True)
        self.outbox.mkdir(exist_ok=True)
        self.status_dir.mkdir(exist_ok=True)
        log = self.query_one("#chatlog", RichLog)
        log.write("[bold #8fd3ff]Welcome to Armorer Chat[/bold #8fd3ff]")
        log.write("[dim]Connected to Armorer Core. Ask for install, run, repair, or hardening tasks.[/dim]\n")
        self.query_one("#input", Input).focus()
        self.set_interval(0.15, self._tick_busy_status)

    def _render_sidebar(self) -> str:
        activity = "\n".join(f"[dim]• {line}[/dim]" for line in self._activity_lines) or "[dim]No activity yet[/dim]"
        return (
            "[bold]Session Guide[/bold]\n\n"
            "[#8fd3ff]•[/#8fd3ff] [bold]Onboard[/bold]: first-time account/channel setup\n"
            "[#8fd3ff]•[/#8fd3ff] [bold]Configure[/bold]: provider/model/env setup\n"
            "[#8fd3ff]•[/#8fd3ff] [bold]Doctor[/bold]: diagnostics and quick fixes\n\n"
            "[bold]Commands[/bold]\n"
            "[dim]exit[/dim]  quit chat\n"
            "[dim]yes/no[/dim]  approval replies\n"
            "[dim]Ctrl+R[/dim]  focus input\n"
            "[dim]Ctrl+L[/dim]  clear log\n\n"
            "[bold]Live Activity[/bold]\n"
            f"{activity}"
        )

    def _record_activity(self, text: str) -> None:
        line = " ".join(str(text or "").split())
        if not line:
            return
        if not self._activity_lines or self._activity_lines[-1] != line:
            self._activity_lines.append(line[:120])
            self.query_one("#sidebar", Static).update(self._render_sidebar())

    def _tick_busy_status(self) -> None:
        if not self.busy:
            return
        self._spinner_idx = (self._spinner_idx + 1) % len(self._SPINNER_FRAMES)
        elapsed = int(max(0, time.time() - self._busy_started_at))
        frame = self._SPINNER_FRAMES[self._spinner_idx]
        detail = self._busy_message or "Armorer is thinking..."
        self.query_one("#statusbar", Static).update(
            f"Status: {frame} {detail}  [dim]({elapsed}s)[/dim]"
        )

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
            self._busy_message = placeholder
            self._record_activity(placeholder)
        if busy and self._busy_started_at == 0.0:
            self._busy_started_at = time.time()
            self._spinner_idx = 0
        if not busy:
            inp.placeholder = "Type a message (or 'exit')..."
            status.update("Status: Ready")
            self._busy_started_at = 0.0
            self._busy_message = ""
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
        if self.pending_ui_action and self._looks_like_question(text):
            self._append("user", text)
            pending_summary = json.dumps(self.pending_ui_action)
            self._set_busy(True, "Armorer is thinking...")
            Thread(
                target=self._process_prompt,
                args=(f"The user asked a question while this ui_action is pending: {pending_summary}\nQuestion: {text}",),
                daemon=True,
            ).start()
            return
        if self.pending_ui_action:
            self._handle_ui_action_input(text)
            return
        self._append("user", text)
        self._set_busy(True, "Armorer is thinking...")
        Thread(target=self._process_prompt, args=(text,), daemon=True).start()

    def _submit_followup(self, prompt: str) -> None:
        self._append("user", prompt)
        self._set_busy(True, "Armorer is thinking...")
        Thread(target=self._process_prompt, args=(prompt,), daemon=True).start()

    def _looks_like_question(self, text: str) -> bool:
        lowered = text.strip().lower()
        if not lowered:
            return False
        if lowered.endswith("?"):
            return True
        question_starters = (
            "what ",
            "why ",
            "how ",
            "can ",
            "could ",
            "should ",
            "is ",
            "are ",
            "do ",
            "does ",
            "where ",
            "when ",
            "help ",
            "explain ",
        )
        return lowered.startswith(question_starters)

    def _set_pending_action(self, action: dict) -> None:
        self.pending_ui_action = action
        atype = str(action.get("type", "")).strip().lower()
        msg = str(action.get("message", "Input required")).strip()

        if atype == "select":
            opts = action.get("options", [])
            if isinstance(opts, list) and opts:
                lines = [f"{i+1}. {str(opt)}" for i, opt in enumerate(opts)]
                self._append("system", f"{msg}\n\n" + "\n".join(lines) + "\n\nType option number or exact value.")
                self._set_busy(False, "Select an option")
                return
        if atype == "confirm":
            self._append("system", f"{msg}\n\nType `yes` or `no`.")
            self._set_busy(False, "Confirmation required")
            return
        if atype == "text":
            default = action.get("default")
            if default:
                self._append("system", f"{msg}\n[dim]Default: {default}[/dim]")
            else:
                self._append("system", msg)
            self._set_busy(False, "Input required")
            return
        if atype == "interactive_command":
            cmd = str(action.get("command", "")).strip()
            reason = str(action.get("reason", "")).strip()
            hint = f"\n[dim]{reason}[/dim]" if reason else ""
            self._append(
                "system",
                f"This step requires a real terminal session.{hint}\n\nRun now?\nType `yes` to run:\n[bold]{cmd}[/bold]\nType `no` to cancel.",
            )
            self._set_busy(False, "Interactive command pending")
            return

        # Unknown action: clear and continue safely.
        self.pending_ui_action = None
        self._append("system", f"Unsupported ui_action: {atype}. Please continue with plain text input.")
        self._set_busy(False)

    def _handle_ui_action_input(self, text: str) -> None:
        action = self.pending_ui_action or {}
        self.pending_ui_action = None
        atype = str(action.get("type", "")).strip().lower()
        value = text.strip()

        if atype == "select":
            opts = action.get("options", [])
            selected = value
            if isinstance(opts, list):
                if value.isdigit():
                    idx = int(value) - 1
                    if 0 <= idx < len(opts):
                        selected = str(opts[idx])
                elif value in [str(o) for o in opts]:
                    selected = value
            self._submit_followup(f"UI selection: {selected}")
            return

        if atype == "confirm":
            yes = value.lower() in {"y", "yes", "true", "1", "ok", "confirm"}
            self._submit_followup("UI confirmation: yes" if yes else "UI confirmation: no")
            return

        if atype == "text":
            if not value:
                default = str(action.get("default", "") or "").strip()
                value = default or value
            self._submit_followup(f"UI input: {value}")
            return

        if atype == "interactive_command":
            if value.lower() not in {"y", "yes", "run", "ok"}:
                self._submit_followup("User canceled interactive command.")
                return
            cmd = str(action.get("command", "")).strip()
            if not cmd:
                self._submit_followup("Interactive command was empty and could not be run.")
                return
            self._run_interactive_command_and_resume(cmd)
            return

        self._submit_followup(value)

    def _run_interactive_command_and_resume(self, command: str) -> None:
        self._append("system", f"Launching interactive command in terminal: {command}")
        self._set_busy(True, "Running interactive command...")

        def worker():
            rc = 1
            summary = ""
            try:
                args = shlex.split(command)
                # Temporarily suspend Textual UI and hand over terminal control.
                with self.suspend():
                    rc = subprocess.run(args).returncode
                summary = f"Interactive command finished with exit code {rc}."
            except Exception as e:
                summary = f"Interactive command failed: {e}"

            self.call_from_thread(self._set_busy, False)
            self.call_from_thread(self._submit_followup, summary)

        Thread(target=worker, daemon=True).start()

    def _process_prompt(self, prompt: str) -> None:
        task_id = str(uuid.uuid4())
        task = {"id": task_id, "prompt": prompt, "source": "cli", "timestamp": time.time()}
        (self.inbox / f"{task_id}.json").write_text(json.dumps(task))

        result_path = self.outbox / f"{task_id}.json"
        status_path = self.status_dir / f"{task_id}.json"
        last_status = ""

        while not result_path.exists():
            if status_path.exists():
                try:
                    msg = json.loads(status_path.read_text()).get("message", "")
                    if msg and msg != last_status:
                        last_status = msg
                        self.call_from_thread(self._set_busy, True, f"{msg[:120]}")
                except Exception:
                    pass
            time.sleep(0.5)

        try:
            result = json.loads(result_path.read_text())
            raw = result.get("response", "{}")
            try:
                parsed = json.loads(raw)
                message = parsed.get("message", raw)
                requires_confirmation = bool(parsed.get("requires_confirmation"))
                ui_action = parsed.get("ui_action") if isinstance(parsed.get("ui_action"), dict) else None
            except Exception:
                message = str(raw)
                requires_confirmation = False
                ui_action = None
            self.call_from_thread(self._append, "assistant", message)
            if ui_action:
                self.call_from_thread(self._set_pending_action, ui_action)
                return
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
