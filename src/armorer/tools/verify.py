from typing import Dict, Any, List
from strands import tool
import subprocess
import json

@tool
def verify_deployment(install_path: str) -> str:
    """
    Verify the health of the installed application.
    Checks Docker container status and returns a summary of running services and any errors.
    
    Args:
        install_path: The absolute path where the application is installed.
    """
    import logging
    logger = logging.getLogger("verify_deployment")
    
    try:
        # Check containers
        result = subprocess.run(
            ["docker", "compose", "ps", "--format", "json"],
            cwd=install_path, capture_output=True, text=True
        )
        
        if result.returncode != 0:
            return f"Error checking status: {result.stderr}"

        containers = []
        for line in (result.stdout or "").splitlines():
            if line.strip():
                try: 
                    data = json.loads(line)
                    if isinstance(data, list): containers.extend(data)
                    else: containers.append(data)
                except: pass
        
        if not containers:
            return "No containers found. Deployment may have failed to start."

        summary = []
        crashed = []
        for c in containers:
            state = c.get("State", "unknown")
            status = c.get("Status", "unknown")
            name = c.get("Name", "unknown")
            exit_code = c.get("ExitCode", 0)
            
            if exit_code != 0:
                crashed.append(name)
                state = f"CRASHED (Exit {exit_code})"
                
            summary.append(f"- {name}: {state} ({status})")
            
        report = "Deployment Status:\n" + "\n".join(summary)
        
        if crashed:
            report += "\n\nCRITICAL ISSUES DETECTED:\n"
            report += "The following containers have crashed:\n" + "\n".join(crashed)
            report += "\n\nFetching logs for crashed containers...\n"
            
            for c_name in crashed:
                logs = subprocess.run(
                    ["docker", "logs", "--tail", "50", c_name],
                    capture_output=True, text=True
                )
                report += f"\n--- Logs for {c_name} ---\n{logs.stdout}\n{logs.stderr}\n"
        
        return report

    except Exception as e:
        return f"Verification tool failed: {e}"
