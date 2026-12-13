import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isForbiddenRoomId, isValidUuid, parseChatGptProjectUrl } from '../extension/sw_core.mjs';
import { ACTION_TO_MODE, ExtensionLedger, normalizeText, nowIsoLocal, sha256 } from './ledger.mjs';
import { PROTO_ROOT, loadStaticConfig } from './native_host.mjs';
import {
  buildCommunicationTestPayload,
  buildInspectReadReport,
  buildInspectSendReport,
  buildStatusReport,
  checkEnqueueReadiness,
  describeStopGuidance,
} from './transport_helpers.mjs';
import {
  DEFAULT_GPT_ERR_LOG_PATH,
  DEFAULT_GPT_LOCK_PATH,
  DEFAULT_GPT_LOG_PATH,
  DEFAULT_GPT_STOP_FILE_PATH,
  buildGptModeAllowedRoom,
  resolveGptDbPath,
} from './gpt_worker.mjs';
import { inspectWorkerLock, isPidAlive } from './worker_lock.mjs';

const WORKER_SCRIPT_PATH = path.join(PROTO_ROOT, 'host', 'gpt_worker.mjs');
const DEFAULT_ALLOWED_ROOM_PATH = path.join(PROTO_ROOT, 'config', 'allowed_room.json');

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) flags[k] = true;
      else {
        flags[k] = next;
        i += 1;
      }
    } else {
      pos.push(a);
    }
  }
  return { cmd: pos[0] || 'status', flags };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function checkWindowsGptWorkerOwnership(lockObj, expectedScriptPath = WORKER_SCRIPT_PATH) {
  if (!lockObj || !Number.isInteger(lockObj.pid) || lockObj.pid <= 0) return false;
  const alive = isPidAlive(lockObj.pid);
  if (!alive.alive) return false;
  if (process.platform !== 'win32') {
    return Boolean(lockObj.scriptPath && path.resolve(lockObj.scriptPath) === path.resolve(expectedScriptPath));
  }
  try {
    const cmd = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId = ${lockObj.pid}" -ErrorAction SilentlyContinue).CommandLine`,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (!cmd) return false;
    const cmdLower = cmd.toLowerCase();
    const baseName = path.basename(expectedScriptPath).toLowerCase();
    const fullNorm = path.resolve(expectedScriptPath).toLowerCase();
    return cmdLower.includes(fullNorm) || cmdLower.includes(baseName);
  } catch {
    return false;
  }
}

export async function controlGptWorker({
  action = 'status',
  dbPath,
  configDir = null,
  lockPath = DEFAULT_GPT_LOCK_PATH,
  stopFilePath = DEFAULT_GPT_STOP_FILE_PATH,
  logPath = DEFAULT_GPT_LOG_PATH,
  errLogPath = DEFAULT_GPT_ERR_LOG_PATH,
  workerScriptPath = WORKER_SCRIPT_PATH,
  pollMs = 5000,
  discoverIntervalMs = 30000,
  readIntervalMs = 15000,
  waitSec = 8,
  isOwnedWorkerFn = (lock) => checkWindowsGptWorkerOwnership(lock, workerScriptPath),
  spawnFn = spawn,
} = {}) {
  const insp = await inspectWorkerLock(lockPath, { isOwnedWorkerFn });

  if (action === 'status') {
    return {
      ok: true,
      action: 'status',
      startupPersistenceInstalled: false,
      lockPath,
      stopFilePath,
      logPath,
      errLogPath,
      workerScriptPath,
      inspection: insp,
    };
  }

  if (action === 'start') {
    if (insp.status === 'running') {
      return {
        ok: true,
        action: 'start',
        alreadyRunning: true,
        status: 'running',
        pid: insp.lock.pid,
        instanceId: insp.lock.instanceId,
        startupPersistenceInstalled: false,
        lockPath,
        logPath,
        errLogPath,
      };
    }
    if (insp.status === 'corrupt_lock' || insp.status === 'pid_ownership_mismatch') {
      throw new Error(`UNSAFE_LOCK_PRESENT_REFUSING_START: status=${insp.status}`);
    }

    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.mkdirSync(path.dirname(logPath), { recursive: true });

    const args = [
      '--disable-warning=ExperimentalWarning',
      workerScriptPath,
      '--poll-ms',
      String(pollMs),
      '--discover-interval-ms',
      String(discoverIntervalMs),
      '--read-interval-ms',
      String(readIntervalMs),
      '--lock-file',
      lockPath,
      '--stop-file',
      stopFilePath,
      '--log-file',
      logPath,
      '--err-file',
      errLogPath,
    ];
    if (dbPath) args.push('--db', dbPath);
    if (configDir) args.push('--config-dir', configDir);

    const child = spawnFn(process.execPath, args, {
      cwd: PROTO_ROOT,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    if (!child || !Number.isInteger(child.pid)) {
      throw new Error('FAILED_TO_SPAWN_GPT_WORKER');
    }
    child.unref?.();

    const deadline = Date.now() + Math.max(2, Number(waitSec || 8)) * 1000;
    let confirmedLock = null;
    while (Date.now() < deadline) {
      await sleep(150);
      if (fs.existsSync(lockPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (parsed && parsed.pid === child.pid && parsed.instanceId) {
            confirmedLock = parsed;
            break;
          }
        } catch {
          // retry while lock file finishes writing
        }
      }
    }

    if (!confirmedLock) {
      throw new Error(`GPT_WORKER_LOCK_NOT_CONFIRMED_WITHIN_${waitSec}S (pid=${child.pid})`);
    }

    return {
      ok: true,
      action: 'start',
      alreadyRunning: false,
      status: 'running',
      pid: confirmedLock.pid,
      instanceId: confirmedLock.instanceId,
      windowsHidden: true,
      startupPersistenceInstalled: false,
      lockPath,
      logPath,
      errLogPath,
    };
  }

  if (action === 'stop') {
    if (insp.status === 'not_running') {
      return { ok: true, action: 'stop', status: 'not_running', lockPath };
    }
    if (insp.status === 'corrupt_lock' || insp.status === 'pid_ownership_mismatch') {
      throw new Error(`PID_OWNERSHIP_MISMATCH_OR_CORRUPT_LOCK_ABORT: status=${insp.status}`);
    }
    if (insp.status === 'stale_dead_pid') {
      return {
        ok: true,
        action: 'stop',
        status: 'already_dead_stale_lock_preserved',
        pid: insp.lock.pid,
        instanceId: insp.lock.instanceId,
        lockPath,
      };
    }

    const targetPid = insp.lock.pid;
    const targetInstanceId = insp.lock.instanceId;
    fs.mkdirSync(path.dirname(stopFilePath), { recursive: true });
    fs.writeFileSync(
      stopFilePath,
      JSON.stringify({
        pid: targetPid,
        instanceId: targetInstanceId,
        reason: 'GPT_CLI_STOP',
        requestedAt: nowIsoLocal(),
      }) + '\n',
      'utf8'
    );

    const deadline = Date.now() + Math.max(2, Number(waitSec || 8)) * 1000;
    let graceful = false;
    while (Date.now() < deadline) {
      await sleep(200);
      if (!isPidAlive(targetPid).alive) {
        graceful = true;
        break;
      }
    }

    let forced = false;
    if (!graceful && isPidAlive(targetPid).alive) {
      const stillOwned = await Promise.resolve(isOwnedWorkerFn(insp.lock));
      if (!stillOwned) {
        throw new Error(`PID_OWNERSHIP_CHANGED_BEFORE_FORCE_STOP_ABORT (pid=${targetPid})`);
      }
      process.kill(targetPid, 'SIGKILL');
      forced = true;
    }

    return {
      ok: true,
      action: 'stop',
      status: 'stopped',
      pid: targetPid,
      instanceId: targetInstanceId,
      graceful,
      forced,
      lockPath,
      logPath,
    };
  }

  throw new Error(`UNKNOWN_WORKER_CONTROL_ACTION: ${action}`);
}

export function buildGptStatusReport(ledger, { allowedRoom, workerInspection = null } = {}) {
  const effRoom = buildGptModeAllowedRoom(allowedRoom);
  const base = buildStatusReport(ledger, { allowedRoom: effRoom });
  const rooms = ledger.listRooms({ projectUrlId: effRoom.projectUrlId });
  const discState = ledger.getProjectDiscoveryState(effRoom.projectUrlId);
  const latestDisc = ledger.getLatestDiscoveryRun(effRoom.projectUrlId);
  return {
    ...base,
    configuredBridgeModeOnDisk: allowedRoom?.bridgeMode || 'single_room',
    gptDbPath: ledger.dbPath,
    worker: workerInspection,
    projectDiscoveryState: discState,
    latestDiscoveryRun: latestDisc,
    roomRegistrySummary: {
      total: rooms.length,
      eligible: rooms.filter((r) => Number(r.eligible) === 1).length,
      excludedDone: rooms.filter((r) => r.eligibility_status === 'excluded_done').length,
      excludedForbidden: rooms.filter((r) => r.eligibility_status === 'excluded_forbidden').length,
      duplicateConflicts: rooms.filter((r) => r.eligibility_status === 'conflict_duplicate_title').length,
      pausedRooms: rooms.filter((r) => Number(r.paused) === 1).map((r) => r.room_id),
    },
    rooms,
  };
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const configDir = flags['config-dir'] ? path.resolve(String(flags['config-dir'])) : undefined;
  const { allowedRoom: rawAllowed } = loadStaticConfig(configDir);
  const effRoom = buildGptModeAllowedRoom(rawAllowed);
  const dbPath = resolveGptDbPath(rawAllowed, flags.db);
  const lockPath = flags['lock-file'] ? path.resolve(String(flags['lock-file'])) : DEFAULT_GPT_LOCK_PATH;
  const stopFilePath = flags['stop-file'] ? path.resolve(String(flags['stop-file'])) : DEFAULT_GPT_STOP_FILE_PATH;
  const logPath = flags['log-file'] ? path.resolve(String(flags['log-file'])) : DEFAULT_GPT_LOG_PATH;
  const errLogPath = flags['err-file'] ? path.resolve(String(flags['err-file'])) : DEFAULT_GPT_ERR_LOG_PATH;

  if (cmd === 'start' || cmd === 'stop') {
    const res = await controlGptWorker({
      action: cmd,
      dbPath,
      configDir: configDir || null,
      lockPath,
      stopFilePath,
      logPath,
      errLogPath,
      pollMs: flags['poll-ms'] ? Number(flags['poll-ms']) : 5000,
      discoverIntervalMs: flags['discover-interval-ms'] ? Number(flags['discover-interval-ms']) : 30000,
      readIntervalMs: flags['read-interval-ms'] ? Number(flags['read-interval-ms']) : 15000,
      waitSec: flags['wait-sec'] ? Number(flags['wait-sec']) : 8,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'activate-mode' || cmd === 'deactivate-mode') {
    const cfgPath = flags['config-dir']
      ? path.join(path.resolve(String(flags['config-dir'])), 'allowed_room.json')
      : DEFAULT_ALLOWED_ROOM_PATH;
    const cur = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const nextMode = cmd === 'activate-mode' ? 'gpt_project' : 'single_room';
    const updated = { ...cur, bridgeMode: nextMode };
    fs.writeFileSync(cfgPath, JSON.stringify(updated, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ ok: true, configPath: cfgPath, bridgeMode: nextMode }, null, 2));
    return;
  }

  const ledger = new ExtensionLedger(dbPath);
  try {
    if (cmd === 'status') {
      const workerInsp = await controlGptWorker({ action: 'status', lockPath, stopFilePath, logPath, errLogPath });
      console.log(
        JSON.stringify(
          buildGptStatusReport(ledger, { allowedRoom: rawAllowed, workerInspection: workerInsp }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === 'rooms') {
      const rooms = ledger.listRooms({ projectUrlId: effRoom.projectUrlId });
      console.log(
        JSON.stringify(
          {
            ok: true,
            projectUrlId: effRoom.projectUrlId,
            dbPath,
            projectDiscoveryState: ledger.getProjectDiscoveryState(effRoom.projectUrlId),
            latestDiscoveryRun: ledger.getLatestDiscoveryRun(effRoom.projectUrlId),
            rooms,
          },
          null,
          2
        )
      );
      return;
    }

    if (cmd === 'set-project-index-url') {
      const url = String(flags.url || '').trim();
      if (!url) throw new Error('--url "<CHATGPT_PROJECT_INDEX_URL>" is required');
      const parsed = parseChatGptProjectUrl(url);
      if (!parsed.valid || parsed.projectUrlId !== effRoom.projectUrlId.toLowerCase()) {
        throw new Error(`INVALID_OR_MISMATCHED_PROJECT_URL: expected project ${effRoom.projectUrlId}`);
      }
      const st = ledger.setProjectIndexUrl(effRoom.projectUrlId, parsed.url, 'gpt_cli');
      console.log(JSON.stringify({ ok: true, projectDiscoveryState: st }, null, 2));
      return;
    }

    if (cmd === 'pause-room') {
      const roomId = String(flags['room-id'] || '').trim().toLowerCase();
      if (!isValidUuid(roomId)) throw new Error('--room-id <UUID> is required');
      const reason = String(flags.reason || 'OPERATOR_ROOM_PAUSE');
      const room = ledger.recordRoomRecoverablePause(effRoom.projectUrlId, roomId, reason, {
        detail: { operatorInitiated: true },
        pauseCategory: 'user_interaction',
      });
      console.log(JSON.stringify({ ok: true, roomId, room }, null, 2));
      return;
    }

    if (cmd === 'resume-room') {
      const roomId = String(flags['room-id'] || '').trim().toLowerCase();
      if (!isValidUuid(roomId)) throw new Error('--room-id <UUID> is required');
      const note = String(flags.note || 'gpt_cli_resume');
      const room = ledger.clearRoomRecoverablePause(effRoom.projectUrlId, roomId, note, {
        detail: { operatorInitiated: true },
      });
      console.log(JSON.stringify({ ok: true, roomId, room }, null, 2));
      return;
    }

    if (cmd === 'discover') {
      const readiness = checkEnqueueReadiness(ledger, {
        allowedRoom: effRoom,
        mode: 'discover',
        action: 'DISCOVER_PROJECT_ROOMS',
      });
      if (!readiness.ready) {
        throw new Error(`READINESS_CHECK_FAILED: ${readiness.blockers.join(' | ')}`);
      }
      const runId = flags['run-id'] ? String(flags['run-id']) : `GPT-DISC-${Date.now()}`;
      const cmdId = `cmd_gpt_disc_${Date.now()}`;
      ledger.enqueueCommand({
        cmdId,
        action: 'DISCOVER_PROJECT_ROOMS',
        mode: ACTION_TO_MODE.DISCOVER_PROJECT_ROOMS,
        targetProjectUrlId: effRoom.projectUrlId,
        runId,
      });
      console.log(
        JSON.stringify(
          { ok: true, cmdId, action: 'DISCOVER_PROJECT_ROOMS', mode: 'discover', projectUrlId: effRoom.projectUrlId, runId },
          null,
          2
        )
      );
      return;
    }

    if (cmd === 'check-readiness') {
      const mode = flags.mode === 'send' ? 'send' : flags.mode === 'discover' ? 'discover' : 'read';
      const action =
        mode === 'send'
          ? 'SEND_ONCE_WITH_RECONCILE'
          : mode === 'discover'
            ? 'DISCOVER_PROJECT_ROOMS'
            : 'READ_TRANSCRIPT';
      const roomId = flags['room-id'] ? String(flags['room-id']).trim().toLowerCase() : null;
      const report = checkEnqueueReadiness(ledger, {
        allowedRoom: effRoom,
        mode,
        action,
        targetRoomId: roomId,
        requirePreSendChecks: Boolean(flags['require-pre-send-checks']),
      });
      console.log(JSON.stringify(report, null, 2));
      if (!report.ready) process.exitCode = 1;
      return;
    }

    if (cmd === 'queue-read') {
      const roomId = String(flags['room-id'] || '').trim().toLowerCase();
      if (!isValidUuid(roomId)) throw new Error('--room-id <UUID> is required');
      const readiness = checkEnqueueReadiness(ledger, {
        allowedRoom: effRoom,
        mode: 'read',
        action: 'READ_TRANSCRIPT',
        targetRoomId: roomId,
      });
      if (!readiness.ready) {
        throw new Error(`READINESS_CHECK_FAILED: ${readiness.blockers.join(' | ')}`);
      }
      const runId = flags['run-id'] ? String(flags['run-id']) : `GPT-READ-${Date.now()}`;
      const cmdId = `cmd_gpt_read_${Date.now()}`;
      ledger.enqueueCommand({
        cmdId,
        action: 'READ_TRANSCRIPT',
        mode: ACTION_TO_MODE.READ_TRANSCRIPT,
        targetProjectUrlId: effRoom.projectUrlId,
        targetRoomId: roomId,
        runId,
      });
      console.log(
        JSON.stringify({ ok: true, cmdId, action: 'READ_TRANSCRIPT', mode: 'read', targetRoomId: roomId, runId }, null, 2)
      );
      return;
    }

    if (cmd === 'queue-send') {
      const roomId = String(flags['room-id'] || '').trim().toLowerCase();
      const runId = String(flags['run-id'] || '').trim();
      const marker = String(flags.marker || '').trim();
      const expectedReply = String(flags['expected-reply'] || '').trim();
      if (!isValidUuid(roomId)) throw new Error('--room-id <UUID> is required');
      if (isForbiddenRoomId(roomId, effRoom)) throw new Error(`FORBIDDEN_V3_ROOM_BLOCKED: ${roomId}`);
      if (!runId || !marker || !expectedReply) {
        throw new Error('--room-id, --run-id, --marker, and --expected-reply are required (communication-test payload only)');
      }
      if (flags['disallow-focus-fallback'] && flags['allow-dom-focus-fallback']) {
        throw new Error('CONFLICTING_FOCUS_FALLBACK_FLAGS');
      }

      const readiness = checkEnqueueReadiness(ledger, {
        allowedRoom: effRoom,
        mode: 'send',
        action: 'SEND_ONCE_WITH_RECONCILE',
        targetRoomId: roomId,
        requirePreSendChecks: Boolean(flags['require-pre-send-checks']),
      });
      if (!readiness.ready) {
        throw new Error(`READINESS_CHECK_FAILED: ${readiness.blockers.join(' | ')}`);
      }

      const kind = String(flags.kind || 'V4_GPT_COMM_TEST');
      const turnSeq = Number(flags['turn-seq'] || 1);
      const idempotencyTag = `IDEMP-${runId}-${roomId.slice(0, 8)}-${kind}-${turnSeq}`;
      const idempotencyKey = `${runId}:${roomId}:${kind}:${turnSeq}`;
      const existingSend = ledger.getSend(idempotencyKey);
      if (existingSend && existingSend.status !== 'aborted_unsent') {
        throw new Error(`PRE_ENQUEUE_IDEMPOTENCY_CONFLICT: status=${existingSend.status} key=${idempotencyKey}`);
      }

      const roomRow = ledger.getRoom(effRoom.projectUrlId, roomId);
      const payloadText = buildCommunicationTestPayload({
        runId,
        roomId,
        roomTitle: roomRow.title,
        marker,
        idempotencyTag,
        expectedReply,
      });
      const allowDomFocusFallback = flags['disallow-focus-fallback'] ? false : Boolean(flags['allow-dom-focus-fallback']);
      const cmdId = `cmd_gpt_send_${Date.now()}`;
      ledger.enqueueCommand({
        cmdId,
        action: 'SEND_ONCE_WITH_RECONCILE',
        mode: ACTION_TO_MODE.SEND_ONCE_WITH_RECONCILE,
        targetProjectUrlId: effRoom.projectUrlId,
        targetRoomId: roomId,
        runId,
        kind,
        turnSeq,
        payloadText,
        marker,
        idempotencyTag,
        allowDomFocusFallback,
      });
      console.log(
        JSON.stringify(
          {
            ok: true,
            cmdId,
            action: 'SEND_ONCE_WITH_RECONCILE',
            mode: 'send',
            targetProjectUrlId: effRoom.projectUrlId,
            targetRoomId: roomId,
            roomTitle: roomRow.title,
            runId,
            kind,
            turnSeq,
            marker,
            idempotencyTag,
            expectedReply,
            allowDomFocusFallback,
            payloadSha256: sha256(normalizeText(payloadText)),
          },
          null,
          2
        )
      );
      return;
    }

    if (cmd === 'inspect-read') {
      const roomId = flags['room-id'] ? String(flags['room-id']).trim().toLowerCase() : null;
      const runId = flags['run-id'] ? String(flags['run-id']) : null;
      console.log(JSON.stringify(buildInspectReadReport(ledger, { allowedRoom: effRoom, runId, roomId }), null, 2));
      return;
    }

    if (cmd === 'inspect-send') {
      const roomId = flags['room-id'] ? String(flags['room-id']).trim().toLowerCase() : null;
      const runId = flags['run-id'] ? String(flags['run-id']) : null;
      const cmdId = flags['cmd-id'] ? String(flags['cmd-id']) : null;
      console.log(JSON.stringify(buildInspectSendReport(ledger, { allowedRoom: effRoom, runId, cmdId, roomId }), null, 2));
      return;
    }

    if (cmd === 'stop-emergency') {
      const reason = String(flags.reason || 'OPERATOR_EMERGENCY_STOP');
      const state = ledger.latchStop(reason, { stopCategory: 'emergency', detail: { operatorInitiated: true } });
      console.log(JSON.stringify({ ok: true, transportState: state }, null, 2));
      return;
    }

    if (cmd === 'clear-stop') {
      try {
        const state = ledger.clearStop(flags.note || 'gpt_cli_clear', {
          acknowledgeEmergency: Boolean(flags['acknowledge-emergency']),
        });
        console.log(JSON.stringify({ ok: true, transportState: state }, null, 2));
      } catch (err) {
        const tState = ledger.getTransportState();
        console.log(
          JSON.stringify(
            { ok: false, error: err.message, stopGuidance: describeStopGuidance(tState), transportState: tState },
            null,
            2
          )
        );
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === 'cancel-queued') {
      const cmdId = String(flags['cmd-id'] || '').trim();
      const reason = String(flags.reason || '').trim();
      if (!cmdId || !reason) throw new Error('--cmd-id and --reason are required');
      const res = ledger.cancelQueuedCommand({
        cmdId,
        reason,
        operatorNote: flags.note ? String(flags.note) : null,
        roomId: flags['room-id'] ? String(flags['room-id']).trim().toLowerCase() : null,
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }

    console.log(
      'Usage: node host/gpt_cli.mjs <status|start|stop|rooms|discover|set-project-index-url|pause-room|resume-room|check-readiness|queue-read|queue-send|inspect-read|inspect-send|stop-emergency|clear-stop|cancel-queued|activate-mode|deactivate-mode>'
    );
  } finally {
    ledger.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }, null, 2));
    process.exitCode = 1;
  });
}
