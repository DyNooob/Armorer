from __future__ import annotations

import json
from pathlib import Path


def project_version(pyproject_path: Path) -> str:
    text = pyproject_path.read_text()
    for line in text.splitlines():
        if line.startswith("version = "):
            return line.split("=", 1)[1].strip().strip('"')
    raise RuntimeError("Could not find project version in pyproject.toml")


def main() -> None:
    root = Path(__file__).resolve().parents[2]
    version = project_version(root / "pyproject.toml")
    payload = {
        "version": version,
        "tag": f"v{version}",
        "ghcr_image": f"ghcr.io/secureneural/armorer:{version}",
        "ghcr_latest": "ghcr.io/secureneural/armorer:latest",
    }
    print(json.dumps(payload))


if __name__ == "__main__":
    main()

