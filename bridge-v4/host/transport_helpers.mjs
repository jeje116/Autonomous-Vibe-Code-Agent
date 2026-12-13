import fs from 'node:fs';
import path from 'node:path';
import '../extension/dom_logic.js';
import {
  isForbiddenRoomId,
  isProjectModeConfig,
  isValidUuid,
  parseChatGptRoomUrl,
} from '../extension/sw_core.mjs';
import { ACTION_TO_MODE, normalizeText, sha256 } from './ledger.mjs';
import {
  PROTO_ROOT,
  buildProvenancePayload,
  compareRuntimeVsDiskIdentity,
  computeDiskExtensionIdentity,
  sanitizeRuntimeIdentity,
} from './native_host.mjs';

export const DEFAULT_LEGACY_ALLOWED_ROOM_PATH = path.join(PROTO_ROOT, 'config', 'allowed_room.json');

export function verifyAndConfigureRoomUrl(roomUrl, allowedRoomPath = DEFAULT_LEGACY_ALLOWED_ROOM_PATH) {
  const allowedRoom = JSON.parse(fs.readFileSync(allowedRoomPath, 'utf8'));
  const parsed = parseChatGptRoomUrl(roomUrl);
  if (!parsed.valid) {
    throw new Error(
      `URL_VERIFICATION_FAILED: Expected https://chatgpt.com/g/${allowedRoom.projectUrlId}[-slug]/c/<uuid>, got "${roomUrl}"`
    );
  }
  if (parsed.projectUrlId !== allowedRoom.projectUrlId.toLowerCase()) {
    throw new Error(
      `PROJECT_URL_ID_MISMATCH: URL belongs to project "${parsed.projectUrlId}", expected "${allowedRoom.projectUrlId}"`
    );
  }
  if (isForbiddenRoomId(parsed.roomId, allowedRoom)) {
    throw new Error(`SAFETY_BLOCK: Refusing forbidden V3 room_id=${parsed.roomId}`);
  }
  const updated = {
    ...allowedRoom,
    allowedRoomId: parsed.roomId,
    configured: true,
    verifiedUrl: parsed.url,
  };
  fs.writeFileSync(allowedRoomPath, JSON.stringify(updated, null, 2) + '\n', 'utf8');
  return updated;
}

export function extractMarkers(text) {
  const s = String(text || '');
  const runId = (s.match(/(?:^|\n)\s*RUN_ID\s*:\s*([^\s\n]+)/i) || [])[1] || null;
  const marker = (s.match(/(?:^|\n)\s*MARKER\s*:\s*([^\s\n]+)/i) || [])[1] || null;
  const endMarker = (s.match(/(?:^|\n)\s*END_MARKER\s*:\s*([^\n]+)/i) || [])[1] || null;
  return { runId, marker, endMarker };
}

export function parseJsonSafe(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function inspectRuntimeIdentityFromLedger(ledger, preferredCmdRow = null) {
  const diskExtensionIdentity = computeDiskExtensionIdentity();

  const latestRuntimeAuditRow = ledger.db
    .prepare(
      `SELECT id, ts_iso, run_id, room_id, event_type, detail_json
       FROM audit_events
       WHERE event_type IN ('CMD_RESULT_RECORDED', 'TRANSCRIPT_SYNCED', 'TAB_DIAGNOSTICS', 'CONTENT_SCRIPT_READY', 'DISCOVERY_RUN_RECORDED', 'TRANSPORT_RUNTIME_READY')
       ORDER BY id DESC LIMIT 1`
    )
    .get();
  const latestAuditDetail = parseJsonSafe(latestRuntimeAuditRow?.detail_json);
  const latestAuditRuntime = sanitizeRuntimeIdentity(latestAuditDetail?.runtimeIdentity);
  const latestEventComparison = latestRuntimeAuditRow
    ? compareRuntimeVsDiskIdentity(latestAuditRuntime, diskExtensionIdentity)
    : {
        status: 'NO_RUNTIME_EVENTS_YET',
        matchesAll: false,
        swMatches: false,
        contentChecked: false,
        contentMatches: null,
        diffs: ['no runtime audit events recorded yet'],
        runtimeReported: null,
        diskExpected: diskExtensionIdentity?.summary || {},
      };

  const currentRuntimeFromLatestEvent = latestRuntimeAuditRow
    ? {
        source: 'latest_runtime_audit_event',
        eventId: latestRuntimeAuditRow.id,
        tsIso: latestRuntimeAuditRow.ts_iso,
        runId: latestRuntimeAuditRow.run_id,
        roomId: latestRuntimeAuditRow.room_id || null,
        cmdId: latestAuditDetail?.cmdId || null,
        eventType: latestRuntimeAuditRow.event_type,
        runtimeIdentity: latestAuditRuntime,
        comparisonStatusInEvent: latestAuditDetail?.comparisonStatus || null,
        comparisonWithDisk: latestEventComparison,
      }
    : {
        source: 'latest_runtime_audit_event',
        eventId: null,
        tsIso: null,
        runId: null,
        roomId: null,
        cmdId: null,
        eventType: null,
        runtimeIdentity: null,
        comparisonStatusInEvent: null,
        comparisonWithDisk: latestEventComparison,
      };

  let latestCommandRecord = null;
  if (preferredCmdRow) {
    const cmdRuntime =
      sanitizeRuntimeIdentity(parseJsonSafe(preferredCmdRow.runtime_identity_json)) ||
      sanitizeRuntimeIdentity(parseJsonSafe(preferredCmdRow.result_json)?.runtimeIdentity);
    const storedDiskSummary = parseJsonSafe(preferredCmdRow.disk_identity_json)?.summary || null;
    const cmdTsMs = Date.parse(preferredCmdRow.updated_at || preferredCmdRow.created_at || '');
    const eventTsMs = Date.parse(latestRuntimeAuditRow?.ts_iso || '');
    const isOlderThanLatestRuntimeEvent = Boolean(
      Number.isFinite(cmdTsMs) && Number.isFinite(eventTsMs) && eventTsMs > cmdTsMs
    );
    const cmdComparison = compareRuntimeVsDiskIdentity(cmdRuntime, diskExtensionIdentity);
    let note = null;
    if (!cmdRuntime && isOlderThanLatestRuntimeEvent && latestAuditRuntime) {
      note =
        'Historical command record precedes a newer runtime event with valid build identity; do not treat this historical LEGACY row as current runtime state.';
    } else if (!cmdRuntime) {
      note = 'Command record has no runtimeIdentity reported.';
    }
    latestCommandRecord = {
      source: 'pending_commands_record',
      cmdId: preferredCmdRow.cmd_id,
      action: preferredCmdRow.action,
      mode: preferredCmdRow.mode || null,
      targetRoomId: preferredCmdRow.target_room_id || null,
      runId: preferredCmdRow.run_id,
      status: preferredCmdRow.status,
      createdAt: preferredCmdRow.created_at,
      updatedAt: preferredCmdRow.updated_at,
      runtimeIdentity: cmdRuntime,
      storedDiskIdentitySummary: storedDiskSummary,
      comparisonWithCurrentDisk: cmdComparison,
      isOlderThanLatestRuntimeEvent,
      note,
    };
  }

  return {
    diskExtensionIdentity,
    latestRuntimeAuditEvent: latestRuntimeAuditRow
      ? {
          id: latestRuntimeAuditRow.id,
          tsIso: latestRuntimeAuditRow.ts_iso,
          runId: latestRuntimeAuditRow.run_id,
          roomId: latestRuntimeAuditRow.room_id || null,
          cmdId: latestAuditDetail?.cmdId || null,
          eventType: latestRuntimeAuditRow.event_type,
          runtimeIdentity: latestAuditRuntime,
          comparisonStatus: latestAuditDetail?.comparisonStatus || null,
        }
      : null,
    currentRuntimeFromLatestEvent,
    latestCommandRecord,
  };
}

export function buildStatusReport(ledger, { allowedRoom }) {
  const tState = ledger.getTransportState();
  const sends = ledger.db.prepare(
    'SELECT idempotency_key, room_id, run_id, status, certainty, actual_dom_role, human_approval, confirmed_turn_index, updated_at FROM outgoing_sends'
  ).all();
  const pendingCmds = ledger.db.prepare(
    'SELECT cmd_id, action, mode, target_project_url_id, target_room_id, run_id, status, created_at, updated_at, result_json, runtime_identity_json, disk_identity_json FROM pending_commands ORDER BY created_at DESC LIMIT 20'
  ).all();
  const stops = ledger.db.prepare(
    'SELECT id, ts_iso, reason, stop_category, tab_id, url FROM stop_events ORDER BY id DESC LIMIT 10'
  ).all();
  const auditEvents = ledger.db.prepare(
    'SELECT id, ts_iso, run_id, event_type, room_id, detail_json FROM audit_events ORDER BY id DESC LIMIT 15'
  ).all();
  const turnsCount = ledger.db.prepare('SELECT COUNT(*) AS c FROM turns_seen').get().c;
  const snapshotsCount = ledger.db.prepare('SELECT COUNT(*) AS c FROM transcript_snapshots').get().c;
  const idInfo = inspectRuntimeIdentityFromLedger(ledger, pendingCmds[0] || null);
  return {
    allowedRoom,
    transportState: tState,
    diskExtensionIdentity: idInfo.diskExtensionIdentity,
    latestRuntimeAuditEvent: idInfo.latestRuntimeAuditEvent,
    currentRuntimeFromLatestEvent: idInfo.currentRuntimeFromLatestEvent,
    latestCommandRecord: idInfo.latestCommandRecord,
    turnsSeenCount: turnsCount,
    transcriptSnapshotsCount: snapshotsCount,
    pendingCommands: pendingCmds,
    outgoingSends: sends,
    recentStopEvents: stops,
    recentAuditEvents: auditEvents,
  };
}

export function buildCommunicationTestPayload({
  runId,
  roomId,
  roomTitle,
  marker,
  idempotencyTag,
  expectedReply,
}) {
  const cleanReply = String(expectedReply || '').trim();
  if (!cleanReply || /[\r\n]/.test(cleanReply)) {
    throw new Error('EXPECTED_REPLY_REQUIRED_SINGLE_LINE');
  }
  const cleanMarker = String(marker || '').trim();
  const cleanTag = String(idempotencyTag || '').trim();
  const cleanRunId = String(runId || '').trim();
  if (cleanReply === cleanMarker || cleanReply === cleanTag || cleanReply === cleanRunId) {
    throw new Error('EXPECTED_REPLY_MUST_DIFFER_FROM_USER_MARKERS');
  }
  if (/approve\s+plan|kalkulator|calculator|\bagy\b|executor|<<<|>>>/i.test(cleanReply)) {
    throw new Error('UNSAFE_EXPECTED_REPLY_CONTENT');
  }
  return buildProvenancePayload({
    runId: cleanRunId,
    roomId,
    roomTitle,
    marker: cleanMarker,
    idempotencyTag: cleanTag,
    bodyLines: [
      'purpose: communication_only_send_test (no executor, no calculator, no approval)',
      `expected_reply_marker: ${cleanReply}`,
      'Instruksi: Ini adalah uji kirim komunikasi satu room Bridge V4 saja (tanpa membuat file, tanpa menjalankan kalkulator/executor, dan tanpa persetujuan rencana).',
      'Balas pesan ini HANYA dengan satu baris persis berikut tanpa teks tambahan atau tanda kutip:',
      cleanReply,
    ],
  });
}

function buildTurnPayloadSummary(parsedSnapshot, { referencePayload = null, referenceSha256 = null } = {}) {
  if (!parsedSnapshot) return null;
  const domHelper = globalThis.__BRIDGE_V4_DOM__;
  if (domHelper && typeof domHelper.computePayloadVerification === 'function') {
    const computedRefSha =
      referenceSha256 ||
      (typeof referencePayload === 'string' && referencePayload.length > 0 ? sha256(normalizeText(referencePayload)) : null);
    return domHelper.computePayloadVerification(parsedSnapshot.turns || [], {
      referencePayload,
      referenceSha256: computedRefSha,
    });
  }
  return parsedSnapshot.domDiagnostics?.payloadVerification || null;
}

export function formatInspectSnapshot(snapRow, { referencePayload = null, referenceSha256 = null } = {}) {
  if (!snapRow?.snapshot_json) return null;
  const parsedSnapshot = JSON.parse(snapRow.snapshot_json);
  const extractedUserMarkers = (parsedSnapshot.turns || [])
    .filter((t) => t.role === 'user')
    .map((t) => ({ turnIndex: t.turnIndex, ...extractMarkers(t.text) }));
  return {
    snapshotId: snapRow.id,
    capturedAt: snapRow.ts_iso,
    runId: snapRow.run_id,
    cmdId: snapRow.cmd_id || parsedSnapshot.cmdId || null,
    action: snapRow.action || parsedSnapshot.action || null,
    mode: snapRow.mode || parsedSnapshot.mode || null,
    roomId: parsedSnapshot.roomId,
    projectUrlId: parsedSnapshot.projectUrlId,
    url: parsedSnapshot.url,
    documentTitle: parsedSnapshot.documentTitle,
    isStreaming: parsedSnapshot.isStreaming,
    contentChanging: Boolean(parsedSnapshot.contentChanging),
    completenessStatus: snapRow.completeness_status || parsedSnapshot.completenessStatus || null,
    diagnosisCategory: snapRow.diagnosis_category || parsedSnapshot.diagnosisCategory || null,
    isFinalSnapshot: Boolean(snapRow.is_final),
    snapshotIncomplete: !snapRow.is_final,
    incompleteReasons: JSON.parse(snapRow.incomplete_reasons_json || '[]'),
    tabDiagnostics: JSON.parse(snapRow.tab_diagnostics_json || '[]'),
    domDiagnostics: parseJsonSafe(snapRow.dom_diagnostics_json) || parsedSnapshot.domDiagnostics || null,
    runtimeIdentity: parseJsonSafe(snapRow.runtime_identity_json) || parsedSnapshot.runtimeIdentity || null,
    turnsCount: parsedSnapshot.turnsCount,
    payloadVerification: buildTurnPayloadSummary(parsedSnapshot, { referencePayload, referenceSha256 }),
    composerMetaOnly: parsedSnapshot.composer,
    extractedUserMarkers,
    turns: parsedSnapshot.turns,
  };
}

export function inspectPreSendSnapshotFacts(
  ledger,
  { allowedRoom, targetRoomId = null, diskExtensionIdentity = null } = {}
) {
  const effectiveRoomId = String(targetRoomId || allowedRoom?.allowedRoomId || '').toLowerCase();
  const diskId = diskExtensionIdentity || computeDiskExtensionIdentity();
  const latestSnapRow = effectiveRoomId
    ? ledger.db
        .prepare(
          'SELECT id, ts_iso, run_id, cmd_id, room_id, tab_diagnostics_json, runtime_identity_json, composer_empty, composer_char_len, snapshot_json FROM transcript_snapshots WHERE LOWER(room_id) = ? ORDER BY id DESC LIMIT 1'
        )
        .get(effectiveRoomId)
    : null;
  const latestStopRow = ledger.db
    .prepare('SELECT id, ts_iso, reason, stop_category FROM stop_events ORDER BY id DESC LIMIT 1')
    .get();

  const blockers = [];
  if (!latestSnapRow) {
    blockers.push('PRE_SEND_SNAPSHOT_MISSING: capture a passive READ snapshot first to verify composer and tab background state');
    return {
      passed: false,
      targetRoomId: effectiveRoomId || null,
      snapshotFound: false,
      snapshotId: null,
      snapshotTsIso: null,
      snapshotRunId: null,
      snapshotCmdId: null,
      latestStopTsIso: latestStopRow?.ts_iso || null,
      latestStopReason: latestStopRow?.reason || null,
      staleAfterStopEvent: false,
      snapshotRuntimeMatch: false,
      composerFound: false,
      composerEmpty: false,
      composerCharLen: null,
      composerFocused: false,
      composerActiveElement: false,
      dormantActiveElementInHiddenTab: false,
      isStreaming: false,
      hasActiveInlineEdit: false,
      tabDiagnosticsCount: 0,
      tabBackgroundVerified: false,
      blockers,
    };
  }

  const snapMs = Date.parse(latestSnapRow.ts_iso || '');
  const stopMs = Date.parse(latestStopRow?.ts_iso || '');
  const staleAfterStopEvent = Boolean(
    latestStopRow && Number.isFinite(snapMs) && Number.isFinite(stopMs) && stopMs > snapMs
  );
  if (staleAfterStopEvent) {
    blockers.push(
      `PRE_SEND_SNAPSHOT_STALE_AFTER_STOP_EVENT: stop(${latestStopRow.ts_iso}:${latestStopRow.reason}) is newer than snapshot(${latestSnapRow.ts_iso})`
    );
  }

  const parsedSnap = parseJsonSafe(latestSnapRow.snapshot_json);
  const snapRuntime = sanitizeRuntimeIdentity(
    parseJsonSafe(latestSnapRow.runtime_identity_json) || parsedSnap?.runtimeIdentity
  );
  const snapRuntimeComp = compareRuntimeVsDiskIdentity(snapRuntime, diskId);
  const snapshotRuntimeMatch = Boolean(snapRuntimeComp?.matchesAll);
  if (!snapshotRuntimeMatch) {
    const rtDiff = Array.isArray(snapRuntimeComp?.diffs) && snapRuntimeComp.diffs.length > 0
      ? snapRuntimeComp.diffs.join('; ')
      : snapRuntimeComp?.status || 'UNKNOWN';
    blockers.push(`PRE_SEND_SNAPSHOT_RUNTIME_MISMATCH: ${rtDiff}`);
  }

  const composerFound = Boolean(parsedSnap?.composer?.found);
  const composerEmpty = Boolean(
    composerFound &&
      Number(latestSnapRow.composer_empty) === 1 &&
      parsedSnap?.composer?.empty === true &&
      Number(latestSnapRow.composer_char_len || 0) === 0
  );
  const composerCharLen =
    parsedSnap?.composer?.charLen ?? (latestSnapRow.composer_char_len !== null ? Number(latestSnapRow.composer_char_len) : null);
  const composerFocused = Boolean(parsedSnap?.composer?.composerFocused);
  const composerActiveElement = Boolean(parsedSnap?.composer?.composerActiveElement);
  const dormantActiveElementInHiddenTab = Boolean(parsedSnap?.composer?.dormantActiveElementInHiddenTab);
  const isStreaming = Boolean(parsedSnap?.isStreaming);
  const hasActiveInlineEdit = Boolean(parsedSnap?.hasActiveInlineEdit);

  if (!composerFound) {
    blockers.push('PRE_SEND_COMPOSER_NOT_FOUND');
  } else if (!composerEmpty) {
    blockers.push(`ABORT_FOREIGN_DRAFT_PRESENT_PRE_ENQUEUE: charLen=${composerCharLen ?? 'unknown'}`);
  }
  if (composerFocused) {
    blockers.push('PRE_SEND_COMPOSER_ACTIVELY_FOCUSED');
  }
  if (isStreaming) {
    blockers.push('PRE_SEND_ASSISTANT_STREAMING');
  }
  if (hasActiveInlineEdit) {
    blockers.push('PRE_SEND_USER_INLINE_EDIT');
  }

  const rawTabs = parseJsonSafe(latestSnapRow.tab_diagnostics_json);
  const roomTabs = Array.isArray(rawTabs)
    ? rawTabs.filter((t) => String(t?.roomId || '').toLowerCase() === effectiveRoomId)
    : [];
  const activeOrVisibleTabs = roomTabs.filter((t) => !isTabBackgroundEligible(t));
  const tabBackgroundVerified = roomTabs.length > 0 && activeOrVisibleTabs.length === 0;
  if (roomTabs.length === 0) {
    blockers.push('PRE_SEND_TAB_DIAGNOSTICS_MISSING');
  } else if (!tabBackgroundVerified) {
    blockers.push(
      `PRE_SEND_TAB_NOT_BACKGROUND_IN_SNAPSHOT: active=${activeOrVisibleTabs[0].active} windowFocused=${activeOrVisibleTabs[0].windowFocused} visibility=${activeOrVisibleTabs[0].visibilityState} hasFocus=${activeOrVisibleTabs[0].documentHasFocus}`
    );
  }

  return {
    passed: blockers.length === 0,
    targetRoomId: effectiveRoomId || null,
    snapshotFound: true,
    snapshotId: latestSnapRow.id,
    snapshotTsIso: latestSnapRow.ts_iso,
    snapshotRunId: latestSnapRow.run_id || null,
    snapshotCmdId: latestSnapRow.cmd_id || null,
    latestStopTsIso: latestStopRow?.ts_iso || null,
    latestStopReason: latestStopRow?.reason || null,
    staleAfterStopEvent,
    snapshotRuntimeMatch,
    composerFound,
    composerEmpty,
    composerCharLen,
    composerFocused,
    composerActiveElement,
    dormantActiveElementInHiddenTab,
    isStreaming,
    hasActiveInlineEdit,
    tabDiagnosticsCount: roomTabs.length,
    tabBackgroundVerified,
    blockers,
  };
}

export function describeStopGuidance(tState, roomState = null) {
  if (!tState) return null;
  if (Number(tState.stopped) === 0) {
    const pausedSource = Number(roomState?.paused) === 1 ? roomState : (Number(tState.paused) === 1 ? tState : null);
    if (pausedSource) {
      return {
        category: 'recoverable_pause',
        state: 'paused',
        roomId: roomState?.room_id || null,
        reason: pausedSource.pause_reason || 'unknown',
        pauseCategory: pausedSource.pause_category || 'user_interaction',
        autoClearAllowed: true,
        autoResumeAllowed: true,
        readAllowedWhilePaused: true,
        manualStepsRequired: [
          'READ_TRANSCRIPT remains enabled while viewing the room.',
          'SEND will resume automatically once the room tab is backgrounded or unfocused-hidden, composer is empty, and no streaming or inline edit is active.',
        ],
      };
    }
    return null;
  }
  if (tState.stop_category === 'emergency') {
    return {
      category: 'emergency',
      reason: tState.stop_reason || 'unknown',
      autoClearAllowed: false,
      manualStepsRequired: [
        'Inspect audit_events and resolve the root safety or foreign-draft cause before resuming.',
        'If a foreign draft sits in the room composer, handle it manually in Chrome; never weaken draft protection.',
        'After confirming safety, clear explicitly with clear-stop --acknowledge-emergency --note "<verified_reason>"',
      ],
    };
  }
  return {
    category: tState.stop_category || 'user_interaction',
    reason: tState.stop_reason || 'unknown',
    autoClearAllowed: false,
    manualStepsRequired: [
      'Move Chrome away from the transport tab (switch tab or keep window unfocused/minimized) before clearing stop.',
      'Re-arm explicitly with clear-stop --note "<tab_backgrounded>"',
    ],
  };
}

export function checkEnqueueReadiness(
  ledger,
  {
    allowedRoom,
    mode = 'read',
    action = 'READ_TRANSCRIPT',
    targetRoomId = null,
    requirePreSendChecks = false,
  } = {}
) {
  const blockers = [];
  const tState = ledger.getTransportState();
  const stopClear = Number(tState?.stopped) === 0;
  if (!stopClear) {
    blockers.push(`TRANSPORT_STOPPED: reason=${tState?.stop_reason || 'unknown'} category=${tState?.stop_category || 'unknown'}`);
  }

  const projectMode = isProjectModeConfig(allowedRoom) || Boolean(targetRoomId);
  const allowedProjId = String(allowedRoom?.projectUrlId || '').toLowerCase();
  const effectiveRoomId = String(targetRoomId || (!isProjectModeConfig(allowedRoom) ? allowedRoom?.allowedRoomId : '') || '').toLowerCase();
  const regRoom = effectiveRoomId && allowedProjId ? ledger.getRoom(allowedProjId, effectiveRoomId) : null;

  const pauseClear = projectMode && effectiveRoomId
    ? Number(regRoom?.paused) !== 1
    : Number(tState?.paused) !== 1;
  if (mode === 'send' && !pauseClear) {
    const pReason = (projectMode && regRoom ? regRoom.pause_reason : tState?.pause_reason) || 'unknown';
    const pCat = (projectMode && regRoom ? regRoom.pause_category : tState?.pause_category) || 'user_interaction';
    blockers.push(`SEND_PAUSED_RECOVERABLE: reason=${pReason} category=${pCat}`);
  }

  let roomValid = false;
  if (mode === 'discover') {
    roomValid = Boolean(allowedRoom?.configured === true && allowedProjId);
    if (!roomValid) {
      blockers.push('PROJECT_NOT_CONFIGURED_OR_INVALID');
    }
  } else if (projectMode) {
    roomValid = Boolean(
      allowedRoom?.configured === true &&
        allowedProjId &&
        isValidUuid(effectiveRoomId) &&
        !isForbiddenRoomId(effectiveRoomId, allowedRoom) &&
        regRoom &&
        Number(regRoom.eligible) === 1
    );
    if (!roomValid) {
      blockers.push(
        `TARGET_ROOM_NOT_ELIGIBLE_OR_INVALID: roomId=${effectiveRoomId || 'missing'} status=${regRoom?.eligibility_status || 'unregistered'}`
      );
    }
  } else {
    const parsedVerified = parseChatGptRoomUrl(allowedRoom?.verifiedUrl || '');
    roomValid = Boolean(
      allowedRoom?.configured === true &&
        effectiveRoomId &&
        allowedProjId &&
        !isForbiddenRoomId(effectiveRoomId, allowedRoom) &&
        parsedVerified.valid &&
        parsedVerified.projectUrlId === allowedProjId &&
        parsedVerified.roomId === effectiveRoomId
    );
    if (!roomValid) {
      blockers.push('ROOM_NOT_CONFIGURED_OR_INVALID: verify allowed_room.json via set-room-url');
    }
  }

  const activeCommands = mode === 'discover'
    ? ledger.db
        .prepare(
          "SELECT cmd_id, action, mode, target_room_id, run_id, status, created_at FROM pending_commands WHERE status IN ('queued', 'dispatched') AND action = 'DISCOVER_PROJECT_ROOMS' ORDER BY created_at ASC"
        )
        .all()
    : projectMode && effectiveRoomId
      ? ledger.db
          .prepare(
            "SELECT cmd_id, action, mode, target_room_id, run_id, status, created_at FROM pending_commands WHERE status IN ('queued', 'dispatched') AND LOWER(target_room_id) = ? ORDER BY created_at ASC"
          )
          .all(effectiveRoomId)
      : ledger.db
          .prepare(
            "SELECT cmd_id, action, mode, target_room_id, run_id, status, created_at FROM pending_commands WHERE status IN ('queued', 'dispatched') ORDER BY created_at ASC"
          )
          .all();

  let activeQueueEmpty = activeCommands.length === 0;
  if (!activeQueueEmpty) {
    const desc = activeCommands.map((c) => `${c.cmd_id}(${c.action}:${c.status})`).join(', ');
    blockers.push(`SAFETY_BLOCK_ACTIVE_QUEUE_NOT_EMPTY: ${desc}`);
  }
  if (mode === 'send' && effectiveRoomId) {
    const unresolved = ledger.getUnresolvedSends(effectiveRoomId);
    if (unresolved.length > 0) {
      activeQueueEmpty = false;
      blockers.push(`UNRESOLVED_SENDS_PRESENT: count=${unresolved.length}`);
    }
  }

  const idInfo = inspectRuntimeIdentityFromLedger(ledger, null);
  const comp = idInfo.currentRuntimeFromLatestEvent.comparisonWithDisk;
  const latestAuditRoomRow = ledger.db
    .prepare(
      `SELECT id, room_id, event_type
       FROM audit_events
       WHERE event_type IN ('CMD_RESULT_RECORDED', 'TRANSCRIPT_SYNCED', 'TAB_DIAGNOSTICS', 'CONTENT_SCRIPT_READY', 'DISCOVERY_RUN_RECORDED', 'TRANSPORT_RUNTIME_READY')
       ORDER BY id DESC LIMIT 1`
    )
    .get();
  const latestEventRoomOk = projectMode
    ? !latestAuditRoomRow?.room_id || !isForbiddenRoomId(latestAuditRoomRow.room_id, allowedRoom)
    : !latestAuditRoomRow?.room_id || String(latestAuditRoomRow.room_id).toLowerCase() === effectiveRoomId;

  const runtimeMatch =
    mode === 'discover'
      ? Boolean(comp?.swMatches === true && comp?.contentMatches !== false && latestEventRoomOk)
      : Boolean(comp?.status === 'MATCH' && comp?.matchesAll === true && latestEventRoomOk);
  if (!runtimeMatch) {
    const diffText = Array.isArray(comp?.diffs) && comp.diffs.length > 0 ? comp.diffs.join('; ') : 'no diffs';
    blockers.push(
      `RUNTIME_NOT_MATCHED: status=${comp?.status || 'UNKNOWN'} roomMatch=${latestEventRoomOk} (${diffText})`
    );
  }

  const preSendSnapshotChecks =
    mode === 'send' ? inspectPreSendSnapshotFacts(ledger, { allowedRoom, targetRoomId: effectiveRoomId }) : null;
  if (mode === 'send' && requirePreSendChecks && preSendSnapshotChecks && !preSendSnapshotChecks.passed) {
    for (const b of preSendSnapshotChecks.blockers) {
      blockers.push(b);
    }
  }

  const checks = {
    runtimeMatch,
    roomValid,
    activeQueueEmpty,
    stopClear,
  };
  if (mode === 'send') {
    checks.pauseClear = pauseClear;
    if (preSendSnapshotChecks) {
      checks.composerEmpty = preSendSnapshotChecks.composerEmpty;
      checks.snapshotTabBackground = preSendSnapshotChecks.tabBackgroundVerified;
      checks.snapshotFreshAfterStop = !preSendSnapshotChecks.staleAfterStopEvent;
    }
  }

  return {
    ready: blockers.length === 0,
    action,
    mode,
    targetRoomId: effectiveRoomId || null,
    requirePreSendChecks: Boolean(requirePreSendChecks),
    stopAutoCleared: false,
    stopGuidance: describeStopGuidance(tState, regRoom),
    checks,
    preSendSnapshotChecks,
    blockers,
    transportState: tState,
    roomState: regRoom || null,
    allowedRoom: {
      configured: Boolean(allowedRoom?.configured),
      bridgeMode: allowedRoom?.bridgeMode || 'single_room',
      projectUrlId: allowedProjId || null,
      allowedRoomId: effectiveRoomId || null,
      allowedTitle: regRoom?.title || allowedRoom?.allowedTitle || null,
      verifiedUrl: regRoom?.room_url || allowedRoom?.verifiedUrl || null,
    },
    activeCommands,
    runtimeComparison: comp,
    latestRuntimeEvent: idInfo.latestRuntimeAuditEvent,
  };
}

export function buildInspectReadReport(
  ledger,
  { allowedRoom, runId = null, roomId = null, referencePayload = null, referenceSha256 = null }
) {
  const cleanRoomId = roomId ? String(roomId).trim().toLowerCase() : null;
  let latestSnapRow = null;
  if (runId && cleanRoomId) {
    latestSnapRow = ledger.db
      .prepare(
        'SELECT id, ts_iso, run_id, cmd_id, action, mode, room_id, url, document_title, is_streaming, is_final, completeness_status, diagnosis_category, incomplete_reasons_json, tab_diagnostics_json, dom_diagnostics_json, runtime_identity_json, turns_count, composer_empty, composer_char_len, snapshot_json FROM transcript_snapshots WHERE run_id = ? AND LOWER(room_id) = ? ORDER BY id DESC LIMIT 1'
      )
      .get(runId, cleanRoomId);
  } else if (runId) {
    latestSnapRow = ledger.db
      .prepare(
        'SELECT id, ts_iso, run_id, cmd_id, action, mode, room_id, url, document_title, is_streaming, is_final, completeness_status, diagnosis_category, incomplete_reasons_json, tab_diagnostics_json, dom_diagnostics_json, runtime_identity_json, turns_count, composer_empty, composer_char_len, snapshot_json FROM transcript_snapshots WHERE run_id = ? ORDER BY id DESC LIMIT 1'
      )
      .get(runId);
  } else if (cleanRoomId) {
    latestSnapRow = ledger.db
      .prepare(
        'SELECT id, ts_iso, run_id, cmd_id, action, mode, room_id, url, document_title, is_streaming, is_final, completeness_status, diagnosis_category, incomplete_reasons_json, tab_diagnostics_json, dom_diagnostics_json, runtime_identity_json, turns_count, composer_empty, composer_char_len, snapshot_json FROM transcript_snapshots WHERE LOWER(room_id) = ? ORDER BY id DESC LIMIT 1'
      )
      .get(cleanRoomId);
  } else {
    latestSnapRow = ledger.db
      .prepare(
        'SELECT id, ts_iso, run_id, cmd_id, action, mode, room_id, url, document_title, is_streaming, is_final, completeness_status, diagnosis_category, incomplete_reasons_json, tab_diagnostics_json, dom_diagnostics_json, runtime_identity_json, turns_count, composer_empty, composer_char_len, snapshot_json FROM transcript_snapshots ORDER BY id DESC LIMIT 1'
      )
      .get();
  }

  let latestReadCmd = null;
  if (runId && cleanRoomId) {
    latestReadCmd = ledger.db
      .prepare(
        "SELECT cmd_id, action, mode, target_room_id, run_id, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'READ_TRANSCRIPT' AND run_id = ? AND LOWER(target_room_id) = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get(runId, cleanRoomId);
  } else if (runId) {
    latestReadCmd = ledger.db
      .prepare(
        "SELECT cmd_id, action, mode, target_room_id, run_id, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'READ_TRANSCRIPT' AND run_id = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get(runId);
  } else if (cleanRoomId) {
    latestReadCmd = ledger.db
      .prepare(
        "SELECT cmd_id, action, mode, target_room_id, run_id, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'READ_TRANSCRIPT' AND LOWER(target_room_id) = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get(cleanRoomId);
  } else {
    latestReadCmd = ledger.db
      .prepare(
        "SELECT cmd_id, action, mode, target_room_id, run_id, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'READ_TRANSCRIPT' ORDER BY created_at DESC LIMIT 1"
      )
      .get();
  }

  const stops = ledger.db
    .prepare('SELECT id, ts_iso, reason, stop_category, tab_id, url, detail_json FROM stop_events ORDER BY id DESC LIMIT 10')
    .all();
  const focusRows = runId
    ? ledger.db
        .prepare('SELECT id, ts_iso, run_id, op_name, fg_changed_ever, worker_fg_stolen_count, clipboard_changed_ever, typing_intact FROM focus_measurements WHERE run_id = ? ORDER BY id DESC LIMIT 10')
        .all(runId)
    : ledger.db
        .prepare('SELECT id, ts_iso, run_id, op_name, fg_changed_ever, worker_fg_stolen_count, clipboard_changed_ever, typing_intact FROM focus_measurements ORDER BY id DESC LIMIT 10')
        .all();
  const runtimeAuditEvents = runId
    ? ledger.db
        .prepare(
          `SELECT id, ts_iso, run_id, room_id, event_type, detail_json
           FROM audit_events
           WHERE event_type IN ('CMD_RESULT_RECORDED', 'TRANSCRIPT_SYNCED', 'TAB_DIAGNOSTICS', 'CONTENT_SCRIPT_READY')
             AND (run_id = ? OR run_id IS NULL)
           ORDER BY id DESC LIMIT 10`
        )
        .all(runId)
    : ledger.db
        .prepare(
          `SELECT id, ts_iso, run_id, room_id, event_type, detail_json
           FROM audit_events
           WHERE event_type IN ('CMD_RESULT_RECORDED', 'TRANSCRIPT_SYNCED', 'TAB_DIAGNOSTICS', 'CONTENT_SCRIPT_READY')
           ORDER BY id DESC LIMIT 10`
        )
        .all();

  const formattedSnap = formatInspectSnapshot(latestSnapRow, { referencePayload, referenceSha256 });
  const idInfo = inspectRuntimeIdentityFromLedger(ledger, latestReadCmd || null);

  return {
    allowedRoom,
    transportState: ledger.getTransportState(),
    filterRunId: runId || null,
    filterRoomId: cleanRoomId || null,
    diskExtensionIdentity: idInfo.diskExtensionIdentity,
    latestRuntimeAuditEvent: idInfo.latestRuntimeAuditEvent,
    currentRuntimeFromLatestEvent: idInfo.currentRuntimeFromLatestEvent,
    latestCommandRecord: idInfo.latestCommandRecord,
    latestReadCommand: latestReadCmd || null,
    latestSnapshot: formattedSnap,
    recentStopEvents: stops,
    recentFocusMeasurements: focusRows,
    recentRuntimeAuditEvents: runtimeAuditEvents,
  };
}

export function buildInspectSendReport(ledger, { allowedRoom, runId = null, cmdId = null, roomId = null } = {}) {
  const explicitRoomId = roomId ? String(roomId).trim().toLowerCase() : null;
  let sendCmd = null;
  if (cmdId) {
    sendCmd = ledger.db
      .prepare(
        "SELECT cmd_id, action, mode, target_project_url_id, target_room_id, run_id, kind, turn_seq, payload_text, marker, idempotency_tag, allow_dom_focus_fallback, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'SEND_ONCE_WITH_RECONCILE' AND cmd_id = ? LIMIT 1"
      )
      .get(cmdId);
  } else if (runId && explicitRoomId) {
    sendCmd = ledger.db
      .prepare(
        "SELECT cmd_id, action, mode, target_project_url_id, target_room_id, run_id, kind, turn_seq, payload_text, marker, idempotency_tag, allow_dom_focus_fallback, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'SEND_ONCE_WITH_RECONCILE' AND run_id = ? AND LOWER(target_room_id) = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get(runId, explicitRoomId);
  } else if (runId) {
    sendCmd = ledger.db
      .prepare(
        "SELECT cmd_id, action, mode, target_project_url_id, target_room_id, run_id, kind, turn_seq, payload_text, marker, idempotency_tag, allow_dom_focus_fallback, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'SEND_ONCE_WITH_RECONCILE' AND run_id = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get(runId);
  } else if (explicitRoomId) {
    sendCmd = ledger.db
      .prepare(
        "SELECT cmd_id, action, mode, target_project_url_id, target_room_id, run_id, kind, turn_seq, payload_text, marker, idempotency_tag, allow_dom_focus_fallback, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'SEND_ONCE_WITH_RECONCILE' AND LOWER(target_room_id) = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get(explicitRoomId);
  } else {
    sendCmd = ledger.db
      .prepare(
        "SELECT cmd_id, action, mode, target_project_url_id, target_room_id, run_id, kind, turn_seq, payload_text, marker, idempotency_tag, allow_dom_focus_fallback, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'SEND_ONCE_WITH_RECONCILE' ORDER BY created_at DESC LIMIT 1"
      )
      .get();
  }

  const effectiveRoomId = String(
    explicitRoomId || sendCmd?.target_room_id || (!isProjectModeConfig(allowedRoom) ? allowedRoom?.allowedRoomId : '') || ''
  ).toLowerCase();
  const resolvedRunId = runId || sendCmd?.run_id || null;

  const outgoingSend = resolvedRunId && effectiveRoomId
    ? ledger.db
        .prepare('SELECT * FROM outgoing_sends WHERE run_id = ? AND LOWER(room_id) = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1')
        .get(resolvedRunId, effectiveRoomId) || null
    : resolvedRunId
      ? ledger.db
          .prepare('SELECT * FROM outgoing_sends WHERE run_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1')
          .get(resolvedRunId) || null
      : effectiveRoomId
        ? ledger.db
            .prepare('SELECT * FROM outgoing_sends WHERE LOWER(room_id) = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1')
            .get(effectiveRoomId) || null
        : null;

  const unresolvedSendsForRoom = effectiveRoomId ? ledger.getUnresolvedSends(effectiveRoomId) : [];
  const activeCommands = effectiveRoomId
    ? ledger.db
        .prepare(
          "SELECT cmd_id, action, mode, target_room_id, run_id, status, created_at, updated_at FROM pending_commands WHERE status IN ('queued', 'dispatched') AND (LOWER(target_room_id) = ? OR target_room_id IS NULL) ORDER BY created_at ASC"
        )
        .all(effectiveRoomId)
    : ledger.db
        .prepare("SELECT cmd_id, action, mode, target_room_id, run_id, status, created_at, updated_at FROM pending_commands WHERE status IN ('queued', 'dispatched') ORDER BY created_at ASC")
        .all();

  const latestReadCmd = resolvedRunId && effectiveRoomId
    ? ledger.db
        .prepare(
          "SELECT cmd_id, action, mode, target_room_id, run_id, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'READ_TRANSCRIPT' AND run_id = ? AND (LOWER(target_room_id) = ? OR target_room_id IS NULL) ORDER BY created_at DESC LIMIT 1"
        )
        .get(resolvedRunId, effectiveRoomId)
    : resolvedRunId
      ? ledger.db
          .prepare(
            "SELECT cmd_id, action, mode, target_room_id, run_id, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'READ_TRANSCRIPT' AND run_id = ? ORDER BY created_at DESC LIMIT 1"
          )
          .get(resolvedRunId)
      : ledger.db
          .prepare(
            "SELECT cmd_id, action, mode, target_room_id, run_id, status, result_json, runtime_identity_json, disk_identity_json, created_at, updated_at FROM pending_commands WHERE action = 'READ_TRANSCRIPT' ORDER BY created_at DESC LIMIT 1"
          )
          .get();

  const latestSnapRow = resolvedRunId && effectiveRoomId
    ? ledger.db
        .prepare(
          'SELECT id, ts_iso, run_id, cmd_id, action, mode, room_id, url, document_title, is_streaming, is_final, completeness_status, diagnosis_category, incomplete_reasons_json, tab_diagnostics_json, dom_diagnostics_json, runtime_identity_json, turns_count, composer_empty, composer_char_len, snapshot_json FROM transcript_snapshots WHERE run_id = ? AND LOWER(room_id) = ? ORDER BY id DESC LIMIT 1'
        )
        .get(resolvedRunId, effectiveRoomId)
    : resolvedRunId
      ? ledger.db
          .prepare(
            'SELECT id, ts_iso, run_id, cmd_id, action, mode, room_id, url, document_title, is_streaming, is_final, completeness_status, diagnosis_category, incomplete_reasons_json, tab_diagnostics_json, dom_diagnostics_json, runtime_identity_json, turns_count, composer_empty, composer_char_len, snapshot_json FROM transcript_snapshots WHERE run_id = ? ORDER BY id DESC LIMIT 1'
          )
          .get(resolvedRunId)
      : null;

  const latestRoomSnapMeta = effectiveRoomId
    ? ledger.db
        .prepare(
          'SELECT id, ts_iso, run_id, cmd_id, action, mode, is_streaming, is_final, completeness_status, diagnosis_category, turns_count, composer_empty, composer_char_len FROM transcript_snapshots WHERE LOWER(room_id) = ? ORDER BY id DESC LIMIT 1'
        )
        .get(effectiveRoomId) || null
    : null;

  const formattedSnap = formatInspectSnapshot(latestSnapRow, {
    referencePayload: sendCmd?.payload_text || null,
  });

  const stops = ledger.db
    .prepare('SELECT id, ts_iso, reason, stop_category, tab_id, url, detail_json FROM stop_events ORDER BY id DESC LIMIT 10')
    .all();
  const runAuditEvents = resolvedRunId
    ? ledger.db
        .prepare('SELECT id, ts_iso, run_id, room_id, event_type, detail_json FROM audit_events WHERE run_id = ? ORDER BY id DESC LIMIT 30')
        .all(resolvedRunId)
    : [];

  const idInfo = inspectRuntimeIdentityFromLedger(ledger, sendCmd || latestReadCmd || null);
  const parsedSendResult = parseJsonSafe(sendCmd?.result_json);

  return {
    allowedRoom,
    targetRoomId: effectiveRoomId || null,
    transportState: ledger.getTransportState(),
    filterRunId: resolvedRunId,
    filterCmdId: cmdId || sendCmd?.cmd_id || null,
    diskExtensionIdentity: idInfo.diskExtensionIdentity,
    latestRuntimeAuditEvent: idInfo.latestRuntimeAuditEvent,
    currentRuntimeFromLatestEvent: idInfo.currentRuntimeFromLatestEvent,
    latestCommandRecord: idInfo.latestCommandRecord,
    activeCommands,
    preSendSnapshotChecks: inspectPreSendSnapshotFacts(ledger, { allowedRoom, targetRoomId: effectiveRoomId }),
    sendCommand: sendCmd
      ? {
          ...sendCmd,
          allow_dom_focus_fallback: Boolean(sendCmd.allow_dom_focus_fallback),
          parsedResult: parsedSendResult,
          payloadSha256: sendCmd.payload_text ? sha256(normalizeText(sendCmd.payload_text)) : null,
        }
      : null,
    outgoingSend,
    unresolvedSendsForRoom,
    latestReadCommand: latestReadCmd || null,
    latestSnapshot: formattedSnap,
    latestRoomSnapshotMeta: latestRoomSnapMeta,
    recentStopEvents: stops,
    runAuditEvents,
  };
}

// An inactive hidden tab can safely share a focused browser window.
export function isTabBackgroundEligible(t) {
  if (!t || t.visibilityState !== 'hidden' || t.documentHasFocus !== false) return false;
  if (t.active === false) return true;
  return t.active === true && t.windowFocused === false;
}
