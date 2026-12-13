import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProjectModeConfig } from '../extension/sw_core.mjs';
import { ACTION_TO_MODE, ExtensionLedger, nowIsoLocal } from './ledger.mjs';
import { loadStaticConfig } from './native_host.mjs';
import { checkEnqueueReadiness } from './operator_cli.mjs';
import { DEFAULT_PILOT_CONFIG_PATH, PROTO_ROOT, resolvePilotProjectMapping } from './pilot_config.mjs';
import { PilotOrchestrator } from './pilot_orchestrator.mjs';
import { normalizeCollapsedOutgoingSnapshot } from './pilot_protocol.mjs';
import { acquireWorkerLock, releaseWorkerLock } from './worker_lock.mjs';

const DB_PATH = path.join(PROTO_ROOT, 'state', 'v4ext_ledger.sqlite');
export const DEFAULT_LOCK_PATH = path.join(PROTO_ROOT, 'state', 'pilot_worker.lock.json');
export const DEFAULT_STOP_FILE_PATH = path.join(PROTO_ROOT, 'state', 'pilot_worker.stop.json');
export const DEFAULT_LOG_PATH = path.join(PROTO_ROOT, 'logs', 'pilot_worker.log');
export const DEFAULT_ERR_LOG_PATH = path.join(PROTO_ROOT, 'logs', 'pilot_worker_err.log');

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const k = tok.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i += 1;
      }
    }
  }
  return flags;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function writeWorkerLog(logPath, entry, { consoleStream = 'log' } = {}) {
  const record = {
    tsIso: entry?.tsIso || nowIsoLocal(),
    ...entry,
  };
  const line = JSON.stringify(record);
  if (consoleStream === 'error') {
    console.error(line);
  } else {
    console.log(line);
  }
  if (logPath) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, line + '\n', 'utf8');
    } catch {
      // ignore log append errors so worker loop stays resilient
    }
  }
  return record;
}

export function isTransientConnectionError(errOrMsg) {
  const text = String(errOrMsg?.message || errOrMsg || '');
  if (!text) return false;
  if (/TRANSPORT_STOPPED|DUPLICATE_|EMERGENCY|AMBIGUOUS_SEND|ROOM_NOT_ALLOWED|FORBIDDEN_V3|INVALID_SCHEMA/i.test(text)) {
    return false;
  }
  return /NATIVE_HOST_DISCONNECTED|NATIVE_HOST_TIMEOUT|SQLITE_BUSY|EBUSY|Receiving end does not exist|Could not establish connection|TRANSPORT_TAB_NOT_FOUND_OPEN_ALLOWED_ROOM|STOP_USER_ACTIVE_IN_TRANSPORT_ROOM_TAB|STOP_TAB_VISIBLE_OR_FOCUSED|DEFER_|ABORT_FOREIGN_DRAFT_PRESENT|USER_ACTIVATED_|USER_TYPING_|USER_FOCUSED_|USER_CHANGED_NAVIGATION|TRANSPORT_TAB_CLOSED|COMMAND_WAIT_TIMEOUT|RUNTIME_NOT_MATCHED|TRANSIENT/i.test(
    text
  );
}

function checkStopFileRequested(stopFilePath, lockInfo) {
  if (!stopFilePath || !fs.existsSync(stopFilePath)) return null;
  try {
    const raw = fs.readFileSync(stopFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const pidMatch = Number.isInteger(parsed.pid) && parsed.pid === lockInfo.pid;
    const instanceMatch = typeof parsed.instanceId === 'string' && parsed.instanceId === lockInfo.instanceId;
    if (pidMatch && instanceMatch) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function reconcileWorkerStateOnStartup({
  ledger,
  allowedRoom,
  projectConfig,
  orchestrator,
  staleReadThresholdMs = 60000,
  nowMs = Date.now(),
  logFn = null,
} = {}) {
  const cleanRoomId = String(projectConfig?.chatgptRoomId || allowedRoom?.allowedRoomId || '').toLowerCase();
  const tState = ledger.getTransportState();

  // 1. Cancel ONLY stale queued READ_TRANSCRIPT commands left behind by an earlier dead session.
  // NEVER cancel SEND_ONCE_WITH_RECONCILE and NEVER cancel already-dispatched commands!
  const activeCmds = ledger.db
    .prepare(
      "SELECT cmd_id, action, mode, run_id, status, created_at FROM pending_commands WHERE status IN ('queued', 'dispatched') ORDER BY created_at ASC"
    )
    .all();
  const cancelledStaleReads = [];
  for (const cmd of activeCmds) {
    if (cmd.action !== 'READ_TRANSCRIPT' || cmd.status !== 'queued') continue;
    const createdMs = Date.parse(cmd.created_at || '');
    if (Number.isFinite(createdMs) && nowMs - createdMs >= staleReadThresholdMs) {
      const cRes = ledger.cancelQueuedCommand({
        cmdId: cmd.cmd_id,
        reason: 'STARTUP_RECONCILE_STALE_QUEUED_READ',
        operatorNote: 'pilot_worker_startup',
        roomId: cleanRoomId || null,
      });
      if (cRes?.cancelled) cancelledStaleReads.push(cmd.cmd_id);
    }
  }

  // 2. Reconcile any active delivery/send state from latest stored snapshot without re-executing ambiguous tasks
  let latestSnapshot = null;
  const latestSnapRow = cleanRoomId ? ledger.getLatestSnapshot(cleanRoomId) : null;
  if (latestSnapRow?.snapshot_json) {
    try {
      const parsedSnap = JSON.parse(latestSnapRow.snapshot_json);
      const outgoing =
        typeof ledger.getConfirmedOutgoingPayloadsForRoom === 'function'
          ? ledger.getConfirmedOutgoingPayloadsForRoom(cleanRoomId)
          : ledger.getOutgoingSendsForRoom(cleanRoomId);
      latestSnapshot = normalizeCollapsedOutgoingSnapshot(parsedSnap, {
        roomId: cleanRoomId,
        outgoingSends: outgoing,
      }).snapshot;
    } catch {
      latestSnapshot = null;
    }
  }

  const reconcileRes = orchestrator.reconcileActiveTasksAndSends({ latestSnapshot });
  const activeTask = reconcileRes.activeTask || ledger.getActivePilotTask(projectConfig.projectId);
  const unresolvedSends = cleanRoomId ? ledger.getUnresolvedSends(cleanRoomId) : [];

  const summary = {
    event: 'WORKER_STARTUP_RECONCILED',
    stopped: Number(tState?.stopped) === 1,
    stopReason: tState?.stop_reason || null,
    paused: Number(tState?.paused) === 1,
    pauseReason: tState?.pause_reason || null,
    cancelledStaleReads,
    reconciledSendsCount: reconcileRes.reconciledSends?.length || 0,
    activeTaskId: activeTask?.task_id || null,
    activeTaskStatus: activeTask?.status || null,
    interruptedExecutorPreserved: Boolean(activeTask && activeTask.status === 'dispatched_executor'),
    unresolvedSendsCount: unresolvedSends.length,
  };

  ledger.logEvent('PILOT_WORKER_STARTUP_RECONCILED', summary, { roomId: cleanRoomId || null });
  if (typeof logFn === 'function') {
    logFn(summary);
  }
  return summary;
}

async function waitForCommandSettlement(ledger, cmdId, { timeoutMs = 45000, pollMs = 350, shouldStopFn = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (typeof shouldStopFn === 'function' && shouldStopFn()) {
      return { settled: false, reason: 'WORKER_STOP_REQUESTED', command: ledger.getCommand(cmdId), transportState: ledger.getTransportState() };
    }
    const tState = ledger.getTransportState();
    const row = ledger.getCommand(cmdId);
    if (!row) return { settled: false, reason: 'COMMAND_DISAPPEARED', transportState: tState };
    if (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') {
      let result = null;
      try {
        result = JSON.parse(row.result_json || 'null');
      } catch {
        result = null;
      }
      return { settled: true, command: row, result, transportState: tState };
    }
    if (Number(tState?.stopped) === 1 && row.status === 'queued') {
      return {
        settled: false,
        reason: `STOP_LATCHED_BEFORE_DISPATCH: ${tState.stop_reason}`,
        command: row,
        transportState: tState,
      };
    }
    await sleep(pollMs);
  }
  return { settled: false, reason: 'COMMAND_WAIT_TIMEOUT', command: ledger.getCommand(cmdId), transportState: ledger.getTransportState() };
}

export async function runPilotWorkerCycle({
  ledger,
  allowedRoom,
  projectConfig,
  orchestrator,
  runId = `PILOT-CYCLE-${Date.now()}`,
  waitTimeoutMs = 45000,
  shouldStopFn = null,
} = {}) {
  const isProjectMode = isProjectModeConfig(allowedRoom);
  const cleanRoomId = String(projectConfig?.chatgptRoomId || allowedRoom?.allowedRoomId || '').toLowerCase();
  const cleanProjectUrlId = String(projectConfig?.chatgptProjectUrlId || allowedRoom?.projectUrlId || '').toLowerCase();

  // 1. Check stop + runtime + active queue BEFORE queueing anything (never auto-clears hard stop)
  const readiness = checkEnqueueReadiness(ledger, {
    allowedRoom,
    mode: 'read',
    action: 'READ_TRANSCRIPT',
    targetRoomId: isProjectMode ? cleanRoomId || null : null,
  });
  if (!readiness.ready) {
    const isHardStopped = Number(readiness.transportState?.stopped) === 1;
    return {
      tsIso: nowIsoLocal(),
      ok: false,
      transient: !isHardStopped && readiness.blockers.every((b) => isTransientConnectionError(b) || /ACTIVE_QUEUE_NOT_EMPTY/.test(b)),
      outcome: 'PAUSED_READINESS_NOT_MET',
      blockers: readiness.blockers,
      transportState: readiness.transportState,
    };
  }

  // 2. If there is an active task waiting solely on delivery settlement or executor outcome, reconcile first
  const preReconcile = orchestrator.reconcileActiveTasksAndSends();
  if (
    preReconcile.activeTask &&
    preReconcile.activeTask.status === 'dispatched_executor'
  ) {
    return {
      tsIso: nowIsoLocal(),
      ok: true,
      outcome: 'ACTIVE_TASK_EXECUTOR_IN_FLIGHT',
      activeTask: preReconcile.activeTask,
    };
  }

  // 3. Queue ONE read-only READ_TRANSCRIPT command to capture latest room snapshot
  const readCmdId = `cmd_pilot_read_${Date.now()}`;
  ledger.enqueueCommand({
    cmdId: readCmdId,
    action: 'READ_TRANSCRIPT',
    mode: ACTION_TO_MODE.READ_TRANSCRIPT,
    runId,
    ...(isProjectMode
      ? {
          targetProjectUrlId: cleanProjectUrlId || null,
          targetRoomId: cleanRoomId || null,
        }
      : {}),
  });

  const readSettled = await waitForCommandSettlement(ledger, readCmdId, { timeoutMs: waitTimeoutMs, shouldStopFn });
  if (!readSettled.settled) {
    if (
      (readSettled.reason === 'COMMAND_WAIT_TIMEOUT' || readSettled.reason === 'WORKER_STOP_REQUESTED') &&
      readSettled.command?.status === 'queued'
    ) {
      ledger.cancelQueuedCommand({
        cmdId: readCmdId,
        reason: readSettled.reason === 'WORKER_STOP_REQUESTED' ? 'WORKER_READ_CANCELLED_ON_STOP' : 'WORKER_READ_WAIT_TIMEOUT_TRANSIENT',
        operatorNote: 'pilot_worker_cycle',
        roomId: cleanRoomId || null,
      });
    }
    return {
      tsIso: nowIsoLocal(),
      ok: false,
      transient: isTransientConnectionError(readSettled.reason),
      outcome: 'READ_CYCLE_NOT_COMPLETED',
      readCmdId,
      readSettled,
    };
  }

  if (!readSettled.command || readSettled.command.status !== 'completed') {
    const cmdErr = readSettled.result?.error || readSettled.command?.status || 'READ_FAILED';
    return {
      tsIso: nowIsoLocal(),
      ok: false,
      transient: isTransientConnectionError(cmdErr),
      outcome: 'READ_CYCLE_NOT_COMPLETED',
      readCmdId,
      readSettled,
    };
  }

  const snapRow = ledger.db
    .prepare('SELECT snapshot_json FROM transcript_snapshots WHERE cmd_id = ? ORDER BY id DESC LIMIT 1')
    .get(readCmdId) ||
    ledger.db
      .prepare('SELECT snapshot_json FROM transcript_snapshots WHERE run_id = ? ORDER BY id DESC LIMIT 1')
      .get(runId);

  if (!snapRow) {
    return {
      tsIso: nowIsoLocal(),
      ok: false,
      outcome: 'SNAPSHOT_ROW_MISSING_AFTER_READ',
      readCmdId,
    };
  }

  const snapshot = JSON.parse(snapRow.snapshot_json);
  const stepOutcome = await orchestrator.processSnapshot({ snapshot, runId });

  if (stepOutcome?.delivery?.enqueued && stepOutcome.delivery.cmdId) {
    const sendSettled = await waitForCommandSettlement(ledger, stepOutcome.delivery.cmdId, {
      timeoutMs: Math.max(waitTimeoutMs, 60000),
      shouldStopFn,
    });
    const postReconcile = orchestrator.reconcileActiveTasksAndSends();
    return {
      tsIso: nowIsoLocal(),
      ok: Boolean(sendSettled.settled && sendSettled.command?.status === 'completed'),
      transient: Boolean(!sendSettled.settled && isTransientConnectionError(sendSettled.reason)),
      runId,
      readCmdId,
      stepOutcome,
      sendSettled,
      activeTaskAfter: postReconcile.activeTask,
    };
  }

  return {
    tsIso: nowIsoLocal(),
    ok: true,
    runId,
    readCmdId,
    stepOutcome,
  };
}

async function interruptibleSleep(ms, shouldStopFn) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (shouldStopFn()) break;
    await sleep(Math.min(250, Math.max(20, deadline - Date.now())));
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const configDir = flags['config-dir'] ? path.resolve(String(flags['config-dir'])) : undefined;
  const pilotConfigPath = flags['pilot-config'] ? path.resolve(String(flags['pilot-config'])) : DEFAULT_PILOT_CONFIG_PATH;
  const dbPath = flags.db ? path.resolve(String(flags.db)) : DB_PATH;
  const lockPath = flags['lock-file'] ? path.resolve(String(flags['lock-file'])) : DEFAULT_LOCK_PATH;
  const stopFilePath = flags['stop-file'] ? path.resolve(String(flags['stop-file'])) : DEFAULT_STOP_FILE_PATH;
  const logPath = flags['log-file'] ? path.resolve(String(flags['log-file'])) : DEFAULT_LOG_PATH;
  const errLogPath = flags['err-file'] ? path.resolve(String(flags['err-file'])) : DEFAULT_ERR_LOG_PATH;
  const once = Boolean(flags.once);
  const pollMs = Math.max(1500, Number(flags['poll-ms'] || 5000));

  const lockAcquire = await acquireWorkerLock(lockPath, {
    scriptPath: fileURLToPath(import.meta.url),
    dbPath,
    logPath,
  });
  if (!lockAcquire.acquired) {
    writeWorkerLog(
      errLogPath,
      { event: 'WORKER_LOCK_REFUSED', reason: lockAcquire.reason, lockPath, detail: lockAcquire },
      { consoleStream: 'error' }
    );
    process.exitCode = 1;
    return;
  }

  const lockInfo = lockAcquire.lock;
  writeWorkerLog(logPath, {
    event: 'WORKER_STARTED',
    pid: lockInfo.pid,
    instanceId: lockInfo.instanceId,
    lockPath,
    dbPath,
    pollMs,
    once,
  });

  const { allowedRoom } = loadStaticConfig(configDir);
  const projectConfig = resolvePilotProjectMapping(
    {
      projectUrlId: allowedRoom.projectUrlId,
      roomId: allowedRoom.allowedRoomId,
      roomUrl: allowedRoom.verifiedUrl,
      expectedAllowedRoom: allowedRoom,
    },
    pilotConfigPath
  );

  const ledger = new ExtensionLedger(dbPath);
  const orchestrator = new PilotOrchestrator({
    ledger,
    allowedRoom,
    projectConfig,
    requireStrictBackgroundSend: true,
  });

  let stopRequested = false;
  let stopSignalReason = null;
  const isStopRequested = () => {
    if (stopRequested) return true;
    const fileReq = checkStopFileRequested(stopFilePath, lockInfo);
    if (fileReq) {
      stopRequested = true;
      stopSignalReason = fileReq.reason || 'STOP_FILE_SIGNAL';
      writeWorkerLog(logPath, { event: 'WORKER_STOP_FILE_SIGNAL', reason: stopSignalReason, pid: lockInfo.pid, instanceId: lockInfo.instanceId });
      try {
        fs.unlinkSync(stopFilePath);
      } catch {
        // ignore stop file unlink failure
      }
      return true;
    }
    return false;
  };
  const handleSig = (sig) => {
    stopRequested = true;
    stopSignalReason = `SIGNAL_${sig}`;
    writeWorkerLog(logPath, { event: 'WORKER_SIGNAL_STOP', signal: sig, pid: lockInfo.pid, instanceId: lockInfo.instanceId });
  };
  process.on('SIGINT', handleSig);
  process.on('SIGTERM', handleSig);

  try {
    reconcileWorkerStateOnStartup({
      ledger,
      allowedRoom,
      projectConfig,
      orchestrator,
      logFn: (summary) => writeWorkerLog(logPath, summary),
    });

    let transientStreak = 0;
    do {
      if (isStopRequested()) break;
      let cycle = null;
      try {
        cycle = await runPilotWorkerCycle({
          ledger,
          allowedRoom,
          projectConfig,
          orchestrator,
          runId: flags['run-id'] ? String(flags['run-id']) : `PILOT-${Date.now()}`,
          shouldStopFn: isStopRequested,
        });
        writeWorkerLog(logPath, cycle);
        if (cycle?.transient && !cycle?.ok) {
          transientStreak += 1;
        } else {
          transientStreak = 0;
        }
      } catch (cycleErr) {
        const msg = String(cycleErr?.message || cycleErr);
        const transient = isTransientConnectionError(msg);
        transientStreak += 1;
        writeWorkerLog(
          errLogPath,
          { event: 'WORKER_CYCLE_ERROR', transient, transientStreak, error: msg },
          { consoleStream: 'error' }
        );
        if (!transient && /FATAL|SQLITE_CORRUPT|PILOT_CONFIG/i.test(msg)) {
          process.exitCode = 1;
          break;
        }
      }

      if (once || isStopRequested()) break;
      if (cycle?.outcome === 'PAUSED_READINESS_NOT_MET') {
        const t = cycle.transportState;
        if (Number(t?.stopped) === 1) {
          writeWorkerLog(logPath, {
            event: 'WORKER_HALTED_ON_HARD_STOP',
            stopReason: t.stop_reason,
            stopCategory: t.stop_category || null,
          });
          break;
        }
      }
      const backoffMs = transientStreak > 0 ? Math.min(30000, pollMs * Math.min(4, transientStreak)) : pollMs;
      await interruptibleSleep(backoffMs, isStopRequested);
    } while (!isStopRequested());
  } finally {
    process.removeListener('SIGINT', handleSig);
    process.removeListener('SIGTERM', handleSig);
    try {
      ledger.close();
    } catch {
      // ignore close errors
    }
    const rel = releaseWorkerLock(lockPath, { instanceId: lockInfo.instanceId, pid: lockInfo.pid });
    writeWorkerLog(logPath, {
      event: 'WORKER_STOPPED',
      pid: lockInfo.pid,
      instanceId: lockInfo.instanceId,
      stopReason: stopSignalReason || 'LOOP_EXITED',
      lockReleased: Boolean(rel?.released),
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    const errLogPath = DEFAULT_ERR_LOG_PATH;
    writeWorkerLog(
      errLogPath,
      { event: 'WORKER_FATAL_UNHANDLED', error: String(err?.stack || err?.message || err) },
      { consoleStream: 'error' }
    );
    process.exitCode = 1;
  });
}
