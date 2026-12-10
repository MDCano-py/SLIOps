"""Small, strict input validators shared by every domain."""

from __future__ import annotations

import math
from datetime import datetime, timezone

from fastapi import HTTPException


def fail(code: int, message: str):
    raise HTTPException(code, message)


def need(condition, message: str = "Invalid request"):
    if not condition:
        fail(422, message)


def text(value, label: str, maxlen: int = 4000, required: bool = True) -> str:
    need(isinstance(value, str), f"{label} is invalid")
    need(len(value) <= maxlen, f"{label} is too long (maximum {maxlen} characters)")
    need(not required or bool(value.strip()), f"{label} is required")
    return value.strip()


def timestamp(value) -> str:
    """Parse an ISO-8601 timestamp that carries an explicit offset; normalize to UTC."""
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (ValueError, AttributeError, TypeError):
        fail(422, "Invalid date/time")
    need(parsed.tzinfo is not None, "Timestamp must include timezone")
    return parsed.astimezone(timezone.utc).isoformat(timespec="milliseconds")


def integer(value, label: str, lo: int | None = None, hi: int | None = None) -> int:
    need(type(value) is int, f"{label} must be a whole number")
    need(lo is None or value >= lo, f"{label} must be at least {lo}")
    need(hi is None or value <= hi, f"{label} must be at most {hi}")
    return value


def number(value, label: str) -> float:
    need(type(value) in (int, float) and math.isfinite(value), f"{label} must be a number")
    return float(value)


def revision_of(body: dict) -> int:
    rev = body.get("revision")
    need(type(rev) is int and rev >= 1, "Current revision is required")
    return rev
