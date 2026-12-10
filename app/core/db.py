"""Database access: connection handling, transactions, scoped locking and migrations.

Production uses PostgreSQL through a connection pool. The isolated test constructor
uses SQLite. Concurrency is controlled per resource instead of with one global lock:

* Rows being modified are loaded with ``SELECT ... FOR UPDATE`` (``Query.one(..., lock=True)``).
* Invariants that span several rows (e.g. "an operator cannot hold two overlapping
  shifts") take a named transaction-scoped advisory lock (``Query.lock(name)``), so only
  writers touching the same invariant wait for each other.

An employee signing an NDA therefore never waits on an operator submitting a Shift Log.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
import zlib
from contextlib import contextmanager
from datetime import datetime, timezone


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def uid() -> str:
    return str(uuid.uuid4())


def encode(value) -> str:
    """Canonical JSON used for storage and hashing (stable key order, no NaN)."""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(value) -> str:
    return hashlib.sha256(encode(value).encode()).hexdigest()


class DB:
    def __init__(self, dsn: str | None = None, *, test_path: str | None = None, pool_size: int = 10):
        if test_path is None and not dsn:
            raise RuntimeError("DATABASE_URL required; no production SQLite fallback")
        self.dsn = dsn
        self.test_path = test_path
        self.sqlite = test_path is not None
        self._pool = None
        self._pool_size = pool_size

    def _pg_pool(self):
        if self._pool is None:
            from psycopg.rows import dict_row
            from psycopg_pool import ConnectionPool

            self._pool = ConnectionPool(
                self.dsn,
                min_size=1,
                max_size=self._pool_size,
                kwargs={"row_factory": dict_row, "autocommit": False},
                open=True,
            )
        return self._pool

    def close(self):
        if self._pool is not None:
            self._pool.close()
            self._pool = None

    @contextmanager
    def tx(self, write: bool = False):
        """Run one transaction. ``write=True`` is required for any statement that modifies data."""
        if self.sqlite:
            con = sqlite3.connect(self.test_path, timeout=15, isolation_level=None)
            con.row_factory = sqlite3.Row
            con.execute("PRAGMA foreign_keys=ON")
            con.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            try:
                yield Query(con, True, write)
                con.execute("COMMIT")
            except BaseException:
                con.execute("ROLLBACK")
                raise
            finally:
                con.close()
            return
        with self._pg_pool().connection() as con:
            if not write:
                con.execute("SET TRANSACTION READ ONLY")
            # The pool's context manager commits on success and rolls back on error.
            yield Query(con, False, write)

    # ------------------------------------------------------------------ migrations
    def initialize(self):
        from app.core.schema import MIGRATIONS

        with self.tx(True) as q:
            q.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied TEXT NOT NULL)")
            q.lock("schema-migrations")
            done = {r["version"] for r in q.all("SELECT version FROM schema_migrations")}
            for version, step in MIGRATIONS:
                if version in done:
                    continue
                step(q)
                q.execute("INSERT INTO schema_migrations VALUES (?,?)", (version, now()))
        return self


class Query:
    def __init__(self, con, sqlite: bool, write: bool):
        self.con = con
        self.sqlite = sqlite
        self.write = write

    def execute(self, sql: str, args=()):
        return self.con.execute(sql if self.sqlite else sql.replace("?", "%s"), args)

    def one(self, sql: str, args=(), *, lock: bool = False):
        if lock and not self.sqlite:
            sql += " FOR UPDATE"
        row = self.execute(sql, args).fetchone()
        return dict(row) if row else None

    def all(self, sql: str, args=()):
        return [dict(r) for r in self.execute(sql, args).fetchall()]

    def lock(self, name: str):
        """Transaction-scoped named lock for cross-row invariants.

        SQLite write transactions are already serialized by BEGIN IMMEDIATE, so this is a no-op there.
        """
        if self.sqlite:
            return
        key = zlib.crc32(name.encode()) - 2**31
        self.execute("SELECT pg_advisory_xact_lock(?)", (key,))

    def insert_ignore(self, table: str, columns: tuple[str, ...], values: tuple) -> bool:
        """Insert unless a unique constraint already holds the row. Returns True when inserted."""
        cols = ",".join(columns)
        marks = ",".join("?" for _ in columns)
        cur = self.execute(f"INSERT INTO {table} ({cols}) VALUES ({marks}) ON CONFLICT DO NOTHING", values)
        return cur.rowcount == 1
