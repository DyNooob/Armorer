from typing import Optional, List, Dict, Any
import os
import re
import json
import time
import sys
import questionary
from pathlib import Path
from rich.console import Console
from rich.panel import Panel
from strands import Agent, tool
from strands.types.exceptions import StructuredOutputException
from strands.models.openai import OpenAIModel
from strands.models.anthropic import AnthropicModel
from strands.models.bedrock import BedrockModel
from strands.models.gemini import GeminiModel
from strands.handlers import PrintingCallbackHandler
from strands_tools import handoff_to_user, http_request
from armorer.tools.interaction import ask_selection
from armorer.tools.knowledge import search_knowledge, get_knowledge_topic, list_knowledge_topics
from armorer.tools.search import google_search, is_available as is_search_available

MAX_CHARS = 20000

@tool
def shell(command: str, work_dir: str = None, timeout: int = 30) -> str:
    """
    Execute a shell command on the system.
    
    Args:
        command: The shell command to execute.
        work_dir: Optional working directory.
        timeout: Timeout in seconds (default 30).
    """
    # Heuristic: Block repetitive temp directory operations that cause loops
    if "/tmp/autogpt-deployment" in command:
        return (
            "Error: You are attempting to operate in a temporary directory outside the project. "
            "Armorer MUST operate within the 'installed/' directory. "
            "Please fix the files IN PLACE instead of copying them. "
            "DO NOT create temporary workspaces."
        )

    import subprocess
    try:
        result = subprocess.run(
            command, shell=True, cwd=work_dir, 
            capture_output=True, text=True, timeout=timeout
        )
        output = result.stdout
        if result.stderr:
            output += f"\nSTDERR: {result.stderr}"
        
        # Safety: Truncate output to prevent context overflow
        if len(output) > MAX_CHARS:
            output = output[:MAX_CHARS] + f"\n... [Output truncated. Total length {len(output)} > {MAX_CHARS} chars. Use 'grep' or specific paths to reduce output. RECOMMENDED: Summarize the key findings from this large output immediately to preserve context.]"
            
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
        p = Path(path).resolve()
        cwd = Path.cwd().resolve()
        
        # Security: Prevent writing outside project root unless it's a known config
        # Allow writes to CWD and its subdirs
        if not str(p).startswith(str(cwd)):
            # Allow writing to ~/.armorer (config)
            armorer_config = Path.home() / ".armorer"
            if not str(p).startswith(str(armorer_config)):
                 return f"Error: Security Policy Violation. You can only write files within the project root ({cwd}) or Armorer config ({armorer_config}). Attempted to write to: {p}"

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

def _extract_json(text: str) -> Optional[dict]:
    """Fallback utility to extract JSON from plain text response."""
    if not text: return None
    try:
        # 1. Try direct parse
        return json.loads(text)
    except json.JSONDecodeError:
        # 2. Try markdown code block
        match = re.search(r"```json\s*(.*?)\s*```", text, re.DOTALL)
        if match:
            try:
                return json.loads(match.group(1))
            except json.JSONDecodeError:
                pass
        
        # 3. Outer brace hunt
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end != -1:
            try:
                return json.loads(text[start : end + 1])
            except json.JSONDecodeError:
                pass
    return None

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
            elif self.provider == "ollama":
                self.model_name = "llama3"
            else:
                self.model_name = "gpt-4o"
        
        self._persistent_agent = None
        self._telemetry = None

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
            
        elif self.provider == "ollama":
            base_url = cm.get_key("OLLAMA_BASE_URL") or "http://localhost:11434/v1/"
            return OpenAIModel(
                model_id=self.model_name,
                params={"temperature": temperature},
                client_args={
                    "api_key": "ollama", # required by OpenAI client but ignored by Ollama
                    "base_url": base_url
                }
            )
        elif self.provider == "bedrock":
            return BedrockModel(model_id=self.model_name, params={"temperature": temperature})
        else:
            raise ValueError(f"Unsupported provider: {self.provider}")

    def _setup_langfuse(self):
        """Initialize Langfuse OTEL tracing if enabled and configured."""
        if self._telemetry:
            return  # Already initialized

        from armorer.config import ConfigManager
        cm = ConfigManager()
        enabled = (cm.get_key("LANGFUSE_ENABLED") or "").lower() == "true"
        if not enabled:
            return

        pub_key = cm.find_vault_key("LANGFUSE_PUBLIC_KEY")
        sec_key = cm.find_vault_key("LANGFUSE_SECRET_KEY")
        if not pub_key or not sec_key:
            return

        try:
            import base64
            from strands.telemetry import StrandsTelemetry

            base_url = cm.get_key("LANGFUSE_BASE_URL") or "https://cloud.langfuse.com"
            auth = base64.b64encode(
                f"{pub_key}:{sec_key}".encode()
            ).decode()

            os.environ["OTEL_EXPORTER_OTLP_ENDPOINT"] = f"{base_url}/api/public/otel"
            os.environ["OTEL_EXPORTER_OTLP_HEADERS"] = f"Authorization=Basic {auth}"

            self._telemetry = StrandsTelemetry().setup_otlp_exporter()
        except ImportError:
            pass  # strands-agents[otel] / langfuse extras not installed

    def get_agent(self, system_prompt: str, tools: Optional[List] = None,
                  status_obj: Any = None, trace_tags: Optional[List[str]] = None,
                  session_id: Optional[str] = None,
                  agent_name: Optional[str] = None) -> Agent:
        """
        Create and return a Strands Agent.

        If Langfuse is configured, OTEL tracing is initialised and
        ``trace_attributes`` are forwarded to the agent.
        
        If session_id is provided, configures FileSessionManager for persistence
        and SummarizingConversationManager for context management.
        """
        model = self._create_model()
        self._setup_langfuse()

        if status_obj:
            callback_handler = StatusCallbackHandler(status_obj)
        else:
            callback_handler = PrintingCallbackHandler()

        if tools is None:
            agent_tools = [
                file_read, file_write, handoff_to_user, ask_selection, shell, http_request,
                search_knowledge, get_knowledge_topic, list_knowledge_topics
            ]
            if is_search_available():
                agent_tools.append(google_search)
        else:
            agent_tools = tools


        # Build trace attributes for Langfuse (only when telemetry active)
        agent_kwargs: Dict[str, Any] = dict(
            model=model,
            system_prompt=system_prompt,
            tools=agent_tools,
            callback_handler=callback_handler,
        )
        if self._telemetry:
            import uuid
            # Use provided session_id for telemetry if available, else generate one
            trace_id = session_id or str(uuid.uuid4())
            trace_attrs = {
                "session.id": trace_id,
                "langfuse.tags": trace_tags or ["armorer"],
            }
            if agent_name:
                trace_attrs["gen_ai.agent.name"] = agent_name
            agent_kwargs["trace_attributes"] = trace_attrs

        # Configure Session & Conversation Management if requested
        if session_id:
            from strands.session.file_session_manager import FileSessionManager
            from strands.agent.conversation_manager import SummarizingConversationManager
            
            # Persist state to ~/.armorer/sessions
            sessions_dir = Path.home() / ".armorer" / "sessions"
            sessions_dir.mkdir(parents=True, exist_ok=True)
            
            agent_kwargs["session_manager"] = FileSessionManager(
                session_id=session_id,
                storage_dir=str(sessions_dir)
            )
            
            # Manage context window with summarization
            # summary_ratio=0.3: summarize 30% of messages when full
            # preserve_recent_messages=5: keep last 5 raw messages (was 10)
            agent_kwargs["conversation_manager"] = SummarizingConversationManager(
                summary_ratio=0.3,  
                preserve_recent_messages=5,
                summarization_system_prompt=(
                    "You are an expert technical summarizer. "
                    "Compress the conversation history into concise bullet points, "
                    "preserving all error messages, file paths, tool outputs, and diagnostic findings. "
                    "Discard conversational filler."
                )
            )

        if agent_name:
            agent_kwargs["name"] = agent_name

        agent = Agent(**agent_kwargs)
        return agent



    def init_agent(self, system_prompt: str, tools: Optional[List] = None, 
                  status_obj: Any = None, session_id: Optional[str] = None, 
                  agent_name: Optional[str] = None) -> None:
        """Initialize the persistent agent. Must be called before run()."""
        self._persistent_agent = self.get_agent(


            system_prompt, 
            tools=tools, 
            status_obj=status_obj, 
            session_id=session_id,
            agent_name=agent_name
        )

    def __call__(self, user_input: str) -> str:
        """Directly call the persistent agent. Agent must be initialized."""
        return self.run(user_input)

    def run(self, user_input: str, 
            status_obj: Any = None, status_file: Optional[Path] = None, 
            silent: bool = False,
            structured_output_model: Optional[Any] = None) -> Any:
        """
        Run the agent. Requires init_agent() to be called first.
        """
        if not self._persistent_agent:
            raise RuntimeError("Agent not initialized. Call init_agent() before run().")
        
        # If session_id changed, we MUST re-create the agent to switch context
        # (REMOVED: session_id is now fixed at init_agent time)
        
        # Update callback handler
        local_status_ctx = None
        
        if silent:
            self._persistent_agent.callback_handler = SilentCallbackHandler()
        elif status_obj or status_file:
            self._persistent_agent.callback_handler = StatusCallbackHandler(status_obj, status_file)
        elif sys.stdout.isatty():
            # Create a local status if running interactively without an external status
            console = Console()
            local_status_ctx = console.status("[bold cyan]Thinking...", spinner="dots")
            self._persistent_agent.callback_handler = StatusCallbackHandler(status_obj=local_status_ctx)

        try:
            # Enter local status context if created
            if local_status_ctx:
                local_status_ctx.start()

            while True:
                try:
                    result = self._persistent_agent(user_input, structured_output_model=structured_output_model)
                    if structured_output_model:
                        return result.structured_output
                    return str(result)
                except StructuredOutputException as e:
                    # FB1: Groq/Provider Fallback for "Tool choice required"
                    # (This triggers when the model tries to text and tool-choice at once)
                    if structured_output_model and ("Tool choice" in str(e) or "required" in str(e).lower()):
                        # Retry without structured_output_model to let the model speak freely
                        raw_result = self._persistent_agent(
                            user_input + "\nRespond ONLY with a valid JSON object matching the requested schema."
                        )
                        raw_text = str(raw_result)
                        parsed = _extract_json(raw_text)
                        if parsed:
                            try:
                                # Try to create the Pydantic model from manual parse
                                return structured_output_model(**parsed)
                            except Exception as ve:
                                # FB1.1: Even manual parse can fail validation
                                # Fallback to dictionary if validation fails on the manual parse
                                return parsed
                        return raw_text
                    
                    # FB2: Validation Self-Correction
                    # (This triggers when the model returns valid JSON but it violates our schema)
                    if structured_output_model and "Validation failed" in str(e):
                        # A5: Autonomous Self-Repair - provide error back to agent
                        try:
                            correction_user_input = (
                                f"Your previous response failed validation:\n{e}\n\n"
                                "Please provide a CORRECTED response that strictly follows the schema."
                            )
                            # We don't want to loop forever, so we use a direct call here
                            res = self._persistent_agent(correction_user_input, structured_output_model=structured_output_model)
                            return res.structured_output
                        except Exception:
                            # If self-correction fails, fall through to default error handler
                            pass

                    # E6: Log full error
                    error_msg = f"Agent execution failed: {e}"
                    if not silent:
                        print(f"\n[red]❌ {error_msg}[/red]")
                    raise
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
                                return self.run(user_input, status_obj, status_file, silent, structured_output_model)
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
        finally:
            if local_status_ctx:
                local_status_ctx.stop()

    def _handle_reconfig(self):
        """Interactive reconfiguration of model settings."""
        from armorer.config import ConfigManager
        cm = ConfigManager()
        
        provider = questionary.select("Select new Provider:", choices=["openai", "anthropic", "gemini", "bedrock", "openrouter", "ollama"]).ask()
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
            elif provider == "ollama":
                default_model = "llama3"
                base_url = questionary.text("Enter Ollama Base URL (default http://localhost:11434/v1/):").ask()
                if base_url:
                    cm.set_key("OLLAMA_BASE_URL", base_url)
            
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
