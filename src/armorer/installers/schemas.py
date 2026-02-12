from typing import List, Optional, Dict, Any, Union
from pydantic import BaseModel, Field, field_validator

class RunCommand(BaseModel):
    # ... (RunCommand definition unchanged, but imports changed)
    label: str = Field(description="Friendly name for the command (e.g. Setup Database)")
    service: str = Field(description="The service name as defined in docker-compose.yml")
    command: str = Field(description="The full shell command to run (e.g. poetry run prisma migrate)")
    description: str = Field(description="Short explanation of what this command does")
    category: str = Field(description="Category (setup, run, debug, maintenance)")


class DeploymentPlan(BaseModel):
    """Model for the generated deployment configuration."""
    docker_compose: str = Field(description="The full, valid docker-compose.yml content")
    run_commands: List[Union[str, RunCommand]] = Field(default_factory=list, description="List of CLI commands for setup/onboarding")

    @field_validator("run_commands", mode="before")
    @classmethod
    def coerce_list(cls, v):
        if isinstance(v, dict):
            return [v]
        if isinstance(v, list):
            new_list = []
            for item in v:
                if isinstance(item, str):
                    new_list.append(RunCommand(
                        label="Run Command",
                        service="app", 
                        command=item,
                        description="Auto-generated command",
                        category="run"
                    ))
                else:
                    new_list.append(item)
            return new_list
        return v


class CommandDiscovery(BaseModel):
    """Model for a discovered CLI command."""
    command: str = Field(description="The full shell command discovered")
    label: str = Field(description="Friendly name for the command")
    service: str = Field(description="The service name")
    skip: bool = Field(False, description="Set to true if no suitable command found")


class AppStructure(BaseModel):
    """Model for the discovered application configuration structure."""
    env: Optional[str] = Field(None, description=".env filename or null")
    main: Optional[str] = Field(None, description="Main config file path or null")
    monitor_targets: List[str] = Field(default_factory=list, description="List of file patterns to monitor")

    @field_validator("monitor_targets", mode="before")
    @classmethod
    def coerce_list(cls, v):
        if isinstance(v, str):
            return [v]
        if v is None:
            return []
        return v

class ExecutionResult(BaseModel):
    """Result of the execution phase."""
    success: bool = Field(description="Whether the application started successfully")
    message: str = Field(description="Summary of the execution result")
    access_urls: List[str] = Field(default_factory=list, description="List of URLs to access the application")
