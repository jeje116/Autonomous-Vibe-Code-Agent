import { queueVerifierRecovery } from './verifier_recovery.mjs';
import { queueTimeoutRecovery } from './timeout_recovery.mjs';
import { matchDroppedFenceLanguageTransformation, normalizeCollapsedOutgoingSnapshot, isSnapshotStreamingOrChanging } from './pilot_protocol.mjs';
import fs from 'node:fs';
import { queuePlanReady } from './plan_ready_notice.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION_TO_MODE, ExtensionLedger, nowIsoLocal } from './ledger.mjs';
import { PROTO_ROOT, loadStaticConfig } from './native_host.mjs';
import { checkEnqueueReadiness, inspectRuntimeIdentityFromLedger } from './transport_helpers.mjs';
import { acquireWorkerLock, releaseWorkerLock } from './worker_lock.mjs';

export const DEFAULT_GPT_DB_PATH = path.join(PROTO_ROOT, 'state', 'v4_gpt_rooms.sqlite');
export const DEFAULT_GPT_LOCK_PATH = path.join(PROTO_ROOT, 'state', 'gpt_worker.lock.json');
export const DEFAULT_GPT_STOP_FILE_PATH = path.join(PROTO_ROOT, 'state', 'gpt_worker.stop.json');
export const DEFAULT_GPT_LOG_PATH = path.join(PROTO_ROOT, 'logs', 'gpt_worker.log');
export const DEFAULT_GPT_ERR_LOG_PATH = path.join(PROTO_ROOT, 'logs', 'gpt_worker_err.log');

export function resolveGptDbPath(allowedRoom = null, dbOverride = null) {
  if (dbOverride) return path.resolve(String(dbOverride));
  if (allowedRoom?.gptOnlyDbPath) return path.resolve(PROTO_ROOT, String(allowedRoom.gptOnlyDbPath));
  return DEFAULT_GPT_DB_PATH;
}

export function buildGptModeAllowedRoom(allowedRoom) {
  return {
    ...(allowedRoom || {}),
    bridgeMode: allowedRoom?.bridgeMode === 'account_rooms' ? 'account_rooms' : 'gpt_project',
  };
}

// Apply the same proof before enrollment, plan registration and later approval.
export function verifiedRoomSnapshot(ledger, snapshot, roomId) {
  if (snapshot?.ok !== true || snapshot.roomId !== roomId ||
      isSnapshotStreamingOrChanging(snapshot) || !Array.isArray(snapshot.turns) ||
      snapshot.turns.some(t => t.streaming)) return null;
  if (snapshot.isFinalSnapshot === true) return snapshot;
  const outgoingSends = ledger.getConfirmedOutgoingPayloadsForRoom(roomId);
  const proof = normalizeCollapsedOutgoingSnapshot(snapshot, {roomId, outgoingSends});
  return proof.normalized ? proof.snapshot : null;
}

// Chrome can renumber virtualized turns. Anchor on a confirmed, room-specific
// outbound message and keep only subsequent live turns for approval/audit.
export function anchoredRoomSnapshot(ledger, snapshot, baseline, scope) {
  const db = ledger.db;
  const fallback = () => filterSnapshotAfterBaseline(snapshot, baseline);
  if (!snapshot?.roomId || !baseline?.enrolled_at) return fallback();
  const turns = snapshot.turns || [];
  const sent = db.prepare(`SELECT c.payload_text, c.kind, c.created_at, o.confirmed_turn_index FROM pending_commands c
    JOIN outgoing_sends o ON o.room_id=c.target_room_id AND o.run_id=c.run_id AND o.kind=c.kind AND o.turn_seq=c.turn_seq
    WHERE c.target_room_id=? AND c.target_project_url_id=? AND c.created_at>=?
    AND o.status='confirmed_in_transcript' AND c.status IN ('completed','failed')
    ORDER BY c.created_at DESC LIMIT 1`).get(snapshot.roomId, scope, baseline.enrolled_at);
  if (!sent) return fallback();
  // Chrome may omit the language label on a fenced block in a confirmed report.
  const matches = turns.filter(t => t.role === 'user' && (t.text === sent.payload_text ||
    matchDroppedFenceLanguageTransformation(sent.payload_text, t.text).matched));
  if (!matches.length) return fallback();
  if (matches.length > 1) return {...snapshot, turns: [], turnsCount: 0};
  const i=turns.indexOf(matches[0]);
  const tail=turns.slice(i);
  if(sent.kind==='plan_ready'){
    const plan=db.prepare("SELECT * FROM pilot_plans WHERE room_id=? AND project_url_id=? AND status='registered'").all(snapshot.roomId,scope);
    if(plan.length!==1 || !sent.payload_text.split('\n').includes('plan_sha256: '+plan[0].plan_sha256)
        || !sent.payload_text.split('\n').includes('plan_id: '+plan[0].plan_id))return fallback();
    const row=db.prepare("SELECT snapshot_json FROM transcript_snapshots WHERE room_id=? AND ts_iso<=? AND action='READ_TRANSCRIPT' ORDER BY id DESC LIMIT 1").get(snapshot.roomId,sent.created_at);
    if(!row)return fallback();
    const before=verifiedRoomSnapshot(ledger, JSON.parse(row.snapshot_json), snapshot.roomId)?.turns;
    if (!before?.length) return fallback();
    const plans=before.filter(t=>t.role==='assistant' && t.textSha256===plan[0].turn_text_sha256);
    if(plans.length!==1 || !i || turns[i-1].text!==before.at(-1).text || turns[i-1].role!==before.at(-1).role)return fallback();
    tail.unshift(plans[0]);
  }
  const start = Math.max(baseline.baseline_max_turn_index + 1, sent.confirmed_turn_index ?? 0);
  const shifted=tail.map((t,n)=>({...t,turnIndex:start+n}));
  return {...snapshot,turns:shifted,turnsCount:shifted.length};
}

export function filterSnapshotAfterBaseline(snapshot, baseline) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  if (!baseline || !Number.isInteger(baseline.baseline_max_turn_index)) {
    return snapshot;
  }
  const maxIdx = baseline.baseline_max_turn_index;
  const turns = Array.isArray(snapshot.turns) ? snapshot.turns : [];
  let latestAssistantBeforeBaseline = null;
  const afterTurns = [];
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i];
    const idx = Number.isInteger(t?.turnIndex) ? t.turnIndex : i;
    if (idx > maxIdx) {
      afterTurns.push(t);
    } else if (
      t?.role === 'assistant' &&
      t?.isStreaming !== true &&
      t?.isFinal !== false &&
      String(t?.text || '').includes('<<<BRIDGE_PLAN>>>') &&
      String(t?.text || '').includes('<<<END_BRIDGE_PLAN>>>')
    ) {
      latestAssistantBeforeBaseline = t;
    }
  }
  const filteredTurns = latestAssistantBeforeBaseline
    ? [latestAssistantBeforeBaseline, ...afterTurns]
    : afterTurns;
  return {
    ...snapshot,
    turns: filteredTurns,
  };
}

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

export function writeGptWorkerLog(logPath, entry, { consoleStream = 'log' } = {}) {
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

export function isTransientGptConnectionError(errOrMsg) {
  const text = String(errOrMsg?.message || errOrMsg || '');
  if (!text) return false;
  if (/TRANSPORT_STOPPED|DUPLICATE_|EMERGENCY|AMBIGUOUS_SEND|ROOM_NOT_ALLOWED|FORBIDDEN_V3|INVALID_SCHEMA/i.test(text)) {
    return false;
  }
  return /NATIVE_HOST_DISCONNECTED|NATIVE_HOST_TIMEOUT|SQLITE_BUSY|EBUSY|Receiving end does not exist|Could not establish connection|TRANSPORT_TAB_NOT_FOUND_OPEN_ALLOWED_ROOM|STOP_USER_ACTIVE_IN_TRANSPORT_ROOM_TAB|STOP_TAB_VISIBLE_OR_FOCUSED|DEFER_|ABORT_FOREIGN_DRAFT_PRESENT|USER_ACTIVATED_|USER_TYPING_|USER_FOCUSED_|USER_CHANGED_NAVIGATION|TRANSPORT_TAB_CLOSED|COMMAND_WAIT_TIMEOUT|RUNTIME_NOT_MATCHED|WAITING_RUNTIME_IDENTITY|PROJECT_INDEX_LINK_REQUIRED|TRANSIENT/i.test(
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

export function reconcileAllRoomUnresolvedSends(ledger, projectUrlId = null) {
  const unresolvedRows = ledger.db
    .prepare(
      "SELECT DISTINCT LOWER(room_id) AS room_id FROM outgoing_sends WHERE status IN ('planned', 'sending_ambiguous', 'sent_unconfirmed')"
    )
    .all();
  const registryRooms = projectUrlId ? ledger.listRooms({ projectUrlId }) : ledger.listRooms();
  const roomSet = new Set([
    ...unresolvedRows.map((r) => r.room_id).filter(Boolean),
    ...registryRooms.map((r) => String(r.room_id || '').toLowerCase()).filter(Boolean),
  ]);

  const reconciledByRoom = {};
  const unresolvedRooms = [];
  for (const roomId of roomSet) {
    const before = ledger.getUnresolvedSends(roomId);
    if (before.length === 0) continue;
    const snapRow = ledger.getLatestSnapshot(roomId);
    if (snapRow?.snapshot_json) {
      try {
        const raw = JSON.parse(snapRow.snapshot_json);
        const parsed = verifiedRoomSnapshot(ledger, raw, roomId);
        if (!parsed && raw?.ok && raw.roomId === roomId && !isSnapshotStreamingOrChanging(raw) &&
            raw.incompleteReasons?.length === 1 && raw.incompleteReasons[0] === 'collapsed_content_unexpanded' &&
            raw.turns?.every(t => !t.streaming)) {
          // A cancelled post-click read can leave the new report itself collapsed.
          // Reconcile only its exact payload. This never authorizes a plan.
          for (const send of before) {
            if (send.status !== 'sent_unconfirmed' || send.certainty !== 'sent') continue;
            const cmd = ledger.db.prepare("SELECT payload_text FROM pending_commands WHERE target_room_id=? AND run_id=? AND kind=? AND turn_seq=? AND action='SEND_ONCE_WITH_RECONCILE'").get(roomId,send.run_id,send.kind,send.turn_seq);
            if (cmd?.payload_text && raw.turns.some(t => t.role === 'user' && t.text === cmd.payload_text &&
                t.text.includes(send.idempotency_tag))) {
              const rec = ledger.reconcileTranscript({idempotencyKey:send.idempotency_key,postSnapshot:raw});
              (reconciledByRoom[roomId] ??= []).push(rec);
            }
          }
        }
        if (parsed && parsed.ok !== false && !parsed.isStreaming && !parsed.contentChanging) {
          const rec = ledger.reconcilePendingSendsFromSnapshot({ roomId, postSnapshot: parsed });
          if (rec.length > 0) reconciledByRoom[roomId] = rec;
        }
      } catch {
        // ignore invalid snapshot json
      }
    }
    const after = ledger.getUnresolvedSends(roomId);
    if (after.length > 0) {
      unresolvedRooms.push({
        roomId,
        count: after.length,
        keys: after.map((s) => ({ idempotencyKey: s.idempotency_key, status: s.status })),
      });
    }
  }
  return { reconciledByRoom, unresolvedRooms };
}

export function reconcileGptWorkerStateOnStartup({
  ledger,
  allowedRoom,
  staleReadThresholdMs = 60000,
  nowMs = Date.now(),
  logFn = null,
} = {}) {
  const effRoom = buildGptModeAllowedRoom(allowedRoom);
  const tState = ledger.getTransportState();

  // 1. Cancel ONLY stale queued READ_TRANSCRIPT or DISCOVER_PROJECT_ROOMS commands.
  //    NEVER cancel SEND_ONCE_WITH_RECONCILE and NEVER cancel already-dispatched commands!
  const activeCmds = ledger.db
    .prepare(
      "SELECT cmd_id, action, mode, target_room_id, run_id, status, created_at FROM pending_commands WHERE status IN ('queued', 'dispatched') ORDER BY created_at ASC"
    )
    .all();
  const cancelledStaleReads = [];
  const cancelledStaleDiscoveries = [];
  const preservedPendingSends = [];

  for (const cmd of activeCmds) {
    if (cmd.action === 'SEND_ONCE_WITH_RECONCILE') {
      preservedPendingSends.push({
        cmdId: cmd.cmd_id,
        status: cmd.status,
        targetRoomId: cmd.target_room_id || null,
        runId: cmd.run_id,
      });
      continue;
    }
    if (cmd.status !== 'queued') continue;
    if (cmd.action !== 'READ_TRANSCRIPT' && cmd.action !== 'DISCOVER_PROJECT_ROOMS') continue;
    const createdMs = Date.parse(cmd.created_at || '');
    if (Number.isFinite(createdMs) && nowMs - createdMs >= staleReadThresholdMs) {
      const reason =
        cmd.action === 'DISCOVER_PROJECT_ROOMS'
          ? 'STARTUP_RECONCILE_STALE_QUEUED_DISCOVERY'
          : 'STARTUP_RECONCILE_STALE_QUEUED_READ';
      const cRes = ledger.cancelQueuedCommand({
        cmdId: cmd.cmd_id,
        reason,
        operatorNote: 'gpt_worker_startup',
        roomId: cmd.target_room_id || null,
      });
      if (cRes?.cancelled) {
        if (cmd.action === 'DISCOVER_PROJECT_ROOMS') cancelledStaleDiscoveries.push(cmd.cmd_id);
        else cancelledStaleReads.push(cmd.cmd_id);
      }
    }
  }

  // 2. Reconcile any unresolved/ambiguous sends against latest stored room snapshots (never auto-retry!)
  const sendRec = reconcileAllRoomUnresolvedSends(ledger, effRoom.projectUrlId);

  const summary = {
    event: 'GPT_WORKER_STARTUP_RECONCILED',
    stopped: Number(tState?.stopped) === 1,
    stopReason: tState?.stop_reason || null,
    cancelledStaleReads,
    cancelledStaleDiscoveries,
    preservedPendingSends,
    reconciledByRoom: sendRec.reconciledByRoom,
    unresolvedRooms: sendRec.unresolvedRooms,
  };

  ledger.logEvent('GPT_WORKER_STARTUP_RECONCILED', summary);
  if (typeof logFn === 'function') {
    logFn(summary);
  }
  return summary;
}

export async function waitForCommandSettlement(
  ledger,
  cmdId,
  { timeoutMs = 45000, pollMs = 350, shouldStopFn = null } = {}
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (typeof shouldStopFn === 'function' && shouldStopFn()) {
      return {
        settled: false,
        reason: 'WORKER_STOP_REQUESTED',
        command: ledger.getCommand(cmdId),
        transportState: ledger.getTransportState(),
      };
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
  return {
    settled: false,
    reason: 'COMMAND_WAIT_TIMEOUT',
    command: ledger.getCommand(cmdId),
    transportState: ledger.getTransportState(),
  };
}

export async function runGptWorkerCycle({
  ledger,
  allowedRoom,
  runId = `GPT-CYCLE-${Date.now()}`,
  waitTimeoutMs = 45000,
  discoverIntervalMs = 30000,
  readIntervalMs = 15000,
  forceDiscover = false,
  nowMs = Date.now(),
  shouldStopFn = null,
  commandWaiterFn = null,
  projectConfigResolver = null,
  orchestratorFactory = null,
} = {}) {
  const effRoom = buildGptModeAllowedRoom(allowedRoom);
  const waiter = commandWaiterFn || ((cmdId, opts) => waitForCommandSettlement(ledger, cmdId, opts));
  const tState = ledger.getTransportState();

  if (Number(tState?.stopped) === 1) {
    return {
      tsIso: nowIsoLocal(),
      ok: false,
      transient: false,
      outcome: 'PAUSED_HARD_STOP',
      transportState: tState,
    };
  }

  const idInfo = inspectRuntimeIdentityFromLedger(ledger, null);
  const comp = idInfo.currentRuntimeFromLatestEvent?.comparisonWithDisk;
  if (!comp || !comp.swMatches || comp.contentMatches === false) {
    return {
      tsIso: nowIsoLocal(),
      ok: false,
      transient: true,
      outcome: 'WAITING_RUNTIME_IDENTITY',
      runtimeComparison: comp || null,
      transportState: tState,
    };
  }

  const preRec = reconcileAllRoomUnresolvedSends(ledger, effRoom.projectUrlId);

  // 1. Periodic discovery (read-only/background; NEVER auto-sends on enrollment)
  let discoveryResult = null;
  const latestDisc = ledger.getLatestDiscoveryRun(effRoom.projectUrlId);
  const lastDiscMs = latestDisc?.finished_at ? Date.parse(latestDisc.finished_at) : NaN;
  const discDue =
    forceDiscover || !latestDisc || !Number.isFinite(lastDiscMs) || nowMs - lastDiscMs >= discoverIntervalMs;

  if (discDue) {
    const discReady = checkEnqueueReadiness(ledger, {
      allowedRoom: effRoom,
      mode: 'discover',
      action: 'DISCOVER_PROJECT_ROOMS',
    });
    if (discReady.ready) {
      const discCmdId = `cmd_gpt_disc_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      ledger.enqueueCommand({
        cmdId: discCmdId,
        action: 'DISCOVER_PROJECT_ROOMS',
        mode: ACTION_TO_MODE.DISCOVER_PROJECT_ROOMS,
        targetProjectUrlId: effRoom.projectUrlId,
        runId: `${runId}-DISC`,
      });
      const discSettled = await waiter(discCmdId, { timeoutMs: waitTimeoutMs, shouldStopFn });
      if (!discSettled.settled && discSettled.command?.status === 'queued') {
        ledger.cancelQueuedCommand({
          cmdId: discCmdId,
          reason:
            discSettled.reason === 'WORKER_STOP_REQUESTED'
              ? 'WORKER_DISCOVERY_CANCELLED_ON_STOP'
              : 'WORKER_DISCOVERY_WAIT_TIMEOUT_TRANSIENT',
          operatorNote: 'gpt_worker_cycle',
        });
      }
      discoveryResult = {
        cmdId: discCmdId,
        settled: Boolean(discSettled.settled),
        status: discSettled.command?.status || null,
        reason: discSettled.reason || null,
        result: discSettled.result || null,
      };
    } else {
      discoveryResult = { skipped: true, blockers: discReady.blockers };
    }
  }

  // 2. Per-room passive READ_TRANSCRIPT for eligible rooms (NEVER auto-enqueues SEND)
  const eligibleRooms = ledger.listRooms({ projectUrlId: effRoom.projectUrlId, onlyEligible: true });
  const roomResults = [];

  for (const room of eligibleRooms) {
    if (typeof shouldStopFn === 'function' && shouldStopFn()) break;
    const roomId = String(room.room_id).toLowerCase();
    const unresolvedCount = ledger.getUnresolvedSends(roomId).length;
    const lastReadMs = room.last_read_at ? Date.parse(room.last_read_at) : NaN;
    const readDue =
      unresolvedCount > 0 ||
      Number(room.paused) === 1 ||
      !room.last_read_at ||
      !Number.isFinite(lastReadMs) ||
      nowMs - lastReadMs >= readIntervalMs;

    if (!readDue) {
      roomResults.push({ roomId, skipped: true, reason: 'READ_NOT_DUE' });
      continue;
    }

    const readiness = checkEnqueueReadiness(ledger, {
      allowedRoom: effRoom,
      mode: 'read',
      action: 'READ_TRANSCRIPT',
      targetRoomId: roomId,
    });
    if (!readiness.ready) {
      roomResults.push({ roomId, skipped: true, blockers: readiness.blockers });
      continue;
    }

    const readCmdId = `cmd_gpt_read_${Date.now()}_${roomId.slice(0, 8)}`;
    ledger.enqueueCommand({
      cmdId: readCmdId,
      action: 'READ_TRANSCRIPT',
      mode: ACTION_TO_MODE.READ_TRANSCRIPT,
      targetProjectUrlId: effRoom.projectUrlId,
      targetRoomId: roomId,
      runId: `${runId}-${roomId.slice(0, 8)}`,
    });
    const settled = await waiter(readCmdId, { timeoutMs: waitTimeoutMs, shouldStopFn });
    if (!settled.settled && settled.command?.status === 'queued') {
      ledger.cancelQueuedCommand({
        cmdId: readCmdId,
        reason:
          settled.reason === 'WORKER_STOP_REQUESTED'
            ? 'WORKER_READ_CANCELLED_ON_STOP'
            : 'WORKER_READ_WAIT_TIMEOUT_TRANSIENT',
        operatorNote: 'gpt_worker_cycle',
        roomId,
      });
    }
    let approvalProcessing = null;
    if (
      effRoom.bridgeMode === 'account_rooms' &&
      settled.settled &&
      settled.command?.status === 'completed' &&
      settled.result?.ok !== false
    ) {
      let snapshot = settled.result?.snapshot || null;
      if (!snapshot) {
        const snapRow = ledger.db.prepare('SELECT snapshot_json FROM transcript_snapshots WHERE room_id = ? AND cmd_id = ? ORDER BY id DESC LIMIT 1').get(roomId, readCmdId);
        if (snapRow?.snapshot_json) {
          try {
            snapshot = JSON.parse(snapRow.snapshot_json);
          } catch {
            snapshot = null;
          }
        }
      }
      snapshot = verifiedRoomSnapshot(ledger, snapshot, roomId);
      if (!snapshot) {
        approvalProcessing = { skipped: true, reason: 'TRANSCRIPT_NOT_VERIFIED' };
      } else {
        const baselineRes = ledger.ensureAccountRoomBaseline({
          projectUrlId: effRoom.projectUrlId,
          roomId,
          snapshot,
        });
        if (baselineRes.inserted) {
          approvalProcessing = {
            skipped: true,
            reason: 'FIRST_ENROLLMENT_BASELINE_RECORDED',
            baseline: baselineRes.baseline,
          };
        } else {
          const filteredSnapshot = anchoredRoomSnapshot(ledger, snapshot, baselineRes.baseline, effRoom.projectUrlId);
          const { resolveAccountRoomProjectConfig, createRoomOrchestrator } = await import("./account_dispatch.mjs");
          const projectConfig = resolveAccountRoomProjectConfig({
            room,
            allowedRoom: effRoom,
            projectConfigResolver,
          });
          if (!projectConfig) {
            approvalProcessing = {
              skipped: true,
              reason: 'ACCOUNT_ROOM_PROJECT_CONFIG_MISSING',
            };
          } else {
            const orchestrator =
              typeof orchestratorFactory === 'function'
                ? orchestratorFactory({ ledger, allowedRoom: effRoom, projectConfig })
                : createRoomOrchestrator({ ledger, allowedRoom: effRoom, projectConfig });
            approvalProcessing = await orchestrator.processSnapshot({
              snapshot: filteredSnapshot,
              runId: `${runId}-${roomId.slice(0, 8)}`,
            });
            if (approvalProcessing?.outcome === 'AWAITING_REVISION_PLAN_OR_CLARIFICATION' &&
                approvalProcessing.auditVerdict === 'REVISION_REQUIRED') {
              approvalProcessing.recovery = queueTimeoutRecovery(ledger, effRoom, projectConfig,
                approvalProcessing.parentTaskId, filteredSnapshot.turns.at(-1));
              if (approvalProcessing.recovery == null && !approvalProcessing.rejectedPlanBlocks?.length &&
                  !approvalProcessing.rejectedPlanRegistrations?.length) {
                approvalProcessing.recovery = await queueVerifierRecovery(ledger, effRoom, projectConfig,
                  approvalProcessing.parentTaskId, filteredSnapshot.turns.at(-1));
              }
            }
          }
        }
      }
    }

    roomResults.push({
      roomId,
      cmdId: readCmdId,
      settled: Boolean(settled.settled),
      status: settled.command?.status || null,
      reason: settled.reason || null,
      error: settled.result?.error || null,
      ...(approvalProcessing ? { approvalProcessing } : {}),
    });
  }

  const postRec = reconcileAllRoomUnresolvedSends(ledger, effRoom.projectUrlId);
  return {
    tsIso: nowIsoLocal(),
    ok: true,
    transient: false,
    outcome: 'GPT_CYCLE_COMPLETED',
    runId,
    discovery: discoveryResult,
    eligibleRoomsCount: eligibleRooms.length,
    roomResults,
    preReconcile: preRec,
    unresolvedRooms: postRec.unresolvedRooms,
  };
}

async function interruptibleSleep(ms, shouldStopFn) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (shouldStopFn()) break;
    await sleep(Math.min(250, Math.max(20, deadline - Date.now())));
  }
}

export function applyHydrogenChoice(allowedRoom, level, family = 'gemini-4-hydrogen') {
  if (typeof family !== 'string' || !/^[a-z0-9][a-z0-9.-]+$/.test(family)) throw Error('INVALID_MODEL_FAMILY');
  if (level !== undefined) {
    if (!['low', 'medium', 'high', 'xhigh'].includes(level)) throw Error('INVALID_HYDROGEN_LEVEL');
    allowedRoom.executor = { ...allowedRoom.executor, model: family + '-' + level, effort: level };
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const configDir = flags['config-dir'] ? path.resolve(String(flags['config-dir'])) : undefined;
  const { allowedRoom: rawAllowed } = loadStaticConfig(configDir);
  if (rawAllowed.bridgeMode !== 'gpt_project' && rawAllowed.bridgeMode !== 'account_rooms') {
    throw new Error('GPT_MODE_NOT_ACTIVE: activate-mode then reconnect extension before starting');
  }
  const allowedRoom = buildGptModeAllowedRoom(rawAllowed);
  applyHydrogenChoice(allowedRoom, flags.hydrogen, flags.family);
  const dbPath = resolveGptDbPath(allowedRoom, flags.db);
  const lockPath = flags['lock-file'] ? path.resolve(String(flags['lock-file'])) : DEFAULT_GPT_LOCK_PATH;
  const stopFilePath = flags['stop-file'] ? path.resolve(String(flags['stop-file'])) : DEFAULT_GPT_STOP_FILE_PATH;
  const logPath = flags['log-file'] ? path.resolve(String(flags['log-file'])) : DEFAULT_GPT_LOG_PATH;
  const errLogPath = flags['err-file'] ? path.resolve(String(flags['err-file'])) : DEFAULT_GPT_ERR_LOG_PATH;
  const once = Boolean(flags.once);
  const pollMs = Math.max(1500, Number(flags['poll-ms'] || 5000));
  const discoverIntervalMs = Math.max(5000, Number(flags['discover-interval-ms'] || 30000));
  const readIntervalMs = Math.max(3000, Number(flags['read-interval-ms'] || 15000));

  const lockAcquire = await acquireWorkerLock(lockPath, {
    scriptPath: fileURLToPath(import.meta.url),
    dbPath,
    logPath,
  });
  if (!lockAcquire.acquired) {
    writeGptWorkerLog(
      errLogPath,
      { event: 'GPT_WORKER_LOCK_REFUSED', reason: lockAcquire.reason, lockPath, detail: lockAcquire },
      { consoleStream: 'error' }
    );
    process.exitCode = 1;
    return;
  }

  const lockInfo = lockAcquire.lock;
  writeGptWorkerLog(logPath, {
    event: 'GPT_WORKER_STARTED',
    pid: lockInfo.pid,
    instanceId: lockInfo.instanceId,
    projectUrlId: allowedRoom.projectUrlId,
    lockPath,
    dbPath,
    pollMs,
    discoverIntervalMs,
    readIntervalMs,
    once,
  });

  const ledger = new ExtensionLedger(dbPath);
  let stopRequested = false;
  let stopSignalReason = null;

  const isStopRequested = () => {
    if (stopRequested) return true;
    const fileReq = checkStopFileRequested(stopFilePath, lockInfo);
    if (fileReq) {
      stopRequested = true;
      stopSignalReason = fileReq.reason || 'STOP_FILE_SIGNAL';
      writeGptWorkerLog(logPath, {
        event: 'GPT_WORKER_STOP_FILE_SIGNAL',
        reason: stopSignalReason,
        pid: lockInfo.pid,
        instanceId: lockInfo.instanceId,
      });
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
    writeGptWorkerLog(logPath, {
      event: 'GPT_WORKER_SIGNAL_STOP',
      signal: sig,
      pid: lockInfo.pid,
      instanceId: lockInfo.instanceId,
    });
  };
  process.on('SIGINT', handleSig);
  process.on('SIGTERM', handleSig);
  try {
    reconcileGptWorkerStateOnStartup({
      ledger,
      allowedRoom,
      logFn: (summary) => writeGptWorkerLog(logPath, summary),
    });

    let transientStreak = 0;
    do {
      if (isStopRequested()) break;
      let cycle = null;
      try {
        cycle = await runGptWorkerCycle({
          ledger,
          allowedRoom,
          runId: flags['run-id'] ? String(flags['run-id']) : `GPT-${Date.now()}`,
          discoverIntervalMs,
          readIntervalMs,
          shouldStopFn: isStopRequested,
        });
        if (allowedRoom.bridgeMode === 'account_rooms' && cycle.ok) {
          for (const result of cycle.roomResults) {
            if (!result.approvalProcessing || result.approvalProcessing.skipped) continue;
            const plans = ledger.db.prepare(`
              SELECT p.plan_id, p.project_id, p.plan_sha256 FROM pilot_plans p
              JOIN room_registry r ON r.room_id=p.room_id AND r.project_url_id=p.project_url_id
              WHERE p.room_id=? AND p.project_url_id=? AND p.status='registered'
                AND r.eligible=1 AND r.extracted_project_id=p.project_id
                AND NOT EXISTS (SELECT 1 FROM pilot_tasks t WHERE t.room_id=p.room_id AND t.active_lock=1)
            `).all(result.roomId, allowedRoom.projectUrlId);
            if (plans.length === 1) {
              const plan = plans[0];
              console.log('PLAN_READY', plan.project_id, result.roomId,
                'APPROVE PLAN', plan.plan_id, 'SHA256', plan.plan_sha256.slice(0, 12));
              result.planReadyNotice = queuePlanReady(ledger, allowedRoom, result.roomId);
            }
          }
        }
        writeGptWorkerLog(logPath, cycle);
        if (cycle?.transient && !cycle?.ok) {
          transientStreak += 1;
        } else {
          transientStreak = 0;
        }
      } catch (cycleErr) {
        const msg = String(cycleErr?.message || cycleErr);
        const transient = isTransientGptConnectionError(msg);
        transientStreak += 1;
        writeGptWorkerLog(
          errLogPath,
          { event: 'GPT_WORKER_CYCLE_ERROR', transient, transientStreak, error: msg },
          { consoleStream: 'error' }
        );
        if (!transient && /FATAL|SQLITE_CORRUPT/i.test(msg)) {
          process.exitCode = 1;
          break;
        }
      }

      if (once || isStopRequested()) break;
      if (cycle?.outcome === 'PAUSED_HARD_STOP') {
        writeGptWorkerLog(logPath, {
          event: 'GPT_WORKER_HALTED_ON_HARD_STOP',
          stopReason: cycle.transportState?.stop_reason || null,
          stopCategory: cycle.transportState?.stop_category || null,
        });
        break;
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
    writeGptWorkerLog(logPath, {
      event: 'GPT_WORKER_STOPPED',
      pid: lockInfo.pid,
      instanceId: lockInfo.instanceId,
      stopReason: stopSignalReason || 'LOOP_EXITED',
      lockReleased: Boolean(rel?.released),
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    writeGptWorkerLog(
      DEFAULT_GPT_ERR_LOG_PATH,
      { event: 'GPT_WORKER_FATAL_UNHANDLED', error: String(err?.stack || err?.message || err) },
      { consoleStream: 'error' }
    );
    process.exitCode = 1;
  });
}
