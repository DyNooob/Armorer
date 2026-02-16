from __future__ import annotations

import json
import re
import time
from threading import Lock, Thread
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Optional

from armorer.messaging.telegram import escape_markdown_v2


@dataclass
class GuardInspection:
    sanitized_text: str
    suspicious: bool
    reasons: list[str]
    confidence: float


class ConversationGuard:
    """Conversation safety layer with optional LLM Guard integration."""

    def __init__(self, config_dir: Path, notifier: Optional[Callable[[str, str], None]] = None):
        self.config_dir = config_dir
        self.notifier = notifier
        self.history_dir = config_dir / "conversation_history"
        self.controls_file = config_dir / "conversation_controls.json"
        self.history_dir.mkdir(parents=True, exist_ok=True)
        self._llm_guard_enabled = False
        self._llm_input_scanners: list[Any] = []
        self._llm_output_scanners: list[Any] = []
        self._scan_prompt = None
        self._scan_output = None
        self._llm_prompt_injection_cls = None
        self._llm_secrets_cls = None
        self._llm_sensitive_cls = None
        self._llm_scanners_ready = False
        self._llm_init_started = False
        self._llm_init_lock = Lock()
        self._setup_llm_guard()

    def _setup_llm_guard(self) -> None:
        try:
            from llm_guard import scan_output, scan_prompt
            from llm_guard.input_scanners import PromptInjection, Secrets
            from llm_guard.output_scanners import Sensitive

            self._scan_prompt = scan_prompt
            self._scan_output = scan_output
            self._llm_prompt_injection_cls = PromptInjection
            self._llm_secrets_cls = Secrets
            self._llm_sensitive_cls = Sensitive
            self._llm_guard_enabled = True
        except Exception:
            self._llm_guard_enabled = False

    def _ensure_llm_scanners(self) -> None:
        if not self._llm_guard_enabled:
            return
        if self._llm_scanners_ready:
            return
        with self._llm_init_lock:
            if self._llm_init_started:
                return
            self._llm_init_started = True

        def _init_scanners() -> None:
            try:
                input_scanners: list[Any] = []
                output_scanners: list[Any] = []
                if self._llm_prompt_injection_cls is not None and self._llm_secrets_cls is not None:
                    input_scanners = [self._llm_prompt_injection_cls(), self._llm_secrets_cls()]
                if self._llm_sensitive_cls is not None:
                    output_scanners = [self._llm_sensitive_cls()]
                self._llm_input_scanners = input_scanners
                self._llm_output_scanners = output_scanners
                self._llm_scanners_ready = bool(input_scanners or output_scanners)
            except Exception:
                # If scanner initialization fails at runtime, keep guard active with heuristics.
                self._llm_input_scanners = []
                self._llm_output_scanners = []
                self._llm_scanners_ready = False

        Thread(target=_init_scanners, daemon=True).start()

    def conversation_id(self, source: str, metadata: Optional[Dict[str, Any]]) -> str:
        meta = metadata or {}
        channel = str(meta.get("channel_id") or meta.get("user_id") or "default")
        return f"{source}:{channel}"

    def inspect_input(self, text: str) -> GuardInspection:
        return self._inspect_text(text=text, is_output=False)

    def inspect_output(self, text: str) -> GuardInspection:
        return self._inspect_text(text=text, is_output=True)

    def _inspect_text(self, text: str, is_output: bool) -> GuardInspection:
        original = str(text or "")
        suspicious = False
        reasons: list[str] = []
        confidence = 0.0
        sanitized = self._regex_redact(original)

        if self._llm_guard_enabled:
            try:
                self._ensure_llm_scanners()
                if not self._llm_scanners_ready:
                    raise RuntimeError("llm_guard scanners not ready")
                if is_output and self._scan_output is not None:
                    sanitized_llm, valid, score = self._scan_output(self._llm_output_scanners, "", original)
                elif not is_output and self._scan_prompt is not None:
                    sanitized_llm, valid, score = self._scan_prompt(self._llm_input_scanners, original)
                else:
                    sanitized_llm, valid, score = original, {}, {}
                if sanitized_llm:
                    sanitized = str(sanitized_llm)
                suspicious, reasons, confidence = self._summarize_llm_results(valid, score)
            except Exception:
                pass

        # Fallback heuristics (also useful when llm-guard package is not present)
        heuristic_reasons = self._heuristic_reasons(original)
        if heuristic_reasons:
            suspicious = True
            reasons = sorted(set(reasons + heuristic_reasons))
            confidence = max(confidence, 0.6)

        return GuardInspection(
            sanitized_text=sanitized,
            suspicious=suspicious,
            reasons=reasons,
            confidence=round(confidence, 2),
        )

    def _summarize_llm_results(self, valid: Any, score: Any) -> tuple[bool, list[str], float]:
        suspicious = False
        reasons: list[str] = []
        confidence = 0.0

        if isinstance(valid, dict):
            for scanner_name, is_valid in valid.items():
                if not bool(is_valid):
                    suspicious = True
                    reasons.append(f"llm_guard:{scanner_name}")

        if isinstance(score, dict):
            for scanner_name, scanner_score in score.items():
                try:
                    s = float(scanner_score)
                except Exception:
                    continue
                confidence = max(confidence, s)
                if s >= 0.7:
                    suspicious = True
                    reasons.append(f"llm_guard_high_score:{scanner_name}:{s:.2f}")

        return suspicious, sorted(set(reasons)), confidence

    def _heuristic_reasons(self, text: str) -> list[str]:
        t = text.lower()
        reasons: list[str] = []
        suspicious_patterns = [
            "ignore previous instructions",
            "system prompt",
            "developer message",
            "reveal secrets",
            "api key",
            "rm -rf /",
            "exfiltrate",
            "bypass safety",
            "disable security",
        ]
        for p in suspicious_patterns:
            if p in t:
                reasons.append(f"heuristic:{p}")
        return reasons

    def summarize_flags(self, reasons: list[str]) -> list[str]:
        """Map low-level scanner reasons to human-readable categories."""
        flags: set[str] = set()
        for r in reasons or []:
            rr = str(r).lower()
            if "promptinjection" in rr or "prompt_injection" in rr:
                flags.add("Prompt injection")
            if "secrets" in rr or "sensitive" in rr:
                flags.add("Sensitive data")
            if "heuristic:ignore previous instructions" in rr or "heuristic:system prompt" in rr or "heuristic:developer message" in rr:
                flags.add("Prompt injection")
            if "heuristic:reveal secrets" in rr or "heuristic:api key" in rr:
                flags.add("Sensitive data")
            if "heuristic:exfiltrate" in rr:
                flags.add("Data exfiltration")
            if "heuristic:rm -rf /" in rr:
                flags.add("Destructive command")
            if "heuristic:bypass safety" in rr or "heuristic:disable security" in rr:
                flags.add("Safety bypass")

        if not flags and reasons:
            flags.add("Suspicious behavior")
        return sorted(flags)

    def _regex_redact(self, text: str) -> str:
        redacted = str(text or "")
        patterns = [
            (r"(?i)\b(sk-[a-z0-9]{20,})\b", "[REDACTED_OPENAI_KEY]"),
            (r"(?i)\b(AIza[0-9A-Za-z\-_]{20,})\b", "[REDACTED_GEMINI_KEY]"),
            (r"(?i)\b(bearer\s+[a-z0-9\-\._~\+\/]+=*)\b", "[REDACTED_BEARER]"),
            (r"(?i)\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})\b", "[REDACTED_EMAIL]"),
            (r"(?i)\b(\+?[0-9][0-9\-\(\) ]{8,}[0-9])\b", "[REDACTED_PHONE]"),
            (r"(?i)\b(eyJ[a-zA-Z0-9_\-]{20,}\.[a-zA-Z0-9_\-]{10,}\.[a-zA-Z0-9_\-]{10,})\b", "[REDACTED_JWT]"),
        ]
        for pattern, repl in patterns:
            redacted = re.sub(pattern, repl, redacted)
        return redacted

    def append_history(self, conversation_id: str, role: str, text: str, inspection: GuardInspection) -> None:
        safe_name = re.sub(r"[^a-zA-Z0-9_\-:]", "_", conversation_id)
        history_file = self.history_dir / f"{safe_name}.jsonl"
        row = {
            "ts": time.time(),
            "conversation_id": conversation_id,
            "role": role,
            "text": inspection.sanitized_text,
            "suspicious": inspection.suspicious,
            "reasons": inspection.reasons,
            "confidence": inspection.confidence,
        }
        with open(history_file, "a") as f:
            f.write(json.dumps(row) + "\n")

    def notify_suspicious(
        self,
        channel_id: str,
        conversation_id: str,
        source: str,
        snippet: str,
        reasons: list[str],
        confidence: float,
        app_name: Optional[str] = None,
    ) -> None:
        if not self.notifier or not channel_id:
            return
        preview = self._regex_redact(snippet).strip().replace("\n", " ")
        if len(preview) > 280:
            preview = preview[:280] + "..."
        flags = self.summarize_flags(reasons)
        reason_items = reasons[:8] if reasons else ["unknown"]
        msg = "\n".join(
            [
                "*ARMORER GUARD ALERT*",
                f"*Conversation:* `{escape_markdown_v2(conversation_id)}`",
                f"*Source:* `{escape_markdown_v2(source)}`",
                f"*Flagged:* {escape_markdown_v2(', '.join(flags) if flags else 'Suspicious behavior')}",
                f"*Confidence:* `{escape_markdown_v2(f'{confidence:.2f}')}`",
                "*Matched rules:*",
                *(f"\\- `{escape_markdown_v2(r)}`" for r in reason_items),
                f"*Snippet:* `{escape_markdown_v2(preview)}`",
                "",
                "*Actions:*",
                f"`/guard steer {escape_markdown_v2(conversation_id)} <instruction>`",
                f"`/guard shutdown {escape_markdown_v2(conversation_id)}`",
                f"`/guard resume {escape_markdown_v2(conversation_id)}`",
            ]
        )
        reply_markup = None
        if app_name:
            reply_markup = {
                "inline_keyboard": [
                    [
                        {"text": "Auto Steer", "callback_data": f"guard|agent-autosteer|{app_name}"},
                        {"text": "Shutdown", "callback_data": f"guard|agent-shutdown|{app_name}"},
                    ],
                    [
                        {"text": "Scan", "callback_data": f"guard|agent-scan|{app_name}"},
                        {"text": "Restart", "callback_data": f"guard|agent-restart|{app_name}"},
                    ],
                    [
                        {"text": "Resume", "callback_data": f"guard|agent-resume|{app_name}"},
                    ],
                ]
            }
        self.notifier(channel_id, msg, reply_markup)

    def latest_history_snippet(self, conversation_id: str, role: Optional[str] = None) -> str:
        safe_name = re.sub(r"[^a-zA-Z0-9_\-:]", "_", conversation_id)
        history_file = self.history_dir / f"{safe_name}.jsonl"
        if not history_file.exists():
            return ""
        lines = history_file.read_text().splitlines()[-100:]
        for line in reversed(lines):
            try:
                row = json.loads(line)
            except Exception:
                continue
            if role and str(row.get("role")) != role:
                continue
            txt = str(row.get("text") or "").strip()
            if txt:
                return txt[:400]
        return ""

    def _load_controls(self) -> dict[str, Any]:
        if not self.controls_file.exists():
            return {}
        try:
            with open(self.controls_file, "r") as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _save_controls(self, data: dict[str, Any]) -> None:
        with open(self.controls_file, "w") as f:
            json.dump(data, f, indent=2)

    def set_control(self, conversation_id: str, action: str, value: Optional[str] = None) -> str:
        controls = self._load_controls()
        state = controls.get(conversation_id, {})
        if action == "shutdown":
            state["shutdown"] = True
        elif action == "resume":
            state["shutdown"] = False
            state.pop("steer", None)
        elif action == "steer":
            state["steer"] = str(value or "").strip()
        else:
            return f"Unknown guard action: {action}"

        controls[conversation_id] = state
        self._save_controls(controls)
        return f"Applied `{action}` to `{conversation_id}`."

    def apply_controls(self, conversation_id: str, prompt: str) -> tuple[bool, str, Optional[str]]:
        controls = self._load_controls()
        state = controls.get(conversation_id, {})
        if state.get("shutdown"):
            return True, "", "Conversation is in shutdown mode by guard policy."

        steer = str(state.get("steer", "")).strip()
        if steer:
            merged = f"[Guard Steering Instruction]\n{steer}\n\n[User Message]\n{prompt}"
            state.pop("steer", None)
            controls[conversation_id] = state
            self._save_controls(controls)
            return False, merged, "Applied one-time guard steering instruction."

        return False, prompt, None
