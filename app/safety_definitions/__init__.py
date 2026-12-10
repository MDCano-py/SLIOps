"""Recovered safety-form packages. Draft import only; publication stays approval-gated."""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SOURCE_SHA256 = "e99845659ffa40bf73aaa6347eb4de326127f3945b143896928996f074adc9d9"
PACKAGES = {
    "bol": "bol.definition.json",
    "jsa_lite": "jsa_lite.definition.json",
    "jsa_full": "jsa_full.definition.json",
    "swp": "swp.definition.json",
}


def library(name: str):
    path = ROOT / name
    return json.loads(path.read_text(encoding="utf-8"))


def recovered_definitions() -> list[dict]:
    items = []
    for key, filename in PACKAGES.items():
        definition = json.loads((ROOT / filename).read_text(encoding="utf-8"))
        items.append(
            {
                "form_key": key,
                "source_label": "recovered-wos-index",
                "definition": {k: v for k, v in definition.items() if k != "provenance"},
                "provenance": definition.get("provenance") or {},
                "filename": filename,
            }
        )
    return items


def activity_options() -> list[str]:
    options = []
    for category in library("jsa_activity_library.json"):
        for activity in category.get("activities") or []:
            options.append(f"{activity['id']}: {activity['name']}")
    return options
