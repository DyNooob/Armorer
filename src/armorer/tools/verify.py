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
    import re
    logger = logging.getLogger("verify_deployment")
    
    try:
        # Check Docker Compose version
        version_cmd = subprocess.run(
            ["docker", "compose", "version", "--short"],
            capture_output=True, text=True
        )
        
        if version_cmd.returncode == 0:
            version_str = version_cmd.stdout.strip()
            # Remove any leading 'v' if present
            clean_version = version_str.lstrip('v')
            try:
                # Simple version parsing
                version_parts = [int(p) for p in clean_version.split('.')[:3]]
                current_version = tuple(version_parts)
                required_version = (2, 24, 0)
                
                if current_version < required_version:
                    return (
                        f"CRITICAL: Docker Compose version {version_str} is too old. "
                        f"AutoGPT requires version {'.'.join(map(str, required_version))} or later "
                        "to support 'env_file' maps and 'develop' watch configuration.\n"
                        "Please upgrade Docker Desktop or manually patch the docker-compose.yml files "
                        "to remove these features."
                    )
            except ValueError:
                logger.warning(f"Could not parse Docker Compose version: {version_str}")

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
