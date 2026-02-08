from typing import Optional, List, Dict, Any
import os
from strands import Agent
from strands.models.openai import OpenAIModel
from strands.models.anthropic import AnthropicModel
from strands.models.bedrock import BedrockModel
from strands.models.gemini import GeminiModel
from strands.handlers import PrintingCallbackHandler
from strands_tools import file_read, file_write, handoff_to_user, shell, http_request
from armorer.tools.interaction import ask_selection

class BaseAgent:
    """Base class for Strands-based Agents in Armorer."""

    def __init__(self, provider: Optional[str] = None, model: Optional[str] = None):
        self.provider = provider or os.getenv("MODEL_PROVIDER") or "openai"
        self.model_name = model or os.getenv("LLM_MODEL") or "gpt-4o"

    def _create_model(self, temperature: float = 0.0):
        """Create the underlying LLM model based on provider."""
        if self.provider == "openai":
            # API Key is read from env OPENAI_API_KEY by default
            return OpenAIModel(model_id=self.model_name, params={"temperature": temperature})
        elif self.provider == "anthropic":
            # API Key is read from env ANTHROPIC_API_KEY
            return AnthropicModel(model_id=self.model_name, params={"temperature": temperature})
        elif self.provider == "bedrock":
            # Assuming AWS creds are in env or profile
            return BedrockModel(model_id=self.model_name, params={"temperature": temperature})
        elif self.provider == "gemini":
            return GeminiModel(model_id=self.model_name, params={"temperature": temperature})
        else:
            raise ValueError(f"Unsupported provider: {self.provider}")

    def get_agent(self, system_prompt: str, tools: Optional[List] = None) -> Agent:
        """
        Create and return a Strands Agent configured with the selected model.
        Default tools: file_read, file_write, handoff_to_user, ask_selection, shell, http_request.
        """
        model = self._create_model()
        
        # Add Gemini-specific instruction to avoid thought_signature errors
        if self.provider == "gemini":
            system_prompt += "\n\nIMPORTANT: Respond ONLY with tool calls or direct text. Do NOT explain your thought process or internal reasoning."

        # Use PrintingCallbackHandler to show tool calls in the terminal
        callback_handler = PrintingCallbackHandler()

        # Default tools if none provided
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
    def run(self, system_prompt: str, user_input: str, tools: Optional[List] = None) -> str:
        """
        Simple stateless run for prototype compatibility.
        """
        agent = self.get_agent(system_prompt, tools=tools)
        response = agent(user_input)
        return str(response)
