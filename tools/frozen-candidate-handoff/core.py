"""Default-off, dependency-injected frozen candidate approval handoff core.

No network, scheduler, Jira credentials, GitHub or deployment access is provided.
The caller must provide authenticated, complete read-only observations; an
unavailable observation is never equivalent to a negative or a successful scan.
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3
from types import MappingProxyType
from typing import Any, Callable, Protocol


class Hold(Exception):
    """A fixed, non-sensitive reason that prevents a handoff."""


class Retryable(Exception):
    """A transient read failure with a server-provided minimum delay in seconds."""

    def __init__(self, retry_after_seconds: int):
        self.retry_after_seconds = retry_after_seconds


def require(condition: bool, reason: str) -> None:
    if not condition:
        raise Hold(reason)


def canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def digest(value: Any) -> str:
    return sha256(canonical(value).encode()).hexdigest()


def timestamp(value: str) -> datetime:
    require(isinstance(value, str) and bool(re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z", value
    )), "invalid-time")
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise Hold("invalid-time") from None


def text(value: Any) -> bool:
    return isinstance(value, str) and bool(value) and len(value) <= 256


def sha(value: Any) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[0-9a-f]{40}", value))


def sha256sum(value: Any) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[0-9a-f]{64}", value))


class Source(Protocol):
    """Authenticated adapter contract, not an implementation.

    attest must prove ref->commit/tree, current main baseline, baseline content
    inclusion and COMPLETE net-new commit/ticket inventory, including non-ancestor
    baselines (e.g. squash promotion); unknown or partial proof must raise Hold.
    history_page must cover all issue history through upper, with stable pagination.
    observe must include authoritative current epoch/status/evidence and binding.
    """

    def attest(self, manifest: dict) -> dict: ...
    def history_page(self, issue: str, lower: str, upper: str, cursor: str | None) -> dict: ...
    def observe(self, issue: str) -> dict: ...
    def approval_binding(self, issue: str, event_id: str) -> dict: ...
    def verify_receipt(self, handoff: str, candidate: str, receipt: str) -> bool: ...


def validate_manifest(m: dict) -> None:
    require(type(m) is dict and set(m) == {
        "version", "repository", "project", "ref", "sha", "tree", "main",
        "tickets", "commits", "pull_requests", "pam",
    }, "manifest-invalid")
    require(type(m["version"]) is int and m["version"] == 1
            and all(text(m[k]) for k in ("repository", "project", "ref")),
            "manifest-invalid")
    require(m["ref"].startswith("refs/") and all(sha(m[k]) for k in ("sha", "tree", "main")),
            "manifest-invalid")
    for field in ("tickets", "commits", "pull_requests"):
        values = m[field]
        require(type(values) is list and bool(values) and values == sorted(set(values)),
                "manifest-invalid")
    require(all(text(x) for x in m["tickets"] + m["pull_requests"])
            and all(sha(x) for x in m["commits"]),
            "manifest-invalid")
    p = m["pam"]
    require(type(p) is dict and set(p) == {"verdict", "candidate", "evidence", "digest"}
            and p["verdict"] == "PASS" and p["candidate"] == m["sha"]
            and text(p["evidence"]) and sha256sum(p["digest"]), "pam-evidence-invalid")


def verify_attestation(m: dict, attestation: dict) -> None:
    """The source is a trusted read-only verification boundary, not mere ancestry."""
    require(type(attestation) is dict and attestation.get("immutable_ref") is True
            and attestation.get("baseline_content_included") is True
            and attestation.get("complete_net_new") is True and attestation == {
        "repository": m["repository"], "project": m["project"], "ref": m["ref"],
        "sha": m["sha"], "tree": m["tree"], "main": m["main"],
        "tickets": m["tickets"], "commits": m["commits"], "pull_requests": m["pull_requests"],
        "immutable_ref": True, "baseline_content_included": True, "complete_net_new": True,
        "pam_evidence_digest": m["pam"]["digest"],
    }, "repository-evidence-mismatch")


def validate_config(config: dict) -> None:
    require(type(config) is dict and set(config) == {
        "version", "roy", "evidence_status", "approved_status", "cutoff",
        "window_start_minute", "window_duration_minutes", "overlap_seconds",
        "max_pages", "max_retries", "consumed_event_ids",
    }, "config-invalid")
    require(type(config["version"]) is int and config["version"] == 1 and all(text(config[k]) for k in
            ("roy", "evidence_status", "approved_status")) and
            config["evidence_status"] != config["approved_status"], "config-invalid")
    timestamp(config["cutoff"])
    require(type(config["consumed_event_ids"]) is list and "10694" in config["consumed_event_ids"]
            and all(text(item) for item in config["consumed_event_ids"])
            and len(set(config["consumed_event_ids"])) == len(config["consumed_event_ids"]),
            "bootstrap-receipt-required")
    require(type(config["window_start_minute"]) is int and 0 <= config["window_start_minute"] < 1440
            and type(config["window_duration_minutes"]) is int
            and 1 <= config["window_duration_minutes"] <= 60
            and config["window_start_minute"] + config["window_duration_minutes"] <= 1440
            and type(config["overlap_seconds"]) is int and 0 <= config["overlap_seconds"] <= 3600
            and type(config["max_pages"]) is int and 1 <= config["max_pages"] <= 1000
            and type(config["max_retries"]) is int and 0 <= config["max_retries"] <= 5,
            "config-invalid")


def create_ledger(path: Path, config: dict) -> None:
    """Explicit bootstrap only. Opening a missing ledger never creates one."""
    require(isinstance(path, Path) and not path.exists() and not path.is_symlink(), "ledger-exists")
    validate_config(config)
    try:
        with path.open("xb"):
            pass
        path.chmod(0o600)
        db = sqlite3.connect(path, isolation_level=None)
        try:
            db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=FULL;
            BEGIN IMMEDIATE;
            CREATE TABLE metadata(id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL,
              config_hash TEXT NOT NULL, watermark TEXT NOT NULL, fence INTEGER NOT NULL,
              revision INTEGER NOT NULL);
            CREATE TABLE candidates(id TEXT PRIMARY KEY, manifest TEXT NOT NULL);
            CREATE TABLE bindings(issue TEXT NOT NULL, epoch TEXT NOT NULL, candidate TEXT NOT NULL,
              evidence TEXT NOT NULL, evidence_revision TEXT NOT NULL, bound_at TEXT NOT NULL,
              PRIMARY KEY(issue,epoch));
            CREATE TABLE events(issue TEXT NOT NULL, event_id TEXT NOT NULL, body TEXT NOT NULL,
              PRIMARY KEY(issue,event_id));
            CREATE TABLE completed_scans(candidate TEXT PRIMARY KEY, upper_bound TEXT NOT NULL);
            CREATE TABLE retry_state(candidate TEXT PRIMARY KEY, attempts INTEGER NOT NULL,
              not_before TEXT NOT NULL);
            CREATE TABLE handoffs(id TEXT PRIMARY KEY, candidate TEXT UNIQUE NOT NULL, window TEXT UNIQUE NOT NULL,
              fence INTEGER NOT NULL, state TEXT NOT NULL, events TEXT NOT NULL, attempts INTEGER NOT NULL,
              receipt TEXT);
            PRAGMA user_version=2;
            COMMIT;
            """)
            db.execute("INSERT INTO metadata VALUES(1,?,?,?,0,0)",
                       (canonical(config), digest(config), config["cutoff"]))
        finally:
            db.close()
    except (OSError, sqlite3.Error):
        raise Hold("ledger-bootstrap-failed") from None


class Core:
    def __init__(self, path: Path, config: dict, source: Source, *,
                 clock: Callable[[], str] | None = None, enabled: bool = False):
        require(enabled is True, "disabled")
        require(isinstance(path, Path) and path.is_file() and not path.is_symlink(), "ledger-missing")
        validate_config(config)
        require(callable(clock), "clock-required")
        snapshot = json.loads(canonical(config))
        stored_config = canonical(snapshot)
        snapshot["consumed_event_ids"] = tuple(snapshot["consumed_event_ids"])
        self.source, self._config, self.clock = source, MappingProxyType(snapshot), clock
        try:
            self.db = sqlite3.connect(f"file:{path}?mode=rw", uri=True, isolation_level=None,
                                      timeout=0.1)
            self.db.execute("PRAGMA foreign_keys=ON")
            self.db.execute("PRAGMA synchronous=FULL")
            require(self.db.execute("PRAGMA quick_check").fetchone()[0] == "ok", "ledger-corrupt")
            require(self.db.execute("PRAGMA user_version").fetchone()[0] == 2, "ledger-schema")
            required_tables = {"metadata", "candidates", "bindings", "events", "completed_scans",
                               "retry_state", "handoffs"}
            existing_tables = {row[0] for row in self.db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            require(required_tables <= existing_tables, "ledger-schema")
            row = self.db.execute("SELECT config,config_hash,watermark,fence,revision FROM metadata WHERE id=1").fetchone()
            require(row is not None and row[0] == stored_config and row[1] == sha256(stored_config.encode()).hexdigest(),
                    "ledger-config-mismatch")
            timestamp(row[2])
            require(all(type(n) is int and n >= 0 for n in row[3:]), "ledger-corrupt")
        except (sqlite3.Error, OSError, TypeError, IndexError):
            raise Hold("ledger-corrupt") from None

    @property
    def config(self):
        return self._config

    def close(self) -> None:
        self.db.close()

    @contextmanager
    def transaction(self):
        try:
            self.db.execute("BEGIN IMMEDIATE")
            yield
            self.db.execute("COMMIT")
        except BaseException as exc:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            if isinstance(exc, sqlite3.Error):
                raise Hold("ledger-transaction-failed") from None
            raise

    def register(self, manifest: dict, bindings: dict, now: str) -> str:
        validate_manifest(manifest)
        t = timestamp(now)
        verify_attestation(manifest, self.source.attest(manifest))
        candidate = digest(manifest)
        require(type(bindings) is dict and sorted(bindings) == manifest["tickets"], "bindings-incomplete")
        observations = {}
        for issue in manifest["tickets"]:
            b = bindings[issue]
            require(type(b) is dict and set(b) == {"epoch", "evidence_digest", "evidence_revision", "evidence_at"}
                    and text(b["epoch"]) and sha256sum(b["evidence_digest"])
                    and text(b["evidence_revision"])
                    and timestamp(b["evidence_at"]) <= t, "binding-invalid")
            o = self.source.observe(issue)
            require(type(o) is dict and o.get("conflicting_binding") is False
                    and o == {"issue": issue, "status": self.config["evidence_status"],
                    "epoch": b["epoch"], "evidence_digest": b["evidence_digest"],
                    "evidence_revision": b["evidence_revision"], "evidence_at": b["evidence_at"],
                    "candidate": candidate, "pam_digest": manifest["pam"]["digest"],
                    "binding_verified": True, "conflicting_binding": False}
                    and o.get("binding_verified") is True,
                    "binding-observation-mismatch")
            observations[issue] = b
        with self.transaction():
            old = self.db.execute("SELECT manifest FROM candidates WHERE id=?", (candidate,)).fetchone()
            require(old is None or old[0] == canonical(manifest), "candidate-conflict")
            self.db.execute("INSERT OR IGNORE INTO candidates VALUES(?,?)", (candidate, canonical(manifest)))
            for issue, b in observations.items():
                prior = self.db.execute("SELECT candidate,evidence,evidence_revision,bound_at "
                                        "FROM bindings WHERE issue=? AND epoch=?",
                                        (issue, b["epoch"])).fetchone()
                require(prior is None or prior == (candidate, b["evidence_digest"],
                                                   b["evidence_revision"], now), "binding-conflict")
                self.db.execute("INSERT OR IGNORE INTO bindings VALUES(?,?,?,?,?,?)",
                                (issue, b["epoch"], candidate, b["evidence_digest"],
                                 b["evidence_revision"], now))
            self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
        return candidate

    def scan(self, candidate: str, upper: str) -> None:
        end = timestamp(upper)
        started = timestamp(self.clock())
        require(end <= started, "scan-bound-in-future")
        row = self.db.execute("SELECT manifest FROM candidates WHERE id=?", (candidate,)).fetchone()
        require(row is not None, "candidate-missing")
        m = json.loads(row[0])
        progress = self.db.execute("SELECT upper_bound FROM completed_scans WHERE candidate=?",
                                   (candidate,)).fetchone()
        watermark = progress[0] if progress else self.config["cutoff"]
        require(end >= timestamp(watermark), "clock-regression")
        retry = self.db.execute("SELECT attempts,not_before FROM retry_state WHERE candidate=?",
                                (candidate,)).fetchone()
        if retry:
            require(retry[0] < self.config["max_retries"], "retry-exhausted")
            require(started >= timestamp(retry[1]), "retry-after-not-elapsed")
        lower = max(timestamp(self.config["cutoff"]),
                    timestamp(watermark) - timedelta(seconds=self.config["overlap_seconds"]))
        lower_text = lower.isoformat().replace("+00:00", "Z")
        collected = []
        for issue in m["tickets"]:
            cursor, cursors, ids = None, set(), set()
            for _ in range(self.config["max_pages"]):
                try:
                    page = self.source.history_page(issue, lower_text, upper, cursor)
                except Retryable as failure:
                    delay = failure.retry_after_seconds
                    require(type(delay) is int and 0 <= delay <= 86400, "retry-after-invalid")
                    received = timestamp(self.clock())
                    require(received >= started, "clock-regression")
                    with self.transaction():
                        existing = self.db.execute(
                            "SELECT attempts,not_before FROM retry_state WHERE candidate=?", (candidate,)
                        ).fetchone()
                        require(existing == retry, "stale-scan")
                        attempts = 1 if retry is None else retry[0] + 1
                        not_before = (received + timedelta(seconds=delay)).isoformat().replace("+00:00", "Z")
                        self.db.execute("INSERT INTO retry_state VALUES(?,?,?) ON CONFLICT(candidate) "
                                        "DO UPDATE SET attempts=excluded.attempts,not_before=excluded.not_before",
                                        (candidate, attempts, not_before))
                    raise Hold("retry-deferred") from None
                require(type(page) is dict and set(page) == {"events", "next", "complete"}
                        and type(page["events"]) is list and type(page["complete"]) is bool,
                        "page-invalid")
                for e in page["events"]:
                    require(type(e) is dict and set(e) == {"id", "issue", "from", "to", "actor", "at"}
                            and all(text(e[k]) for k in ("id", "issue", "from", "to", "actor"))
                            and e["issue"] == issue and lower <= timestamp(e["at"]) <= end
                            and e["id"] not in ids, "event-invalid")
                    ids.add(e["id"])
                    collected.append(e)
                if page["complete"]:
                    require(page["next"] is None, "page-invalid")
                    break
                cursor = page["next"]
                require(text(cursor) and cursor not in cursors, "pagination-incomplete")
                cursors.add(cursor)
            else:
                raise Hold("pagination-incomplete")
        with self.transaction():
            require(self.db.execute("SELECT upper_bound FROM completed_scans WHERE candidate=?",
                                    (candidate,)).fetchone() == progress, "stale-scan")
            for e in collected:
                old = self.db.execute("SELECT body FROM events WHERE issue=? AND event_id=?",
                                      (e["issue"], e["id"])).fetchone()
                require(old is None or old[0] == canonical(e), "event-conflict")
                self.db.execute("INSERT OR IGNORE INTO events VALUES(?,?,?)",
                                (e["issue"], e["id"], canonical(e)))
            self.db.execute("INSERT INTO completed_scans VALUES(?,?) ON CONFLICT(candidate) "
                            "DO UPDATE SET upper_bound=excluded.upper_bound", (candidate, upper))
            self.db.execute("DELETE FROM retry_state WHERE candidate=?", (candidate,))
            global_mark = self.db.execute("SELECT watermark FROM metadata WHERE id=1").fetchone()[0]
            if end > timestamp(global_mark):
                self.db.execute("UPDATE metadata SET watermark=? WHERE id=1", (upper,))
            self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")

    def claim(self, candidate: str, now: str) -> dict:
        current = timestamp(now)
        observed_revision = self.db.execute("SELECT revision FROM metadata WHERE id=1").fetchone()[0]
        minute = current.hour * 60 + current.minute
        start = self.config["window_start_minute"]
        require(start <= minute < start + self.config["window_duration_minutes"], "outside-window")
        row = self.db.execute("SELECT manifest FROM candidates WHERE id=?", (candidate,)).fetchone()
        require(row is not None, "candidate-missing")
        m = json.loads(row[0])
        verify_attestation(m, self.source.attest(m))
        approvals = {}
        for issue in m["tickets"]:
            b = self.db.execute("SELECT epoch,evidence,evidence_revision,bound_at "
                                "FROM bindings WHERE issue=? AND candidate=?",
                                (issue, candidate)).fetchall()
            require(len(b) == 1, "binding-missing-or-ambiguous")
            epoch, evidence, revision, bound_at = b[0]
            o = self.source.observe(issue)
            require(type(o) is dict and set(o) == {"issue", "status", "epoch", "evidence_digest",
                    "evidence_revision", "conflicting_binding", "revoked", "latest_event",
                    "history_complete_through", "candidate", "pam_digest", "binding_verified"}
                    and o["conflicting_binding"] is False and o["revoked"] is False
                    and o["binding_verified"] is True and o["candidate"] == candidate
                    and o["pam_digest"] == m["pam"]["digest"]
                    and {k: o[k] for k in ("issue", "status", "epoch", "evidence_digest", "evidence_revision",
                                           "conflicting_binding", "revoked")} ==
                    {"issue": issue, "status": self.config["approved_status"],
                    "epoch": epoch, "evidence_digest": evidence, "evidence_revision": revision,
                    "conflicting_binding": False,
                    "revoked": False} and text(o["latest_event"])
                    and timestamp(o["history_complete_through"]) >= current,
                    "approval-observation-mismatch")
            rows = [json.loads(x[0]) for x in self.db.execute(
                "SELECT body FROM events WHERE issue=?", (issue,)).fetchall()]
            rows.sort(key=lambda x: (timestamp(x["at"]), x["id"]))
            require(rows and len({x["at"] for x in rows}) == len(rows), "event-order-ambiguous")
            e = rows[-1]
            require(e["from"] == self.config["evidence_status"] and
                    e["to"] == self.config["approved_status"] and e["actor"] == self.config["roy"]
                    and e["id"] == o["latest_event"]
                    and e["id"] not in self.config["consumed_event_ids"]
                    and timestamp(e["at"]) > timestamp(bound_at)
                    and timestamp(e["at"]) > timestamp(self.config["cutoff"])
                    and timestamp(e["at"]) <= current, "approval-invalid")
            proof = self.source.approval_binding(issue, e["id"])
            require(type(proof) is dict and proof.get("verified") is True and proof == {
                "issue": issue, "event_id": e["id"], "candidate": candidate, "epoch": epoch,
                "evidence_digest": evidence, "evidence_revision": revision,
                "pam_digest": m["pam"]["digest"], "verified": True,
            }, "approval-binding-unverified")
            approvals[issue] = e["id"]
        watermark = self.db.execute("SELECT watermark FROM metadata WHERE id=1").fetchone()[0]
        scan = self.db.execute("SELECT upper_bound FROM completed_scans WHERE candidate=?", (candidate,)).fetchone()
        require(scan is not None and timestamp(scan[0]) >= current and timestamp(watermark) >= current,
                "scan-not-current")
        window = current.date().isoformat()
        handoff = digest({"version": 1, "candidate": candidate, "window": window})
        with self.transaction():
            require(self.db.execute("SELECT watermark,revision FROM metadata WHERE id=1").fetchone()
                    == (watermark, observed_revision),
                    "stale-claim")
            self.db.execute("UPDATE metadata SET fence=fence+1 WHERE id=1")
            fence = self.db.execute("SELECT fence FROM metadata WHERE id=1").fetchone()[0]
            try:
                self.db.execute("INSERT INTO handoffs VALUES(?,?,?,?,?,?,0,NULL)",
                                (handoff, candidate, window, fence, "claimed", canonical(approvals)))
            except sqlite3.IntegrityError:
                raise Hold("window-already-claimed-reconcile") from None
        return {"id": handoff, "candidate": candidate, "window": window, "fence": fence,
                "manifest": m, "events": approvals}

    def mark_ambiguous(self, handoff: str, fence: int) -> None:
        with self.transaction():
            result = self.db.execute("UPDATE handoffs SET state='ambiguous',attempts=attempts+1 "
                                     "WHERE id=? AND fence=? AND state='claimed'", (handoff, fence))
            require(result.rowcount == 1, "handoff-state-conflict")

    def inspect_handoff(self, handoff: str) -> dict:
        """Read the durable intent for external reconciliation; never deliver it."""
        require(sha256sum(handoff), "handoff-invalid")
        row = self.db.execute(
            "SELECT candidate,window,fence,state,events,attempts,receipt FROM handoffs WHERE id=?",
            (handoff,),
        ).fetchone()
        require(row is not None, "handoff-missing")
        return {"id": handoff, "candidate": row[0], "window": row[1], "fence": row[2],
                "state": row[3], "events": json.loads(row[4]), "attempts": row[5],
                "receipt": row[6]}

    def record_receipt(self, handoff: str, fence: int, receipt: str) -> None:
        require(text(receipt), "receipt-invalid")
        row = self.db.execute("SELECT candidate,state FROM handoffs WHERE id=? AND fence=?",
                              (handoff, fence)).fetchone()
        require(row is not None and row[1] == "ambiguous"
                and self.source.verify_receipt(handoff, row[0], receipt) is True,
                "receipt-unverified")
        with self.transaction():
            result = self.db.execute("UPDATE handoffs SET state='received',receipt=? "
                                     "WHERE id=? AND fence=? AND state='ambiguous'",
                                     (receipt, handoff, fence))
            require(result.rowcount == 1, "handoff-state-conflict")
