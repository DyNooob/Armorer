import json
import shlex
import subprocess
import time
import uuid
import traceback
from collections import deque
from pathlib import Path
from threading import Thread
import os

from rich.markdown import Markdown
from textual.app import App, ComposeResult
from textual.containers import Horizontal, Vertical
from textual.widgets import Footer, Header, Input, RichLog, Static


def _unwrap_message_text(message: object) -> str:
    text = str(message or "").strip()
    if not text:
        return ""
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            nested = parsed.get("message")
            if nested is not None:
                return _unwrap_message_text(nested)
        if isinstance(parsed, str):
            return _unwrap_message_text(parsed)
    except Exception:
        pass
    return text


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
        self.jobs_dir = self.config_dir / "jobs"
        self.chat_session_id = f"chat-{uuid.uuid4()}"
        self.debug_log = self.config_dir / "chat_tui.log"
        self.busy = False
        self._busy_started_at = 0.0
        self._busy_message = ""
        self._spinner_idx = 0
        self._activity_lines: deque[str] = deque(maxlen=8)
        self._job_lines: dict[str, str] = {}
        self.pending_ui_action: dict | None = None
        self._last_reply_at: float | None = None
        self._focus_label: str | None = None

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
        self.jobs_dir.mkdir(exist_ok=True)
        log = self.query_one("#chatlog", RichLog)
        log.write("[bold #8fd3ff]Welcome to Armorer Chat[/bold #8fd3ff]")
        log.write("[dim]Connected to Armorer Core. Ask for install, run, repair, or hardening tasks.[/dim]\n")
        self.query_one("#input", Input).focus()
        self.set_interval(0.15, self._tick_busy_status)

    def _render_sidebar(self) -> str:
        activity = "\n".join(f"[dim]• {line}[/dim]" for line in self._activity_lines) or "[dim]No activity yet[/dim]"
        runtime = self._render_runtime_summary()
        return (
            "[bold]Session Guide[/bold]\n\n"
            "[#8fd3ff]•[/#8fd3ff] [bold]Onboard[/bold]: first-time account/channel setup\n"
            "[#8fd3ff]•[/#8fd3ff] [bold]Configure[/bold]: provider/model/env setup\n"
            "[#8fd3ff]•[/#8fd3ff] [bold]Doctor[/bold]: diagnostics and quick fixes\n\n"
            "[bold]Runtime[/bold]\n"
            f"{runtime}\n\n"
            "[bold]Commands[/bold]\n"
            "[dim]exit[/dim]  quit chat\n"
            "[dim]yes/no[/dim]  approval replies\n"
            "[dim]Ctrl+R[/dim]  focus input\n"
            "[dim]Ctrl+L[/dim]  clear log\n\n"
            "[bold]Jobs[/bold]\n"
            f"{self._render_jobs_summary()}\n\n"
            "[bold]Live Activity[/bold]\n"
            f"{activity}"
        )

    def _render_runtime_summary(self) -> str:
        provider = os.getenv("MODEL_PROVIDER") or "unknown"
        model = os.getenv("Armorer_MODEL") or "unknown"
        busy_label = "busy" if self.busy else "idle"
        pending_type = str((self.pending_ui_action or {}).get("type", "")).strip() or "none"
        lines = [
            f"[#8fd3ff]•[/#8fd3ff] Provider: [bold]{provider}[/bold]",
            f"[#8fd3ff]•[/#8fd3ff] Model: [bold]{model}[/bold]",
            f"[#8fd3ff]•[/#8fd3ff] State: [bold]{busy_label}[/bold]",
            f"[#8fd3ff]•[/#8fd3ff] Pending: [dim]{pending_type}[/dim]",
        ]
        if provider == "ollama":
            ollama_url = os.getenv("OLLAMA_BASE_URL") or "http://localhost:11434/v1/"
            lines.append(f"[#8fd3ff]•[/#8fd3ff] Ollama: [dim]{ollama_url}[/dim]")
        if self._focus_label:
            lines.append(f"[#8fd3ff]•[/#8fd3ff] Focus: [bold]{self._focus_label}[/bold]")
        return "\n".join(lines)

    def _refresh_sidebar(self) -> None:
        try:
            self.query_one("#sidebar", Static).update(self._render_sidebar())
        except Exception:
            pass

    def _render_jobs_summary(self) -> str:
        if not self._job_lines:
            return "[dim]No tracked jobs[/dim]"
        rows = []
        for job_id, line in list(self._job_lines.items())[-4:]:
            rows.append(f"[#8fd3ff]•[/#8fd3ff] [bold]{job_id[:8]}[/bold] [dim]{line}[/dim]")
        return "\n".join(rows)

    def _update_focus_from_text(self, text: str) -> None:
        lowered = str(text or "").lower()
        if "openclaw" in lowered:
            self._focus_label = "openclaw"
        elif any(token in lowered for token in ("install", "setup", "configure", "model", "provider", "ollama")):
            self._focus_label = "setup"

    def _record_activity(self, text: str) -> None:
        line = " ".join(str(text or "").split())
        if not line:
            return
        if not self._activity_lines or self._activity_lines[-1] != line:
            self._activity_lines.append(line[:120])
            self._refresh_sidebar()

    def _set_job_state(self, job_id: str, text: str | None) -> None:
        key = str(job_id).strip()
        if not key:
            return
        if text:
            self._job_lines[key] = " ".join(str(text).split())[:120]
        else:
            self._job_lines.pop(key, None)
        self._refresh_sidebar()

    def _tick_busy_status(self) -> None:
        if not self.busy:
            self._refresh_sidebar()
            return
        self._spinner_idx = (self._spinner_idx + 1) % len(self._SPINNER_FRAMES)
        elapsed = int(max(0, time.time() - self._busy_started_at))
        frame = self._SPINNER_FRAMES[self._spinner_idx]
        detail = self._busy_message or "Armorer is thinking..."
        self.query_one("#statusbar", Static).update(
            f"Status: {frame} {detail}  [dim]({elapsed}s)[/dim]"
        )
        self._refresh_sidebar()

    def _append(self, role: str, text: str) -> None:
        self._debug(f"append role={role} text={str(text)[:200]!r}")
        log = self.query_one("#chatlog", RichLog)
        role_style = {
            "user": "[black on #8fd3ff] YOU [/black on #8fd3ff]",
            "assistant": "[black on #7cf1c4] ARMORER [/black on #7cf1c4]",
            "system": "[black on #ffd580] SYSTEM [/black on #ffd580]",
        }.get(role, "[bold] INFO [/bold]")
        log.write(f"{role_style}:")
        try:
            if role == "assistant":
                log.write(Markdown(text))
            else:
                log.write(text)
        except Exception as e:
            self._debug(f"render failure role={role} err={e!r}\n{traceback.format_exc()}")
            log.write(str(text))
        log.write("")
        log.scroll_end(animate=False)
        self._update_focus_from_text(text)
        if role == "assistant":
            self._last_reply_at = time.time()
        self._refresh_sidebar()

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
        self._refresh_sidebar()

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
        self._update_focus_from_text(msg)
        self._refresh_sidebar()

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
        if atype == "track_job":
            job_id = str(action.get("job_id", "")).strip()
            msg = str(action.get("message", "Background job started.")).strip()
            if job_id:
                self._append("system", f"{msg}\n\n[dim]Tracking job {job_id}...[/dim]")
                self._set_job_state(job_id, msg or "starting")
                self._set_busy(True, msg)
                self._track_job(job_id)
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

    def _track_job(self, job_id: str) -> None:
        def worker() -> None:
            job_path = self.jobs_dir / f"{job_id}.json"
            last_message = ""
            started_at = time.time()
            timeout_s = 1800
            while time.time() - started_at < timeout_s:
                if job_path.exists():
                    try:
                        data = json.loads(job_path.read_text())
                        try:
                            from armorer.tools.orchestrator import reconcile_job_state
                            data = reconcile_job_state(job_id, data=data, persist=True)
                        except Exception:
                            pass
                        status = str(data.get("status", "")).strip()
                        phase = str(data.get("phase", "")).strip()
                        message = str(data.get("message", "")).strip()
                        recent = list(data.get("recent_output") or [])
                        display = f"{phase}: {message}" if phase and message else (message or phase or "Working...")
                        if display and display != last_message:
                            last_message = display
                            self.call_from_thread(self._set_job_state, job_id, display)
                            self.call_from_thread(self._record_activity, f"Job {job_id[:8]} {display}")
                            self.call_from_thread(self._set_busy, True, display[:120])
                        if status in {"completed", "failed"}:
                            summary = message or ("Job completed." if status == "completed" else "Job failed.")
                            if recent:
                                tail = "\n".join(str(line) for line in recent[-8:])
                                summary = f"{summary}\n\n```text\n{tail}\n```"
                            self.call_from_thread(self._set_job_state, job_id, f"{status}: {message or phase or 'done'}")
                            self.call_from_thread(self._append, "assistant" if status == "completed" else "system", summary)
                            self.call_from_thread(self._set_busy, False)
                            return
                    except Exception as e:
                        self.call_from_thread(self._set_job_state, job_id, "failed to read status")
                        self.call_from_thread(self._append, "system", f"Failed to read job status for `{job_id}`: {e}")
                        self.call_from_thread(self._set_busy, False)
                        return
                time.sleep(1.0)
            self.call_from_thread(self._set_job_state, job_id, "tracking timeout")
            self.call_from_thread(self._append, "system", f"Stopped tracking job `{job_id}` after timeout.")
            self.call_from_thread(self._set_busy, False)

        Thread(target=worker, daemon=True).start()

    def _process_prompt(self, prompt: str) -> None:
        task_id = str(uuid.uuid4())
        self._debug(f"task start id={task_id} prompt={prompt!r}")
        task = {
            "id": task_id,
            "session_id": self.chat_session_id,
            "prompt": prompt,
            "source": "cli",
            "timestamp": time.time(),
        }
        (self.inbox / f"{task_id}.json").write_text(json.dumps(task))

        result_path = self.outbox / f"{task_id}.json"
        status_path = self.status_dir / f"{task_id}.json"
        inbox_path = self.inbox / f"{task_id}.json"
        last_status = ""
        last_phase = ""
        started_at = time.time()
        timeout_s = 180
        warned_slow = False

        while not result_path.exists():
            if status_path.exists():
                try:
                    status_data = json.loads(status_path.read_text())
                    msg = str(status_data.get("message", "") or "").strip()
                    phase = str(status_data.get("phase", "") or "").strip()
                    phase_label = phase.replace("_", " ").strip()
                    if phase_label:
                        phase_label = phase_label.capitalize()
                    display = f"{phase_label}: {msg}" if phase_label and msg else (msg or phase_label)
                    if display and (display != last_status or phase != last_phase):
                        last_status = display
                        last_phase = phase
                        self.call_from_thread(self._set_busy, True, f"{display[:120]}")
                except Exception:
                    pass
            elapsed = time.time() - started_at
            if elapsed > 90 and not warned_slow:
                warned_slow = True
                extra = f" Current phase: {last_status}" if last_status else ""
                self.call_from_thread(
                    self._append,
                    "system",
                    f"Still waiting for Armorer Core on task `{task_id}`. The request is still active.{extra}",
                )
            if elapsed > timeout_s and inbox_path.exists():
                time.sleep(0.5)
                continue
            if elapsed > timeout_s:
                self.call_from_thread(
                    self._append,
                    "system",
                    f"Timed out waiting for Armorer Core response for task `{task_id}`.",
                )
                self._debug(f"task timeout id={task_id}")
                self.call_from_thread(self._set_busy, False)
                return
            time.sleep(0.5)

        try:
            result = json.loads(result_path.read_text())
            self._debug(f"task result id={task_id} raw={str(result)[:500]!r}")
            raw = result.get("response", "{}")
            try:
                parsed = json.loads(raw)
                message = _unwrap_message_text(parsed.get("message", raw))
                requires_confirmation = bool(parsed.get("requires_confirmation"))
                ui_action = parsed.get("ui_action") if isinstance(parsed.get("ui_action"), dict) else None
            except Exception:
                message = _unwrap_message_text(raw)
                requires_confirmation = False
                ui_action = None
            self._debug(
                f"task parsed id={task_id} message={message[:300]!r} "
                f"requires_confirmation={requires_confirmation} ui_action={ui_action!r}"
            )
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
            self._debug(f"task exception id={task_id} err={e!r}\n{traceback.format_exc()}")
            self.call_from_thread(self._append, "system", f"Failed to read Core response: {e}")
        finally:
            try:
                result_path.unlink(missing_ok=True)
            except Exception:
                pass
            self._debug(f"task done id={task_id}")
            self.call_from_thread(self._set_busy, False)

    def _debug(self, message: str) -> None:
        try:
            self.config_dir.mkdir(exist_ok=True)
            with self.debug_log.open("a") as f:
                f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}\n")
        except Exception:
            pass
