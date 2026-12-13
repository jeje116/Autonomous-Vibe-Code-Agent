import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nowIsoLocal } from './ledger.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// In-process async mutex queue keyed by resolved lockPath so concurrent callers
// within the same Node process cannot interleave across async checks or self-contend on SQLite locks.
const inProcessMutexTails = new Map();

async function withInProcessMutex(key, fn) {
  const prev = inProcessMutexTails.get(key) || Promise.resolve();
  let releaseNext;
  const next = new Promise((resolve) => {
    releaseNext = resolve;
  });
  const chained = prev.then(() => next);
  inProcessMutexTails.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    releaseNext();
    if (inProcessMutexTails.get(key) === chained) {
      inProcessMutexTails.delete(key);
    }
  }
}

function openGuardTransaction(guardDbPath, busyTimeoutMs = 5000) {
  const db = new DatabaseSync(guardDbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(100, Number(busyTimeoutMs) || 5000)};`);
    db.exec('BEGIN IMMEDIATE');
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close error
    }
    throw err;
  }
}

function closeGuardTransaction(db, { commit = true } = {}) {
  if (!db) return;
  try {
    db.exec(commit ? 'COMMIT' : 'ROLLBACK');
  } catch {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
  } finally {
    try {
      db.close();
    } catch {
      // ignore close error
    }
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid > 0 === false) {
    return { alive: false, reason: 'invalid_pid' };
  }
  try {
    process.kill(pid, 0);
    return { alive: true, reason: 'alive' };
  } catch (err) {
    if (err && err.code === 'EPERM') {
      return { alive: true, reason: 'eperm' };
    }
    if (err && err.code === 'ESRCH') {
      return { alive: false, reason: 'esrch' };
    }
    return { alive: true, reason: `unknown_${err?.code || 'error'}` };
  }
}

export function readWorkerLockFile(lockPath) {
  if (!fs.existsSync(lockPath)) {
    return { exists: false, valid: false, lock: null, raw: null, error: null };
  }
  let raw = '';
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    return { exists: true, valid: false, lock: null, raw: null, error: err.message };
  }
  if (!raw.trim()) {
    return { exists: true, valid: false, lock: null, raw, error: 'EMPTY_LOCK_FILE' };
  }
  try {
    const parsed = JSON.parse(raw);
    const valid = Boolean(
      parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        Number.isInteger(parsed.pid) &&
        parsed.pid > 0 &&
        typeof parsed.instanceId === 'string' &&
        parsed.instanceId.trim().length > 0
    );
    return {
      exists: true,
      valid,
      lock: valid ? parsed : null,
      raw,
      error: valid ? null : 'INVALID_LOCK_FIELDS',
    };
  } catch (err) {
    return { exists: true, valid: false, lock: null, raw, error: `INVALID_LOCK_JSON: ${err.message}` };
  }
}

export async function inspectWorkerLock(lockPath, { isPidAliveFn = isPidAlive, isOwnedWorkerFn = null } = {}) {
  const read = readWorkerLockFile(lockPath);
  if (!read.exists) {
    return { exists: false, valid: false, alive: false, owned: false, status: 'not_running', lock: null };
  }
  if (!read.valid) {
    return {
      exists: true,
      valid: false,
      alive: false,
      owned: false,
      status: 'corrupt_lock',
      lock: null,
      error: read.error,
    };
  }
  const aliveRes = await Promise.resolve(isPidAliveFn(read.lock.pid));
  if (!aliveRes?.alive) {
    return {
      exists: true,
      valid: true,
      alive: false,
      owned: false,
      status: 'stale_dead_pid',
      lock: read.lock,
      aliveRes,
    };
  }
  let owned = true;
  if (typeof isOwnedWorkerFn === 'function') {
    owned = Boolean(await Promise.resolve(isOwnedWorkerFn(read.lock)));
  }
  return {
    exists: true,
    valid: true,
    alive: true,
    owned,
    status: owned ? 'running' : 'pid_ownership_mismatch',
    lock: read.lock,
    aliveRes,
  };
}

function writeLockAtomicWx(resolvedPath, payloadText) {
  const fd = fs.openSync(resolvedPath, 'wx');
  try {
    fs.writeFileSync(fd, payloadText, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Acquires a single-instance worker lock with OS-backed serialization:
 * - In-process async mutex + SQLite `BEGIN IMMEDIATE` (`LockFileEx` on Windows) serialize all
 *   acquisition, stale-lock reclamation, and release critical sections across async callers and OS processes.
 * - Lockfile creation still uses atomic `O_CREAT|O_EXCL` (`'wx'`), and stale reclamation fails closed
 *   without retrying `'wx'` if ownership changes unexpectedly.
 */
export async function acquireWorkerLock(
  lockPath,
  metadata = {},
  {
    isPidAliveFn = isPidAlive,
    isOwnedWorkerFn = null,
    busyTimeoutMs = 5000,
    beforeStaleRenameHook = null,
  } = {}
) {
  const resolvedPath = path.resolve(lockPath);
  const guardDbPath = `${resolvedPath}.guard.sqlite`;
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  const instanceId = metadata.instanceId || crypto.randomUUID();
  const payload = {
    schemaVersion: 1,
    instanceId,
    pid: process.pid,
    hostname: os.hostname(),
    startedAt: nowIsoLocal(),
    scriptPath: metadata.scriptPath || null,
    dbPath: metadata.dbPath || null,
    logPath: metadata.logPath || null,
  };
  const payloadText = JSON.stringify(payload, null, 2) + '\n';

  return withInProcessMutex(resolvedPath, async () => {
    let guardDb = null;
    let committed = false;
    try {
      try {
        guardDb = openGuardTransaction(guardDbPath, busyTimeoutMs);
      } catch (guardErr) {
        return {
          acquired: false,
          reason: `WORKER_LOCK_GUARD_BUSY: ${guardErr.message}`,
          lockPath: resolvedPath,
        };
      }

      if (!fs.existsSync(resolvedPath)) {
        try {
          writeLockAtomicWx(resolvedPath, payloadText);
          committed = true;
          return { acquired: true, lockPath: resolvedPath, lock: payload };
        } catch (wxErr) {
          if (!wxErr || wxErr.code !== 'EEXIST') throw wxErr;
        }
      }

      let existing = readWorkerLockFile(resolvedPath);
      if (existing.exists && !existing.valid && existing.error === 'EMPTY_LOCK_FILE') {
        await sleep(75);
        existing = readWorkerLockFile(resolvedPath);
      }

      if (!existing.exists) {
        try {
          writeLockAtomicWx(resolvedPath, payloadText);
          committed = true;
          return { acquired: true, lockPath: resolvedPath, lock: payload };
        } catch (wxErr) {
          if (wxErr && wxErr.code === 'EEXIST') {
            return { acquired: false, reason: 'WORKER_LOCK_EXTERNAL_CONFLICT', lockPath: resolvedPath };
          }
          throw wxErr;
        }
      }

      if (!existing.valid) {
        return {
          acquired: false,
          reason: 'WORKER_LOCK_CORRUPT_OR_UNOWNED',
          lockPath: resolvedPath,
          error: existing.error,
        };
      }
      if (existing.lock.pid === process.pid) {
        return {
          acquired: false,
          reason: 'WORKER_LOCK_ALREADY_HELD_BY_SELF',
          lockPath: resolvedPath,
          existing: existing.lock,
        };
      }

      const aliveRes = await Promise.resolve(isPidAliveFn(existing.lock.pid));
      if (aliveRes?.alive) {
        if (typeof isOwnedWorkerFn === 'function') {
          const owned = await Promise.resolve(isOwnedWorkerFn(existing.lock));
          if (!owned) {
            return {
              acquired: false,
              reason: 'WORKER_LOCK_PID_OWNERSHIP_MISMATCH',
              lockPath: resolvedPath,
              existing: existing.lock,
              aliveRes,
            };
          }
        }
        return {
          acquired: false,
          reason: 'WORKER_ALREADY_RUNNING',
          lockPath: resolvedPath,
          existing: existing.lock,
          aliveRes,
        };
      }

      if (aliveRes?.alive !== false || aliveRes?.reason !== 'esrch') {
        return {
          acquired: false,
          reason: 'WORKER_LOCK_LIVENESS_UNCERTAIN',
          lockPath: resolvedPath,
          existing: existing.lock,
          aliveRes,
        };
      }

      if (typeof beforeStaleRenameHook === 'function') {
        await Promise.resolve(beforeStaleRenameHook({ resolvedPath, existing: existing.lock }));
      }

      const preRenameCheck = readWorkerLockFile(resolvedPath);
      if (!preRenameCheck.exists) {
        return {
          acquired: false,
          reason: 'WORKER_LOCK_DISAPPEARED_BEFORE_RECLAIM',
          lockPath: resolvedPath,
        };
      }
      if (
        !preRenameCheck.valid ||
        preRenameCheck.lock.instanceId !== existing.lock.instanceId ||
        preRenameCheck.lock.pid !== existing.lock.pid
      ) {
        return {
          acquired: false,
          reason: 'WORKER_LOCK_CHANGED_BEFORE_RECLAIM',
          lockPath: resolvedPath,
          existing: preRenameCheck.lock || null,
        };
      }

      const stalePath = `${resolvedPath}.stale.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
      try {
        fs.renameSync(resolvedPath, stalePath);
      } catch (renErr) {
        return {
          acquired: false,
          reason: `WORKER_LOCK_STALE_RENAME_FAILED: ${renErr.message}`,
          lockPath: resolvedPath,
        };
      }

      const renamedCheck = readWorkerLockFile(stalePath);
      if (
        !renamedCheck.valid ||
        renamedCheck.lock.instanceId !== existing.lock.instanceId ||
        renamedCheck.lock.pid !== existing.lock.pid
      ) {
        // Best-effort restore if an external non-serialized writer replaced the file right at rename
        if (!fs.existsSync(resolvedPath)) {
          try {
            fs.renameSync(stalePath, resolvedPath);
          } catch {
            // keep fail-closed without deleting mismatched file
          }
        }
        return {
          acquired: false,
          reason: 'WORKER_LOCK_STALE_OWNER_MISMATCH_ABORT',
          lockPath: resolvedPath,
        };
      }

      fs.unlinkSync(stalePath);

      try {
        writeLockAtomicWx(resolvedPath, payloadText);
        committed = true;
        return { acquired: true, lockPath: resolvedPath, lock: payload };
      } catch (wxErr) {
        if (wxErr && wxErr.code === 'EEXIST') {
          return {
            acquired: false,
            reason: 'WORKER_LOCK_EXTERNAL_CONFLICT_AFTER_RECLAIM',
            lockPath: resolvedPath,
          };
        }
        throw wxErr;
      }
    } finally {
      closeGuardTransaction(guardDb, { commit: committed });
    }
  });
}

export function releaseWorkerLock(lockPath, { instanceId, pid = process.pid, busyTimeoutMs = 5000 } = {}) {
  const resolvedPath = path.resolve(lockPath);
  const guardDbPath = `${resolvedPath}.guard.sqlite`;
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  let guardDb = null;
  let committed = false;
  try {
    guardDb = openGuardTransaction(guardDbPath, busyTimeoutMs);
    const existing = readWorkerLockFile(resolvedPath);
    if (!existing.exists) {
      committed = true;
      return { released: false, reason: 'LOCK_NOT_FOUND' };
    }
    if (!existing.valid) {
      return { released: false, reason: 'LOCK_INVALID_OWNERSHIP_REFUSED' };
    }
    if (existing.lock.instanceId !== instanceId || existing.lock.pid !== pid) {
      return {
        released: false,
        reason: 'LOCK_OWNERSHIP_MISMATCH',
        ownerPid: existing.lock.pid,
        ownerInstanceId: existing.lock.instanceId,
      };
    }
    fs.unlinkSync(resolvedPath);
    committed = true;
    return { released: true, lockPath: resolvedPath };
  } finally {
    closeGuardTransaction(guardDb, { commit: committed });
  }
}
