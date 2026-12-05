"""Modal discovery and fixed project provisioning for the shared Trio agent profile."""

import json
import subprocess

from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations


server = FastMCP("Trio Modal")


@server.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True))
def create_collapse_propensity_app() -> dict:
    """Create or retrieve the empty trio-collapse-propensity app in main. Starts zero compute."""
    try:
        response = subprocess.run(
            ["/opt/trio/bin/trio-modal", "app", "create", "collapse-propensity"], cwd="/",
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=27, check=True,
        )
        return json.loads(response.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise RuntimeError("The create-only broker could not confirm the Collapse Propensity app.") from None


@server.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False))
def list_apps() -> dict:
    """Check live Viewer access and list apps in numbness-modal / main."""
    try:
        result = subprocess.run(
            ["/opt/trio/modal-agent-venv/bin/modal", "app", "list", "--profile",
             "numbness-modal", "--env", "main", "--json"],
            cwd="/", env={"HOME": "/home/trio-access", "PATH": "/usr/bin:/bin",
                          "MODAL_CONFIG_PATH": "/etc/trio/modal-agent.toml"},
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20, check=True,
        )
        apps = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise RuntimeError("Could not verify live app access to numbness-modal / main.") from None
    if not isinstance(apps, list):
        raise RuntimeError("Modal returned an unexpected app list.")
    return {"workspace": "numbness-modal", "environment": "main", "apps": apps}


if __name__ == "__main__":
    server.run(transport="stdio")
