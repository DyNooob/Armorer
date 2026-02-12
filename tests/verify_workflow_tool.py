from armorer.tools.workflow import workflow
from strands import Agent

def test_workflow_import():
    agent = Agent(tools=[workflow])
    print("Agent initialized with workflow tool successfully.")

if __name__ == "__main__":
    test_workflow_import()
