import questionary
from typing import List
from strands import tool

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
