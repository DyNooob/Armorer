from typing import Optional, List, Dict, Any
import os
from strands import Agent
from strands.models import OpenAIModel, AnthropicModel, BedrockModel, GeminiModel
from strands.handlers import null_callback_handler

class BaseAgent:
    """Base class for Strands-based Agents in Armorer."""

    def __init__(self, provider: str = "openai", model: str = "gpt-4o"):
        self.provider = provider
        self.model_name = model

    def _create_model(self, temperature: float = 0.0):
        """Create the underlying LLM model based on provider."""
        if self.provider == "openai":
            return OpenAIModel(model=self.model_name, temperature=temperature, api_key=os.getenv("OPENAI_API_KEY"))
        elif self.provider == "anthropic":
            return AnthropicModel(model=self.model_name, temperature=temperature, api_key=os.getenv("ANTHROPIC_API_KEY"))
        elif self.provider == "bedrock":
            # Assuming AWS creds are in env or profile
            return BedrockModel(model=self.model_name, temperature=temperature)
        elif self.provider == "gemini":
            return GeminiModel(model=self.model_name, temperature=temperature, api_key=os.getenv("GOOGLE_API_KEY"))
        else:
            raise ValueError(f"Unsupported provider: {self.provider}")

    def get_agent(self, system_prompt: str, tools: Optional[List] = None) -> Agent:
        """
        Create and return a Strands Agent configured with the selected model.
        """
        model = self._create_model()
        
        # Langfuse Tracing ignored for now
        callback_handler = null_callback_handler()

        agent = Agent(
            model=model,
            system_prompt=system_prompt,
            tools=tools or [],
            callback_handler=callback_handler
        )
        return agent

    def run(self, system_prompt: str, user_input: str) -> str:
        """
        Simple stateless run for prototype compatibility.
        """
        agent = self.get_agent(system_prompt)
        response = agent.chat(user_input)
        return str(response)
