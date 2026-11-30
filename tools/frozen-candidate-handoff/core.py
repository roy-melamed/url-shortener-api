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
              evidence_at TEXT NOT NULL, state TEXT NOT NULL, ready_after TEXT, attempt TEXT NOT NULL,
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
              kind TEXT NOT NULL, candidate TEXT, started TEXT NOT NULL, outcome TEXT NOT NULL, result TEXT,
              admitted INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE source_reports(attempt TEXT NOT NULL, report TEXT NOT NULL,
              PRIMARY KEY(attempt,report));
            CREATE TABLE source_io(attempt TEXT NOT NULL, ordinal INTEGER NOT NULL,
              outcome TEXT NOT NULL, result TEXT, PRIMARY KEY(attempt,ordinal));
            CREATE TABLE source_recoveries(attempt TEXT PRIMARY KEY, proof TEXT NOT NULL);
            CREATE TABLE source_retry_attempts(attempt TEXT PRIMARY KEY);
            INSERT INTO source_gate VALUES(1,NULL,0,0,NULL,0);
            CREATE TABLE handoffs(id TEXT PRIMARY KEY, candidate TEXT UNIQUE NOT NULL, window TEXT UNIQUE NOT NULL,
              fence INTEGER NOT NULL, state TEXT NOT NULL, events TEXT NOT NULL, attempts INTEGER NOT NULL,
              receipt TEXT, as_of TEXT NOT NULL, decision_at TEXT NOT NULL, window_end TEXT NOT NULL);
            PRAGMA user_version=7;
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
                 clock: Callable[[], str] | None = None, enabled: bool = False,
                 recovery_verifier: Callable | None = None):
        require(enabled is True, "disabled")
        require(isinstance(path, Path) and path.is_file() and not path.is_symlink(), "ledger-missing")
        validate_config(config)
        require(callable(clock), "clock-required")
        snapshot = json.loads(canonical(config))
        stored_config = canonical(snapshot)
        snapshot["consumed_event_ids"] = tuple(snapshot["consumed_event_ids"])
        self.source, self._config, self.clock = source, MappingProxyType(snapshot), clock
        self.recovery_verifier = recovery_verifier
        # A ledger fence is necessary but not proof that another Core instance
        # is the issuer. Recovery uses its separate verified boundary.
        self._owned_source: set[tuple[str, int]] = set()
        try:
            self.db = sqlite3.connect(f"file:{path}?mode=rw", uri=True, isolation_level=None,
                                      timeout=0.1)
            self.db.execute("PRAGMA foreign_keys=ON")
            self.db.execute("PRAGMA synchronous=FULL")
            require(self.db.execute("PRAGMA quick_check").fetchone()[0] == "ok", "ledger-corrupt")
            require(self.db.execute("PRAGMA user_version").fetchone()[0] == 7, "ledger-schema")
            required_tables = {"metadata", "candidates", "bindings", "events", "completed_scans",
                               "retry_state", "handoffs", "source_gate", "source_attempts",
                               "source_reports", "source_io", "source_recoveries",
                               "source_retry_attempts"}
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
            require(self.db.execute("SELECT count(*) FROM source_retry_attempts").fetchone()[0]
                    == gate[2], "ledger-corrupt")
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
                "OR (outcome<>'in-flight' AND result IS NULL) "
                "OR admitted < 0 OR active NOT IN (0,1) OR active > admitted "
                "OR (outcome<>'in-flight' AND active<>0)", (gate[1],)
            ).fetchone()[0]
            require(invalid_attempts == 0, "ledger-corrupt")
            bad_journal = self.db.execute(
                "SELECT count(*) FROM source_attempts a WHERE "
                "(SELECT count(*) FROM source_io i WHERE i.attempt=a.id)<>a.admitted "
                "OR (SELECT count(*) FROM source_io i WHERE i.attempt=a.id "
                "AND i.outcome='admitted')<>a.active "
                "OR (a.admitted>0 AND ((SELECT min(ordinal) FROM source_io i "
                "WHERE i.attempt=a.id)<>1 OR (SELECT max(ordinal) FROM source_io i "
                "WHERE i.attempt=a.id)<>a.admitted))"
            ).fetchone()[0]
            require(bad_journal == 0, "ledger-corrupt")
            bad_rows = self.db.execute(
                "SELECT count(*) FROM source_io i LEFT JOIN source_attempts a ON i.attempt=a.id "
                "WHERE a.id IS NULL OR i.ordinal<1 "
                "OR i.outcome NOT IN ('admitted','complete','not-issued','retryable') "
                "OR (i.outcome='admitted' AND i.result IS NOT NULL) "
                "OR (i.outcome<>'admitted' AND i.result IS NULL)"
            ).fetchone()[0]
            require(bad_rows == 0, "ledger-corrupt")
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

    def _guard_source_write(self, owner: tuple[str, int], kind: str, candidate: str | None) -> None:
        """Require the exact live issuer and fully-accounted journal under the write lock."""
        require(self.db.in_transaction and owner in self._owned_source, "source-attempt-not-owner")
        require(self.db.execute(
            "SELECT owner,generation,uncertain FROM source_gate WHERE id=1"
        ).fetchone() == (*owner, 0), "source-attempt-not-owner")
        row = self.db.execute(
            "SELECT kind,candidate,outcome,admitted,active FROM source_attempts "
            "WHERE id=? AND generation=?", owner).fetchone()
        require(row is not None and row[:3] == (kind, candidate, "in-flight") and row[4] == 0,
                "source-attempt-not-owner")
        journal = self.db.execute(
            "SELECT ordinal,outcome FROM source_io WHERE attempt=? ORDER BY ordinal", (owner[0],)
        ).fetchall()
        require(len(journal) == row[3]
                and all(item == (index, "complete") for index, item in enumerate(journal, 1)),
                "source-io-unresolved")

    def _finalize_source_write(self, owner: tuple[str, int], kind: str,
                               candidate: str | None, result: dict) -> None:
        """Commit the operation-specific terminal result with the guarded business write."""
        self._guard_source_write(owner, kind, candidate)
        updated = self.db.execute(
            "UPDATE source_attempts SET outcome='success',result=? "
            "WHERE id=? AND generation=? AND outcome='in-flight'",
            (canonical({"kind": kind, "candidate": candidate, "result": result}), *owner))
        require(updated.rowcount == 1, "source-attempt-not-owner")
        updated = self.db.execute(
            "UPDATE source_gate SET owner=NULL WHERE id=1 AND owner=? AND generation=? AND uncertain=0",
            owner)
        require(updated.rowcount == 1, "source-attempt-not-owner")
        self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")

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
                self.db.execute("UPDATE metadata SET last_clock=? WHERE id=1", (now,))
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
                    self.db.execute("INSERT INTO source_attempts VALUES(?,?,?,?,?,?,NULL,0,0)",
                                    (attempt, generation, kind, candidate, now, "in-flight"))
                    self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
        if denial:
            raise Hold(denial)
        self._owned_source.add((attempt, generation))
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
                    # Count each attempt once in the current retry episode.
                    added = self.db.execute(
                        "INSERT OR IGNORE INTO source_retry_attempts VALUES(?)", (attempt,)
                    ).rowcount
                    self.db.execute("INSERT INTO source_reports VALUES(?,?)", (attempt, result))
                    self.db.execute(
                        "UPDATE source_gate SET failures=?,not_before=? WHERE id=1",
                        (failures + added,
                         deadline.isoformat().replace("+00:00", "Z")),
                    )
                if not (existing_report is not None and uncertain == 1):
                    self.db.execute("UPDATE source_gate SET uncertain=1 WHERE id=1")
                    self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
                conflict = True
            else:
                require((attempt, generation) in self._owned_source, "source-attempt-not-owner")
                require(owner == attempt and current_generation == generation
                        and (uncertain == 0 or outcome == "failure"),
                        "source-attempt-not-owner")
                admitted, active = self.db.execute(
                    "SELECT admitted,active FROM source_attempts WHERE id=?", (attempt,)
                ).fetchone()
                require(active == 0, "source-io-unresolved")
                require(self.db.execute(
                    "SELECT count(*) FROM bindings WHERE attempt=? AND state='PENDING'", (attempt,)
                ).fetchone()[0] == 0, "pending-reconciliation-required")
                observed_failures = self.db.execute(
                    "SELECT result FROM source_io WHERE attempt=? AND outcome='retryable'",
                    (attempt,)).fetchall()
                if observed_failures:
                    require(len(observed_failures) == 1 and outcome == "failure"
                            and observed_failures[0][0] == canonical(
                                {"received": received, "delay": delay}),
                            "source-outcome-conflict")
                if outcome == "failure":
                    require(timestamp(received) >= timestamp(row[3]), "clock-regression")
                    last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
                    if last is None or timestamp(received) > timestamp(last):
                        self.db.execute("UPDATE metadata SET last_clock=? WHERE id=1", (received,))
                    if not_before is not None:
                        deadline = max(deadline, timestamp(not_before))
                    new_deadline = deadline.isoformat().replace("+00:00", "Z")
                    added = self.db.execute(
                        "INSERT OR IGNORE INTO source_retry_attempts VALUES(?)", (attempt,)
                    ).rowcount
                    self.db.execute(
                        "UPDATE source_gate SET owner=NULL,failures=?,not_before=? WHERE id=1",
                        (failures + added, new_deadline),
                    )
                    if candidate is not None:
                        self.db.execute(
                            "INSERT INTO retry_state VALUES(?,?,?) ON CONFLICT(candidate) "
                            "DO UPDATE SET attempts=excluded.attempts,not_before=excluded.not_before",
                            (candidate, failures + added, new_deadline),
                        )
                elif outcome == "success" and row[1] == "scan":
                    raise Hold("scan-requires-atomic-completion")
                elif outcome == "success":
                    raise Hold("source-requires-atomic-completion")
                else:
                    self.db.execute("UPDATE source_gate SET owner=NULL WHERE id=1")
                self.db.execute("UPDATE source_attempts SET outcome=?,result=? WHERE id=?",
                                (outcome, result, attempt))
                self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
        if conflict:
            raise Hold("source-outcome-conflict")

    def recover_source(self, attempt: str, generation: int, proof: dict) -> None:
        """Accept fixture-verified no-I/O or failure evidence for this exact attempt."""
        require(type(proof) is dict, "source-recovery-unverified")
        if proof.get("outcome") in {"not-issued", "failure"}:
            self._recover_zero(attempt, generation, proof)
        else:
            self._recover_admitted(attempt, generation, proof)

    def _verify_recovery(self, attempt: str, generation: int, proof: dict) -> None:
        require(sha256sum(attempt) and type(generation) is int and generation > 0
                and type(proof) is dict and proof.get("attempt") == attempt
                and type(proof.get("generation")) is int and proof["generation"] == generation
                and proof.get("verified") is True, "source-recovery-unverified")
        outcome = proof.get("outcome")
        require((outcome == "not-issued" and set(proof) == {
                    "attempt", "generation", "outcome", "verified"
                }) or (outcome == "failure" and set(proof) == {
                    "attempt", "generation", "outcome", "verified", "received", "delay", "candidate"
                }) or (outcome == "reconciled" and set(proof) in ({
                    "attempt", "generation", "outcome", "verified", "quiescent", "candidate", "reads"
                }, {
                    "attempt", "generation", "outcome", "verified", "quiescent", "candidate", "reads",
                    "pending"
                }) and proof["quiescent"] is True and type(proof["reads"]) is list
                    and ("pending" not in proof or type(proof["pending"]) is list)),
                "source-recovery-unverified")
        verify = self.recovery_verifier
        require(callable(verify) and verify(attempt, generation, proof) is True,
                "source-recovery-unverified")

    def _recover_zero(self, attempt: str, generation: int, proof: dict) -> None:
        self._verify_recovery(attempt, generation, proof)
        outcome = proof["outcome"]
        require(outcome in {"not-issued", "failure"}, "source-recovery-unverified")
        if outcome == "failure":
            require(type(proof["delay"]) is int and 0 <= proof["delay"] <= 86400,
                    "retry-after-invalid")
            received = timestamp(proof["received"])
            deadline = received + timedelta(seconds=proof["delay"])
        conflict = False
        with self.transaction():
            row = self.db.execute(
                "SELECT generation,candidate,started,outcome,admitted,active "
                "FROM source_attempts WHERE id=?", (attempt,)).fetchone()
            require(row is not None and row[0] == generation, "source-attempt-unknown")
            if outcome == "failure":
                require(proof["candidate"] == row[1], "source-candidate-mismatch")
                require(received >= timestamp(row[2]), "clock-regression")
            prior = self.db.execute("SELECT proof FROM source_recoveries WHERE attempt=?",
                                    (attempt,)).fetchone()
            if prior is not None:
                if prior[0] == canonical(proof):
                    return
                gate = self.db.execute(
                    "SELECT failures,not_before FROM source_gate WHERE id=1").fetchone()
                if outcome == "failure":
                    if gate[1] is not None:
                        deadline = max(deadline, timestamp(gate[1]))
                    added = self.db.execute(
                        "INSERT OR IGNORE INTO source_retry_attempts VALUES(?)", (attempt,)
                    ).rowcount
                    self.db.execute("UPDATE source_gate SET failures=?,not_before=? WHERE id=1",
                                    (gate[0] + added, deadline.isoformat().replace("+00:00", "Z")))
                self.db.execute("UPDATE source_gate SET uncertain=1 WHERE id=1")
                self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
                conflict = True
            else:
                gate = self.db.execute(
                    "SELECT owner,generation,failures,not_before,uncertain FROM source_gate WHERE id=1"
                ).fetchone()
                require(gate[0] == attempt and gate[1] == generation and gate[4] == 0
                        and row[3] == "in-flight", "source-attempt-not-owner")
                require(row[5] == 0, "source-io-unresolved")
                require(row[4] == 0, "source-recovery-stale")
                require(self.db.execute(
                    "SELECT count(*) FROM bindings WHERE attempt=? AND state='PENDING'",
                    (attempt,)).fetchone()[0] == 0, "source-recovery-pending-mismatch")
                result = canonical({})
                status = "rejected"
                if outcome == "failure":
                    if gate[3] is not None:
                        deadline = max(deadline, timestamp(gate[3]))
                    deadline_text = deadline.isoformat().replace("+00:00", "Z")
                    added = self.db.execute(
                        "INSERT OR IGNORE INTO source_retry_attempts VALUES(?)", (attempt,)
                    ).rowcount
                    self.db.execute("UPDATE source_gate SET failures=?,not_before=? WHERE id=1",
                                    (gate[2] + added, deadline_text))
                    if row[1] is not None:
                        self.db.execute(
                            "INSERT INTO retry_state VALUES(?,?,?) ON CONFLICT(candidate) "
                            "DO UPDATE SET attempts=excluded.attempts,not_before=excluded.not_before",
                            (row[1], gate[2] + added, deadline_text))
                    last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
                    if last is None or received > timestamp(last):
                        self.db.execute("UPDATE metadata SET last_clock=? WHERE id=1",
                                        (proof["received"],))
                    result = canonical({"received": proof["received"], "delay": proof["delay"],
                                        "candidate": row[1]})
                    status = "failure"
                self.db.execute(
                    "UPDATE bindings SET state='TOMBSTONE' WHERE attempt=? AND state='PENDING'",
                    (attempt,))
                self.db.execute("UPDATE source_gate SET owner=NULL WHERE id=1")
                self.db.execute("UPDATE source_attempts SET outcome=?,result=? WHERE id=?",
                                (status, result, attempt))
                self.db.execute("INSERT INTO source_recoveries VALUES(?,?)",
                                (attempt, canonical(proof)))
                self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
        if conflict:
            raise Hold("source-recovery-conflict")

    def _recover_admitted(self, attempt: str, generation: int, proof: dict) -> None:
        """Retire only a verified quiescent attempt with a complete per-read account."""
        self._verify_recovery(attempt, generation, proof)
        require(proof["outcome"] == "reconciled", "source-recovery-unverified")
        reads = proof["reads"]
        require(bool(reads), "source-recovery-incomplete")
        parsed = []
        failures = []
        for index, item in enumerate(reads, 1):
            require(type(item) is dict and type(item.get("ordinal")) is int
                    and item["ordinal"] == index, "source-recovery-incomplete")
            outcome = item.get("outcome")
            if outcome in {"complete", "not-issued"}:
                require(set(item) == {"ordinal", "outcome"}, "source-recovery-incomplete")
                data = canonical({})
            else:
                require(outcome == "retryable"
                        and set(item) == {"ordinal", "outcome", "received", "delay"}
                        and type(item["delay"]) is int and 0 <= item["delay"] <= 86400,
                        "source-recovery-incomplete")
                received = timestamp(item["received"])
                failures.append((received + timedelta(seconds=item["delay"]), item))
                data = canonical({"received": item["received"], "delay": item["delay"]})
            parsed.append((index, outcome, data))
        conflict = False
        with self.transaction():
            attempt_row = self.db.execute(
                "SELECT generation,candidate,started,outcome,admitted,active "
                "FROM source_attempts WHERE id=?", (attempt,)
            ).fetchone()
            require(attempt_row is not None and attempt_row[0] == generation,
                    "source-attempt-unknown")
            require(proof["candidate"] == attempt_row[1], "source-candidate-mismatch")
            require(all(timestamp(item["received"]) >= timestamp(attempt_row[2])
                        for _, item in failures), "clock-regression")
            prior = self.db.execute("SELECT proof FROM source_recoveries WHERE attempt=?",
                                    (attempt,)).fetchone()
            if prior is not None:
                if prior[0] == canonical(proof):
                    return
                gate = self.db.execute(
                    "SELECT failures,not_before FROM source_gate WHERE id=1").fetchone()
                deadline = timestamp(gate[1]) if gate[1] is not None else None
                if failures:
                    proposed = max(item[0] for item in failures)
                    deadline = proposed if deadline is None else max(deadline, proposed)
                    added = self.db.execute(
                        "INSERT OR IGNORE INTO source_retry_attempts VALUES(?)", (attempt,)
                    ).rowcount
                    self.db.execute(
                        "UPDATE source_gate SET failures=?,not_before=? WHERE id=1",
                        (gate[0] + added, deadline.isoformat().replace("+00:00", "Z")))
                self.db.execute("UPDATE source_gate SET uncertain=1 WHERE id=1")
                self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
                conflict = True
            else:
                gate = self.db.execute(
                    "SELECT owner,generation,failures,not_before,uncertain "
                    "FROM source_gate WHERE id=1").fetchone()
                require(gate[0] == attempt and gate[1] == generation and gate[4] == 0
                        and attempt_row[3] == "in-flight", "source-attempt-not-owner")
                pending = self.db.execute(
                    "SELECT issue,epoch,candidate,evidence,evidence_revision,bound_at,evidence_at,state,ready_after "
                    "FROM bindings WHERE attempt=? ORDER BY issue", (attempt,)).fetchall()
                pending_keys = ("issue", "epoch", "candidate", "evidence", "evidence_revision",
                                "bound_at", "evidence_at", "state", "ready_after")
                expected_pending = [dict(zip(pending_keys, row)) for row in pending]
                require((not pending and "pending" not in proof)
                        or (bool(pending) and all(row[-2:] == ("PENDING", None) for row in pending)
                            and proof.get("pending") == expected_pending),
                        "source-recovery-pending-mismatch")
                if pending:
                    candidates = {row[2] for row in pending}
                    require(len(candidates) == 1 and attempt_row[1] is None
                            and self.db.execute(
                                "SELECT kind FROM source_attempts WHERE id=?", (attempt,)
                            ).fetchone() == ("register",),
                            "source-recovery-pending-mismatch")
                    pending_candidate = next(iter(candidates))
                    manifest_row = self.db.execute(
                        "SELECT manifest FROM candidates WHERE id=?", (pending_candidate,)
                    ).fetchone()
                    require(manifest_row is not None, "source-recovery-pending-mismatch")
                    try:
                        manifest = json.loads(manifest_row[0])
                    except (TypeError, ValueError):
                        raise Hold("source-recovery-pending-mismatch") from None
                    validate_manifest(manifest)
                    require(digest(manifest) == pending_candidate
                            and [row[0] for row in pending] == manifest["tickets"],
                            "source-recovery-pending-mismatch")
                journal = self.db.execute(
                    "SELECT ordinal,outcome,result FROM source_io WHERE attempt=? ORDER BY ordinal",
                    (attempt,)).fetchall()
                require(len(journal) == attempt_row[4] == len(parsed)
                        and sum(1 for _, state, _ in journal if state == "admitted") == attempt_row[5],
                        "source-recovery-incomplete")
                for stored, claimed in zip(journal, parsed):
                    require(stored[0] == claimed[0] and
                            (stored[1] == "admitted" or stored[1:] == claimed[1:]),
                            "source-recovery-conflict")
                for ordinal, outcome, data in parsed:
                    self.db.execute(
                        "UPDATE source_io SET outcome=?,result=? WHERE attempt=? AND ordinal=?",
                        (outcome, data, attempt, ordinal))
                result = canonical({})
                status = "rejected"
                if failures:
                    proposed, strongest = max(failures, key=lambda item: item[0])
                    if gate[3] is not None:
                        proposed = max(proposed, timestamp(gate[3]))
                    added = self.db.execute(
                        "INSERT OR IGNORE INTO source_retry_attempts VALUES(?)", (attempt,)
                    ).rowcount
                    self.db.execute(
                        "UPDATE source_gate SET failures=?,not_before=? WHERE id=1",
                        (gate[2] + added, proposed.isoformat().replace("+00:00", "Z")))
                    if attempt_row[1] is not None:
                        self.db.execute(
                            "INSERT INTO retry_state VALUES(?,?,?) ON CONFLICT(candidate) "
                            "DO UPDATE SET attempts=excluded.attempts,not_before=excluded.not_before",
                            (attempt_row[1], gate[2] + added, proposed.isoformat().replace("+00:00", "Z")))
                    latest = max(timestamp(item["received"]) for _, item in failures)
                    last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
                    if last is None or latest > timestamp(last):
                        self.db.execute("UPDATE metadata SET last_clock=? WHERE id=1",
                                        (latest.isoformat().replace("+00:00", "Z"),))
                    result = canonical({"received": strongest["received"], "delay": strongest["delay"],
                                        "candidate": attempt_row[1]})
                    status = "failure"
                self.db.execute(
                    "UPDATE bindings SET state='TOMBSTONE' WHERE attempt=? AND state='PENDING'",
                    (attempt,))
                self.db.execute("UPDATE source_gate SET owner=NULL WHERE id=1")
                self.db.execute("UPDATE source_attempts SET active=0,outcome=?,result=? WHERE id=?",
                                (status, result, attempt))
                self.db.execute("INSERT INTO source_recoveries VALUES(?,?)", (attempt, canonical(proof)))
                self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
        if conflict:
            raise Hold("source-recovery-conflict")

    def _read_source(self, owner: tuple[str, int], operation: Callable, *args):
        attempt, generation = owner
        require(owner in self._owned_source, "source-attempt-not-owner")
        with self.transaction():
            require(self.db.execute(
                "SELECT owner,generation,uncertain FROM source_gate WHERE id=1"
            ).fetchone() == (attempt, generation, 0), "source-attempt-not-owner")
            result = self.db.execute(
                "UPDATE source_attempts SET admitted=admitted+1,active=1 "
                "WHERE id=? AND generation=? AND outcome='in-flight' AND active=0",
                (attempt, generation))
            require(result.rowcount == 1, "source-io-unresolved")
            ordinal = self.db.execute("SELECT admitted FROM source_attempts WHERE id=?",
                                      (attempt,)).fetchone()[0]
            self.db.execute("INSERT INTO source_io VALUES(?,?,'admitted',NULL)", (attempt, ordinal))
        try:
            value = operation(*args)
        except Retryable as failure:
            require(type(failure.retry_after_seconds) is int
                    and 0 <= failure.retry_after_seconds <= 86400, "retry-after-invalid")
            failure.received_at = self.clock()
            timestamp(failure.received_at)
            value = failure
        except BaseException:
            # The caller cannot infer whether an interrupted adapter issued I/O.
            self._source_uncertain = True
            raise
        with self.transaction():
            require(self.db.execute(
                "SELECT owner,generation,uncertain FROM source_gate WHERE id=1"
            ).fetchone() == (attempt, generation, 0), "source-attempt-not-owner")
            updated = self.db.execute(
                "UPDATE source_attempts SET active=0 WHERE id=? AND generation=? "
                "AND outcome='in-flight' AND active=1", (attempt, generation))
            require(updated.rowcount == 1, "source-io-unresolved")
            outcome = "retryable" if isinstance(value, Retryable) else "complete"
            report = (canonical({"received": value.received_at,
                                 "delay": value.retry_after_seconds})
                      if isinstance(value, Retryable) else canonical({}))
            updated = self.db.execute(
                "UPDATE source_io SET outcome=?,result=? "
                "WHERE attempt=? AND ordinal=? AND outcome='admitted'",
                (outcome, report, attempt, ordinal))
            require(updated.rowcount == 1, "source-io-unresolved")
        if isinstance(value, Retryable):
            raise value
        return value

    @contextmanager
    def source_scope(self, kind: str, *, candidate: str | None = None,
                     denial_handoff: tuple[str, str, int] | None = None):
        attempt, generation = self.reserve_source(kind, candidate=candidate)
        self._source_uncertain = False
        try:
            yield attempt, generation
        except Retryable as failure:
            received = failure.received_at
            self.finish_source(attempt, generation, "failure",
                               received=received, delay=failure.retry_after_seconds, candidate=candidate)
            raise Hold("retry-deferred") from None
        except Hold as exc:
            if not self._source_uncertain:
                try:
                    with self.transaction():
                        self._guard_source_write((attempt, generation), kind, candidate)
                        require(self.db.execute(
                            "SELECT count(*) FROM bindings WHERE attempt=? AND state='PENDING'",
                            (attempt,)).fetchone()[0] == 0, "pending-reconciliation-required")
                        if denial_handoff is not None:
                            self.db.execute(
                                "UPDATE handoffs SET state='reconciliation-only' "
                                "WHERE id=? AND candidate=? AND fence=? AND state='intent'",
                                denial_handoff)
                        changed = self.db.execute(
                            "UPDATE source_attempts SET outcome='rejected',result=? "
                            "WHERE id=? AND generation=? AND outcome='in-flight'",
                            (canonical({"kind": kind, "candidate": candidate,
                                        "denial": str(exc), "handoff": denial_handoff}),
                             attempt, generation))
                        require(changed.rowcount == 1, "source-attempt-not-owner")
                        changed = self.db.execute(
                            "UPDATE source_gate SET owner=NULL WHERE id=1 AND owner=? "
                            "AND generation=? AND uncertain=0", (attempt, generation))
                        require(changed.rowcount == 1, "source-attempt-not-owner")
                        self.db.execute("UPDATE metadata SET revision=revision+1 WHERE id=1")
                except Hold:
                    pass
            raise
        except BaseException:
            # A crash or an exception from the source leaves the owner for reconciliation.
            raise
        else:
            state = self.db.execute(
                "SELECT kind,candidate,outcome,result FROM source_attempts WHERE id=? AND generation=?",
                (attempt, generation)).fetchone()
            require(state is not None and state[:3] == (kind, candidate, "success")
                    and state[3] is not None, "source-result-not-committed")
            try:
                result = json.loads(state[3])
            except (TypeError, ValueError):
                raise Hold("source-result-not-committed") from None
            require(type(result) is dict and set(result) == {"kind", "candidate", "result"}
                    and result["kind"] == kind and result["candidate"] == candidate
                    and type(result["result"]) is dict,
                    "source-result-not-committed")

    def _complete_scan_source(self, attempt: str, generation: int) -> None:
        """Called only inside the complete-scan transaction."""
        owner = (attempt, generation)
        row = self.db.execute("SELECT candidate FROM source_attempts WHERE id=? AND generation=?",
                              owner).fetchone()
        require(row is not None, "source-attempt-not-owner")
        candidate = row[0]
        self._guard_source_write(owner, "scan", candidate)
        self.db.execute("UPDATE source_gate SET failures=0,not_before=NULL WHERE id=1")
        self.db.execute("DELETE FROM source_retry_attempts")
        self._finalize_source_write(owner, "scan", candidate, {"candidate": candidate})

    def register(self, manifest: dict, bindings: dict, now: str) -> str:
        with self.source_scope("register") as owner:
            return self._register(manifest, bindings, now, owner)

    def _register(self, manifest: dict, bindings: dict, now: str, owner: tuple[str, int]) -> str:
        validate_manifest(manifest)
        timestamp(now)  # Caller time is syntax-checked, never an eligibility threshold.
        entry = timestamp(self.clock())
        candidate = digest(manifest)
        require(type(bindings) is dict and sorted(bindings) == manifest["tickets"], "bindings-incomplete")
        for b in bindings.values():
            require(type(b) is dict and set(b) == {"epoch", "evidence_digest", "evidence_revision", "evidence_at"}
                    and text(b["epoch"]) and sha256sum(b["evidence_digest"])
                    and text(b["evidence_revision"]), "binding-invalid")
            timestamp(b["evidence_at"])
        with self.transaction():
            self._guard_source_write(owner, "register", None)
            prior_candidate = self.db.execute(
                "SELECT manifest FROM candidates WHERE id=?", (candidate,)).fetchone()
            require(prior_candidate is None or prior_candidate[0] == canonical(manifest),
                    "candidate-conflict")
            prior = []
            for issue, b in bindings.items():
                row = self.db.execute(
                    "SELECT candidate,evidence,evidence_revision,evidence_at,state,ready_after,attempt,bound_at "
                    "FROM bindings WHERE issue=? AND epoch=?", (issue, b["epoch"])
                ).fetchone()
                if row is not None:
                    require(row[:5] == (candidate, b["evidence_digest"], b["evidence_revision"],
                                        b["evidence_at"], "READY")
                            and row[5] is not None, "binding-conflict")
                    require(timestamp(row[3]) <= timestamp(row[7]) <= timestamp(row[5]),
                            "binding-result-unverified")
                    terminal = self.db.execute(
                        "SELECT kind,candidate,outcome,result FROM source_attempts WHERE id=?",
                        (row[6],)).fetchone()
                    require(terminal is not None and terminal[:3] == ("register", None, "success")
                            and terminal[3] is not None, "binding-result-unverified")
                    try:
                        result = json.loads(terminal[3])
                    except (TypeError, ValueError):
                        raise Hold("binding-result-unverified") from None
                    require(result == {"kind": "register", "candidate": None,
                                       "result": {"candidate": candidate, "ready_after": row[5]}},
                            "binding-result-unverified")
                    prior.append(issue)
            if prior:
                require(len(prior) == len(bindings) and prior_candidate is not None,
                        "binding-conflict")
                self._finalize_source_write(owner, "register", None, {"candidate": candidate})
                return candidate
        verify_attestation(manifest, self._read_source(owner, self.source.attest, manifest))
        observations = {}
        for issue in manifest["tickets"]:
            b = bindings[issue]
            o = self._read_source(owner, self.source.observe, issue)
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
            self._guard_source_write(owner, "register", None)
            decision_raw = self.clock()
            decision = timestamp(decision_raw)
            last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
            require(decision >= entry and (last is None or decision >= timestamp(last)),
                    "clock-regression")
            require(all(timestamp(b["evidence_at"]) <= decision for b in observations.values()),
                    "binding-invalid")
            old = self.db.execute("SELECT manifest FROM candidates WHERE id=?", (candidate,)).fetchone()
            require(old is None or old[0] == canonical(manifest), "candidate-conflict")
            self.db.execute("INSERT OR IGNORE INTO candidates VALUES(?,?)", (candidate, canonical(manifest)))
            for issue, b in observations.items():
                prior = self.db.execute("SELECT 1 FROM bindings WHERE issue=? AND epoch=?",
                                        (issue, b["epoch"])).fetchone()
                require(prior is None, "binding-conflict")
                self.db.execute("INSERT INTO bindings VALUES(?,?,?,?,?,?,?,'PENDING',NULL,?)",
                                (issue, b["epoch"], candidate, b["evidence_digest"],
                                 b["evidence_revision"], decision_raw, b["evidence_at"], owner[0]))
            self.db.execute("UPDATE metadata SET last_clock=?,revision=revision+1 WHERE id=1",
                            (decision_raw,))
        with self.transaction():
            self._guard_source_write(owner, "register", None)
            require(self.db.execute("SELECT manifest FROM candidates WHERE id=?", (candidate,)).fetchone()
                    == (canonical(manifest),), "candidate-conflict")
            pending = self.db.execute(
                "SELECT issue,epoch,evidence,evidence_revision,bound_at,evidence_at,state,ready_after "
                "FROM bindings WHERE attempt=? ORDER BY issue", (owner[0],)).fetchall()
            expected = sorted((issue, b["epoch"], b["evidence_digest"], b["evidence_revision"],
                               decision_raw, b["evidence_at"], "PENDING", None)
                              for issue, b in observations.items())
            require(pending == expected, "binding-pending-conflict")
            ready_raw = self.clock()
            ready = timestamp(ready_raw)
            last = self.db.execute("SELECT last_clock FROM metadata WHERE id=1").fetchone()[0]
            require(ready >= decision and ready >= entry
                    and (last is None or ready >= timestamp(last)), "clock-regression")
            changed = self.db.execute(
                "UPDATE bindings SET state='READY',ready_after=? WHERE attempt=? AND state='PENDING'",
                (ready_raw, owner[0]))
            require(changed.rowcount == len(observations), "binding-pending-conflict")
            self.db.execute("UPDATE metadata SET last_clock=? WHERE id=1", (ready_raw,))
            self._finalize_source_write(owner, "register", None,
                                        {"candidate": candidate, "ready_after": ready_raw})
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
                page = self._read_source(owner, self.source.history_page, issue, lower_text, upper, cursor)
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
            self._guard_source_write(owner, "scan", candidate)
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

    def claim(self, candidate: str, now: str) -> str:
        """Record a producer intent and return only its opaque audit identifier."""
        with self.source_scope("claim", candidate=candidate) as owner:
            return self._claim(candidate, now, owner)

    def _ready_binding(self, issue: str, candidate: str) -> tuple[str, str, str, str]:
        rows = self.db.execute(
            "SELECT epoch,evidence,evidence_revision,ready_after,bound_at,evidence_at,attempt "
            "FROM bindings WHERE issue=? AND candidate=? AND state='READY'",
            (issue, candidate)).fetchall()
        require(len(rows) == 1, "binding-missing-or-ambiguous")
        epoch, evidence, revision, ready_after, bound_at, evidence_at, attempt = rows[0]
        require(timestamp(evidence_at) <= timestamp(bound_at) <= timestamp(ready_after),
                "binding-result-unverified")
        terminal = self.db.execute(
            "SELECT kind,candidate,outcome,result FROM source_attempts WHERE id=?", (attempt,)
        ).fetchone()
        require(terminal is not None and terminal[:3] == ("register", None, "success")
                and terminal[3] is not None, "binding-result-unverified")
        try:
            result = json.loads(terminal[3])
        except (TypeError, ValueError):
            raise Hold("binding-result-unverified") from None
        require(result == {"kind": "register", "candidate": None,
                           "result": {"candidate": candidate, "ready_after": ready_after}},
                "binding-result-unverified")
        return epoch, evidence, revision, ready_after

    def _claim(self, candidate: str, now: str, owner: tuple[str, int]) -> str:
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
        verify_attestation(m, self._read_source(owner, self.source.attest, m, as_of), as_of)
        approvals = {}
        for issue in m["tickets"]:
            epoch, evidence, revision, bound_at = self._ready_binding(issue, candidate)
            o = self._read_source(owner, self.source.observe, issue, as_of)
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
            require(rows and len({timestamp(x["at"]) for x in rows}) == len(rows),
                    "event-order-ambiguous")
            require(not any(timestamp(x["at"]) > cut for x in rows),
                    "newer-status-requires-scan")
            at_cut = [event for event in rows if timestamp(event["at"]) <= cut]
            require(at_cut, "approval-invalid")
            e = at_cut[-1]
            require(e["from"] == self.config["evidence_status"] and
                    e["to"] == self.config["approved_status"] and e["actor"] == self.config["roy"]
                    and e["id"] == o["latest_event"]
                    and e["id"] not in self.config["consumed_event_ids"]
                    and timestamp(e["at"]) > timestamp(bound_at)
                    and timestamp(e["at"]) > timestamp(self.config["cutoff"])
                    and timestamp(e["at"]) <= cut, "approval-invalid")
            proof = self._read_source(owner, self.source.approval_binding, issue, e["id"], as_of)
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
            self._guard_source_write(owner, "claim", candidate)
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
                            (handoff, candidate, window, fence, "intent", canonical(approvals),
                             as_of, decision_raw, end.isoformat().replace("+00:00", "Z")),
                        )
                    except sqlite3.IntegrityError:
                        raise Hold("window-already-claimed-reconcile") from None
            self._finalize_source_write(owner, "claim", candidate,
                                        {"denial": denial} if denial else {"handoff": handoff})
        if denial:
            raise Hold(denial)
        return handoff

    def fixture_receiver_check(self, handoff: str, *, candidate: str, fence: int) -> None:
        """Offline eligibility check, not a send or authentication mechanism.

        A real receiver must independently authenticate and enforce this contract
        at acceptance; a successful fixture call is not delivery authorization.
        """
        self._fixture_receiver_check(handoff, candidate=candidate, fence=fence)

    def _fixture_receiver_check(self, handoff: str, *, candidate: str, fence: int) -> None:
        require(sha256sum(handoff) and sha256sum(candidate)
                and type(fence) is int and fence > 0,
                "receiver-intent-invalid")
        with self.source_scope("claim", candidate=candidate,
                               denial_handoff=(handoff, candidate, fence)) as owner:
            row = self.db.execute(
                "SELECT candidate,window,fence,state,events,as_of,decision_at,window_end "
                "FROM handoffs WHERE id=?", (handoff,)
            ).fetchone()
            require(row is not None and row[0] == candidate and row[2] == fence
                    and row[3] == "intent", "receiver-intent-mismatch")
            stored = self.db.execute("SELECT manifest FROM candidates WHERE id=?",
                                     (candidate,)).fetchone()
            require(stored is not None, "receiver-intent-mismatch")
            manifest = json.loads(stored[0])
            validate_manifest(manifest)
            require(digest(manifest) == candidate
                    and handoff == digest({"version": 1, "candidate": candidate, "window": row[1]}),
                    "receiver-intent-mismatch")
            intent = {"id": handoff, "candidate": candidate, "window": row[1], "fence": fence,
                      "manifest": manifest, "events": json.loads(row[4]), "as_of": row[5],
                      "decision_at": row[6], "window_end": row[7]}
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
                raise Hold("receiver-expired")
            require(self.db.execute("SELECT upper_bound FROM completed_scans WHERE candidate=?",
                                    (intent["candidate"],)).fetchone() == (intent["as_of"],)
                    and self.db.execute("SELECT 1 FROM retry_state WHERE candidate=?",
                                        (intent["candidate"],)).fetchone() is None,
                    "receiver-scan-invalid")
            require(type(intent["events"]) is dict
                    and sorted(intent["events"]) == manifest["tickets"], "receiver-intent-invalid")
            verify_attestation(manifest, self._read_source(owner, self.source.attest, manifest, now), now)
            for issue in manifest["tickets"]:
                epoch, evidence, revision, _ = self._ready_binding(issue, candidate)
                event = intent["events"][issue]
                history = [json.loads(item[0]) for item in self.db.execute(
                    "SELECT body FROM events WHERE issue=?", (issue,)).fetchall()]
                require(history and len({timestamp(item["at"]) for item in history}) == len(history)
                        and not any(timestamp(item["at"]) > cut for item in history)
                        and max(history, key=lambda item: timestamp(item["at"]))["id"] == event,
                        "receiver-newer-status")
                observation = self._read_source(owner, self.source.observe, issue, now)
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
                proof = self._read_source(owner, self.source.approval_binding, issue, event, now)
                require(type(proof) is dict and proof == {
                    "issue": issue, "event_id": event, "candidate": intent["candidate"],
                    "epoch": epoch, "evidence_digest": evidence, "evidence_revision": revision,
                    "pam_digest": manifest["pam"]["digest"], "verified": True, "as_of": now,
                } and proof["verified"] is True, "receiver-proof-invalid")
            denial = None
            with self.transaction():
                self._guard_source_write(owner, "claim", candidate)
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
                        "WHERE id=? AND fence=? AND state='intent'",
                        (intent["id"], intent["fence"]),
                    )
                else:
                    updated = self.db.execute(
                        "UPDATE handoffs SET state='fixture-accepted' "
                        "WHERE id=? AND fence=? AND state='intent'", (handoff, fence))
                    require(updated.rowcount == 1, "receiver-intent-mismatch")
                self._finalize_source_write(owner, "claim", candidate,
                                            {"handoff": handoff, "denial": denial})
            if denial:
                raise Hold(denial)

    def mark_ambiguous(self, handoff: str, fence: int) -> None:
        with self.transaction():
            gate = self.db.execute("SELECT owner,uncertain FROM source_gate WHERE id=1").fetchone()
            require(gate == (None, 0), "source-gate-held")
            result = self.db.execute("UPDATE handoffs SET state='ambiguous',attempts=attempts+1 "
                                     "WHERE id=? AND fence=? AND state='intent'", (handoff, fence))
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
        with self.source_scope("receipt") as owner:
            self._record_receipt(handoff, fence, receipt, owner)

    def _record_receipt(self, handoff: str, fence: int, receipt: str, owner: tuple[str, int]) -> None:
        require(text(receipt), "receipt-invalid")
        row = self.db.execute("SELECT candidate,state,receipt FROM handoffs WHERE id=? AND fence=?",
                              (handoff, fence)).fetchone()
        if row is not None and row[1] == "received":
            require(row[2] == receipt, "receipt-unverified")
            with self.transaction():
                self._guard_source_write(owner, "receipt", None)
                require(self.db.execute(
                    "SELECT candidate,state,receipt FROM handoffs WHERE id=? AND fence=?",
                    (handoff, fence)).fetchone() == row, "handoff-state-conflict")
                self._finalize_source_write(owner, "receipt", None,
                                            {"handoff": handoff, "fence": fence, "receipt": receipt})
            return
        require(row is not None and row[1] in {"ambiguous", "reconciliation-only"}
                and self._read_source(owner, self.source.verify_receipt, handoff, row[0], receipt) is True,
                "receipt-unverified")
        with self.transaction():
            self._guard_source_write(owner, "receipt", None)
            result = self.db.execute("UPDATE handoffs SET state='received',receipt=? "
                                     "WHERE id=? AND fence=? AND candidate=? AND state=? AND receipt IS NULL",
                                     (receipt, handoff, fence, row[0], row[1]))
            require(result.rowcount == 1, "handoff-state-conflict")
            self._finalize_source_write(owner, "receipt", None,
                                        {"handoff": handoff, "fence": fence, "receipt": receipt})
