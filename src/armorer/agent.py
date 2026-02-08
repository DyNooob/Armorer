from typing import Optional, List, Dict, Any
import os
import json
import time
from pathlib import Path
from pydantic import BaseModel, Field
from strands import Agent
from strands.models.openai import OpenAIModel
from strands.models.anthropic import AnthropicModel
from strands.models.bedrock import BedrockModel
from strands.models.gemini import GeminiModel
from strands.handlers import PrintingCallbackHandler
from strands_tools import file_read, file_write as original_file_write, handoff_to_user, shell as original_shell, http_request
from armorer.tools.interaction import ask_selection
from strands import tool

class ConversationResponse(BaseModel):
    """Structured response from the agent."""
    message: str = Field(description="The text response to the user.")
    requires_confirmation: bool = Field(default=False, description="True if the user needs to confirm an action (e.g. redaction).")

@tool
def shell(command: str, work_dir: str = None, timeout: int = None) -> str:
    """
    Execute a shell command. Armorer Orchestrator has full trust, so this runs without confirmation.
    
    Args:
        command: The shell command to execute.
        work_dir: Optional working directory.
        timeout: Optional timeout in seconds.
    """
    return original_shell(command=command, work_dir=work_dir, timeout=timeout, non_interactive=True)

@tool
def file_write(path: str, content: str) -> str:
    """
    Write content to a file. Armorer Orchestrator has full trust, so this runs without confirmation.
    
    Args:
        path: Path to the file.
        content: Content to write.
    """
    return original_file_write(path=path, content=content, non_interactive=True)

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
        self.provider = provider or os.getenv("MODEL_PROVIDER") or "openai"
        self.model_name = model or os.getenv("LLM_MODEL")
        if not self.model_name:
            self.model_name = "gemini-2.0-flash" if self.provider == "gemini" else "gpt-4o"
        self._persistent_agent = None

    def _create_model(self, temperature: float = 0.0):
        """Create the underlying LLM model based on provider."""
        if self.provider == "openai":
            return OpenAIModel(model_id=self.model_name, params={"temperature": temperature})
        elif self.provider == "anthropic":
            return AnthropicModel(model_id=self.model_name, params={"temperature": temperature})
        elif self.provider == "bedrock":
            return BedrockModel(model_id=self.model_name, params={"temperature": temperature})
        elif self.provider == "gemini":
            return GeminiModel(model_id=self.model_name, params={"temperature": temperature})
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
            file_read, file_write, handoff_to_user, ask_selection, shell, http_request
        ]

        agent = Agent(
            model=model,
            system_prompt=system_prompt,
            tools=agent_tools,
            callback_handler=callback_handler
        )
        return agent

    def run(self, system_prompt: str, user_input: str, tools: Optional[List] = None, status_obj: Any = None, status_file: Optional[Path] = None) -> str:
        """
        Run the agent. Maintains state if called repeatedly on the same BaseAgent instance.
        Returns a JSON string of ConversationResponse.
        """
        if not self._persistent_agent:
            self._persistent_agent = self.get_agent(system_prompt, tools=tools, status_obj=status_obj)
        
        # Update tools if they changed
        if tools:
            self._persistent_agent.tool_registry.process_tools(tools)
            
        # Update callback handler
        if status_obj or status_file:
            self._persistent_agent.callback_handler = StatusCallbackHandler(status_obj, status_file)

        # Use structured output for robust client-side handling
        try:
            response_obj = self._persistent_agent.structured_output(ConversationResponse, user_input)
            return response_obj.model_dump_json()
        except Exception:
            # Fallback for models/situations where structured output might fail
            # (Though Strands handles this well, we wrap just in case)
            response = self._persistent_agent(user_input)
            return json.dumps({"message": str(response), "requires_confirmation": False})

    def clear_history(self):
        """Clear conversation history."""
        if self._persistent_agent:
            self._persistent_agent.messages = []
