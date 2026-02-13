from typing import List, Union
from strands import tool
from armorer.installers.schemas import RunCommand, DeploymentPlan

@tool
def submit_deployment_plan(docker_compose: str, run_commands: List[dict]) -> str:
    """
    Submit the final Deployment Plan for execution.
    
    Args:
        docker_compose: The full content of the docker-compose.yml file.
        run_commands: A list of RunCommand objects (as dicts).
                      Each dict must have: label, service, command, description, category.
    """
    # This tool doesn't actually DO anything in the graph execution sense other than
    # getting called so we can capture the arguments.
    # The return value is just for the agent's history.
    return "Deployment Plan submitted successfully. The Executor will now take over."
