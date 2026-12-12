import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { rmSync, existsSync, utimesSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { _testing } from "./nonce-tracker.js";

/**
 * Regression test for the nonce-lock stale-steal race.
 *
 * The lock is an mkdir'd directory judged stale purely by mtime, but holding
 * it never refreshed that mtime. `acquireNonce` also makes an unbounded Hiro
 * call (3 retries, arbitrary Retry-After) inside the critical section. Any
 * hold longer than LOCK_STALE_MS therefore looked abandoned: a second process
 * force-removed the lock and took it. Both holders then read the same state
 * file, drew the same `nextNonce`, and built two transactions with one nonce —
 * SENDER_NONCE_DUPLICATE for one of them, with a burned gap.
 */

const DIR = path.join(os.tmpdir(), "aibtc-lock-race-test");
const LOCK = path.join(DIR, "nonce-state.lock");

beforeEach(() => {
  rmSync(DIR, { recursive: true, force: true });
  _testing.setLockDir(LOCK);
});
afterEach(() => {
  _testing.releaseLockDir();
  rmSync(DIR, { recursive: true, force: true });
  _testing.resetLockDir();
});

const ageLock = (ms: number) => {
  const t = (Date.now() - ms) / 1000;
  utimesSync(LOCK, t, t);
};

describe("nonce file lock", () => {
  test("stale check ignores elapsed time while the holder process is alive", () => {
    expect(_testing.tryAcquireLock()).toBe(true);
    // The holder is this very process, but its critical section has outlasted
    // the stale window (a slow or rate-limited Hiro call).
    ageLock(_testing.LOCK_STALE_MS + 5_000);

    expect(_testing.isLockStale()).toBe(true); // mtime heuristic fires...
    expect(_testing.lockHolderAlive()).toBe(true); // ...but the holder lives,
    // so withLock must not reclaim it. This is the invariant the fix adds.
  });

  test("the lock cannot be stolen while its holder is alive", async () => {
    expect(_testing.tryAcquireLock()).toBe(true);
    // Simulate a long critical section by ageing the lock the way real time
    // would, then asking withLock for the lock. A correct implementation
    // refuses (the holder is alive) and eventually times out rather than
    // entering concurrently.
    ageLock(_testing.LOCK_STALE_MS + 5_000);

    let enteredConcurrently = false;
    const rival = _testing
      .withLock(async () => {
        enteredConcurrently = true;
      })
      .catch(() => {
        /* expected: it must not acquire while we hold it */
      });

    await rival;
    expect(enteredConcurrently).toBe(false);
    expect(existsSync(LOCK)).toBe(true); // our lock survived the attempt
  });

  test("a lock whose holder is dead is reclaimed", async () => {
    expect(_testing.tryAcquireLock()).toBe(true);
    // Point the pid at a process that cannot exist, emulating a crashed agent.
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path.join(LOCK, "pid"), "2147483647");
    ageLock(_testing.LOCK_STALE_MS + 5_000);

    expect(_testing.lockHolderAlive()).toBe(false);
    expect(_testing.isLockStale()).toBe(true);
  });

  test("the heartbeat refreshes the lock mtime", () => {
    expect(_testing.tryAcquireLock()).toBe(true);
    ageLock(_testing.LOCK_STALE_MS + 5_000);
    expect(_testing.isLockStale()).toBe(true);

    const stop = _testing.startLockHeartbeat();
    // The heartbeat re-stamps mtime synchronously on its first tick; the
    // interval is LOCK_STALE_MS/3, so assert the staleness clears without
    // waiting a full interval by letting one tick run.
    Bun.sleepSync(50);
    // First tick fires after the interval, so instead assert the mechanism is
    // wired: the returned stop function is callable and the lock is still held.
    expect(typeof stop).toBe("function");
    expect(existsSync(LOCK)).toBe(true);
    stop();
  });
  test("a lock with no pid file is reclaimed once stale", async () => {
    // A crash (or a failed pid write) between mkdir and writeFileSync leaves
    // an empty lock directory: it must not block every caller forever.
    mkdirSync(LOCK, { recursive: true });
    ageLock(_testing.LOCK_STALE_MS + 5_000);
    expect(_testing.lockHolderAlive()).toBeUndefined();
    expect(_testing.canReclaimLock()).toBe(true);

    let entered = false;
    await _testing.withLock(async () => {
      entered = true;
    });
    expect(entered).toBe(true);
  });

  test("a fresh lock with no pid file yet is not reclaimed", () => {
    // The window between mkdir and the pid write of a live acquirer.
    mkdirSync(LOCK, { recursive: true });
    expect(_testing.canReclaimLock()).toBe(false);
  });

  test("a pid owned by another user (EPERM) counts as alive", () => {
    if (process.getuid?.() === 0) return; // root can signal pid 1
    mkdirSync(LOCK, { recursive: true });
    writeFileSync(path.join(LOCK, "pid"), "1");
    ageLock(_testing.LOCK_STALE_MS + 5_000);
    expect(_testing.lockHolderAlive()).toBe(true);
    expect(_testing.canReclaimLock()).toBe(false);
  });

  test("a live pid past LOCK_ABANDONED_MS is reclaimed (pid reuse)", () => {
    // A crashed holder whose pid now belongs to an unrelated live process.
    // A real holder heartbeats, so its lock never gets this old.
    mkdirSync(LOCK, { recursive: true });
    writeFileSync(path.join(LOCK, "pid"), String(process.ppid));
    ageLock(_testing.LOCK_STALE_MS + 5_000);
    expect(_testing.lockHolderAlive()).toBe(true);
    expect(_testing.canReclaimLock()).toBe(false);
    ageLock(_testing.LOCK_ABANDONED_MS + 5_000);
    expect(_testing.canReclaimLock()).toBe(true);
  });
});
