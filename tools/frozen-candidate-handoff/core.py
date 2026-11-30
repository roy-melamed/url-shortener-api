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

    def attest(self, manifest: dict, as_of: str | None = None) -> dict: ...
    def history_page(self, issue: str, lower: str, upper: str, cursor: str | None) -> dict: ...
    def observe(self, issue: str, as_of: str | None = None) -> dict: ...
    def approval_binding(self, issue: str, event_id: str, as_of: str) -> dict: ...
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


def verify_attestation(m: dict, attestation: dict, as_of: str | None = None) -> None:
    """The source is a trusted read-only verification boundary, not mere ancestry."""
    expected = {
        "repository": m["repository"], "project": m["project"], "ref": m["ref"],
        "sha": m["sha"], "tree": m["tree"], "main": m["main"],
        "tickets": m["tickets"], "commits": m["commits"], "pull_requests": m["pull_requests"],
        "immutable_ref": True, "baseline_content_included": True, "complete_net_new": True,
        "pam_evidence_digest": m["pam"]["digest"],
    }
    if as_of is not None:
        timestamp(as_of)
        expected["as_of"] = as_of
    require(type(attestation) is dict and attestation.get("immutable_ref") is True
            and attestation.get("baseline_content_included") is True
            and attestation.get("complete_net_new") is True and attestation == expected,
            "repository-evidence-mismatch")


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
              revision INTEGER NOT NULL, last_clock TEXT);
            CREATE TABLE candidates(id TEXT PRIMARY KEY, manifest TEXT NOT NULL);
            CREATE TABLE bindings(issue TEXT NOT NULL, epoch TEXT NOT NULL, candidate TEXT NOT NULL,
              evidence TEXT NOT NULL, evidence_revision TEXT NOT NULL, bound_at TEXT NOT NULL,
              PRIMARY KEY(issue,epoch));
            CREATE TABLE events(issue TEXT NOT NULL, event_id TEXT NOT NULL, body TEXT NOT NULL,
              PRIMARY KEY(issue,event_id));
            CREATE TABLE completed_scans(candidate TEXT PRIMARY KEY, upper_bound TEXT NOT NULL);
            CREATE TABLE retry_state(candidate TEXT PRIMARY KEY, attempts INTEGER NOT NULL,
              not_before TEXT NOT NULL);
            CREATE TABLE source_gate(id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT,
              generation INTEGER NOT NULL, failures INTEGER NOT NULL, not_before TEXT,
              uncertain INTEGER NOT NULL CHECK(uncertain IN (0,1)));
            CREATE TABLE source_attempts(id TEXT PRIMARY KEY, generation INTEGER UNIQUE NOT NULL,
              kind TEXT NOT NULL, candidate TEXT, started TEXT NOT NULL, outcome TEXT NOT NULL, result TEXT);
            CREATE TABLE source_reports(attempt TEXT NOT NULL, report TEXT NOT NULL,
              PRIMARY KEY(attempt,report));
            INSERT INTO source_gate VALUES(1,NULL,0,0,NULL,0);
            CREATE TABLE handoffs(id TEXT PRIMARY KEY, candidate TEXT UNIQUE NOT NULL, window TEXT UNIQUE NOT NULL,
              fence INTEGER NOT NULL, state TEXT NOT NULL, events TEXT NOT NULL, attempts INTEGER NOT NULL,
              receipt TEXT, as_of TEXT NOT NULL, decision_at TEXT NOT NULL, window_end TEXT NOT NULL);
            PRAGMA user_version=4;
            COMMIT;
            """)
            db.execute("INSERT INTO metadata VALUES(1,?,?,?,0,0,NULL)",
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
            require(self.db.execute("PRAGMA user_version").fetchone()[0] == 4, "ledger-schema")
            required_tables = {"metadata", "candidates", "bindings", "events", "completed_scans",
                               "retry_state", "handoffs", "source_gate", "source_attempts",
                               "source_reports"}
            existing_tables = {row[0] for row in self.db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            require(required_tables <= existing_tables, "ledger-schema")
            row = self.db.execute("SELECT config,config_hash,watermark,fence,revision FROM metadata WHERE id=1").fetchone()
            require(row is not None and row[0] == stored_config and row[1] == sha256(stored_config.encode()).hexdigest(),
                    "ledger-config-mismatch")
            timestamp(row[2])
            require(all(type(n) is int and n >= 0 for n in row[3:]), "ledger-corrupt")
            last_clock = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
            if last_clock is not None:
                timestamp(last_clock)
            gate = self.db.execute(
                "SELECT owner,generation,failures,not_before,uncertain FROM source_gate WHERE id=1"
            ).fetchone()
            require(gate is not None and type(gate[1]) is int and gate[1] >= 0
                    and type(gate[2]) is int and gate[2] >= 0 and gate[4] in (0, 1)
                    and (gate[0] is None or sha256sum(gate[0])), "ledger-corrupt")
            if gate[3] is not None:
                timestamp(gate[3])
            require((gate[2] == 0) == (gate[3] is None), "ledger-corrupt")
            inflight = self.db.execute(
                "SELECT id,generation FROM source_attempts WHERE outcome='in-flight'"
            ).fetchall()
            require(inflight == ([] if gate[0] is None else [(gate[0], gate[1])]),
                    "ledger-corrupt")
            invalid_attempts = self.db.execute(
                "SELECT count(*) FROM source_attempts "
                "WHERE kind NOT IN ('scan','claim','register','receipt') "
                "OR outcome NOT IN ('in-flight','success','rejected','failure') "
                "OR generation < 1 OR generation > ? "
                "OR (outcome='in-flight' AND result IS NOT NULL) "
                "OR (outcome<>'in-flight' AND result IS NULL)", (gate[1],)
            ).fetchone()[0]
            require(invalid_attempts == 0, "ledger-corrupt")
            if gate[0] is not None:
                owner = self.db.execute("SELECT generation,outcome FROM source_attempts WHERE id=?",
                                        (gate[0],)).fetchone()
                require(owner == (gate[1], "in-flight"), "ledger-corrupt")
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

    def reserve_source(self, kind: str, *, candidate: str | None = None) -> tuple[str, int]:
        """Persist one owner before any read against the shared source scope."""
        require(kind in {"scan", "register", "claim", "receipt"}, "source-kind-invalid")
        require((kind in {"scan", "claim"} and sha256sum(candidate))
                or (kind in {"register", "receipt"} and candidate is None),
                "source-candidate-invalid")
        denial = None
        with self.transaction():
            now = self.clock()
            current = timestamp(now)
            owner, generation, failures, not_before, uncertain = self.db.execute(
                "SELECT owner,generation,failures,not_before,uncertain FROM source_gate WHERE id=1"
            ).fetchone()
            last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
            if last is not None and current < timestamp(last):
                denial = "clock-regression"
            else:
                self.db.execute("UPDATE metadata SET last_clock=?,revision=revision+1 WHERE id=1", (now,))
                if owner is not None or uncertain:
                    denial = "source-gate-held"
                elif failures and kind != "scan":
                    denial = "source-retry-pending"
                elif failures and failures >= self.config["max_retries"]:
                    denial = "retry-exhausted"
                elif failures and (not_before is None or current < timestamp(not_before)):
                    denial = "retry-after-not-elapsed"
                else:
                    generation += 1
                    attempt = digest({"version": 1, "generation": generation, "kind": kind})
                    self.db.execute("UPDATE source_gate SET owner=?,generation=? WHERE id=1",
                                    (attempt, generation))
                    self.db.execute("INSERT INTO source_attempts VALUES(?,?,?,?,?,?,NULL)",
                                    (attempt, generation, kind, candidate, now, "in-flight"))
        if denial:
            raise Hold(denial)
        return attempt, generation

    def finish_source(self, attempt: str, generation: int, outcome: str,
                      *, received: str | None = None, delay: int | None = None,
                      candidate: str | None = None) -> None:
        """Resolve an exact attempt; conflicting or unowned outcomes fail closed."""
        require(sha256sum(attempt) and type(generation) is int and generation > 0
                and outcome in {"success", "rejected", "failure"}, "source-outcome-invalid")
        if outcome == "failure":
            require(type(delay) is int and 0 <= delay <= 86400 and received is not None,
                    "retry-after-invalid")
            deadline = timestamp(received) + timedelta(seconds=delay)
            require(candidate is None or sha256sum(candidate), "candidate-invalid")
            result = canonical({"received": received, "delay": delay, "candidate": candidate})
        else:
            require(received is None and delay is None and candidate is None, "source-outcome-invalid")
            result = canonical({})
        conflict = False
        with self.transaction():
            row = self.db.execute(
                "SELECT generation,kind,candidate,started,outcome,result FROM source_attempts WHERE id=?",
                (attempt,),
            ).fetchone()
            require(row is not None and row[0] == generation, "source-attempt-unknown")
            owner, current_generation, failures, not_before, uncertain = self.db.execute(
                "SELECT owner,generation,failures,not_before,uncertain FROM source_gate WHERE id=1"
            ).fetchone()
            require(outcome != "failure" or candidate == row[2], "source-candidate-mismatch")
            if row[4] != "in-flight":
                if row[4] == outcome and row[5] == result:
                    return
                # A conflicting late result cannot be ignored or silently reset.
                existing_report = self.db.execute(
                    "SELECT 1 FROM source_reports WHERE attempt=? AND report=?", (attempt, result)
                ).fetchone()
                if outcome == "failure" and existing_report is None:
                    require(timestamp(received) >= timestamp(row[3]), "clock-regression")
                    if not_before is not None:
                        deadline = max(deadline, timestamp(not_before))
                    # One failure count per distinct attempt, even for multiple
                    # conflicting reports about the same attempt.
                    had_failure = row[4] == "failure" or self.db.execute(
                        "SELECT 1 FROM source_reports WHERE attempt=? LIMIT 1", (attempt,)
                    ).fetchone() is not None
                    self.db.execute("INSERT INTO source_reports VALUES(?,?)", (attempt, result))
                    self.db.execute(
                        "UPDATE source_gate SET failures=?,not_before=? WHERE id=1",
                        (max(1, failures + (0 if had_failure else 1)),
                         deadline.isoformat().replace("+00:00", "Z")),
                    )
                if not (existing_report is not None and uncertain == 1):
                    self.db.execute("UPDATE source_gate SET uncertain=1 WHERE id=1")
                    self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
                conflict = True
            else:
                require(owner == attempt and current_generation == generation
                        and (uncertain == 0 or outcome == "failure"),
                        "source-attempt-not-owner")
                if outcome == "failure":
                    require(timestamp(received) >= timestamp(row[3]), "clock-regression")
                    last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
                    if last is None or timestamp(received) > timestamp(last):
                        self.db.execute("UPDATE metadata SET last_clock=? WHERE id=1", (received,))
                    if not_before is not None:
                        deadline = max(deadline, timestamp(not_before))
                    new_deadline = deadline.isoformat().replace("+00:00", "Z")
                    self.db.execute(
                        "UPDATE source_gate SET owner=NULL,failures=?,not_before=? WHERE id=1",
                        (failures + 1, new_deadline),
                    )
                    if candidate is not None:
                        self.db.execute(
                            "INSERT INTO retry_state VALUES(?,?,?) ON CONFLICT(candidate) "
                            "DO UPDATE SET attempts=excluded.attempts,not_before=excluded.not_before",
                            (candidate, failures + 1, new_deadline),
                        )
                elif outcome == "success" and row[1] == "scan":
                    raise Hold("scan-requires-atomic-completion")
                else:
                    self.db.execute("UPDATE source_gate SET owner=NULL WHERE id=1")
                self.db.execute("UPDATE source_attempts SET outcome=?,result=? WHERE id=?",
                                (outcome, result, attempt))
                self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
        if conflict:
            raise Hold("source-outcome-conflict")

    def recover_source(self, attempt: str, generation: int, proof: dict) -> None:
        """Accept fixture-verified no-I/O or failure evidence for this exact attempt."""
        require(sha256sum(attempt) and type(generation) is int and generation > 0
                and type(proof) is dict and proof.get("attempt") == attempt
                and type(proof.get("generation")) is int and proof["generation"] == generation
                and proof.get("verified") is True, "source-recovery-unverified")
        outcome = proof.get("outcome")
        require((outcome == "not-issued" and set(proof) == {
                    "attempt", "generation", "outcome", "verified"
                }) or (outcome == "failure" and set(proof) == {
                    "attempt", "generation", "outcome", "verified", "received", "delay", "candidate"
                }), "source-recovery-unverified")
        verify = getattr(self.source, "verify_recovery", None)
        require(callable(verify) and verify(attempt, generation, proof) is True,
                "source-recovery-unverified")
        if outcome == "not-issued":
            self.finish_source(attempt, generation, "rejected")
        else:
            self.finish_source(attempt, generation, "failure", received=proof["received"],
                               delay=proof["delay"], candidate=proof["candidate"])

    def _read_source(self, operation: Callable, *args):
        try:
            return operation(*args)
        except Retryable:
            raise
        except BaseException:
            # The caller cannot infer whether an interrupted adapter issued I/O.
            self._source_uncertain = True
            raise

    @contextmanager
    def source_scope(self, kind: str, *, candidate: str | None = None):
        attempt, generation = self.reserve_source(kind, candidate=candidate)
        self._source_uncertain = False
        try:
            yield attempt, generation
        except Retryable as failure:
            received = self.clock()
            self.finish_source(attempt, generation, "failure",
                               received=received, delay=failure.retry_after_seconds, candidate=candidate)
            raise Hold("retry-deferred") from None
        except Hold:
            if not self._source_uncertain:
                self.finish_source(attempt, generation, "rejected")
            raise
        except BaseException:
            # A crash or an exception from the source leaves the owner for reconciliation.
            raise
        else:
            state = self.db.execute("SELECT outcome FROM source_attempts WHERE id=?", (attempt,)).fetchone()
            if state == ("in-flight",):
                self.finish_source(attempt, generation, "success")

    def _complete_scan_source(self, attempt: str, generation: int) -> None:
        """Called only inside the complete-scan transaction."""
        row = self.db.execute(
            "SELECT owner,generation,uncertain FROM source_gate WHERE id=1"
        ).fetchone()
        require(row == (attempt, generation, 0), "source-attempt-not-owner")
        result = self.db.execute(
            "UPDATE source_attempts SET outcome='success',result=? "
            "WHERE id=? AND generation=? AND kind='scan' AND outcome='in-flight'",
            (canonical({}), attempt, generation),
        )
        require(result.rowcount == 1, "source-attempt-not-owner")
        self.db.execute("UPDATE source_gate SET owner=NULL,failures=0,not_before=NULL WHERE id=1")

    def register(self, manifest: dict, bindings: dict, now: str) -> str:
        with self.source_scope("register"):
            return self._register(manifest, bindings, now)

    def _register(self, manifest: dict, bindings: dict, now: str) -> str:
        validate_manifest(manifest)
        t = timestamp(now)
        verify_attestation(manifest, self._read_source(self.source.attest, manifest))
        candidate = digest(manifest)
        require(type(bindings) is dict and sorted(bindings) == manifest["tickets"], "bindings-incomplete")
        observations = {}
        for issue in manifest["tickets"]:
            b = bindings[issue]
            require(type(b) is dict and set(b) == {"epoch", "evidence_digest", "evidence_revision", "evidence_at"}
                    and text(b["epoch"]) and sha256sum(b["evidence_digest"])
                    and text(b["evidence_revision"])
                    and timestamp(b["evidence_at"]) <= t, "binding-invalid")
            o = self._read_source(self.source.observe, issue)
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
        with self.source_scope("scan", candidate=candidate) as owner:
            self._scan(candidate, upper, owner)

    def _scan(self, candidate: str, upper: str, owner: tuple[str, int]) -> None:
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
        lower = max(timestamp(self.config["cutoff"]),
                    timestamp(watermark) - timedelta(seconds=self.config["overlap_seconds"]))
        lower_text = lower.isoformat().replace("+00:00", "Z")
        collected = []
        for issue in m["tickets"]:
            cursor, cursors, ids = None, set(), set()
            for _ in range(self.config["max_pages"]):
                page = self._read_source(self.source.history_page, issue, lower_text, upper, cursor)
                require(type(page) is dict and set(page) == {"events", "next", "complete", "as_of"}
                        and page["as_of"] == upper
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
            self._complete_scan_source(*owner)
            self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")

    def claim(self, candidate: str, now: str) -> dict:
        with self.source_scope("claim", candidate=candidate) as owner:
            intent = self._claim(candidate, now, owner)
            denial = None
            with self.transaction():
                gate = self.db.execute(
                    "SELECT owner,generation,uncertain FROM source_gate WHERE id=1"
                ).fetchone()
                if gate != (*owner, 0):
                    denial = "source-attempt-not-owner"
                else:
                    observed = self.clock()
                    try:
                        current = timestamp(observed)
                    except Hold:
                        denial = "invalid-time"
                if denial is None:
                    last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
                    if last is not None and current < timestamp(last):
                        denial = "clock-regression"
                    else:
                        self.db.execute("UPDATE metadata SET last_clock=? WHERE id=1", (observed,))
                        if (current >= timestamp(intent["window_end"])
                                or current - timestamp(intent["as_of"]) >= timedelta(seconds=30)):
                            denial = "late-claim-reconciliation"
                if denial:
                    self.db.execute(
                        "UPDATE handoffs SET state='reconciliation-only' WHERE id=? AND fence=? "
                        "AND state='claimed'", (intent["id"], intent["fence"])
                    )
            if denial:
                raise Hold(denial)
        return intent

    def _claim(self, candidate: str, now: str, owner: tuple[str, int]) -> dict:
        current = timestamp(self.clock())
        require(timestamp(now) == current, "caller-time-mismatch")
        observed_revision = self.db.execute("SELECT revision FROM metadata WHERE id=1").fetchone()[0]
        start = current.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(
            minutes=self.config["window_start_minute"])
        end = start + timedelta(minutes=self.config["window_duration_minutes"])
        require(start <= current < end, "outside-window")
        row = self.db.execute("SELECT manifest FROM candidates WHERE id=?", (candidate,)).fetchone()
        require(row is not None, "candidate-missing")
        m = json.loads(row[0])
        scan = self.db.execute("SELECT upper_bound FROM completed_scans WHERE candidate=?",
                               (candidate,)).fetchone()
        require(scan is not None, "scan-not-current")
        as_of = scan[0]
        cut = timestamp(as_of)
        require(start <= cut <= current and current - cut < timedelta(seconds=30), "proof-cut-invalid")
        require(self.db.execute("SELECT 1 FROM retry_state WHERE candidate=?", (candidate,)).fetchone()
                is None, "candidate-scan-unresolved")
        verify_attestation(m, self._read_source(self.source.attest, m, as_of), as_of)
        approvals = {}
        for issue in m["tickets"]:
            b = self.db.execute("SELECT epoch,evidence,evidence_revision,bound_at "
                                "FROM bindings WHERE issue=? AND candidate=?",
                                (issue, candidate)).fetchall()
            require(len(b) == 1, "binding-missing-or-ambiguous")
            epoch, evidence, revision, bound_at = b[0]
            o = self._read_source(self.source.observe, issue, as_of)
            require(type(o) is dict and set(o) == {"issue", "status", "epoch", "evidence_digest",
                    "evidence_revision", "conflicting_binding", "revoked", "latest_event",
                    "history_complete_through", "candidate", "pam_digest", "binding_verified", "as_of"}
                    and o["conflicting_binding"] is False and o["revoked"] is False
                    and o["binding_verified"] is True and o["candidate"] == candidate
                    and o["pam_digest"] == m["pam"]["digest"] and o["as_of"] == as_of
                    and {k: o[k] for k in ("issue", "status", "epoch", "evidence_digest", "evidence_revision",
                                           "conflicting_binding", "revoked")} ==
                    {"issue": issue, "status": self.config["approved_status"],
                    "epoch": epoch, "evidence_digest": evidence, "evidence_revision": revision,
                    "conflicting_binding": False,
                    "revoked": False} and text(o["latest_event"])
                    and timestamp(o["history_complete_through"]) >= cut,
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
            proof = self._read_source(self.source.approval_binding, issue, e["id"], as_of)
            require(type(proof) is dict and proof.get("verified") is True and proof == {
                "issue": issue, "event_id": e["id"], "candidate": candidate, "epoch": epoch,
                "evidence_digest": evidence, "evidence_revision": revision,
                "pam_digest": m["pam"]["digest"], "verified": True, "as_of": as_of,
            }, "approval-binding-unverified")
            approvals[issue] = e["id"]
        watermark = self.db.execute("SELECT watermark FROM metadata WHERE id=1").fetchone()[0]
        require(timestamp(watermark) >= cut,
                "scan-not-current")
        window = current.date().isoformat()
        handoff = digest({"version": 1, "candidate": candidate, "window": window})
        denial = None
        with self.transaction():
            require(self.db.execute(
                "SELECT owner,generation,uncertain FROM source_gate WHERE id=1"
            ).fetchone() == (*owner, 0), "source-attempt-not-owner")
            require(self.db.execute("SELECT watermark,revision FROM metadata WHERE id=1").fetchone()
                    == (watermark, observed_revision),
                    "stale-claim")
            decision_raw = self.clock()
            decision = timestamp(decision_raw)
            last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
            if decision < current or (last is not None and decision < timestamp(last)):
                denial = "clock-regression"
            else:
                self.db.execute("UPDATE metadata SET last_clock=? WHERE id=1", (decision_raw,))
                if not start <= decision < end:
                    denial = "outside-window"
                elif decision - cut >= timedelta(seconds=30):
                    denial = "proof-cut-invalid"
                else:
                    self.db.execute("UPDATE metadata SET fence=fence+1 WHERE id=1")
                    fence = self.db.execute("SELECT fence FROM metadata WHERE id=1").fetchone()[0]
                    try:
                        self.db.execute(
                            "INSERT INTO handoffs VALUES(?,?,?,?,?,?,0,NULL,?,?,?)",
                            (handoff, candidate, window, fence, "reconciliation-only", canonical(approvals),
                             as_of, decision_raw, end.isoformat().replace("+00:00", "Z")),
                        )
                    except sqlite3.IntegrityError:
                        raise Hold("window-already-claimed-reconcile") from None
        if denial:
            raise Hold(denial)
        # The committed intent starts non-deliverable. A crash before this
        # check therefore leaves only a reconciliation record.
        post_denial = None
        with self.transaction():
            require(self.db.execute(
                "SELECT owner,generation,uncertain FROM source_gate WHERE id=1"
            ).fetchone() == (*owner, 0), "source-attempt-not-owner")
            returned = timestamp(self.clock())
            last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
            if returned < decision or (last is not None and returned < timestamp(last)):
                post_denial = "clock-regression"
            else:
                self.db.execute("UPDATE metadata SET last_clock=? WHERE id=1",
                                (returned.isoformat().replace("+00:00", "Z"),))
                if not start <= returned < end or returned - cut >= timedelta(seconds=30):
                    post_denial = "late-claim-reconciliation"
                else:
                    changed = self.db.execute(
                        "UPDATE handoffs SET state='claimed' WHERE id=? AND fence=? "
                        "AND state='reconciliation-only'", (handoff, fence))
                    require(changed.rowcount == 1, "handoff-state-conflict")
        if post_denial:
            raise Hold(post_denial)
        return {"id": handoff, "candidate": candidate, "window": window, "fence": fence,
                "manifest": m, "events": approvals, "as_of": as_of,
                "decision_at": decision_raw, "window_end": end.isoformat().replace("+00:00", "Z")}

    def fixture_receiver_check(self, intent: dict) -> None:
        """Offline eligibility check, not a send or authentication mechanism.

        A real receiver must independently authenticate and enforce this contract
        at acceptance; a successful fixture call is not delivery authorization.
        """
        require(type(intent) is dict and set(intent) == {
            "id", "candidate", "window", "fence", "manifest", "events", "as_of",
            "decision_at", "window_end"
        } and sha256sum(intent["id"]) and sha256sum(intent["candidate"])
                and type(intent["fence"]) is int and intent["fence"] > 0,
                "receiver-intent-invalid")
        validate_manifest(intent["manifest"])
        require(digest(intent["manifest"]) == intent["candidate"]
                and intent["id"] == digest({"version": 1, "candidate": intent["candidate"],
                                            "window": intent["window"]}),
                "receiver-intent-invalid")
        with self.source_scope("claim", candidate=intent["candidate"]) as owner:
            row = self.db.execute(
                "SELECT candidate,window,fence,state,events,as_of,decision_at,window_end "
                "FROM handoffs WHERE id=?", (intent["id"],)
            ).fetchone()
            require(row is not None and row == (
                intent["candidate"], intent["window"], intent["fence"], "claimed",
                canonical(intent["events"]), intent["as_of"], intent["decision_at"],
                intent["window_end"]
            ), "receiver-intent-mismatch")
            stored = self.db.execute("SELECT manifest FROM candidates WHERE id=?",
                                     (intent["candidate"],)).fetchone()
            require(stored == (canonical(intent["manifest"]),), "receiver-intent-mismatch")
            now = self.clock()
            current = timestamp(now)
            cut = timestamp(intent["as_of"])
            decision = timestamp(intent["decision_at"])
            start = current.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(
                minutes=self.config["window_start_minute"])
            end = start + timedelta(minutes=self.config["window_duration_minutes"])
            if not (current.date().isoformat() == intent["window"] and start <= current < end
                    and timestamp(intent["window_end"]) == end and start <= cut <= decision <= current
                    and current - cut < timedelta(seconds=30)):
                with self.transaction():
                    self.db.execute(
                        "UPDATE handoffs SET state='reconciliation-only' "
                        "WHERE id=? AND fence=? AND state='claimed'",
                        (intent["id"], intent["fence"]),
                    )
                raise Hold("receiver-expired")
            require(self.db.execute("SELECT upper_bound FROM completed_scans WHERE candidate=?",
                                    (intent["candidate"],)).fetchone() == (intent["as_of"],)
                    and self.db.execute("SELECT 1 FROM retry_state WHERE candidate=?",
                                        (intent["candidate"],)).fetchone() is None,
                    "receiver-scan-invalid")
            manifest = intent["manifest"]
            require(type(intent["events"]) is dict
                    and sorted(intent["events"]) == manifest["tickets"], "receiver-intent-invalid")
            verify_attestation(manifest, self._read_source(self.source.attest, manifest, now), now)
            for issue in manifest["tickets"]:
                binding = self.db.execute(
                    "SELECT epoch,evidence,evidence_revision FROM bindings WHERE issue=? AND candidate=?",
                    (issue, intent["candidate"]),
                ).fetchall()
                require(len(binding) == 1, "receiver-binding-invalid")
                epoch, evidence, revision = binding[0]
                event = intent["events"][issue]
                observation = self._read_source(self.source.observe, issue, now)
                require(type(observation) is dict and observation == {
                    "issue": issue, "status": self.config["approved_status"], "epoch": epoch,
                    "evidence_digest": evidence, "evidence_revision": revision,
                    "conflicting_binding": False, "revoked": False, "latest_event": event,
                    "history_complete_through": observation.get("history_complete_through"),
                    "candidate": intent["candidate"], "pam_digest": manifest["pam"]["digest"],
                    "binding_verified": True, "as_of": now,
                } and observation["conflicting_binding"] is False
                    and observation["revoked"] is False and observation["binding_verified"] is True
                    and timestamp(observation["history_complete_through"]) >= current,
                    "receiver-observation-invalid")
                proof = self._read_source(self.source.approval_binding, issue, event, now)
                require(type(proof) is dict and proof == {
                    "issue": issue, "event_id": event, "candidate": intent["candidate"],
                    "epoch": epoch, "evidence_digest": evidence, "evidence_revision": revision,
                    "pam_digest": manifest["pam"]["digest"], "verified": True, "as_of": now,
                } and proof["verified"] is True, "receiver-proof-invalid")
            denial = None
            with self.transaction():
                require(self.db.execute(
                    "SELECT owner,generation,uncertain FROM source_gate WHERE id=1"
                ).fetchone() == (*owner, 0), "source-attempt-not-owner")
                require(self.db.execute(
                    "SELECT candidate,window,fence,state,events,as_of,decision_at,window_end "
                    "FROM handoffs WHERE id=?", (intent["id"],)
                ).fetchone() == row, "receiver-intent-mismatch")
                checked = timestamp(self.clock())
                last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
                if checked < current or (last is not None and checked < timestamp(last)):
                    denial = "clock-regression"
                else:
                    self.db.execute("UPDATE metadata SET last_clock=? WHERE id=1",
                                    (checked.isoformat().replace("+00:00", "Z"),))
                    if checked >= end or checked - cut >= timedelta(seconds=30) or checked != current:
                        denial = "receiver-expired"
                if denial:
                    self.db.execute(
                        "UPDATE handoffs SET state='reconciliation-only' "
                        "WHERE id=? AND fence=? AND state='claimed'",
                        (intent["id"], intent["fence"]),
                    )
            if denial:
                raise Hold(denial)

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
        with self.source_scope("receipt"):
            self._record_receipt(handoff, fence, receipt)

    def _record_receipt(self, handoff: str, fence: int, receipt: str) -> None:
        require(text(receipt), "receipt-invalid")
        row = self.db.execute("SELECT candidate,state FROM handoffs WHERE id=? AND fence=?",
                              (handoff, fence)).fetchone()
        require(row is not None and row[1] in {"ambiguous", "reconciliation-only"}
                and self._read_source(self.source.verify_receipt, handoff, row[0], receipt) is True,
                "receipt-unverified")
        with self.transaction():
            result = self.db.execute("UPDATE handoffs SET state='received',receipt=? "
                                     "WHERE id=? AND fence=? AND state IN ('ambiguous','reconciliation-only')",
                                     (receipt, handoff, fence))
            require(result.rowcount == 1, "handoff-state-conflict")
