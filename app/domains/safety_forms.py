"""Versioned BOL, JSA Full, JSA Lite and Safe Work Permit engine.

Definitions are imported and published by a High Administrator. An external
approval reference is optional. Incomplete recovered field inventories cannot be
published. Instances pin the exact published definition, renderer and hash.
"""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone

from fastapi import Request

from app.core.authorization import is_high_admin
from app.core.db import digest, encode, now, uid
from app.core.idempotency import claim
from app.core.notifications import notify
from app.core.records import audit, save
from app.core.validation import fail, need, number, revision_of, text, timestamp
from app.pdfs import signature_image

FORM_KEYS = {
    "bol": "Bill of Lading",
    "jsa_full": "JSA Full",
    "jsa_lite": "JSA Lite",
    "swp": "Safe Work Permit",
}
FIELD_TYPES = {"text", "long", "number", "date", "datetime", "yes_no", "choice"}
KEY = re.compile(r"^[a-z][a-z0-9_]{0,40}$")
SOURCE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
RENDERER = "safety-form-v1"
CONTRACT = {
    "bol": "Parties for shipper, consignee and carrier; a material line table with description, quantity, unit, container and regulated; emergency fields used when a line is regulated; at least one required signature.",
    "jsa_full": "Repeating activity, hazard and control steps; a PPE section; required issuer and worker signatures. This variant is not Lite.",
    "jsa_lite": "Activity, hazard and control as fields or a short table; a PPE section; required issuer and employee signatures; title and variant marked Lite.",
    "swp": "Issued and expiry timestamps; at least one conditional section; a required approval and a required signature. Expired permits cannot be used.",
}


def contract_gaps(definition) -> list[str]:
    gaps = []
    if not isinstance(definition, dict):
        return ["Definition must be an object"]
    key = definition.get("form_key")
    if key not in FORM_KEYS:
        gaps.append("form_key must be bol, jsa_full, jsa_lite or swp")
        return gaps
    try:
        normalized = _normalize(definition)
    except Exception as exc:
        detail = getattr(exc, "detail", None)
        if not isinstance(detail, str):
            raise
        gaps.append(detail)
        return gaps
    semantics = _semantics(normalized)
    signatures = {s["role"] for s in normalized["signatures"] if s["required"]}
    if key == "bol":
        for name in ("shipper", "consignee", "carrier"):
            if name not in semantics["fields"]:
                gaps.append(f"BOL requires a field with semantic {name}")
        if not _line_with(normalized, {"description", "quantity", "unit", "container", "regulated"}):
            gaps.append("BOL requires a material line table with description, quantity, unit, container and regulated")
        for name in ("un_number", "proper_shipping_name", "emergency_response"):
            if name not in semantics["fields"]:
                gaps.append(f"BOL requires an emergency field with semantic {name}")
        if normalized.get("variant") == "lite":
            gaps.append("BOL cannot use the Lite variant")
        if not signatures:
            gaps.append("BOL requires a signature")
    elif key == "jsa_full":
        if normalized.get("variant") == "lite" or "lite" in normalized["title"].lower():
            gaps.append("JSA Full cannot be labeled Lite")
        if not _line_with(normalized, {"activity", "hazard", "control"}):
            gaps.append("JSA Full requires an activity, hazard and control table")
        if not _has_ppe(normalized):
            gaps.append("JSA Full requires a ppe section")
        if not {"issuer", "worker"} <= signatures:
            gaps.append("JSA Full requires issuer and worker signatures")
    elif key == "jsa_lite":
        if normalized.get("variant") != "lite" or "lite" not in normalized["title"].lower():
            gaps.append("JSA Lite requires variant lite and Lite in the title")
        brief = {"activity", "hazard", "control"} <= set(semantics["fields"])
        if not brief and not _line_with(normalized, {"activity", "hazard", "control"}):
            gaps.append("JSA Lite requires activity, hazard and control fields or a short table")
        if not _has_ppe(normalized):
            gaps.append("JSA Lite requires a ppe section")
        if not {"issuer", "employee"} <= signatures:
            gaps.append("JSA Lite requires issuer and employee signatures")
    else:
        issued = semantics["fields"].get("issued_at", [])
        expires = semantics["fields"].get("expires_at", [])
        if not any(item["type"] == "datetime" and item["required"] for item in issued):
            gaps.append("Safe Work Permit requires a required datetime field issued_at")
        if not any(item["type"] == "datetime" and item["required"] for item in expires):
            gaps.append("Safe Work Permit requires a required datetime field expires_at")
        if not any(section.get("when") for section in normalized["sections"]):
            gaps.append("Safe Work Permit requires a conditional section")
        if not any(item["required"] for item in normalized["approvals"]):
            gaps.append("Safe Work Permit requires an approval")
        if not signatures:
            gaps.append("Safe Work Permit requires a signature")
    return gaps


def _has_ppe(definition) -> bool:
    return any(section["key"] == "ppe" and section["fields"] for section in definition["sections"])


def _line_with(definition, required: set[str]) -> bool:
    for section in definition["sections"]:
        repeat = section.get("repeat")
        if not repeat:
            continue
        have = {col["semantic"] for col in repeat["columns"] if col.get("semantic")}
        if required <= have:
            return True
    return False


def _semantics(definition):
    fields, columns = {}, {}
    for section in definition["sections"]:
        for field in section["fields"]:
            if field.get("semantic"):
                fields.setdefault(field["semantic"], []).append(field)
        repeat = section.get("repeat")
        if repeat:
            for col in repeat["columns"]:
                if col.get("semantic"):
                    columns.setdefault(col["semantic"], []).append(col)
    return {"fields": fields, "columns": columns}


def _normalize(definition) -> dict:
    need(isinstance(definition, dict), "Definition must be an object")
    key = definition.get("form_key")
    need(key in FORM_KEYS, "Unknown safety form")
    title = text(definition.get("title"), "Title", 160)
    variant = definition.get("variant")
    need(variant in (None, "full", "lite"), "Variant must be full, lite or omitted")
    sections = definition.get("sections")
    need(isinstance(sections, list) and 1 <= len(sections) <= 40, "Define between 1 and 40 sections")
    signatures = _roles(definition.get("signatures"), "Signature", required_key=True)
    approvals = _roles(definition.get("approvals") or [], "Approval", required_key=False)
    seen, field_keys, semantics, unconditional = set(), set(), set(), set()
    out_sections = []
    for section in sections:
        need(isinstance(section, dict), "Section is invalid")
        skey = _key(section.get("key"), "Section key")
        need(skey not in seen, f"Duplicate section {skey}")
        seen.add(skey)
        when = _when(section.get("when"))
        fields = [_field(item, field_keys, semantics) for item in section.get("fields") or []]
        repeat = _repeat(section.get("repeat"), field_keys, semantics) if section.get("repeat") is not None else None
        need(fields or repeat, f"Section {skey} needs fields or a line table")
        if when is None:
            unconditional.update(item["key"] for item in fields)
        out_sections.append(
            {
                "key": skey,
                "title": text(section.get("title"), "Section title", 160),
                "when": when,
                "fields": fields,
                "repeat": repeat,
            }
        )
    for section in out_sections:
        if section["when"]:
            need(section["when"]["field"] in unconditional, "A condition must reference an unconditional field")
    return {
        "form_key": key,
        "title": title,
        "variant": variant,
        "sections": out_sections,
        "signatures": signatures,
        "approvals": approvals,
    }


def _key(value, label) -> str:
    raw = text(value, label, 41)
    need(KEY.match(raw), f"{label} must be a short lowercase identifier")
    return raw


def _when(value):
    if value in (None, ""):
        return None
    need(isinstance(value, dict) and set(value) <= {"field", "equals"}, "Condition is invalid")
    return {"field": _key(value.get("field"), "Condition field"), "equals": text(value.get("equals"), "Condition value", 200)}


def _field(item, seen: set[str], semantics: set[str]) -> dict:
    need(isinstance(item, dict), "Field is invalid")
    key = _key(item.get("key"), "Field key")
    need(key not in seen, f"Duplicate field {key}")
    seen.add(key)
    kind = item.get("type")
    need(kind in FIELD_TYPES, f"Field {key} has an unsupported type")
    required = item.get("required")
    need(isinstance(required, bool), f"Field {key} must say whether it is required")
    semantic = item.get("semantic")
    if semantic not in (None, ""):
        semantic = _key(semantic, "Semantic")
        need(semantic not in semantics, f"Duplicate semantic {semantic}")
        semantics.add(semantic)
    else:
        semantic = None
    out = {
        "key": key,
        "label": text(item.get("label"), "Field label", 160),
        "type": kind,
        "required": required,
        "semantic": semantic,
    }
    if kind == "choice":
        options = item.get("options")
        need(isinstance(options, list) and 1 <= len(options) <= 20, f"Field {key} needs options")
        out["options"] = [text(option, f"{key} option", 120) for option in options]
        need(len(set(out["options"])) == len(out["options"]), f"Field {key} has duplicate options")
    return out


def _repeat(value, seen: set[str], semantics: set[str]):
    need(isinstance(value, dict), "Line table is invalid")
    minimum = value.get("min")
    maximum = value.get("max")
    need(type(minimum) is int and type(maximum) is int and 0 <= minimum <= maximum <= 50, "Line limits are invalid")
    columns = value.get("columns")
    need(isinstance(columns, list) and 1 <= len(columns) <= 20, "Line table needs columns")
    return {"min": minimum, "max": maximum, "columns": [_field(col, seen, semantics) for col in columns]}


def _roles(items, label, *, required_key: bool) -> list[dict]:
    need(isinstance(items, list) and len(items) <= 12, f"Invalid {label.lower()} list")
    if required_key:
        need(items, f"At least one {label.lower()} is required")
    out, seen = [], set()
    for item in items:
        need(isinstance(item, dict), f"{label} is invalid")
        role = _key(item.get("role"), f"{label} role")
        need(role not in seen, f"Duplicate {label.lower()} {role}")
        seen.add(role)
        required = item.get("required")
        need(isinstance(required, bool), f"{label} {role} must say whether it is required")
        eligible = item.get("eligible_roles") or []
        need(isinstance(eligible, list) and len(eligible) <= 8, f"{label} {role} roles are invalid")
        out.append(
            {
                "role": role,
                "label": text(item.get("label"), f"{label} label", 160),
                "required": required,
                "eligible_roles": [text(role_name, "Eligible role", 40) for role_name in eligible],
            }
        )
    return out


def _active(section, fields) -> bool:
    when = section.get("when")
    return True if not when else fields.get(when["field"]) == when["equals"]


def _coerce(field, value, strict: bool):
    label = field["label"]
    if value in (None, "") and not (strict and field["required"]):
        return "" if field["type"] in ("text", "long", "date", "datetime", "yes_no", "choice") else None
    if field["type"] in ("text", "long"):
        return text(value, label, 8000 if field["type"] == "long" else 2000, required=strict and field["required"])
    if field["type"] == "number":
        if value in (None, "") and not (strict and field["required"]):
            return None
        return number(value, label)
    if field["type"] == "date":
        raw = text(value, label, 10, required=True)
        try:
            datetime.strptime(raw, "%Y-%m-%d")
        except ValueError:
            fail(422, f"{label} must be a date")
        return raw
    if field["type"] == "datetime":
        return timestamp(value)
    if field["type"] == "yes_no":
        raw = text(value, label, 3, required=True)
        need(raw in ("yes", "no"), f"{label} must be yes or no")
        return raw
    raw = text(value, label, 120, required=True)
    need(raw in field["options"], f"{label} is not an available choice")
    return raw


def _values(definition, incoming, strict: bool) -> dict:
    need(isinstance(incoming, dict), "Form values are required")
    raw_fields = incoming.get("fields") or {}
    raw_lines = incoming.get("lines") or {}
    need(isinstance(raw_fields, dict) and isinstance(raw_lines, dict), "Form values are invalid")
    fields, lines = {}, {}
    active_keys = set()
    for section in definition["sections"]:
        active = _active(section, raw_fields)
        for field in section["fields"]:
            if not active:
                continue
            active_keys.add(field["key"])
            if field["key"] in raw_fields or (strict and field["required"]):
                fields[field["key"]] = _coerce(field, raw_fields.get(field["key"]), strict)
        repeat = section.get("repeat")
        if not repeat:
            continue
        rows = raw_lines.get(section["key"]) or []
        if not active:
            need(not rows, f"{section['title']} does not apply")
            continue
        need(isinstance(rows, list), f"{section['title']} lines are invalid")
        if strict:
            need(
                repeat["min"] <= len(rows) <= repeat["max"], f"{section['title']} needs {repeat['min']} to {repeat['max']} lines"
            )
        else:
            need(len(rows) <= repeat["max"], f"{section['title']} has too many lines")
        cleaned = []
        for row in rows:
            need(isinstance(row, dict), f"{section['title']} line is invalid")
            cleaned.append({col["key"]: _coerce(col, row.get(col["key"]), strict) for col in repeat["columns"]})
        lines[section["key"]] = cleaned
    if strict:
        _conditional_rules(definition, fields, lines)
    signers = _assignments(definition["signatures"], incoming.get("signers") or {}, "Signer", strict)
    approvers = _assignments(definition["approvals"], incoming.get("approvers") or {}, "Approver", strict)
    return {"fields": fields, "lines": lines, "signers": signers, "approvers": approvers, "active": active_keys}


def _assignments(roles, incoming, label, strict) -> dict:
    need(isinstance(incoming, dict), f"{label} assignments are invalid")
    out = {}
    allowed = {item["role"]: item for item in roles}
    for role, email in incoming.items():
        need(role in allowed, f"Unknown {label.lower()} role")
        if email in (None, ""):
            continue
        out[role] = text(email, label, 200).lower()
    if strict:
        for item in roles:
            if item["required"]:
                need(out.get(item["role"]), f"{item['label']} must be assigned")
    return out


def _conditional_rules(definition, fields, lines):
    if definition["form_key"] != "bol":
        if definition["form_key"] == "swp":
            issued = _semantic_value(definition, fields, "issued_at")
            expires = _semantic_value(definition, fields, "expires_at")
            need(issued and expires and expires > issued, "Permit expiry must be after it is issued")
        return
    for section in definition["sections"]:
        repeat = section.get("repeat")
        if not repeat:
            continue
        regulated = next((col["key"] for col in repeat["columns"] if col.get("semantic") == "regulated"), None)
        if not regulated:
            continue
        if any(row.get(regulated) == "yes" for row in lines.get(section["key"], [])):
            for semantic in ("un_number", "proper_shipping_name", "emergency_response"):
                need(
                    _semantic_value(definition, fields, semantic),
                    "Regulated material requires identification and emergency response",
                )


def _semantic_value(definition, fields, semantic):
    for section in definition["sections"]:
        for field in section["fields"]:
            if field.get("semantic") == semantic:
                return fields.get(field["key"]) or ""
    return ""


def _snapshot(row, definition) -> dict:
    return {
        "form_key": row["form_key"],
        "variant": definition.get("variant"),
        "schema_id": row["id"],
        "schema_version": row["version"],
        "schema_hash": row["source_hash"],
        "approval_reference": row["approval_reference"],
        "renderer": RENDERER,
        "definition": definition,
        "source_label": row["source_label"],
    }


def _audience(owner, values) -> list[str]:
    return sorted(set([owner, *values["signers"].values(), *values["approvers"].values()]))


def _check_people(ctx, q, definition, values, owner):
    for item in definition["signatures"]:
        email = values["signers"].get(item["role"])
        if not email:
            continue
        ctx.users_valid(q, [email], label=item["label"], role_any=item["eligible_roles"] or None)
    for item in definition["approvals"]:
        email = values["approvers"].get(item["role"])
        if not email:
            continue
        need(email != owner, "The requester cannot approve this form")
        need(email not in values["signers"].values(), "A signer cannot approve the same form")
        ctx.users_valid(q, [email], label=item["label"], role_any=item["eligible_roles"] or None)


def _apply_phase(definition, payload) -> str:
    required_signed = all(item["role"] in payload["signed"] for item in definition["signatures"] if item["required"])
    if not required_signed:
        return "pending_signatures"
    required_approved = all(
        payload["decisions"].get(item["role"], {}).get("decision") == "approve"
        for item in definition["approvals"]
        if item["required"]
    )
    return "approved" if required_approved else "pending_approval"


def _notify_phase(ctx, q, record):
    payload = record["payload"]
    if record["state"] == "pending_signatures":
        for role, email in payload["signers"].items():
            if role not in payload["signed"]:
                notify(
                    q,
                    email,
                    record["id"],
                    "Signature required: " + record["title"],
                    kind="safety_form",
                    dedupe=f"safety-sign:{record['id']}:{record['revision']}:{role}",
                    channels=ctx.policy.notify_channels,
                )
    elif record["state"] == "pending_approval":
        for role, email in payload["approvers"].items():
            if payload["decisions"].get(role, {}).get("decision") != "approve":
                notify(
                    q,
                    email,
                    record["id"],
                    "Approval required: " + record["title"],
                    kind="safety_form",
                    dedupe=f"safety-approve:{record['id']}:{record['revision']}:{role}",
                    channels=ctx.policy.notify_channels,
                )


def _load_schema(q, sid, *, published=False):
    row = q.one("SELECT * FROM form_schemas WHERE id=?", (sid,))
    need(row, "Safety form definition was not found")
    if published:
        need(row["status"] == "published", "This safety form revision is not active")
    definition = json.loads(row["definition"])
    need(digest(definition) == row["source_hash"], "Safety form definition integrity failure")
    return row, definition


def _present_schema(row) -> dict:
    return {
        "id": row["id"],
        "form_key": row["form_key"],
        "version": row["version"],
        "status": row["status"],
        "title": row["title"],
        "definition": json.loads(row["definition"]),
        "source_label": row["source_label"],
        "source_hash": row["source_hash"],
        "approval_reference": row["approval_reference"],
        "created_at": row["created_at"],
        "published_at": row["published_at"],
    }


def register(api, ctx):
    db = ctx.db

    def admin(q, req):
        user = ctx.actor(q, req)
        if not is_high_admin(user):
            fail(403, "High Administrator required")
        return user

    @api.get("/api/safety-forms/contract")
    def form_contract(req: Request):
        with db.tx() as q:
            ctx.actor(q, req)
            return {"forms": FORM_KEYS, "contract": CONTRACT, "renderer": RENDERER}

    @api.post("/api/safety-forms/validate-schema")
    def validate_schema(req: Request, b: dict):
        with db.tx() as q:
            admin(q, req)
            gaps = contract_gaps(b.get("definition"))
            return {"ok": not gaps, "gaps": gaps}

    @api.get("/api/safety-forms/schemas")
    def schemas(req: Request):
        with db.tx() as q:
            user = ctx.actor(q, req)
            if is_high_admin(user):
                rows = q.all("SELECT * FROM form_schemas ORDER BY form_key, version DESC")
            else:
                rows = q.all("SELECT * FROM form_schemas WHERE status='published' ORDER BY form_key, version DESC")
            return {"items": [_present_schema(row) for row in rows]}

    @api.get("/api/safety-forms/libraries")
    def libraries(req: Request):
        with db.tx() as q:
            ctx.actor(q, req)
            from app.safety_definitions import SOURCE_SHA256, library

            return {
                "source_sha256": SOURCE_SHA256,
                "activities": library("jsa_activity_library.json"),
                "presets": library("jsa_presets.json"),
                "bol_chemicals": library("bol_chemicals.json"),
                "bol_containers": library("bol_containers.json"),
                "bol_destinations": library("bol_destinations.json"),
                "activation": "libraries are recoverable reference content; form publication still requires an approval reference",
            }

    @api.post("/api/safety-forms/schemas/import-recovered")
    def import_recovered(req: Request, b: dict | None = None):
        """Import recovered WOS definitions; activate missing forms on explicit admin request."""
        from app.safety_definitions import recovered_definitions

        activate = (b or {}).get("activate", False)
        need(type(activate) is bool, "Invalid activation request")
        with db.tx(True) as q:
            user = admin(q, req)
            held = claim(q, req, user["email"], "safety.recovered", b or {})
            if held.replay:
                return held.replay
            imported = []
            for package in recovered_definitions():
                gaps = contract_gaps(package["definition"])
                need(not gaps, f"{package['form_key']} recovered definition failed contract: " + "; ".join(gaps))
                definition = _normalize(package["definition"])
                key = definition["form_key"]
                q.lock(f"form-schema:{key}")
                # Never replace an already published custom version during bulk activation.
                if activate:
                    active = q.one("SELECT * FROM form_schemas WHERE form_key=? AND status='published'", (key,))
                    if active:
                        imported.append(_present_schema(active))
                        continue
                existing = q.one(
                    "SELECT * FROM form_schemas WHERE form_key=? AND source_hash=? AND status IN ('draft','published') ORDER BY version DESC LIMIT 1",
                    (key, digest(definition)),
                )
                if existing:
                    if activate and existing["status"] == "draft":
                        q.execute(
                            "UPDATE form_schemas SET status='published', published_by=?, published_at=? WHERE id=?",
                            (user["email"], now(), existing["id"]),
                        )
                        audit(q, user["email"], "safety_schema.publish", existing["id"], {"method": "administrator-activation", "version": existing["version"]})
                        existing = q.one("SELECT * FROM form_schemas WHERE id=?", (existing["id"],))
                    imported.append(_present_schema(existing))
                    continue
                version = q.one("SELECT COALESCE(MAX(version),0) AS v FROM form_schemas WHERE form_key=?", (key,))["v"] + 1
                sid = uid()
                at = now()
                q.execute(
                    "INSERT INTO form_schemas VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        sid,
                        key,
                        version,
                        "draft",
                        definition["title"],
                        encode(definition),
                        package["source_label"],
                        digest(definition),
                        None,
                        user["email"],
                        at,
                        None,
                        None,
                    ),
                )
                audit(
                    q,
                    user["email"],
                    "safety_schema.import_recovered",
                    sid,
                    {
                        "form_key": key,
                        "version": version,
                        "source_label": package["source_label"],
                        "filename": package["filename"],
                    },
                )
                if activate:
                    q.execute(
                        "UPDATE form_schemas SET status='published', published_by=?, published_at=? WHERE id=?",
                        (user["email"], now(), sid),
                    )
                    audit(q, user["email"], "safety_schema.publish", sid, {"method": "administrator-activation", "version": version})
                imported.append(_present_schema(q.one("SELECT * FROM form_schemas WHERE id=?", (sid,))))
            return held.done({"items": imported, "note": "Available forms activated." if activate else "Drafts imported for administrator review."})

    @api.post("/api/safety-forms/schemas")
    def import_schema(req: Request, b: dict):
        with db.tx(True) as q:
            user = admin(q, req)
            held = claim(q, req, user["email"], "safety.schema", b)
            if held.replay:
                return held.replay
            source = text(b.get("source_label"), "Source label", 80)
            need(SOURCE.match(source), "Source label must be a short lowercase reference")
            gaps = contract_gaps(b.get("definition"))
            need(not gaps, "Definition does not meet the form contract: " + "; ".join(gaps))
            definition = _normalize(b["definition"])
            key = definition["form_key"]
            q.lock(f"form-schema:{key}")
            version = q.one("SELECT COALESCE(MAX(version),0) AS v FROM form_schemas WHERE form_key=?", (key,))["v"] + 1
            row = {
                "id": uid(),
                "form_key": key,
                "version": version,
                "status": "draft",
                "title": definition["title"],
                "definition": definition,
                "source_label": source,
                "source_hash": digest(definition),
                "approval_reference": None,
                "created_by": user["email"],
                "created_at": now(),
                "published_by": None,
                "published_at": None,
            }
            q.execute(
                "INSERT INTO form_schemas VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    row["id"],
                    key,
                    version,
                    "draft",
                    row["title"],
                    encode(definition),
                    source,
                    row["source_hash"],
                    None,
                    user["email"],
                    row["created_at"],
                    None,
                    None,
                ),
            )
            audit(
                q, user["email"], "safety_schema.import", row["id"], {"form_key": key, "version": version, "source_label": source}
            )
            return held.done(_present_schema({**row, "definition": encode(definition)}))

    @api.post("/api/safety-forms/schemas/{sid}/publish")
    def publish_schema(req: Request, sid: str, b: dict):
        reference = text(b.get("approval_reference") or "", "Optional reference", 120, False) or None
        need(reference is None or len(reference) >= 8, "Optional reference must contain at least 8 characters")
        with db.tx(True) as q:
            user = admin(q, req)
            row, _definition = _load_schema(q, sid)
            need(row["status"] == "draft", "Only a draft definition can be published")
            need(
                row["source_label"] not in {"recovered-inventory"},
                "Recovered field inventory cannot be published as an approved form",
            )
            need(not contract_gaps(_definition), "Form definition does not meet its required contract")
            q.lock(f"form-schema:{row['form_key']}")
            at = now()
            q.execute(
                "UPDATE form_schemas SET status='retired' WHERE form_key=? AND status='published' AND id<>?",
                (row["form_key"], sid),
            )
            q.execute(
                "UPDATE form_schemas SET status='published', approval_reference=?, published_by=?, published_at=? WHERE id=?",
                (reference, user["email"], at, sid),
            )
            audit(q, user["email"], "safety_schema.publish", sid, {"approval_reference": reference, "version": row["version"]})
            return _present_schema(q.one("SELECT * FROM form_schemas WHERE id=?", (sid,)))

    @api.post("/api/safety-forms/schemas/{sid}/retire")
    def retire_schema(req: Request, sid: str, b: dict):
        reason = text(b.get("reason"), "Reason", 1000)
        with db.tx(True) as q:
            user = admin(q, req)
            row, _definition = _load_schema(q, sid)
            need(row["status"] == "published", "Only a published definition can be retired")
            q.execute("UPDATE form_schemas SET status='retired' WHERE id=?", (sid,))
            audit(q, user["email"], "safety_schema.retire", sid, {"reason": reason})
            return {"ok": True}

    def compose(q, owner, schema_row, definition, body, strict, extra=None):
        values = _values(definition, body.get("values") or {}, strict)
        _check_people(ctx, q, definition, values, owner)
        payload = {
            **_snapshot(schema_row, definition),
            "fields": values["fields"],
            "lines": values["lines"],
            "signers": values["signers"],
            "approvers": values["approvers"],
            "signed": {},
            "decisions": {},
        }
        if extra:
            payload.update(extra)
        return values, payload

    @api.post("/api/safety-forms")
    def create(req: Request, b: dict):
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            held = claim(q, req, user["email"], "safety.create", b)
            if held.replay:
                return held.replay
            row, definition = _load_schema(q, b.get("schema_id"), published=True)
            title = text(b.get("title") or definition["title"], "Title", 200)
            _values_out, payload = compose(q, user["email"], row, definition, b, False)
            record = save(q, user["email"], "safety_form", title, payload, _audience(user["email"], _values_out), "draft")
            audit(
                q, user["email"], "safety_form.create", record["id"], {"schema_id": row["id"], "schema_version": row["version"]}
            )
            return held.done(record)

    @api.put("/api/safety-forms/{rid}")
    def update(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            current = ctx.get(q, rid, user, rev, lock=True)
            need(current["kind"] == "safety_form", "Not a safety form")
            need(current["state"] in ("draft", "returned"), "Only a draft or returned form can be edited")
            need(current["owner"] == user["email"] or is_high_admin(user), "Only the owner can edit this draft")
            definition = current["payload"]["definition"]
            schema_row = {
                "id": current["payload"]["schema_id"],
                "form_key": current["payload"]["form_key"],
                "version": current["payload"]["schema_version"],
                "source_hash": current["payload"]["schema_hash"],
                "approval_reference": current["payload"]["approval_reference"],
                "source_label": current["payload"]["source_label"],
            }
            values, payload = compose(q, current["owner"], schema_row, definition, b, False)
            payload["signed"] = {}
            payload["decisions"] = {}
            return save(
                q, user["email"], "safety_form", current["title"], payload, _audience(current["owner"], values), "draft", current
            )

    def _sign_now(q, user, definition, payload, body):
        roles = body.get("sign_roles") or []
        need(isinstance(roles, list), "Signature roles are invalid")
        if not roles:
            return
        need(body.get("consent") is True, "Explicit signing consent required")
        method = body.get("method") or "electronic"
        need(method in ("electronic", "drawn", "saved"), "Invalid signature method")
        image_key = None
        if method == "drawn":
            image = signature_image(body.get("image", ""))
            image_key = ctx.objects.put(image, "png")
        elif method == "saved":
            template = q.one("SELECT object_key,sha256 FROM signature_templates WHERE email=?", (user["email"],))
            need(template, "No saved signature")
            image = ctx.objects.get(template["object_key"])
            need(hashlib.sha256(image).hexdigest() == template["sha256"], "Signature integrity failure")
            image_key = template["object_key"]
        at = now()
        for role in roles:
            need(
                role in payload["signers"] and payload["signers"][role] == user["email"], "You are not assigned to that signature"
            )
            payload["signed"][role] = {
                "at": at,
                "by": user["email"],
                "name": user["name"],
                "method": method,
                "consent": True,
                "image_key": image_key,
            }

    @api.post("/api/safety-forms/{rid}/submit")
    def submit(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            held = claim(q, req, user["email"], "safety.submit", {**b, "id": rid})
            if held.replay:
                return held.replay
            current = ctx.get(q, rid, user, rev, lock=True)
            need(current["kind"] == "safety_form" and current["state"] in ("draft", "returned"), "Only a draft can be submitted")
            need(current["owner"] == user["email"], "Only the owner can submit")
            schema_row, _live = _load_schema(q, current["payload"]["schema_id"], published=True)
            definition = current["payload"]["definition"]
            need(digest(definition) == schema_row["source_hash"], "Safety form definition integrity failure")
            pinned = {
                "id": schema_row["id"],
                "form_key": schema_row["form_key"],
                "version": schema_row["version"],
                "source_hash": schema_row["source_hash"],
                "approval_reference": schema_row["approval_reference"],
                "source_label": schema_row["source_label"],
            }
            values, payload = compose(
                q, current["owner"], pinned, definition, {"values": b.get("values") or _current_values(current)}, True
            )
            payload["signed"] = {}
            payload["decisions"] = {}
            _sign_now(q, user, definition, payload, b)
            state = _apply_phase(definition, payload)
            record = save(
                q, user["email"], "safety_form", current["title"], payload, _audience(current["owner"], values), state, current
            )
            audit(q, user["email"], "safety_form.submit", rid, {"revision": record["revision"], "state": state})
            _notify_phase(ctx, q, record)
            return held.done(record)

    @api.post("/api/safety-forms/{rid}/sign")
    def sign(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        role = _key(b.get("role"), "Signature role")
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            current = ctx.get(q, rid, user, rev, lock=True)
            need(
                current["kind"] == "safety_form" and current["state"] == "pending_signatures",
                "This form is not awaiting your signature",
            )
            need(b.get("consent") is True, "Explicit signing consent required")
            payload = dict(current["payload"])
            need(payload["signers"].get(role) == user["email"], "You are not assigned to that signature")
            need(role not in payload["signed"], "This signature is already recorded")
            body = {**b, "sign_roles": [role]}
            _sign_now(q, user, payload["definition"], payload, body)
            state = _apply_phase(payload["definition"], payload)
            record = save(q, user["email"], "safety_form", current["title"], payload, current["audience"], state, current)
            audit(q, user["email"], "safety_form.sign", rid, {"role": role, "revision": record["revision"]})
            _notify_phase(ctx, q, record)
            return record

    @api.post("/api/safety-forms/{rid}/decide")
    def decide(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        role = _key(b.get("role"), "Approval role")
        decision = b.get("decision")
        need(decision in ("approve", "return"), "Decision must approve or return the form")
        comment = text(b.get("comment"), "Comment", 2000, required=decision == "return")
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            current = ctx.get(q, rid, user, rev, lock=True)
            need(
                current["kind"] == "safety_form" and current["state"] == "pending_approval", "This form is not awaiting approval"
            )
            payload = dict(current["payload"])
            need(payload["approvers"].get(role) == user["email"], "You are not the assigned approver")
            need(role not in payload["decisions"], "This approval is already recorded")
            payload["decisions"] = dict(payload["decisions"])
            payload["decisions"][role] = {
                "decision": decision,
                "at": now(),
                "by": user["email"],
                "name": user["name"],
                "comment": comment,
            }
            if decision == "return":
                state = "returned"
                notify(
                    q,
                    current["owner"],
                    rid,
                    "Returned: " + current["title"],
                    kind="safety_form",
                    dedupe=f"safety-return:{rid}:{rev}",
                    channels=ctx.policy.notify_channels,
                )
            else:
                state = _apply_phase(payload["definition"], payload)
            record = save(q, user["email"], "safety_form", current["title"], payload, current["audience"], state, current)
            audit(
                q, user["email"], "safety_form.decide", rid, {"role": role, "decision": decision, "revision": record["revision"]}
            )
            if state == "pending_approval":
                _notify_phase(ctx, q, record)
            return record

    @api.post("/api/safety-forms/{rid}/amend")
    def amend(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        reason = text(b.get("reason"), "Amendment reason", 1000)
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            current = ctx.get(q, rid, user, rev, lock=True)
            need(current["kind"] == "safety_form" and current["state"] in ("approved", "returned"), "This form cannot be amended")
            need(current["owner"] == user["email"] or is_high_admin(user), "Amendment access denied")
            definition = current["payload"]["definition"]
            pinned = {
                k: current["payload"][k]
                for k in ("schema_id", "form_key", "schema_version", "schema_hash", "approval_reference", "source_label")
            }
            pinned = {
                "id": pinned["schema_id"],
                "form_key": pinned["form_key"],
                "version": pinned["schema_version"],
                "source_hash": pinned["schema_hash"],
                "approval_reference": pinned["approval_reference"],
                "source_label": pinned["source_label"],
            }
            values, payload = compose(
                q,
                current["owner"],
                pinned,
                definition,
                b,
                True,
                extra={"amendment": {"reason": reason, "by": user["email"], "at": now(), "supersedes": rev}},
            )
            payload["signed"] = {}
            payload["decisions"] = {}
            _sign_now(q, user, definition, payload, b)
            state = _apply_phase(definition, payload)
            record = save(
                q, user["email"], "safety_form", current["title"], payload, _audience(current["owner"], values), state, current
            )
            audit(
                q, user["email"], "safety_form.amend", rid, {"reason": reason, "supersedes": rev, "revision": record["revision"]}
            )
            _notify_phase(ctx, q, record)
            return record

    @api.post("/api/safety-forms/{rid}/archive")
    def archive(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        reason = text(b.get("reason"), "Reason", 1000)
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            current = ctx.get(q, rid, user, rev, lock=True)
            need(current["kind"] == "safety_form", "Not a safety form")
            need(current["owner"] == user["email"] or is_high_admin(user), "Archive access denied")
            need(current["state"] != "archived", "This form is already archived")
            payload = dict(current["payload"])
            payload["archive"] = {"by": user["email"], "at": now(), "reason": reason}
            record = save(q, user["email"], "safety_form", current["title"], payload, current["audience"], "archived", current)
            audit(q, user["email"], "safety_form.archive", rid, {"reason": reason, "revision": record["revision"]})
            return record

    @api.post("/api/safety-forms/{rid}/use")
    def use(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        expired_now = False
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            current = ctx.get(q, rid, user, rev, lock=True)
            need(
                current["kind"] == "safety_form" and current["payload"]["form_key"] == "swp",
                "This record is not a safe work permit",
            )
            if current["state"] == "expired":
                expired_now = True
            elif current["state"] != "approved":
                fail(422, "Only an approved permit can be used")
            else:
                expires = _semantic_value(current["payload"]["definition"], current["payload"]["fields"], "expires_at")
                if datetime.fromisoformat(expires) <= datetime.now(timezone.utc):
                    save(
                        q,
                        user["email"],
                        "safety_form",
                        current["title"],
                        dict(current["payload"]),
                        current["audience"],
                        "expired",
                        current,
                    )
                    audit(q, user["email"], "safety_form.expire", rid, {"revision": rev})
                    expired_now = True
                else:
                    audit(q, user["email"], "safety_form.use", rid, {"revision": current["revision"]})
                    return {"ok": True, "revision": current["revision"], "expires": expires}
        if expired_now:
            fail(422, "This permit has expired and cannot be used")


def _current_values(record) -> dict:
    payload = record["payload"]
    return {
        "fields": payload["fields"],
        "lines": payload["lines"],
        "signers": payload["signers"],
        "approvers": payload["approvers"],
    }


def published_catalog(q) -> list[dict]:
    return [
        _present_schema(row)
        for row in q.all("SELECT * FROM form_schemas WHERE status='published' ORDER BY form_key, version DESC")
    ]
