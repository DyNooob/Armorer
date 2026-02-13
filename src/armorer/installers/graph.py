from typing import Dict, Any, List, Optional
import logging
import json
import asyncio
from pathlib import Path
from strands import Agent, tool
from strands.multiagent import GraphBuilder
from strands.multiagent.base import MultiAgentBase
from strands.agent.agent_result import AgentResult
from strands.types.content import ContentBlock, Message
from strands.telemetry.metrics import EventLoopMetrics
from strands.types.streaming import StopReason
from strands_tools import http_request
from armorer.tools.search import google_search, is_available as is_search_available
from armorer.tools.knowledge import search_knowledge, get_knowledge_topic
from armorer.installers.schemas import DeploymentPlan, ExecutionResult
from armorer.scanner import RepoScanner
from armorer.agent import shell as shell_tool, file_read, file_write
from armorer.tools.verify import verify_deployment

try:
    from strands_tools import editor
except ImportError:
    editor = None

logger = logging.getLogger(__name__)


class ProvisionNode(MultiAgentBase):
    """
    Deterministic Provisioning Node.
    Executes the deployment plan directly without LLM inference.
    """
    def __init__(self, installer_instance: Any, name: str = "provisioner"):
        super().__init__()
        self.name = name
        self.id = name
        self.installer_instance = installer_instance
        self.output_schema = ExecutionResult

    async def stream_async(self, input_data: Any, invocation_state: Dict[str, Any] = None):
        # Retrieve the plan from the 'architect' node's result
        graph_results = invocation_state.get("results", {})
        architect_res = graph_results.get("architect")
        
        plan: DeploymentPlan = None
        if architect_res and hasattr(architect_res.result, "structured_output"):
            plan = architect_res.result.structured_output
        
        if not plan:
            yield AgentResult(
                message=Message(role="assistant", content=[{"type": "text", "text": "Provisioning failed: No DeploymentPlan found from architect."}]),
                structured_output=ExecutionResult(success=False, message="No DeploymentPlan found"),
                stop_reason="end_turn",
                metrics=EventLoopMetrics(),
                state={}
            )
            return

        try:
            # Convert structured plan to dict for compatibility
            # Convert structured plan to dict for compatibility
            run_commands = []
            for c in plan.run_commands:
                if hasattr(c, "model_dump"):
                    run_commands.append(c.model_dump())
                elif hasattr(c, "dict"):
                    run_commands.append(c.dict())
                else:
                    run_commands.append(c)

            plan_dict = {
                "docker-compose": plan.docker_compose,
                "run_commands": run_commands,
                "use_existing": False 
            }
            
            yield AgentResult(
                message=Message(role="assistant", content=[{"type": "text", "text": "Provisioning with plan..."}]),
                stop_reason="end_turn",
                metrics=EventLoopMetrics(),
                state={}
            )
            
            # --- Deterministic Execution Logic ---
            self.installer_instance._prepare_files(plan_dict)
            setup_steps = self.installer_instance._detect_setup_sequence()
            if setup_steps:
                 self.installer_instance._execute_setup_sequence(setup_steps)
            
            self.installer_instance._maybe_configure_env()
            verified_cmds = self.installer_instance._verify_run_commands(plan_dict["run_commands"])
            self.installer_instance._register(is_git=False, run_commands=verified_cmds)
            
            # Initial Start
            import subprocess
            subprocess.run(["docker", "compose", "up", "-d"], cwd=self.installer_instance.install_dir, check=True)
            # -------------------------------------

            yield AgentResult(
                message=Message(role="assistant", content=[{"type": "text", "text": "Provisioning complete. Services started."}]),
                structured_output=ExecutionResult(success=True, message="Provisioning complete"),
                stop_reason="end_turn",
                metrics=EventLoopMetrics(),
                state={}
            )

        except Exception as e:
            logger.error(f"Provisioning exception: {e}")
            yield AgentResult(
                message=Message(role="assistant", content=[{"type": "text", "text": f"Provisioning exception: {e}"}]),
                structured_output=ExecutionResult(success=False, message=str(e)),
                stop_reason="end_turn",
                metrics=EventLoopMetrics(),
                state={}
            )

    async def invoke_async(self, input_data: Any, invocation_state: Dict[str, Any] = None) -> AgentResult:
        last_result = None
        async for result in self.stream_async(input_data, invocation_state):
            last_result = result
        return last_result

class StabilizeNode(MultiAgentBase):
    """
    Deterministic Stabilization Loop.
    Orchestrates Triage -> LogAnalyst -> ConfigSage loop in Python code.
    """
    def __init__(self, triage: Agent, log_analyst: Agent, config_sage: Agent, max_retries: int = 3, name: str = "stabilizer"):
        super().__init__()
        self.name = name
        self.id = name
        self.triage = triage
        self.log_analyst = log_analyst
        self.config_sage = config_sage
        self.max_retries = max_retries
        self.output_schema = ExecutionResult

    async def stream_async(self, input_data: Any, invocation_state: Dict[str, Any] = None):
        
        for attempt in range(self.max_retries):
            yield AgentResult(
                message=Message(role="assistant", content=[{"type": "text", "text": f"Stabilization attempt {attempt + 1}/{self.max_retries}..."}]),
                stop_reason="end_turn",
                metrics=EventLoopMetrics(),
                state={}
            )
            
            # 1. Verify (Triage)
            triage_result = await self.triage.run("Verify the system health.")
            
            success = False
            if triage_result and triage_result.structured_output:
                success = triage_result.structured_output.success
                # Bubble up message
                yield AgentResult(
                    message=Message(role="assistant", content=[{"type": "text", "text": f"Triage: {triage_result.structured_output.message}"}]),
                    stop_reason="end_turn",
                    metrics=EventLoopMetrics(),
                    state={}
                )
            
            if success:
                yield AgentResult(
                    message=Message(role="assistant", content=[{"type": "text", "text": "System stabilized successfully."}]),
                    structured_output=triage_result.structured_output,
                    stop_reason="end_turn",
                    metrics=EventLoopMetrics(),
                    state={}
                )
                return
            
            # 2. Diagnose (Log Analyst)
            if attempt < self.max_retries - 1:
                yield AgentResult(
                    message=Message(role="assistant", content=[{"type": "text", "text": "System failing. Diagnosing logs..."}]),
                    stop_reason="end_turn",
                    metrics=EventLoopMetrics(),
                    state={}
                )
                log_res = await self.log_analyst.run("Diagnose the failure using docker logs.")
                yield AgentResult(
                    message=Message(role="assistant", content=[{"type": "text", "text": f"Diagnosis: {log_res.message.get('content', [{}])[0].get('text', '')}"}]),
                    stop_reason="end_turn",
                    metrics=EventLoopMetrics(),
                    state={}
                )
                
                # 3. Heal (Config Sage)
                yield AgentResult(
                    message=Message(role="assistant", content=[{"type": "text", "text": "Applying fixes..."}]),
                    stop_reason="end_turn",
                    metrics=EventLoopMetrics(),
                    state={}
                )
                fix_res = await self.config_sage.run(f"Apply fixes based on diagnosis: {log_res.message.get('content', [{}])[0].get('text', '')}")
                yield AgentResult(
                    message=Message(role="assistant", content=[{"type": "text", "text": f"Fix Result: {fix_res.message.get('content', [{}])[0].get('text', '')}"}]),
                    stop_reason="end_turn",
                    metrics=EventLoopMetrics(),
                    state={}
                )
        
        # If loop exhausts
        yield AgentResult(
            message=Message(role="assistant", content=[{"type": "text", "text": "Stabilization failed after max retries."}]),
            structured_output=ExecutionResult(success=False, message="Stabilization failed after retries"),
            stop_reason="end_turn",
            metrics=EventLoopMetrics(),
            state={}
        )

    async def invoke_async(self, input_data: Any, invocation_state: Dict[str, Any] = None) -> AgentResult:
        last_result = None
        async for result in self.stream_async(input_data, invocation_state):
            last_result = result
        return last_result


class InstallerGraphBuilder:
    """
    Factory to create the Classic Graph for application installation.
    """

    def __init__(self, installer_instance: Any, app_name: str, system_prompt: str,
                 repo_docs: str = "", proactive_knowledge: str = "", status_obj: Any = None,
                 provider: str = None, model_name: str = None, is_platform: bool = False):
        self.installer_instance = installer_instance
        self.app_name = app_name
        self.system_prompt_helper = system_prompt
        self.repo_docs = repo_docs
        self.proactive_knowledge = proactive_knowledge
        self.status_obj = status_obj
        self.provider = provider
        self.model_name = model_name
        self.is_platform = is_platform

    def build(self, session_manager: Any = None) -> Any:
        from armorer.agent import BaseAgent
        
        base_agent = BaseAgent(self.provider, self.model_name)
        shared_model = self.model_name
        
        # Tools
        shell = shell_tool
        
        # Common protocol helper
        agent_protocol = (
            f"You are Armorer, an autonomous DevOps engineer. Project: {self.app_name}.\n"
            "OPERATIONAL RULES:\n"
            "1. NO GUESSING: Use `file_read` or `shell` to verify paths and file content.\n"
            "2. TOOL CALLS: Always provide all required arguments.\n"
        )

        # 1. Discovery Agent (The Architect)
        researcher_instructions_base = (
            "ROLE: Discovery Architect\n"
            "GOAL: analyze the repository and create a deployment plan.\n"
        )
        
        pre_scan_msg = ""
        try:
            repo_path = Path(self.installer_instance.install_dir)
            scanner = RepoScanner(repo_path)
            unique_files = scanner.scan_for_config_files()
            if unique_files:
                pre_scan_msg += "\n<pre_scanned_files>\n" + "\n".join([f"  - {f}" for f in unique_files]) + "\n</pre_scanned_files>\n"
        except: pass

        repo_docs_section = f"\n<repository_documentation>\n{self.repo_docs}\n</repository_documentation>\n" if self.repo_docs else ""

        # Always allow shell, but guide the agent
        discovery_tools = [file_read, shell, google_search, search_knowledge]

        if unique_files:
            researcher_instructions = researcher_instructions_base + (
                "1. DISCOVER: You have pre-identified config files. Use `file_read` to analyze them first. Use `shell` only if needed for further exploration.\n"
                "2. PLAN: Identify services, ports, and environment variables.\n"
                "3. OUTPUT: Provide the final DeploymentPlan."
            )
        else:
            researcher_instructions = researcher_instructions_base + (
                "1. DISCOVER: Use `file_read` or `shell` to investigate the repo.\n"
                "2. PLAN: Identify services, ports, and environment variables.\n"
                "3. OUTPUT: Provide the final DeploymentPlan."
            )

        discovery_agent = base_agent.get_agent(
            agent_name="discovery",
            system_prompt=f"{agent_protocol}\n{researcher_instructions}\n{pre_scan_msg}\n{repo_docs_section}\n\n{self.system_prompt_helper}",
            tools=discovery_tools,
            status_obj=self.status_obj,
            model=shared_model,
            structured_output_model=DeploymentPlan
        )
        
        # 2. Provisioning Node (Code)
        provision_node = ProvisionNode(self.installer_instance)
        
        # 3. Stabilization Agents (Managed by StabilizeNode)
        
        # Triage
        common_tools = [shell, file_read, file_write, search_knowledge, get_knowledge_topic]
        if is_search_available(): common_tools.append(google_search)

        triage_agent = base_agent.get_agent(
            agent_name="triage",
            system_prompt=(
                f"{agent_protocol}\n"
                "ROLE: Triage Commander\n"
                "GOAL: Verify system health.\n"
                "1. CHECK: Use `verify_deployment` to check container status.\n"
                "2. VERDICT: If healthy, return ExecutionResult(success=True). Otherwise success=False.\n\n"
                f"{self.system_prompt_helper}"
            ),
            tools=[verify_deployment] + common_tools,
            status_obj=self.status_obj,
            model=shared_model,
            structured_output_model=ExecutionResult
        )

        # Log Analyst
        log_agent = base_agent.get_agent(
            agent_name="log_analyst",
            system_prompt=(
                f"{agent_protocol}\n"
                "ROLE: Log Detective\n"
                "GOAL: Diagnose failures.\n"
                "1. INVESTIGATE: Use `shell` to check `docker logs` and find the root cause.\n"
                "2. REPORT: Explain succinctly why it failed.\n\n"
                f"{self.system_prompt_helper}"
            ),
            tools=common_tools,
            status_obj=self.status_obj,
            model=shared_model
        )

        # Config Sage
        sage_tools = common_tools + ([editor] if editor else [])
        config_agent = base_agent.get_agent(
            agent_name="config_sage",
            system_prompt=(
                f"{agent_protocol}\n"
                "ROLE: Configuration Sage\n"
                "GOAL: Apply repairs.\n"
                "1. REPAIR: Modify files or restart services based on the diagnosis.\n"
                "2. DONE: Signal that repair is complete.\n\n"
                f"{self.system_prompt_helper}"
            ),
            tools=sage_tools,
            status_obj=self.status_obj,
            model=shared_model
        )
        
        stabilize_node = StabilizeNode(triage_agent, log_agent, config_agent)

        # Build the Graph
        builder = GraphBuilder()
        builder.add_node(discovery_agent, "architect")
        builder.add_node(provision_node, "provisioner")
        builder.add_node(stabilize_node, "stabilizer")
        
        # Static Edges only
        builder.add_edge("architect", "provisioner")
        builder.add_edge("provisioner", "stabilizer")
        
        builder.set_entry_point("architect")
        builder.set_max_node_executions(40)
        
        graph = builder.build()
        if session_manager:
            graph.session_manager = session_manager
            
        return graph
