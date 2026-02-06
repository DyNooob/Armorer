import subprocess
import json
from dataclasses import dataclass, field
from typing import List, Optional
from rich.console import Console

console = Console()

@dataclass
class ScanResult:
    score: float  # 0.0 to 1.0 (1.0 = safe, 0.0 = critical issues)
    issues: List[str] = field(default_factory=list)
    critical_found: bool = False
    agent_risks_found: bool = False # New flag for Agent specific risks

class VulnerabilityScanner:
    """Scans repository for vulnerabilities using Safety and Bandit."""
    
    # Risks specific to Autonomous Agents (RCE, Code Injection, Deserialization)
    AGENT_RISK_IDS = {
        # Shell Injection
        "B601", "B602", "B603", "B604", "B605", "B606", "B607", "B608", "B609",
        # Exec / Eval
        "B102", "B307", "B300",
        # Unsafe Deserialization
        "B301", "B403"
    }

    def __init__(self, target_dir: str = "."):
        self.target_dir = target_dir

    def scan(self) -> ScanResult:
        console.print("[bold cyan]Running Vulnerability Scan...[/bold cyan]")
        
        issues = []
        critical = False
        agent_risk = False
        
        # 1. Dependency Scan (Safety)
        # We'll rely on safety check running in the current environment
        try:
            console.print("  [dim]• Scanning dependencies (safety)...[/dim]")
            subprocess.run(["safety", "check"], check=True, capture_output=True)
        except subprocess.CalledProcessError:
            issues.append("Dependency vulnerabilities found (run `uv run safety check` for details).")
        except FileNotFoundError:
            issues.append("Safety tool not found - skipping dependency scan.")

        # 2. Code Scan (Bandit)
        try:
            console.print("  [dim]• Scanning code (bandit)...[/dim]")
            # -ll means log level, -f json for parsing
            result = subprocess.run(
                ["bandit", "-r", self.target_dir, "-f", "json", "-q"], 
                capture_output=True, 
                text=True
            )
            
            if result.stdout.strip():
                try:
                    report = json.loads(result.stdout)
                    
                    # Analyze specific results for Agent Risks
                    results_list = report.get('results', [])
                    for item in results_list:
                        test_id = item.get('test_id')
                        issue_text = item.get('issue_text')
                        filename = item.get('filename')
                        line = item.get('line_number')
                        
                        if test_id in self.AGENT_RISK_IDS:
                            agent_risk = True
                            critical = True # Agent risks are critical
                            issues.append(f"[RED]AGENT RISK[/RED]: {issue_text} (ID: {test_id}) in {filename}:{line}")
                    
                    # General Metrics Fallback
                    metrics = report.get('metrics', {}).get('_totals', {})
                    high_severity = metrics.get('SEVERITY.HIGH', 0)
                    
                    if high_severity > 0 and not agent_risk:
                        issues.append(f"Found {high_severity} HIGH severity code vulnerabilities.")
                        critical = True
                        
                except json.JSONDecodeError:
                    issues.append("Failed to parse Bandit report.")
            
        except FileNotFoundError:
             issues.append("Bandit tool not found - skipping code scan.")

        score = 1.0
        if critical:
            score = 0.0
        elif len(issues) > 0:
            score = 0.5
            
        return ScanResult(score=score, issues=issues, critical_found=critical, agent_risks_found=agent_risk)
