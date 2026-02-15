import questionary
from typing import List, Any, Optional
from armorer.agent_sdk import tool
from armorer.registry import AppRegistry

@tool
def ask_selection(message: str, options: List[str]) -> str:
    """
    Present a selection menu to the user and return the chosen option.
    
    Args:
        message: The question to ask the user.
        options: A list of string options for the user to choose from.
        
    Returns:
        The string value of the selected option.
    """
    if not options:
        return "No options provided."
        
    choice = questionary.select(
        message,
        choices=options
    ).ask()
    
    return choice or ""

@tool
def update_app_metadata(app_name: str, key: str, value: Any) -> str:
    """
    Update a specific metadata field for a registered application.
    Useful when discovering new monitor targets or config files.
    
    Args:
        app_name: The name of the application to update.
        key: The metadata field to update (e.g., 'monitor_targets').
        value: The new value for the field (for monitor_targets, this should be a list of strings).
        
    Returns:
        A success or error message.
    """
    registry = AppRegistry()
    app = registry.get_app(app_name)
    if not app:
        return f"Error: Application '{app_name}' not found in registry."
    
    if not hasattr(app, key):
        return f"Error: Field '{key}' is not a valid metadata field."

    # If it's a list (like monitor_targets), we append unique values
    if isinstance(getattr(app, key), list) and isinstance(value, list):
        current = getattr(app, key)
        for v in value:
            if v not in current:
                current.append(v)
        setattr(app, key, current)
    else:
        setattr(app, key, value)
        
    registry.add_app(app)
    return f"Successfully updated '{key}' for {app_name}."

@tool
def redact_secret(app_name: str, secret: str, target_files: Optional[List[str]] = None) -> str:
    """
    Hunt down and redact a specific secret from the specified files (or all files if none provided).
    
    Args:
        app_name: The name of the application to sanitize.
        secret: The exact string (API key, password) to redact.
        target_files: Optional list of specific file paths or glob patterns to sanitize.
    """
    import subprocess
    import glob
    import os
    from pathlib import Path
    from armorer.registry import AppRegistry
    
    registry = AppRegistry()
    app = registry.get_app(app_name)
    if not app:
        return f"Error: Application '{app_name}' not found."
    
    install_path = Path(app.install_path)
    
    try:
        files_to_redact = []
        
        # 1. Expand targets (handling globs)
        if target_files:
            for pattern in target_files:
                # If absolute, use as is, else relative to install_path
                p = Path(pattern)
                search_root = install_path if not p.is_absolute() else Path("/")
                search_pattern = str(p.relative_to(search_root)) if p.is_absolute() and str(p).startswith(str(search_root)) else pattern
                
                found = list(search_root.glob(search_pattern))
                files_to_redact.extend([str(f) for f in found if f.is_file()])
        else:
            # Recursive search for all occurrences
            result = subprocess.run(
                ["grep", "-rl", secret, str(install_path)],
                capture_output=True, text=True, check=False
            )
            files_to_redact = result.stdout.strip().splitlines()
        
        if not files_to_redact:
            return f"No valid files found to redact in {app_name}."
        
        # 2. Perform redaction (Platform Agnostic)
        redacted_count = 0
        errors = []
        
        for file_path in set(files_to_redact):
            try:
                # Read content
                p = Path(file_path)
                content = p.read_text(encoding="utf-8", errors="ignore")
                
                if secret not in content:
                    continue
                    
                # Replace secret
                new_content = content.replace(secret, "[REDACTED]")
                
                # Write back (try standard write first)
                try:
                    p.write_text(new_content, encoding="utf-8")
                    redacted_count += 1
                except PermissionError:
                    # Retry with permission fix
                    subprocess.run(["chmod", "u+w", file_path], check=True, capture_output=True)
                    p.write_text(new_content, encoding="utf-8")
                    redacted_count += 1
                    
            except Exception as e:
                errors.append(f"{Path(file_path).name}: {str(e)}")
            
        msg = f"🛡️  Redaction Complete: Successfully masked {redacted_count} files in {app_name}."
        if errors:
            msg += f"\n[dim]Note: Failed on {len(errors)} files ({', '.join(errors)}).[/dim]"
        return msg
        
    except Exception as e:
        return f"Redaction logic failed: {e}"
