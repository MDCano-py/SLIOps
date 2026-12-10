"""Payload-aware duplicate-submission protection.

The browser sends an ``Idempotency-Key`` header with each create/submit attempt. The first
request claims the key inside its transaction together with a hash of the request content:

* same key, same content  -> the stored response is returned (double click, network retry);
* same key, other content -> 409, because an earlier submission may already have succeeded;
* same key, other action  -> 422.

On PostgreSQL a concurrent duplicate blocks on the primary key until the first commits.
"""

from __future__ import annotations

import json
import re

from app.core.db import digest, encode, now
from app.core.validation import fail

KEY = re.compile(r"^[A-Za-z0-9_-]{16,100}$")


class Claim:
    def __init__(self, q, actor, key, route, content):
        self.q, self.actor, self.key, self.route = q, actor, key, route
        self.replay = None
        if not key:
            return
        if not KEY.match(key):
            fail(422, "Invalid Idempotency-Key")
        request_hash = digest({"route": route, "content": content})
        inserted = q.insert_ignore(
            "idempotency",
            ("actor", "key", "route", "response", "at", "request_hash"),
            (actor, key, route, None, now(), request_hash),
        )
        if inserted:
            return
        row = q.one("SELECT route,response,request_hash FROM idempotency WHERE actor=? AND key=?", (actor, key))
        if row["route"] != route:
            fail(422, "Idempotency-Key reused for a different action")
        if row["request_hash"] and row["request_hash"] != request_hash:
            fail(409, "This key was already used for a different submission. Refresh your records before continuing.")
        if row["response"] is None:
            fail(409, "This submission is already being processed")
        self.replay = json.loads(row["response"])

    def done(self, response):
        if self.key:
            self.q.execute("UPDATE idempotency SET response=? WHERE actor=? AND key=?", (encode(response), self.actor, self.key))
        return response


def claim(q, req, actor: str, route: str, content) -> Claim:
    """``content`` is the request body that defines "the same submission"."""
    return Claim(q, actor, req.headers.get("idempotency-key", ""), route, content)
