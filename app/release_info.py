"""Non-sensitive release and compatibility metadata for operators and StarMap."""

from __future__ import annotations

import json
import os
from pathlib import Path

from app.core.schema import MIGRATIONS

# Increment when a UI package requires a newer backend contract.
API_COMPAT_VERSION = "2"

ROOT = Path(__file__).resolve().parent.parent
FORBIDDEN_UI_SUFFIXES = (
    ".py",
    ".pyc",
    ".pyo",
    ".env",
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".sql",
    ".dump",
    ".sqlite",
    ".db",
    ".ps1",
    ".sh",
)
FORBIDDEN_UI_NAMES = {
    ".env",
    ".git",
    "requirements.txt",
    "requirements-dev.txt",
    "pyproject.toml",
    "Dockerfile",
    "docker-compose.yml",
}


def ui_root() -> Path:
    configured = os.environ.get("SLIOPS_UI_ROOT", "").strip()
    return Path(configured) if configured else ROOT / "web"


def _read_json(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {"error": "unreadable"}
    return data if isinstance(data, dict) else {"error": "invalid"}


def frontend_manifest() -> dict:
    root = ui_root()
    return _read_json(root / "release.manifest.json") or _read_json(root.parent / "current" / "release.manifest.json")


def backend_manifest() -> dict:
    return _read_json(ROOT / "release.manifest.json")


def schema_version() -> int:
    return max(version for version, _ in MIGRATIONS)


def public_release_status(*, db_ok: bool, services: dict | None = None, applied_schema: list[int] | None = None) -> dict:
    """Safe for unauthenticated health collectors. No secrets, hosts or identities."""
    front = frontend_manifest()
    back = backend_manifest()
    expected = sorted(version for version, _ in MIGRATIONS)
    applied = sorted(applied_schema) if applied_schema is not None else None
    return {
        "status": "ok" if db_ok else "degraded",
        "service": "sliops-next",
        "logistics": "disabled",
        "api_compat": API_COMPAT_VERSION,
        "schema_version": schema_version(),
        "schema_expected": expected,
        "schema_applied": applied,
        "target": os.environ.get("SLIOPS_DEPLOY_TARGET", ""),
        "frontend": {
            "release_id": front.get("release_id"),
            "commit": front.get("commit"),
            "built_at": front.get("built_at"),
            "asset_prefix": front.get("asset_prefix"),
        },
        "backend": {
            "release_id": back.get("release_id") or os.environ.get("SLIOPS_BACKEND_RELEASE"),
            "commit": back.get("commit") or os.environ.get("SLIOPS_BACKEND_COMMIT"),
            "built_at": back.get("built_at"),
        },
        "services": services or {},
    }


def validate_ui_tree(root: Path) -> list[str]:
    """Reject UI packages that smuggle backend code, secrets or dumps."""
    errors = []
    if not (root / "index.html").is_file():
        errors.append("index.html missing")
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        name = path.name
        if name in FORBIDDEN_UI_NAMES or any(part in FORBIDDEN_UI_NAMES for part in path.parts):
            errors.append(f"forbidden file: {rel}")
            continue
        if path.suffix.lower() in FORBIDDEN_UI_SUFFIXES:
            errors.append(f"forbidden suffix: {rel}")
    manifest = _read_json(root / "release.manifest.json")
    if not manifest.get("release_id"):
        errors.append("release.manifest.json missing release_id")
    required = str(manifest.get("api_compat_required") or "")
    if required and required != API_COMPAT_VERSION:
        # Major contract mismatch — caller may still allow if backend is newer with same major.
        if required.split(".", 1)[0] != API_COMPAT_VERSION.split(".", 1)[0]:
            errors.append(f"api_compat_required {required} incompatible with backend {API_COMPAT_VERSION}")
    return errors
