"""Build and validate versioned UI/backend release packages (used by deploy scripts and tests)."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from app.release_info import API_COMPAT_VERSION, ROOT, validate_ui_tree

ASSET_REF = re.compile(r"""(["'])(/assets/)([^"']+)\1""")
BACKEND_INCLUDE = (
    "app",
    "requirements.txt",
    "requirements-dev.txt",
    "pyproject.toml",
    "deploy",
)
BACKEND_EXCLUDE_PREFIXES = (
    "app/__pycache__",
    "tests/",
    ".git/",
    ".env",
    "web/",
    "docs/",
    "node_modules/",
    "deploy/artifacts/",
    "deploy/.local-dry-run/",
    "deploy/deploy-targets.json",
    "deploy/dev.ps1",
)


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _write_manifest(path: Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def rewrite_asset_refs(html: str, asset_prefix: str) -> str:
    """Rewrite /assets/... to immutable /assets/releases/{id}/... for cacheable delivery."""

    def repl(match: re.Match) -> str:
        quote, _, rest = match.group(1), match.group(2), match.group(3)
        if rest.startswith("releases/"):
            return match.group(0)
        return f"{quote}{asset_prefix}{rest}{quote}"

    return ASSET_REF.sub(repl, html)


def build_ui_package(
    source_web: Path | None = None,
    *,
    release_id: str,
    commit: str,
    out_dir: Path,
    api_compat_required: str | None = None,
) -> dict:
    source_web = source_web or (ROOT / "web")
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    asset_prefix = f"/assets/releases/{release_id}/"
    staging = Path(tempfile.mkdtemp(prefix="sliops-ui-"))
    try:
        package_root = staging / release_id
        package_root.mkdir(parents=True)
        files: dict[str, str] = {}
        for path in sorted(source_web.rglob("*")):
            if not path.is_file():
                continue
            if path.name.startswith(".") or "__pycache__" in path.parts:
                continue
            rel = path.relative_to(source_web).as_posix()
            dest = package_root / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            raw = path.read_bytes()
            if path.suffix.lower() in {".html", ".htm"}:
                text = rewrite_asset_refs(raw.decode("utf-8"), asset_prefix)
                raw = text.encode("utf-8")
            dest.write_bytes(raw)
            files[rel] = _sha256_bytes(raw)

        manifest = {
            "kind": "ui",
            "release_id": release_id,
            "commit": commit,
            "built_at": _utc_now(),
            "asset_prefix": asset_prefix,
            "api_compat_required": api_compat_required or API_COMPAT_VERSION,
            "files": files,
        }
        _write_manifest(package_root / "release.manifest.json", manifest)
        errors = validate_ui_tree(package_root)
        if errors:
            raise ValueError("UI package rejected: " + "; ".join(errors))

        zip_path = out_dir / f"sliops-ui-{release_id}.zip"
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for path in sorted(package_root.rglob("*")):
                if path.is_file():
                    zf.write(path, arcname=f"{release_id}/{path.relative_to(package_root).as_posix()}")
        sidecar = {
            **{k: manifest[k] for k in ("kind", "release_id", "commit", "built_at", "asset_prefix", "api_compat_required")},
            "artifact": zip_path.name,
            "sha256": _sha256_file(zip_path),
            "file_count": len(files),
        }
        _write_manifest(out_dir / f"sliops-ui-{release_id}.manifest.json", sidecar)
        return sidecar
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def build_backend_package(
    *,
    release_id: str,
    commit: str,
    out_dir: Path,
    include_web_fallback: bool = True,
) -> dict:
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix="sliops-be-"))
    try:
        package_root = staging / release_id
        package_root.mkdir(parents=True)
        files: dict[str, str] = {}

        def copy_tree(src: Path, dest_rel: str) -> None:
            if src.is_file():
                dest = package_root / dest_rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                data = src.read_bytes()
                dest.write_bytes(data)
                files[dest_rel.replace("\\", "/")] = _sha256_bytes(data)
                return
            for path in sorted(src.rglob("*")):
                if not path.is_file():
                    continue
                if any(str(path.relative_to(ROOT)).replace("\\", "/").startswith(p) for p in BACKEND_EXCLUDE_PREFIXES):
                    continue
                if path.suffix in {".pyc", ".pyo"} or "__pycache__" in path.parts:
                    continue
                rel = path.relative_to(ROOT).as_posix()
                dest = package_root / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                data = path.read_bytes()
                dest.write_bytes(data)
                files[rel] = _sha256_bytes(data)

        for item in BACKEND_INCLUDE:
            src = ROOT / item
            if src.exists():
                copy_tree(src, item if src.is_file() else item)

        # Keep a non-versioned web/ fallback for local/dev when Nginx UI split is inactive.
        if include_web_fallback and (ROOT / "web").is_dir():
            for path in sorted((ROOT / "web").rglob("*")):
                if not path.is_file() or path.name.startswith("."):
                    continue
                rel = path.relative_to(ROOT).as_posix()
                dest = package_root / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                data = path.read_bytes()
                dest.write_bytes(data)
                files[rel] = _sha256_bytes(data)

        # Reject credentials / dumps in backend package tree (.env.example remains allowed).
        for rel in list(files):
            lower = rel.lower().replace("\\", "/")
            name = Path(rel).name.lower()
            if (name.startswith(".env") and name != ".env.example") or lower.endswith(
                (".pem", ".key", ".dump", ".db", ".sqlite", ".sqlite3", ".p12", ".pfx")
            ):
                raise ValueError(f"backend package contains forbidden file: {rel}")
            if lower.endswith(".sql") and lower != "deploy/runtime-grants.sql":
                raise ValueError(f"backend package contains forbidden file: {rel}")

        manifest = {
            "kind": "backend",
            "release_id": release_id,
            "commit": commit,
            "built_at": _utc_now(),
            "api_compat": API_COMPAT_VERSION,
            "files": files,
        }
        _write_manifest(package_root / "release.manifest.json", manifest)

        zip_path = out_dir / f"sliops-backend-{release_id}.zip"
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for path in sorted(package_root.rglob("*")):
                if path.is_file():
                    zf.write(path, arcname=f"{release_id}/{path.relative_to(package_root).as_posix()}")
        sidecar = {
            "kind": "backend",
            "release_id": release_id,
            "commit": commit,
            "built_at": manifest["built_at"],
            "api_compat": API_COMPAT_VERSION,
            "artifact": zip_path.name,
            "sha256": _sha256_file(zip_path),
            "file_count": len(files),
        }
        _write_manifest(out_dir / f"sliops-backend-{release_id}.manifest.json", sidecar)
        return sidecar
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def _activate_current(releases_root: Path, dest: Path) -> None:
    """Atomic current pointer. Prefer symlink (Linux/prod); directory swap fallback for Windows dry-run."""
    current = releases_root / "current"
    tmp = releases_root / f".current-next-{os.getpid()}"
    if tmp.exists() or tmp.is_symlink():
        if tmp.is_dir() and not tmp.is_symlink():
            shutil.rmtree(tmp)
        else:
            tmp.unlink()
    try:
        tmp.symlink_to(dest.resolve(), target_is_directory=True)
        os.replace(tmp, current)
        return
    except OSError:
        if tmp.exists() or tmp.is_symlink():
            if tmp.is_symlink():
                tmp.unlink()
            elif tmp.is_dir():
                shutil.rmtree(tmp)
    # Isolated Windows validation path — production hosts use symlink activation via remote scripts.
    if current.exists() or current.is_symlink():
        if current.is_symlink():
            current.unlink()
        elif current.is_dir():
            shutil.rmtree(current)
    shutil.copytree(dest, current)


def extract_and_activate_ui(zip_path: Path, releases_root: Path, *, expected_sha256: str | None = None) -> dict:
    """Local/isolated activation mirroring remote activate-ui.sh (atomic current symlink)."""
    zip_path = Path(zip_path)
    if expected_sha256 and _sha256_file(zip_path) != expected_sha256:
        raise ValueError("UI artifact checksum mismatch")
    releases_root = Path(releases_root)
    releases_root.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as zf:
        names = zf.namelist()
        if not names:
            raise ValueError("empty UI artifact")
        release_id = names[0].split("/", 1)[0]
        dest = releases_root / release_id
        if dest.exists():
            shutil.rmtree(dest)
        # Interrupted-transfer recovery: clear stale partials for this release, extract, then rename.
        for stale in releases_root.glob(f".partial-{release_id}-*"):
            shutil.rmtree(stale, ignore_errors=True)
        partial = releases_root / f".partial-{release_id}-{os.getpid()}"
        partial.mkdir(parents=True)
        zf.extractall(partial)
        extracted = partial / release_id
        if not extracted.is_dir():
            shutil.rmtree(partial, ignore_errors=True)
            raise ValueError("UI artifact layout invalid")
        os.replace(extracted, dest)
        shutil.rmtree(partial, ignore_errors=True)
    errors = validate_ui_tree(dest)
    if errors:
        shutil.rmtree(dest, ignore_errors=True)
        raise ValueError("UI activation rejected: " + "; ".join(errors))
    _activate_current(releases_root, dest)
    return json.loads((dest / "release.manifest.json").read_text(encoding="utf-8"))


def rollback_ui(releases_root: Path, release_id: str) -> dict:
    releases_root = Path(releases_root)
    dest = releases_root / release_id
    if not dest.is_dir():
        raise FileNotFoundError(f"UI release not found: {release_id}")
    errors = validate_ui_tree(dest)
    if errors:
        raise ValueError("rollback target invalid: " + "; ".join(errors))
    _activate_current(releases_root, dest)
    return json.loads((dest / "release.manifest.json").read_text(encoding="utf-8"))


def reject_ui_with_backend_contamination(source_dir: Path) -> list[str]:
    """Scan a candidate UI source tree before packaging."""
    return validate_ui_tree(source_dir) if (source_dir / "index.html").exists() else ["index.html missing"]
