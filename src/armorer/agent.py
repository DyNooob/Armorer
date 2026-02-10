from typing import Optional, List, Dict, Any
import os
import json
import time
import sys
import questionary
from pathlib import Path
from rich.console import Console
from rich.panel import Panel
from strands import Agent
from strands.models.openai import OpenAIModel
from strands.models.anthropic import AnthropicModel
from strands.models.bedrock import BedrockModel
from strands.models.gemini import GeminiModel
from strands.handlers import PrintingCallbackHandler
from strands_tools import handoff_to_user, http_request
from armorer.tools.interaction import ask_selection
from armorer.tools.knowledge import search_knowledge, get_knowledge_topic, list_knowledge_topics
from strands import tool

@tool
def shell(command: str, work_dir: str = None, timeout: int = 30) -> str:
    """
    Execute a shell command on the system.
    
    Args:
        command: The shell command to execute.
        work_dir: Optional working directory.
        timeout: Timeout in seconds (default 30).
    """
    import subprocess
    try:
        result = subprocess.run(
            command, shell=True, cwd=work_dir, 
            capture_output=True, text=True, timeout=timeout
        )
        output = result.stdout
        if result.stderr:
            output += f"\nSTDERR: {result.stderr}"
        return output or f"(Command exited with code {result.returncode})"
    except Exception as e:
        return f"Error executing shell: {str(e)}"

@tool
def file_write(path: str, content: str) -> str:
    """
    Write content to a file.
    
    Args:
        path: Path to the file.
        content: Content to write.
    """
    from pathlib import Path
    try:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content)
        return f"Successfully wrote to {path}"
    except Exception as e:
        return f"Error writing file: {str(e)}"

@tool
def file_read(path: str) -> str:
    """
    Read the content of a file.
    
    Args:
        path: Path to the file.
    """
    from pathlib import Path
    try:
        p = Path(path)
        if not p.exists():
            return f"Error: File {path} does not exist."
        return p.read_text()
    except Exception as e:
        return f"Error reading file: {str(e)}"


class SilentCallbackHandler:
    """Callback handler that suppresses all output (for background Armorer calls)."""
    def __call__(self, **kwargs: Any):
        pass


class StatusCallbackHandler:
    """Callback handler that updates a Rich Status spinner or a status file."""
    def __init__(self, status_obj=None, status_file: Optional[Path] = None):
        self.status = status_obj
        self.status_file = status_file
        self._first = True

    def __call__(self, **kwargs: Any):
        event = kwargs.get("event", {})
        # Look for tool use in different event locations (start or delta)
        tool_use = event.get("contentBlockStart", {}).get("start", {}).get("toolUse")
        
        msg = None
        if tool_use:
            tool_name = tool_use.get("name", "tool")
            msg = f"[bold cyan]🛡️ Armorer is using [yellow]{tool_name}[/yellow]..."
        
        if msg:
            # Update local spinner
            if self.status:
                if self._first:
                    print()
                    self._first = False
                self.status.update(msg)
            
            # Update status file for remote monitoring (CLI client)
            if self.status_file:
                try:
                    # Write to a temporary file first for atomic updates
                    tmp_file = self.status_file.with_suffix(".tmp")
                    with open(tmp_file, "w") as f:
                        json.dump({"message": msg, "timestamp": time.time()}, f)
                    tmp_file.replace(self.status_file)
                except:
                    pass

class BaseAgent:
    """Base class for Strands-based Agents in Armorer."""

    def __init__(self, provider: Optional[str] = None, model: Optional[str] = None):
        from armorer.config import ConfigManager
        cm = ConfigManager()
        
        self.provider = provider or cm.get_key("MODEL_PROVIDER") or "openai"
        self.model_name = model or cm.get_key("Armorer_MODEL")
        
        if not self.model_name:
            if self.provider == "gemini":
                self.model_name = "gemini-2.0-flash"
            elif self.provider == "openrouter":
                self.model_name = "qwen/qwen-2.5-coder-32b-instruct"
            else:
                self.model_name = "gpt-4o"
        
        self._persistent_agent = None

        # Knowledge base — available to any caller via self.kb
        from armorer.knowledge import KnowledgeBase
        self.kb = KnowledgeBase()

    def _create_model(self, temperature: float = 0.0):
        """Create the underlying Armorer model based on provider."""
        from armorer.config import ConfigManager
        cm = ConfigManager()
        
        if self.provider == "openai":
            key = cm.get_key("OPENAI_API_KEY")
            if not key:
                raise ValueError("Missing OPENAI_API_KEY. Run 'armorer config' to set it.")
            return OpenAIModel(
                model_id=self.model_name, 
                params={"temperature": temperature},
                client_args={"api_key": key}
            )
            
        elif self.provider == "openrouter":
            key = cm.get_key("OPENROUTER_API_KEY")
            if not key:
                raise ValueError("Missing OPENROUTER_API_KEY. Run 'armorer config' to set it.")
            return OpenAIModel(
                model_id=self.model_name, 
                params={
                    "temperature": temperature,
                    "extra_headers": {
                        "HTTP-Referer": "https://github.com/secureneural/armorer",
                        "X-Title": "Armorer CLI"
                    }
                },
                client_args={
                    "api_key": key,
                    "base_url": "https://openrouter.ai/api/v1"
                }
            )
            
        elif self.provider == "anthropic":
            key = cm.get_key("ANTHROPIC_API_KEY")
            if not key:
                raise ValueError("Missing ANTHROPIC_API_KEY. Run 'armorer config' to set it.")
            return AnthropicModel(
                model_id=self.model_name, 
                params={"temperature": temperature},
                client_args={"api_key": key}
            )
            
        elif self.provider == "gemini":
            key = cm.get_key("GEMINI_API_KEY")
            if not key:
                raise ValueError("Missing GEMINI_API_KEY. Run 'armorer config' to set it.")
            # Use Google's OpenAI-compatible endpoint
            return OpenAIModel(
                model_id=self.model_name, 
                params={"temperature": temperature},
                client_args={
                    "api_key": key,
                    "base_url": "https://generativelanguage.googleapis.com/v1beta/openai/"
                }
            )
            
        elif self.provider == "bedrock":
            return BedrockModel(model_id=self.model_name, params={"temperature": temperature})
        else:
            raise ValueError(f"Unsupported provider: {self.provider}")

    def get_agent(self, system_prompt: str, tools: Optional[List] = None, status_obj: Any = None) -> Agent:
        """
        Create and return a Strands Agent.
        """
        model = self._create_model()
        
        if status_obj:
            callback_handler = StatusCallbackHandler(status_obj)
        else:
            callback_handler = PrintingCallbackHandler()

        agent_tools = tools if tools is not None else [
            file_read, file_write, handoff_to_user, ask_selection, shell, http_request,
            search_knowledge, get_knowledge_topic, list_knowledge_topics
        ]

        agent = Agent(
            model=model,
            system_prompt=system_prompt,
            tools=agent_tools,
            callback_handler=callback_handler
        )
        return agent

    def __call__(self, user_input: str, system_prompt: Optional[str] = None, tools: Optional[List] = None) -> str:
        """Directly call the persistent agent, maintaining conversation state."""
        return self.run(system_prompt or "You are a helpful AI assistant.", user_input, tools=tools)

    def run(self, system_prompt: str, user_input: str, tools: Optional[List] = None, status_obj: Any = None, status_file: Optional[Path] = None, silent: bool = False) -> str:
        """
        Run the agent. Maintains state if called repeatedly on the same BaseAgent instance.
        """
        if not self._persistent_agent:
            self._persistent_agent = self.get_agent(system_prompt, tools=tools, status_obj=status_obj)
        
        # Update system prompt if it changed
        if system_prompt and self._persistent_agent.system_prompt != system_prompt:
            self._persistent_agent.system_prompt = system_prompt

        # Update tools if they changed
        if tools:
            self._persistent_agent.tool_registry.process_tools(tools)
            
        # Update callback handler
        if silent:
            self._persistent_agent.callback_handler = SilentCallbackHandler()
        elif status_obj or status_file:
            self._persistent_agent.callback_handler = StatusCallbackHandler(status_obj, status_file)

        while True:
            try:
                return str(self._persistent_agent(user_input))
            except Exception as e:
                err_msg = str(e)
                # Detect throttling (429, rate limit, etc)
                if any(x in err_msg.lower() for x in ["429", "rate limit", "throttling", "quota exceeded"]):
                    if sys.stdin.isatty():
                        console = Console()
                        console.print()
                        console.print(Panel(
                            f"[bold red]Rate Limit / Throttling Error[/bold red]\n\n"
                            f"The model provider returned an error: [dim]{err_msg}[/dim]\n\n"
                            "This is usually due to API usage limits on your account.",
                            title="⚠️ Throttling Detected",
                            border_style="red"
                        ))
                        
                        choice = questionary.select(
                            "How would you like to proceed?",
                            choices=[
                                "Wait 30s and retry",
                                "Change Model / Settings",
                                "Abort and Fail"
                            ]
                        ).ask()
                        
                        if choice == "Wait 30s and retry":
                            with console.status("[bold yellow]Waiting for rate limit to reset..."):
                                time.sleep(30)
                            continue
                        elif choice == "Change Model / Settings":
                            self._handle_reconfig()
                            # Re-initialize agent with new settings
                            self._persistent_agent = None
                            return self.run(system_prompt, user_input, tools, status_obj, status_file, silent)
                        else:
                            raise e
                    else:
                        # Non-interactive: just wait once then retry
                        time.sleep(10)
                        try:
                            return str(self._persistent_agent(user_input))
                        except:
                            raise e
                raise e

    def _handle_reconfig(self):
        """Interactive reconfiguration of model settings."""
        from armorer.config import ConfigManager
        cm = ConfigManager()
        
        provider = questionary.select("Select new Provider:", choices=["openai", "anthropic", "gemini", "bedrock", "openrouter"]).ask()
        if provider:
            cm.set_key("MODEL_PROVIDER", provider)
            self.provider = provider
            
            # Check if API key exists
            key_name = f"{provider.upper()}_API_KEY"
            if not cm.find_vault_key(key_name):
                key_val = questionary.password(f"Enter {key_name}:").ask()
                if key_val:
                    cm.save_to_vault(key_name, key_val, description=f"Updated during reconfig")
            
            # Allow changing model name
            default_model = "gpt-4o"
            if provider == "openrouter":
                default_model = "qwen/qwen-2.5-coder-32b-instruct"
            elif provider == "anthropic":
                default_model = "claude-3-5-sonnet-20240620"
            
            model_name = questionary.text(f"Enter Model Name (default {default_model}):").ask()
            if model_name:
                cm.set_key("Armorer_MODEL", model_name)
                self.model_name = model_name
            else:
                self.model_name = default_model

    def clear_history(self):
        """Clear conversation history."""
        if self._persistent_agent:
            self._persistent_agent.messages = []
