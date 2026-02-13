from typing import Dict, Any, List, Optional
import logging
import json
from strands import Agent
from strands.multiagent import GraphBuilder
from strands.multiagent.base import MultiAgentBase, NodeResult, Status, MultiAgentResult
from strands.agent.agent_result import AgentResult
from strands.types.content import ContentBlock, Message
from strands.telemetry.metrics import EventLoopMetrics
from strands_tools import handoff_to_user, http_request
from armorer.tools.search import google_search, is_available as is_search_available
from armorer.tools.knowledge import search_knowledge, get_knowledge_topic, list_knowledge_topics
from armorer.installers.schemas import DeploymentPlan, RunCommand
from armorer.tools.actions import submit_deployment_plan
from armorer.agent import shell as shell_tool

try:
    from strands_tools import editor
except ImportError:
    editor = None

logger = logging.getLogger(__name__)

class PlanningNode(MultiAgentBase):
    """Custom node that wraps an Agent to enforce Structured Output (DeploymentPlan)."""

    def __init__(self, agent: Agent, name: str = "planner"):
        super().__init__()
        self.agent = agent
        self.name = name

    async def invoke_async(self, task: Any, invocation_state: Dict[str, Any] = None, **kwargs) -> MultiAgentResult:
        # Task comes from the previous node (Researcher)
        
        try:
            # Call the agent normally (conversational)
            # The agent should decide to call 'submit_deployment_plan'
            result = self.agent(
                user_input=str(task) 
            )
            
            # The result from strands agent is the final message/tool application
            # We don't parse it here. We just pass it forward.
            # The ExecutorNode will look through the history or the result to find the tool call.
            
            # Strands AgentResult contains the conversation history or the last message
            return MultiAgentResult(
                status=Status.COMPLETED,
                results={self.name: NodeResult(result=result, execution_time=0)},
            )
            
        except Exception as e:
            logger.error(f"Planning failed: {e}")
            failure_result = AgentResult(
                "error", 
                Message(role="assistant", content=[ContentBlock(text=str(e))]),
                EventLoopMetrics(),
                {}
            )
            return MultiAgentResult(
                status=Status.FAILED,
                results={self.name: NodeResult(result=failure_result)}
            )



class ProvisionNode(MultiAgentBase):
    """
    Executes the DeploymentPlan (Provisioning) and starts services.
    This is a deterministic node.
    """
    def __init__(self, installer_instance: Any, name: str = "provision", status_obj: Any = None):
        super().__init__()
        self.installer = installer_instance
        self.name = name
        self.status_obj = status_obj

    async def invoke_async(self, task: Any, invocation_state: Dict[str, Any] = None, **kwargs) -> MultiAgentResult:
        try:
            # 1. Extract the plan from the previous node (plan)
            deployment_plan = None
            candidate_result = task.result if hasattr(task, "result") else task
            
            # Drill down into MultiAgentResult if needed
            if hasattr(candidate_result, "results") and isinstance(candidate_result.results, dict):
                 if "plan" in candidate_result.results:
                     candidate_result = candidate_result.results["plan"].result
                 elif candidate_result.results:
                     candidate_result = list(candidate_result.results.values())[0].result
            
            # Extract from tool calls in agent result
            # Helper to search for tool call in a result object
            def find_tool_call(res):
                if hasattr(res, "message") and res.message and res.message.content:
                    for block in res.message.content:
                        if hasattr(block, "tool_use") and block.tool_use:
                             if block.tool_use.name == "submit_deployment_plan":
                                 return block.tool_use.parameters
                return None

            found_args = find_tool_call(candidate_result)

            # If not found, dive deeper into results dict if present
            if not found_args and hasattr(candidate_result, "results") and isinstance(candidate_result.results, dict):
                 for res_val in candidate_result.results.values():
                     # res_val is a NodeResult, which has .result (AgentResult)
                     if hasattr(res_val, "result"):
                         found_args = find_tool_call(res_val.result)
                         if found_args: break

            
            if found_args:
                run_cmds_raw = found_args.get("run_commands", [])
                coerced_cmds = []
                for cmd in run_cmds_raw:
                    if isinstance(cmd, str):
                        coerced_cmds.append(RunCommand(
                            label="Run Command", service="app", command=cmd, 
                            description="Auto-generated", category="run"
                        ))
                    elif isinstance(cmd, dict):
                         coerced_cmds.append(RunCommand(**cmd))
                
                deployment_plan = DeploymentPlan(
                    docker_compose=found_args.get("docker_compose", ""),
                    run_commands=coerced_cmds
                )
            else:
                # Fallback: Try to extract from text (Markdown blocks)
                # This handles cases where the model refuses to use the tool and just outputs text
                text_content = ""
                if hasattr(candidate_result, "message") and candidate_result.message and candidate_result.message.content:
                     text_content = candidate_result.message.content[0].text
                elif isinstance(candidate_result, list):
                     for block in candidate_result:
                         if isinstance(block, dict) and "text" in block:
                             text_content += block["text"] + "\n"
                         elif hasattr(block, "text"):
                             text_content += block.text + "\n"
                
                if text_content:
                    import re
                    # Extract docker-compose yaml block
                    # Handle optional spaces after ``` and optional language identifier
                    yaml_match = re.search(r"```\s*(?:yaml|yml)?\s*\n(.*?)```", text_content, re.DOTALL)
                    if yaml_match:
                         dc_content = yaml_match.group(1)
                         # Simple inference for run commands if possible, or leave empty
                         deployment_plan = DeploymentPlan(
                             docker_compose=dc_content,
                             run_commands=[] # In fallback we might miss run commands, but better than failing
                         )



            
            if not deployment_plan:
                 raise ValueError("No valid DeploymentPlan found in Planner results")


            # 2. Provision (Deterministic)

            plan_dict = {
                "docker-compose": deployment_plan.docker_compose,
                "run_commands": [cmd.model_dump() for cmd in deployment_plan.run_commands],
                "use_existing": False 
            }
            
            # Prepare files, detect setup, execute setup
            self.installer._prepare_files(plan_dict)
            setup_steps = self.installer._detect_setup_sequence()
            if setup_steps:
                 self.installer._execute_setup_sequence(setup_steps)
            
            self.installer._maybe_configure_env()
            verified_cmds = self.installer._verify_run_commands(plan_dict["run_commands"])
            self.installer._register(is_git=False, run_commands=verified_cmds)
            
            # 3. Initial Start
            import subprocess
            subprocess.run(["docker", "compose", "up", "-d"], cwd=self.installer.install_dir, check=True)
            
            # Pack success result
            from armorer.installers.schemas import ExecutionResult
            exec_result = ExecutionResult(
                success=True,
                message=f"Provisioning successful for {self.installer.app_name}. Services started.",
                access_urls=[] 
            )
            
            agent_result = AgentResult(
                "end_turn",
                Message(role="assistant", content=[ContentBlock(text=json.dumps(exec_result.model_dump()))]),
                EventLoopMetrics(),
                {}
            )
            agent_result.structured_output = exec_result

            return MultiAgentResult(
                status=Status.COMPLETED,
                results={self.name: NodeResult(result=agent_result, execution_time=0)},
            )

        except Exception as e:
            logger.error(f"Provisioning failed: {e}")
            failure_result = AgentResult(
                "error", 
                Message(role="assistant", content=[ContentBlock(text=str(e))]),
                EventLoopMetrics(),
                {}
            )
            return MultiAgentResult(
                status=Status.FAILED,
                results={self.name: NodeResult(result=failure_result)}
            )


class StabilizeNode(MultiAgentBase):
    """Custom node that wraps the SRE Agent to enforce ExecutionResult output."""

    def __init__(self, agent: Agent, name: str = "stabilize"):
        super().__init__()
        self.agent = agent
        self.name = name

    async def invoke_async(self, task: Any, invocation_state: Dict[str, Any] = None, **kwargs) -> MultiAgentResult:
        from armorer.installers.schemas import ExecutionResult
        try:
            # We want to force the agent to return an ExecutionResult
            result = self.agent(
                user_input="Verify the deployment and ensure it is stable. You MUST return a final ExecutionResult.",
                structured_output_model=ExecutionResult
            )
            
            return MultiAgentResult(
                status=Status.COMPLETED if result.structured_output and result.structured_output.success else Status.FAILED,
                results={self.name: NodeResult(result=result, execution_time=0)},
            )
            
        except Exception as e:
            logger.error(f"Stabilization failed: {e}")
            failure_result = AgentResult(
                "error", 
                Message(role="assistant", content=[ContentBlock(text=str(e))]),
                EventLoopMetrics(),
                {}
            )
            return MultiAgentResult(
                status=Status.FAILED,
                results={self.name: NodeResult(result=failure_result)}
            )


class InstallerGraphBuilder:
    """Builds the multi-agent graph for the dynamic installer."""

    def __init__(
        self, 
        installer_instance: Any, 
        app_name: str,
        system_prompt: str,
        repo_docs: str = "",
        proactive_knowledge: str = "",
        is_platform: bool = False,
        status_obj: Any = None
    ):
        self.installer_instance = installer_instance
        self.app_name = app_name
        self.system_prompt_helper = system_prompt
        self.repo_docs = repo_docs
        self.proactive_knowledge = proactive_knowledge
        self.is_platform = is_platform
        self.status_obj = status_obj

    def build(self) -> Any:
        # 0. Agent Factory
        from armorer.agent import BaseAgent, file_read, file_write, shell
        from armorer.tools.verify import verify_deployment
        base_agent = BaseAgent()

        # 1. Researcher Agent
        researcher = base_agent.get_agent(
            agent_name="researcher",
            system_prompt=(
                f"You are a DevOps Researcher specializing in containerization. Your goal is to analyze the local repository for '{self.app_name}' and discover the best way to deploy it.\n\n"
                "INSTRUCTIONS:\n"
                "1. EXPLORE REPO: Use `shell` (e.g., `ls -R`) and `file_read` to understand the project structure, language, and existing Docker configurations.\n"
                "2. ANALYZE DOCS: Read README.md, INSTALL.md, or other documentation to find setup requirements, environment variables, and entrypoints.\n"
                "3. WEB RESEARCH: If internal info is insufficient, use `google_search` to find official Docker images. If you find links to external installation guides in the docs, use `http_request` to read them directly.\n"
                "4. DOCKER SEARCH: Use `shell` (e.g., `docker search <image>`) to verify the existence of proposed images.\n"
                "5. KNOWLEDGE: Use `search_knowledge` to see if there are known fix patterns or proactive guides for this application.\n"
                "6. RECOMMENDATION: Provide a detailed technical summary for the System Architect, including: stack, required env vars, suggested base images, and setup commands.\n"
                f"LOCAL REPO DIR: {self.installer_instance.install_dir}\n"
            ),
            tools=[google_search, shell, file_read, file_write, search_knowledge, get_knowledge_topic, http_request],
            status_obj=self.status_obj
        )

        # 2. Planner Agent
        planner_prompt = (
            f"You are the System Architect. Based on the Research findings, generate a secure and robust `docker-compose.yml` for '{self.app_name}'.\n"
            f"PROACTIVE KNOWLEDGE:\n{self.proactive_knowledge}\n\n"
            f"REPO DOCS (if any provided by researcher):\n{self.repo_docs}\n\n"
            "CRITICAL INSTRUCTIONS:\n"
            "1. PLAN GENERATION: Identify the required services, volumes, networks, and environment variables. Use standard `docker-compose` syntax only!\n"
            "2. ENTRYPOINTS: Identify CLI commands for database migrations, setup, or onboarding.\n"
            "3. SUBMISSION: You MUST call the `submit_deployment_plan` tool once you have the final architecture.\n"
            "4. TOOL USAGE: This is your ONLY way to proceed. Do NOT just output text or markdown.\n"
            "5. NO HALLUCINATION: Trust the Researcher's findings about file paths and image availability."
        )
        
        if self.is_platform:
            planner_prompt += "\nIMPORTANT: This is a PLATFORM. Preserve the existing service structure; do NOT simplify it. Only add necessary fixes or run_commands.\n"

        planner_tools = [shell, file_read, list_knowledge_topics, get_knowledge_topic, search_knowledge, submit_deployment_plan]
        if is_search_available():
            planner_tools.append(google_search)

        planner_agent = base_agent.get_agent(
            agent_name="planner",
            system_prompt=planner_prompt + "\n\n" + self.system_prompt_helper,
            tools=planner_tools,
            status_obj=self.status_obj
        )
        
        planning_node = PlanningNode(planner_agent, name="plan")

        # 3. Provision Node
        provision_node = ProvisionNode(self.installer_instance, name="provision", status_obj=self.status_obj)

        # 4. Stabilize Agent (SRE Agent)
        stabilizer_tools = [verify_deployment, shell, file_write, file_read, search_knowledge, get_knowledge_topic, list_knowledge_topics]
        if is_search_available():
            stabilizer_tools.append(google_search)
        if editor:
            stabilizer_tools.append(editor)

        stabilizer_agent = base_agent.get_agent(
            agent_name="stabilizer",
            system_prompt=(
                f"You are the SRE/Deployment Engineer for '{self.app_name}'.\n"
                "Your goal is to ensure the application is running and healthy after provisioning.\n\n"
                "INSTRUCTIONS:\n"
                "1. VERIFY: Run `verify_deployment` to check container status and logs.\n"
                "2. DIAGNOSE: If containers are crashing, analyze the logs. If 'docker compose' failed to start, check for MALFORMED YAML or syntax errors in `docker-compose.yml`. Use `search_knowledge` or `google_search` if needed.\n"
                "3. FIX: You have full permission to use `shell`, `file_write`, `editor`, or `file_read` to fix config/env issues. If YAML is malformed, rewrite it correctly.\n"
                "4. RETRY: After fixing, restart services (`docker compose up -d`) and VERIFY again.\n"
                "5. SUCCESS: You MUST return an `ExecutionResult` only when the system is STABLE (all critical containers running).\n"
                f"WORK DIR: {self.installer_instance.install_dir}\n"
            ),
            tools=stabilizer_tools,
            status_obj=self.status_obj
        )
        
        stabilize_node = StabilizeNode(stabilizer_agent, name="stabilize")

        # 5. Build the Graph
        builder = GraphBuilder()

        builder.add_node(researcher, "research")
        builder.add_node(planning_node, "plan")
        builder.add_node(provision_node, "provision")
        builder.add_node(stabilize_node, "stabilize")

        builder.add_edge("research", "plan")
        builder.add_edge("plan", "provision")
        builder.add_edge("provision", "stabilize")

        builder.set_entry_point("research")

        return builder.build()


