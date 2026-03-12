from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional
import json
import os
import re
import subprocess
import sys
import time

import questionary
from openai import AsyncOpenAI
from pydantic import BaseModel

from agents import Agent, OpenAIChatCompletionsModel, Runner, function_tool, set_tracing_disabled

from armorer.agent_sdk import tool
from armorer.config import resolve_armorer_config_dir
from armorer.profiles import NetworkPolicy
from armorer.security.policy import PolicyGuard, get_policy_guard, policy_scope
from armorer.tools.interaction import ask_selection
from armorer.tools.knowledge import get_knowledge_topic, list_knowledge_topics, search_knowledge
from armorer.tools.search import google_search, is_available as is_search_available

MAX_CHARS = 20000


@tool
def shell(command: str, work_dir: str = None, timeout: Optional[int] = None) -> str:
    """Execute a shell command on the system."""
    cwd = Path.cwd().resolve()
    installed_dir = cwd / "installed"
    guard = get_policy_guard()

    if "/tmp/autogpt-deployment" in command:
        return (
            "Error: You are attempting to operate in a temporary directory outside the project. "
            "Armorer MUST operate within the 'installed/' directory."
        )

    if work_dir:
        wd_path = Path(work_dir).resolve()
        if not str(wd_path).startswith(str(installed_dir)) and not str(wd_path).startswith(str(cwd)):
            pass

    if "/home/user" in command or "/Users/" in command:
        return (
            "Error: You are using an absolute path that does not exist here. "
            "Use relative paths inside the project root."
        )

    try:
        run_dir = work_dir or str(cwd)
        cmd_decision = guard.check_command(command, cwd=Path(run_dir))
        if not cmd_decision.allowed:
            return f"Error: Security Policy Violation. {cmd_decision.reason}"

        path_decision = guard.check_path(Path(run_dir), op="exec")
        if not path_decision.allowed:
            return f"Error: Security Policy Violation. {path_decision.reason}"

        run_kwargs = {
            "shell": True,
            "cwd": run_dir,
            "capture_output": True,
            "text": True,
        }
        if timeout is not None and timeout > 0:
            run_kwargs["timeout"] = timeout
        result = subprocess.run(command, **run_kwargs)
        output = result.stdout
        if result.stderr:
            output += f"\nSTDERR: {result.stderr}"
        output = guard.sanitize_text(output)
        if len(output) > MAX_CHARS:
            output = output[:MAX_CHARS] + f"\n... [Output truncated. Total length {len(output)} > {MAX_CHARS} chars.]"
        return output or f"(Command exited with code {result.returncode})"
    except Exception as e:
        return f"Error executing shell: {str(e)}"


@tool
def file_write(path: str, content: str) -> str:
    """Write content to an allowed file path."""
    try:
        guard = get_policy_guard()
        p = Path(path).resolve()
        cwd = Path.cwd().resolve()
        installed_dir = cwd / "installed"
        armorer_config = resolve_armorer_config_dir()

        is_safe = False
        if str(p).startswith(str(installed_dir)):
            is_safe = True
        elif str(p).startswith(str(armorer_config)):
            is_safe = True
        elif p.parent == cwd and p.name in ["fix_compose.py", "autogpt_deployment_plan.md", "autogpt_deployment_recommendations.md"]:
            is_safe = True

        if not is_safe:
            return f"Error: Security Policy Violation. Write access restricted to '{installed_dir}' or '{armorer_config}'. Attempted: {p}"
        path_decision = guard.check_path(p, op="write")
        if not path_decision.allowed:
            return f"Error: Security Policy Violation. {path_decision.reason}"

        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(guard.sanitize_text(content))
        return f"Successfully wrote to {path}"
    except Exception as e:
        return f"Error writing file: {str(e)}"


@tool
def file_read(path: str) -> str:
    """Read file contents from allowed project locations."""
    try:
        guard = get_policy_guard()
        p = Path(path).resolve()
        cwd = Path.cwd().resolve()
        if not str(p).startswith(str(cwd)):
            armorer_config = resolve_armorer_config_dir()
            if not str(p).startswith(str(armorer_config)):
                return f"Error: Security Policy Violation. Read access restricted to project root. Attempted: {p}"
        path_decision = guard.check_path(p, op="read")
        if not path_decision.allowed:
            return f"Error: Security Policy Violation. {path_decision.reason}"

        if not p.exists():
            return f"Error: File {path} does not exist."

        content = p.read_text()
        content = guard.sanitize_text(content)
        if len(content) > MAX_CHARS:
            content = content[:MAX_CHARS] + f"\n... [Output truncated. Total length {len(content)} > {MAX_CHARS} chars.]"
        return content
    except Exception as e:
        return f"Error reading file: {str(e)}"


def _extract_json(text: str) -> Optional[dict]:
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        match = re.search(r"```json\s*(.*?)\s*```", text, re.DOTALL)
        if match:
            try:
                return json.loads(match.group(1))
            except json.JSONDecodeError:
                pass
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end != -1:
            try:
                return json.loads(text[start : end + 1])
            except json.JSONDecodeError:
                pass
    return None


@dataclass
class ManagedAgent:
    name: str
    system_prompt: str
    tools: List[Any]
    model: OpenAIChatCompletionsModel


class BaseAgent:
    """OpenAI Agents SDK wrapper used by Armorer."""

    _telemetry_initialized = False

    def __init__(self, provider: Optional[str] = None, model_name: Optional[str] = None):
        from armorer.config import ConfigManager

        cm = ConfigManager()
        self.provider = provider or cm.get_key("MODEL_PROVIDER") or "openai"
        self.model_name = model_name or cm.get_key("Armorer_MODEL")

        if not self.model_name:
            if self.provider == "openrouter":
                self.model_name = "qwen/qwen-2.5-coder-32b-instruct"
            elif self.provider == "ollama":
                self.model_name = "llama3"
            elif self.provider == "gemini":
                self.model_name = "gemini-2.0-flash"
            else:
                self.model_name = "gpt-4o-mini"

        self._persistent_agent: Optional[ManagedAgent] = None
        self._telemetry = None
        self.policy_guard = PolicyGuard.default()
        self._config_manager = cm
        self._strong_local_model = cm.get_key("ARMORER_STRONG_LOCAL_MODEL") or ""
        self._hosted_fallback_model = cm.get_key("ARMORER_HOSTED_FALLBACK_MODEL") or "gpt-4o-mini"
        self._allow_hosted_fallback = (cm.get_key("ALLOW_HOSTED_FALLBACK") or "").lower() == "true"

        from armorer.knowledge import KnowledgeBase

        self.kb = KnowledgeBase()

    def set_policy_guard(self, guard: PolicyGuard) -> None:
        self.policy_guard = guard

    def _build_openai_client(self, provider: Optional[str] = None) -> AsyncOpenAI:
        cm = self._config_manager
        provider = (provider or self.provider).lower()
        timeout_raw = cm.get_key("ARMORER_MODEL_TIMEOUT")
        timeout_s: Optional[float] = float(timeout_raw) if timeout_raw else None

        if provider == "ollama":
            base_url = cm.get_key("OLLAMA_BASE_URL") or "http://localhost:11434/v1/"
            return AsyncOpenAI(api_key="ollama", base_url=base_url, timeout=timeout_s)

        if provider == "openrouter":
            key = cm.get_key("OPENROUTER_API_KEY")
            if not key:
                raise ValueError("Missing OPENROUTER_API_KEY. Run 'armorer config' to set it.")
            return AsyncOpenAI(api_key=key, base_url="https://openrouter.ai/api/v1", timeout=timeout_s)

        if provider == "gemini":
            key = cm.get_key("GEMINI_API_KEY")
            if not key:
                raise ValueError("Missing GEMINI_API_KEY. Run 'armorer config' to set it.")
            return AsyncOpenAI(api_key=key, base_url="https://generativelanguage.googleapis.com/v1beta/openai/", timeout=timeout_s)

        if provider in {"anthropic", "bedrock"}:
            raise ValueError(f"Provider '{provider}' is not OpenAI-compatible in this backend. Use openai/openrouter/ollama/gemini.")

        key = cm.get_key("OPENAI_API_KEY")
        if not key:
            raise ValueError("Missing OPENAI_API_KEY. Run 'armorer config' to set it.")
        return AsyncOpenAI(api_key=key, timeout=timeout_s)

    def _create_model_for(self, provider: str, model_name: str):
        client = self._build_openai_client(provider=provider)
        return OpenAIChatCompletionsModel(model=model_name, openai_client=client)

    def _create_model(self):
        return self._create_model_for(self.provider, self.model_name)

    def _setup_langfuse(self):
        if self._telemetry is not None:
            return

        # OpenAI Agents SDK tracing export is not yet wired for Langfuse in this backend.
        # Keep runtime deterministic and disable tracing to avoid noisy auth loops.
        self._telemetry = False

    def _wrap_tools(self, tools: List[Any]) -> List[Any]:
        wrapped = []
        for t in tools:
            if hasattr(t, "run") and hasattr(t, "name"):
                wrapped.append(t)
                continue
            if callable(t):
                wrapped.append(function_tool(t, strict_mode=False))
        return wrapped

    def get_agent(
        self,
        system_prompt: str,
        tools: Optional[List] = None,
        status_obj: Any = None,
        trace_tags: Optional[List[str]] = None,
        session_id: Optional[str] = None,
        agent_name: Optional[str] = None,
        session_manager: Any = None,
        model: Any = None,
        structured_output_model: type[BaseModel] | None = None,
    ) -> ManagedAgent:
        del status_obj, trace_tags, session_manager, session_id

        chosen_model = model if model is not None else self._create_model()
        if isinstance(chosen_model, str):
            old = self.model_name
            self.model_name = chosen_model
            chosen_model = self._create_model()
            self.model_name = old

        self._setup_langfuse()

        if tools is None:
            tool_fns = [
                file_read,
                file_write,
                ask_selection,
                shell,
                search_knowledge,
                get_knowledge_topic,
                list_knowledge_topics,
            ]
            if is_search_available():
                tool_fns.append(google_search)
        else:
            tool_fns = tools

        return ManagedAgent(
            name=agent_name or "armorer-agent",
            system_prompt=system_prompt,
            tools=self._wrap_tools(tool_fns),
            model=chosen_model,
        )

    def init_agent(
        self,
        system_prompt: str,
        tools: Optional[List] = None,
        status_obj: Any = None,
        session_id: Optional[str] = None,
        agent_name: Optional[str] = None,
    ) -> None:
        self._persistent_agent = self.get_agent(
            system_prompt,
            tools=tools,
            status_obj=status_obj,
            session_id=session_id,
            agent_name=agent_name,
        )

    def _run_with_agent(self, managed: ManagedAgent, user_input: str, structured_output_model: Optional[Any] = None):
        set_tracing_disabled(not bool(self._telemetry))
        agent = Agent(
            name=managed.name,
            instructions=managed.system_prompt,
            tools=managed.tools,
            model=managed.model,
            output_type=structured_output_model,
        )
        result = Runner.run_sync(agent, user_input, max_turns=20)
        return result

    def _consent_for_hosted_fallback(self) -> bool:
        if self._allow_hosted_fallback:
            return True
        if not sys.stdin.isatty():
            return False
        answer = questionary.confirm(
            "Primary local model failed. Allow hosted fallback model for this run?",
            default=False,
        ).ask()
        return bool(answer)

    def execute(self, managed_agent: ManagedAgent, user_input: str, structured_output_model: Optional[Any] = None) -> Any:
        filtered_input, _alerts = self.policy_guard.filter_prompt_injection(str(user_input))
        last_err: Optional[Exception] = None
        res = None

        # Primary candidate
        candidates: List[ManagedAgent] = [managed_agent]
        # Stronger local fallback
        if self.provider.lower() == "ollama" and self._strong_local_model and self._strong_local_model != self.model_name:
            candidates.append(
                ManagedAgent(
                    name=managed_agent.name,
                    system_prompt=managed_agent.system_prompt,
                    tools=managed_agent.tools,
                    model=self._create_model_for("ollama", self._strong_local_model),
                )
            )

        for candidate in candidates:
            try:
                with policy_scope(self.policy_guard):
                    res = self._run_with_agent(candidate, filtered_input, structured_output_model=structured_output_model)
                break
            except Exception as e:
                last_err = e
                continue

        # Hosted fallback only after local failures and explicit consent.
        if res is None and self._consent_for_hosted_fallback():
            hosted_candidate = ManagedAgent(
                name=managed_agent.name,
                system_prompt=managed_agent.system_prompt,
                tools=managed_agent.tools,
                model=self._create_model_for("openai", self._hosted_fallback_model),
            )
            with policy_scope(self.policy_guard):
                res = self._run_with_agent(hosted_candidate, filtered_input, structured_output_model=structured_output_model)

        if res is None:
            if last_err:
                raise last_err
            raise RuntimeError("No model candidate could execute the request.")
        if structured_output_model:
            final = res.final_output
            if isinstance(final, structured_output_model):
                return final
            text = str(final)
            parsed = _extract_json(text)
            if parsed:
                try:
                    return structured_output_model(**parsed)
                except Exception:
                    return parsed
            return text
        return str(res.final_output)

    def __call__(self, user_input: str) -> str:
        return self.run(user_input)

    def run(
        self,
        user_input: str,
        status_obj: Any = None,
        status_file: Optional[Path] = None,
        silent: bool = False,
        structured_output_model: Optional[Any] = None,
    ) -> Any:
        del status_obj, status_file, silent

        if not self._persistent_agent:
            raise RuntimeError("Agent not initialized. Call init_agent() before run().")

        if not isinstance(self._persistent_agent, ManagedAgent):
            result = self._persistent_agent(user_input, structured_output_model=structured_output_model)
            if structured_output_model and hasattr(result, "structured_output"):
                return result.structured_output
            return result

        try:
            return self.execute(self._persistent_agent, user_input, structured_output_model=structured_output_model)
        except Exception as e:
            err_msg = str(e)
            if any(x in err_msg.lower() for x in ["429", "rate limit", "throttling", "quota exceeded"]):
                if sys.stdin.isatty():
                    choice = questionary.select(
                        "How would you like to proceed?",
                        choices=["Wait 30s and retry", "Abort and Fail"],
                    ).ask()
                    if choice == "Wait 30s and retry":
                        time.sleep(30)
                        return self.execute(self._persistent_agent, user_input, structured_output_model=structured_output_model)
                else:
                    time.sleep(10)
                    return self.execute(self._persistent_agent, user_input, structured_output_model=structured_output_model)
            raise

    def clear_history(self):
        # Runner.run_sync is stateless in this wrapper.
        return
