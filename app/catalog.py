"""Static reference data and configurable business policy."""

from __future__ import annotations

import os

ROLES = {"employee", "operator", "supervisor", "admin", "high_admin", "vendor_reviewer", "ap", "legal", "logistics"}
OPS = {"operator", "supervisor", "admin", "high_admin"}
MANAGE = {"supervisor", "admin", "high_admin"}
# Functional roles other employees need to see in order to assign work. Privileged roles
# (admin, high_admin, legal, supervisor) are never exposed in the shared directory.
ASSIGNABLE_ROLES = {"operator", "vendor_reviewer", "ap"}

CATEGORIES = [
    "Operations",
    "Maintenance",
    "Safety",
    "Process",
    "Communication",
    "Other",
    "Ops Preventable",
    "Non-Prev SD",
    "Field Note",
    "Customer Note",
    "Work Order",
    "Shift Change",
    "HQ-Preventable",
]
NOTES = ["Operational note", "Mandatory notice", "MOC", "Short-term ACT", "Long-term ACT", "Lessons learned", "Known issue", "Pressing point"]
HANDOVER = [
    "General notes",
    "Departing / incoming operators",
    "OOS Equipment and Devices",
    "Sub valves / bypasses",
    "Flash vessel",
    "Safety / spills",
    "Important information",
    "Upcoming activities",
    "MOCs",
    "Long-term ACT",
    "Short-term ACT",
    "Active non-routine items",
]
FORMS = {
    "equipment_request": {
        "title": "Equipment Request",
        "workspace": True,
        "fields": [
            "Equipment",
            "Business reason",
            "Needed by",
            "Location",
            "Quantity",
            "Priority",
            "Attachment notes",
        ],
    },
    "parts_request": {
        "title": "Parts / Material Request",
        "workspace": True,
        "fields": [
            "Part number",
            "Description",
            "Quantity",
            "Location",
            "Required by",
            "Priority",
            "Related work order",
            "Serial number",
            "Attachment notes",
        ],
    },
    "work_order": {
        "title": "Work Order Request",
        "workspace": True,
        "fields": [
            "Location",
            "Asset",
            "Description",
            "Priority",
            "Work order type",
            "Classification",
            "Assigned team",
            "Missing asset notes",
            "Attachment notes",
        ],
    },
    "roll_off_swap": {
        "title": "Roll Off Swap",
        "workspace": True,
        "fields": ["Location", "Container", "Requested date", "Instructions", "Priority", "Attachment notes"],
    },
    "general": {"title": "General Request", "fields": ["Subject", "Description", "Requested date"]},
    "delivery_entry": {
        "title": "Delivery Entry",
        "fields": [
            "Date of delivery",
            "Location receiving chemicals",
            "N050 gallons",
            "N075 gallons",
            "N100 gallons",
            "S300 gallons",
            "PC gallons",
            "Media delivered",
            "N100 lot number",
            "Comments",
        ],
    },
}
OPTIONAL_FORM_FIELDS = {
    "Comments",
    "N100 lot number",
    "Asset",
    "Assigned team",
    "Missing asset notes",
    "Attachment notes",
    "Related work order",
    "Serial number",
    "Required by",
    "Priority",
}
# Safety-critical forms require owner-approved exact schema and signoff before launch.
PENDING_FORMS = {"bol": "Bill of Lading", "jsa": "Job Safety Analysis (Full/Lite)", "safe_work_permit": "Safe Work Permit"}

VENDOR_SECTIONS = ["Company & Scope (1 & 5)", "Physical Address (2)", "Billing Address (3)", "Accounts Payable (4)"]


class Policy:
    """Workflow rules. Each setting is either a CONFIRMED requirement (from the December 2-3
    design decisions) or an UNRESOLVED business policy with a documented default. Unresolved
    settings are listed in docs/UNRESOLVED-REQUIREMENTS.md and can be changed per environment
    without code changes. Values are read when the application is created.
    """

    def __init__(self, env=None):
        env = os.environ if env is None else env

        def integer(name, default):
            return int(env.get(name, default))

        def items(name, default):
            return [x.strip() for x in env.get(name, default).split(",") if x.strip()]

        # CONFIRMED: a published shift has exactly three operators (drafts may be partial).
        self.shift_operators = integer("SLIOPS_SHIFT_OPERATORS", 3)
        # One to four contributors may own the four section groups; reviewer then AP.
        # Retain the catalog field for older clients; ignore the obsolete environment setting.
        self.vendor_distinct_contributors = 1
        # UNRESOLVED (shift continuity): how far back before an operator's assignment they may
        # read Shift Log history for the sites they are assigned to. 0 = only events inside the
        # assignment window (the 2.0 Corrective rule).
        self.site_history_lookback_hours = integer("SLIOPS_SITE_HISTORY_LOOKBACK_HOURS", 72)
        # UNRESOLVED: roles allowed to apply for Job Board coverage. Empty = any enrolled employee
        # may apply; the award still requires operator eligibility and supervisor approval.
        self.coverage_applicant_roles = set(items("SLIOPS_COVERAGE_APPLICANT_ROLES", ""))
        # UNRESOLVED: who may reopen a closed record (always audited, reason required).
        self.reopen_roles = set(items("SLIOPS_REOPEN_ROLES", "supervisor,admin,high_admin"))
        # UNRESOLVED: default resolution of role-assigned workflow steps when the builder doesn't choose:
        # first_responder | designated | all_approvers. Each step can override it.
        self.workflow_role_policy = env.get("SLIOPS_WORKFLOW_ROLE_POLICY", "first_responder")
        if self.workflow_role_policy not in ("first_responder", "designated", "all_approvers"):
            raise RuntimeError("SLIOPS_WORKFLOW_ROLE_POLICY must be first_responder, designated or all_approvers")
        # External notification channels delivered by the worker (in-app is always on).
        self.notify_channels = items("SLIOPS_NOTIFY_CHANNELS", "")
        # External signer portal stays off until Cyber accepts the separate boundary.
        self.external_signing = env.get("SLIOPS_EXTERNAL_SIGNING", "off").strip().lower() in ("1", "true", "on", "yes")
        self.external_token_hours = integer("SLIOPS_EXTERNAL_TOKEN_HOURS", 12)
        self.external_otp_minutes = integer("SLIOPS_EXTERNAL_OTP_MINUTES", 10)
        self.external_session_minutes = integer("SLIOPS_EXTERNAL_SESSION_MINUTES", 30)
        self.external_otp_attempts = integer("SLIOPS_EXTERNAL_OTP_ATTEMPTS", 5)
        self.external_otp_sends = integer("SLIOPS_EXTERNAL_OTP_SENDS", 5)
        if not 1 <= self.external_token_hours <= 48:
            raise RuntimeError("SLIOPS_EXTERNAL_TOKEN_HOURS must be between 1 and 48")
        if not 5 <= self.external_otp_minutes <= 30:
            raise RuntimeError("SLIOPS_EXTERNAL_OTP_MINUTES must be between 5 and 30")
        if not 5 <= self.external_session_minutes <= 120:
            raise RuntimeError("SLIOPS_EXTERNAL_SESSION_MINUTES must be between 5 and 120")
        if not 3 <= self.external_otp_attempts <= 10:
            raise RuntimeError("SLIOPS_EXTERNAL_OTP_ATTEMPTS must be between 3 and 10")
        if not 1 <= self.external_otp_sends <= 8:
            raise RuntimeError("SLIOPS_EXTERNAL_OTP_SENDS must be between 1 and 8")
