import { normalizeText, sha256 } from './ledger.mjs';
import { buildProvenancePayload, PROVENANCE_HEADER } from './native_host.mjs';
import {
  PRIMARY_V3_CORE_DIR,
  PRIMARY_V3_WORK_ROOT,
  PROTO_ROOT,
  SIBLING_V4_EXPERIMENT_DIR,
  normalizeFsPath,
} from './pilot_config.mjs';

export const PLAN_BLOCK_START = '<<<BRIDGE_PLAN>>>';
export const PLAN_BLOCK_END = '<<<END_BRIDGE_PLAN>>>';
export const AUDIT_BLOCK_START = '<<<BRIDGE_AUDIT>>>';
export const AUDIT_BLOCK_END = '<<<END_BRIDGE_AUDIT>>>';
export const RESULT_BLOCK_START = '<<<EXECUTOR_RESULT>>>';
export const RESULT_BLOCK_END = '<<<END_EXECUTOR_RESULT>>>';

const PLAN_ID_RE = /^PLAN-[A-Za-z0-9][A-Za-z0-9._-]{2,48}$/;
const APPROVAL_LINE_RE = /^APPROVE\s+PLAN\s+([A-Za-z0-9][A-Za-z0-9._-]{2,48})(?:\s+SHA256\s+([A-Fa-f0-9]{8,64}))?$/i;

/**
 * Classifies turn provenance strictly so Bridge-injected messages (whose DOM role is technically 'user')
 * can NEVER be mistaken for human approval or human instruction.
 */
export function classifyTurnProvenance(turn, outgoingSends = []) {
  const role = String(turn?.role || '').trim().toLowerCase();
  const text = String(turn?.text || '');
  const normText = normalizeText(text);
  const textSha = sha256(normText);

  if (role === 'assistant') {
    return {
      origin: 'assistant_gpt',
      humanEligibleForApproval: false,
      reasons: ['role_assistant'],
    };
  }
  if (role !== 'user') {
    return {
      origin: 'unknown',
      humanEligibleForApproval: false,
      reasons: [`non_user_role_${role || 'empty'}`],
    };
  }

  const bridgeReasons = [];
  if (normText.includes(PROVENANCE_HEADER) || normText.includes('[BRIDGE_V4_SYSTEM_DATA')) {
    bridgeReasons.push('provenance_header_present');
  }
  if (/^\s*human_approval\s*:\s*false\b/im.test(normText)) {
    bridgeReasons.push('human_approval_false_marker');
  }
  if (/^\s*provenance\s*:\s*local_worker/im.test(normText)) {
    bridgeReasons.push('worker_provenance_marker');
  }
  for (const sendRow of outgoingSends || []) {
    if (sendRow?.payload_sha256 && String(sendRow.payload_sha256).toLowerCase() === textSha) {
      bridgeReasons.push(`matched_outgoing_payload_sha256:${sendRow.idempotency_key}`);
    } else if (sendRow?.idempotency_tag && normText.includes(normalizeText(sendRow.idempotency_tag))) {
      bridgeReasons.push(`matched_outgoing_idempotency_tag:${sendRow.idempotency_tag}`);
    }
  }

  if (bridgeReasons.length > 0) {
    return {
      origin: 'bridge_system',
      humanEligibleForApproval: false,
      reasons: bridgeReasons,
    };
  }

  return {
    origin: 'human_user',
    humanEligibleForApproval: true,
    reasons: ['verified_user_role_without_bridge_provenance'],
  };
}

export function isUsableSnapshot(snapshot) {
  return Boolean(
    snapshot &&
      typeof snapshot === 'object' &&
      snapshot.ok !== false &&
      Array.isArray(snapshot.turns) &&
      snapshot.roomId &&
      snapshot.projectUrlId
  );
}

export function isSnapshotStreamingOrChanging(snapshot) {
  return Boolean(snapshot?.isStreaming || snapshot?.conflicts?.isStreaming || snapshot?.contentChanging);
}

/**
 * Narrow, deterministic verification that `domTurnText` differs from `rawPayloadText`
 * SOLELY because the DOM renderer dropped the language label text on one or more
 * fenced code block opening headers (e.g. ```text -> ```), with ZERO altered body,
 * header, marker, or line-count changes.
 */
export function matchDroppedFenceLanguageTransformation(rawPayloadText, domTurnText) {
  if (typeof rawPayloadText !== 'string' || typeof domTurnText !== 'string') {
    return { matched: false, reason: 'INVALID_TEXT_INPUT' };
  }
  const normRaw = normalizeText(rawPayloadText);
  const normDom = normalizeText(domTurnText);
  if (!normRaw || !normDom) {
    return { matched: false, reason: 'EMPTY_TEXT' };
  }
  const rawLines = normRaw.split('\n');
  const domLines = normDom.split('\n');
  if (rawLines.length !== domLines.length) {
    return { matched: false, reason: 'LINE_COUNT_MISMATCH' };
  }

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  const droppedFences = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const rLine = rawLines[i];
    const dLine = domLines[i];

    if (!inFence) {
      const openM = rLine.match(/^([ \t]*)(`{3,}|~{3,})([^\r\n]*)$/);
      const isValidBacktickOpen = Boolean(openM && (openM[2][0] !== '`' || !openM[3].includes('`')));
      if (openM && isValidBacktickOpen) {
        const indent = openM[1];
        const fenceMarker = openM[2];
        const infoString = openM[3];
        inFence = true;
        fenceChar = fenceMarker[0];
        fenceLen = fenceMarker.length;

        const trimmedLang = infoString.trim();
        if (trimmedLang.length > 0) {
          const strippedFenceLine = `${indent}${fenceMarker}`;
          if (dLine === rLine) {
            continue;
          }
          if (dLine === strippedFenceLine) {
            droppedFences.push({
              lineIndex: i,
              fenceMarker,
              droppedLanguageLabel: trimmedLang,
            });
            continue;
          }
          return { matched: false, reason: 'FENCE_HEADER_MISMATCH' };
        }
        if (dLine !== rLine) {
          return { matched: false, reason: 'UNLABELED_FENCE_MISMATCH' };
        }
        continue;
      }

      if (dLine !== rLine) {
        return { matched: false, reason: 'BODY_LINE_MISMATCH' };
      }
    } else {
      if (dLine !== rLine) {
        return { matched: false, reason: 'CODE_BLOCK_BODY_OR_CLOSING_FENCE_MISMATCH' };
      }
      const closeM = rLine.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (closeM && closeM[1][0] === fenceChar && closeM[1].length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }

  if (droppedFences.length === 0) {
    return { matched: false, reason: 'NO_DROPPED_FENCE_LANGUAGE_DETECTED' };
  }

  return {
    matched: true,
    transformation: 'dropped_fenced_code_language_label',
    droppedFences,
  };
}

/**
 * Narrow, non-mutating host snapshot normalization for snapshots blocked SOLELY by
 * `collapsed_content_unexpanded` when every collapsed turn is a user turn whose recomputed
 * text matches a `confirmed_in_transcript` outgoing send in the same room — either by exact
 * `sha256(normalizeText(turn.text))` OR by narrowly proven renderer transformation where the
 * DOM dropped fenced-code language label text (resolved against cryptographically verified
 * `pending_commands.payload_text` + `outgoing_sends.payload_sha256` in the same room).
 * NEVER trusts supplied `turn.textSha256`, NEVER ignores altered bodies, and NEVER mutates
 * the original snapshot.
 */
export function normalizeCollapsedOutgoingSnapshot(
  snapshot,
  { roomId = null, outgoingSends = [], pendingCommands = [] } = {}
) {
  const noOp = (reason) => ({
    snapshot,
    normalized: false,
    normalization: {
      normalized: false,
      applied: false,
      reason,
    },
  });

  if (!isUsableSnapshot(snapshot)) {
    return noOp('SNAPSHOT_NOT_USABLE');
  }

  const targetRoomId = String(roomId || snapshot.roomId || '').trim().toLowerCase();
  if (!targetRoomId || String(snapshot.roomId || '').trim().toLowerCase() !== targetRoomId) {
    return noOp('SNAPSHOT_ROOM_MISMATCH');
  }

  if (snapshot.isFinalSnapshot !== false) {
    return noOp('SNAPSHOT_ALREADY_FINAL');
  }

  if (isSnapshotStreamingOrChanging(snapshot)) {
    return noOp('SNAPSHOT_STREAMING_OR_CHANGING');
  }

  const turns = Array.isArray(snapshot.turns) ? snapshot.turns : [];
  if (turns.some((t) => Boolean(t?.streaming))) {
    return noOp('TURN_STREAMING_PRESENT');
  }

  const incompleteReasons = Array.isArray(snapshot.incompleteReasons)
    ? snapshot.incompleteReasons.filter((r) => typeof r === 'string' && r.length > 0)
    : [];
  if (incompleteReasons.length !== 1 || incompleteReasons[0] !== 'collapsed_content_unexpanded') {
    return noOp('INCOMPLETE_REASONS_NOT_SOLELY_COLLAPSED_CONTENT');
  }

  const collapsedTurns = turns
    .map((t, idx) => ({ turn: t, arrayIndex: idx }))
    .filter(({ turn }) => Boolean(turn?.hasCollapsedContent));
  if (collapsedTurns.length === 0) {
    return noOp('NO_COLLAPSED_TURNS_FOUND');
  }

  const pendingBySha = new Map();
  for (const cmd of pendingCommands || []) {
    if (!cmd || typeof cmd.payload_text !== 'string' || !cmd.payload_text) continue;
    if (cmd.action && cmd.action !== 'SEND_ONCE_WITH_RECONCILE') continue;
    const cmdSha = sha256(normalizeText(cmd.payload_text)).toLowerCase();
    if (!pendingBySha.has(cmdSha)) pendingBySha.set(cmdSha, []);
    pendingBySha.get(cmdSha).push(cmd);
  }

  const confirmedBySha = new Map();
  const confirmedPayloads = [];
  for (const row of outgoingSends || []) {
    if (!row) continue;
    if (String(row.room_id || '').trim().toLowerCase() !== targetRoomId) continue;
    if (row.status !== 'confirmed_in_transcript') continue;
    const payloadSha = String(row.payload_sha256 || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(payloadSha)) continue;

    let rawPayloadText = null;
    let pendingCmdId = row.pending_cmd_id || null;
    if (typeof row.payload_text === 'string' && row.payload_text) {
      if (sha256(normalizeText(row.payload_text)).toLowerCase() === payloadSha) {
        rawPayloadText = row.payload_text;
      }
    }
    if (!rawPayloadText && pendingBySha.has(payloadSha)) {
      const candidates = pendingBySha.get(payloadSha);
      const exactCmd =
        candidates.find(
          (c) =>
            c.run_id === row.run_id &&
            ((c.idempotency_tag && c.idempotency_tag === row.idempotency_tag) ||
              (c.kind === row.kind && Number(c.turn_seq) === Number(row.turn_seq)))
        ) ||
        candidates.find((c) => c.run_id === row.run_id) ||
        (candidates.length === 1 ? candidates[0] : null);
      if (exactCmd) {
        rawPayloadText = exactCmd.payload_text;
        pendingCmdId = exactCmd.cmd_id || pendingCmdId;
      }
    }

    const record = { row, payloadSha, rawPayloadText, pendingCmdId };
    if (!confirmedBySha.has(payloadSha)) {
      confirmedBySha.set(payloadSha, record);
    }
    if (rawPayloadText) {
      confirmedPayloads.push(record);
    }
  }

  const provenCollapsedTurns = [];
  let usedDroppedFenceLangProof = false;
  for (const { turn, arrayIndex } of collapsedTurns) {
    const role = String(turn?.role || '').trim().toLowerCase();
    if (role !== 'user') {
      return noOp('COLLAPSED_NON_USER_TURN_REJECTED');
    }
    if (typeof turn?.text !== 'string') {
      return noOp('COLLAPSED_TURN_TEXT_MISSING');
    }
    const normTurnText = normalizeText(turn.text);
    if (!normTurnText) {
      return noOp('COLLAPSED_TURN_TEXT_EMPTY');
    }
    const recomputedSha = sha256(normTurnText).toLowerCase();
    const exactMatch = confirmedBySha.get(recomputedSha) || null;
    let matchedSend = exactMatch ? exactMatch.row : null;
    let matchedPendingCommandId = exactMatch ? exactMatch.pendingCmdId : null;
    let matchKind = exactMatch ? 'exact_sha256' : null;
    let rendererTransformation = null;

    if (!matchedSend) {
      for (const candidate of confirmedPayloads) {
        const txCheck = matchDroppedFenceLanguageTransformation(candidate.rawPayloadText, turn.text);
        if (txCheck.matched) {
          matchedSend = candidate.row;
          matchedPendingCommandId = candidate.pendingCmdId;
          matchKind = 'dropped_fenced_code_language_label';
          rendererTransformation = {
            kind: txCheck.transformation,
            droppedFences: txCheck.droppedFences,
          };
          usedDroppedFenceLangProof = true;
          break;
        }
      }
    }

    if (!matchedSend) {
      return noOp('COLLAPSED_USER_TURN_NOT_PROVEN_CONFIRMED_OUTGOING');
    }
    provenCollapsedTurns.push({
      arrayIndex,
      turnIndex: Number.isInteger(turn.turnIndex) ? turn.turnIndex : arrayIndex,
      messageId: turn.messageId || null,
      matchKind,
      recomputedTextSha256: recomputedSha,
      matchedPayloadSha256: String(matchedSend.payload_sha256 || '').toLowerCase(),
      matchedIdempotencyKey: matchedSend.idempotency_key || null,
      matchedPendingCommandId: matchedPendingCommandId || null,
      matchedRunId: matchedSend.run_id || null,
      matchedKind: matchedSend.kind || null,
      matchedTurnSeq: matchedSend.turn_seq ?? null,
      matchedConfirmedTurnIndex: matchedSend.confirmed_turn_index ?? null,
      rendererTransformation,
    });
  }

  const originalCompleteness = {
    isFinalSnapshot: snapshot.isFinalSnapshot,
    snapshotIncomplete: snapshot.snapshotIncomplete ?? !snapshot.isFinalSnapshot,
    completenessStatus: snapshot.completenessStatus || null,
    diagnosisCategory: snapshot.diagnosisCategory || null,
    incompleteReasons: [...incompleteReasons],
  };

  const normalizationMetadata = {
    normalized: true,
    applied: true,
    reason: usedDroppedFenceLangProof
      ? 'ONLY_COLLAPSED_CONFIRMED_OUTGOING_USER_TURNS_WITH_DROPPED_FENCE_LANG'
      : 'ONLY_COLLAPSED_CONFIRMED_OUTGOING_USER_TURNS',
    roomId: targetRoomId,
    originalCompleteness,
    provenCollapsedTurns,
  };

  const normalizedSnapshot = {
    ...snapshot,
    isFinalSnapshot: true,
    snapshotIncomplete: false,
    completenessStatus: 'complete',
    diagnosisCategory: 'complete',
    incompleteReasons: [],
    hostNormalization: normalizationMetadata,
    originalSnapshotEvidence: originalCompleteness,
  };

  return {
    snapshot: normalizedSnapshot,
    normalized: true,
    normalization: normalizationMetadata,
  };
}

function scanAssistantDelimitedBlocks(snapshot, projectConfig, { startTag, endTag, blockLabel, parseBodyFn }) {
  if (!isUsableSnapshot(snapshot)) {
    return { ok: false, reason: 'SNAPSHOT_NOT_OK', items: [], rejectedBlocks: [] };
  }
  if (snapshot.isFinalSnapshot === false || isSnapshotStreamingOrChanging(snapshot)) {
    return { ok: false, reason: 'SNAPSHOT_NOT_FINAL_OR_STREAMING', items: [], rejectedBlocks: [] };
  }
  if (String(snapshot.roomId || '').toLowerCase() !== String(projectConfig.chatgptRoomId || '').toLowerCase()) {
    return { ok: false, reason: 'SNAPSHOT_ROOM_MISMATCH', items: [], rejectedBlocks: [] };
  }
  if (String(snapshot.projectUrlId || '').toLowerCase() !== String(projectConfig.chatgptProjectUrlId || '').toLowerCase()) {
    return { ok: false, reason: 'SNAPSHOT_PROJECT_URL_MISMATCH', items: [], rejectedBlocks: [] };
  }

  const items = [];
  const rejectedBlocks = [];

  for (let i = 0; i < snapshot.turns.length; i += 1) {
    const t = snapshot.turns[i];
    if (t.role !== 'assistant' || t.streaming) continue;
    const rawText = String(t.text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = rawText.split('\n');

    let inBlock = false;
    let blockLines = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!inBlock) {
        if (trimmed === startTag) {
          inBlock = true;
          blockLines = [];
        }
        continue;
      }
      if (trimmed === endTag) {
        inBlock = false;
        const parsed = parseBodyFn(blockLines, projectConfig);
        if (parsed.ok) {
          const turnIndex = Number.isInteger(t.turnIndex) ? t.turnIndex : i;
          const turnTextSha256 = sha256(normalizeText(rawText));
          items.push({
            ...parsed.data,
            turnIndex,
            messageId: t.messageId || null,
            turnTextSha256,
          });
        } else {
          rejectedBlocks.push({
            turnIndex: Number.isInteger(t.turnIndex) ? t.turnIndex : i,
            reason: parsed.reason,
          });
        }
        blockLines = [];
        continue;
      }
      blockLines.push(line);
    }
    if (inBlock) {
      rejectedBlocks.push({
        turnIndex: Number.isInteger(t.turnIndex) ? t.turnIndex : i,
        reason: `UNCLOSED_${blockLabel}_BLOCK`,
      });
    }
  }

  return { ok: true, items, rejectedBlocks };
}

/**
 * Extract structured `<<<BRIDGE_PLAN>>> ... <<<END_BRIDGE_PLAN>>>` blocks strictly from finalized
 * `role='assistant'` turns targeted to the configured projectId.
 */
export function extractStructuredPlansFromSnapshot(snapshot, projectConfig) {
  const res = scanAssistantDelimitedBlocks(snapshot, projectConfig, {
    startTag: PLAN_BLOCK_START,
    endTag: PLAN_BLOCK_END,
    blockLabel: 'BRIDGE_PLAN',
    parseBodyFn: parsePlanBodyLines,
  });
  return {
    ok: res.ok,
    reason: res.reason,
    plans: res.items,
    rejectedBlocks: res.rejectedBlocks,
  };
}

/**
 * Extract structured `<<<BRIDGE_AUDIT>>> ... <<<END_BRIDGE_AUDIT>>>` verdicts strictly from finalized
 * `role='assistant'` turns.
 */
export function extractStructuredAuditsFromSnapshot(snapshot, projectConfig) {
  const res = scanAssistantDelimitedBlocks(snapshot, projectConfig, {
    startTag: AUDIT_BLOCK_START,
    endTag: AUDIT_BLOCK_END,
    blockLabel: 'BRIDGE_AUDIT',
    parseBodyFn: parseAuditBodyLines,
  });
  return {
    ok: res.ok,
    reason: res.reason,
    audits: res.items,
    rejectedBlocks: res.rejectedBlocks,
  };
}

function parseKeyValueLines(blockLines, listKeyNames = []) {
  const listSet = new Set(listKeyNames);
  const fields = {};
  const listFields = {};
  for (const name of listKeyNames) listFields[name] = [];
  let activeListKey = null;

  for (const rawLine of blockLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('>')) {
      return { ok: false, reason: 'QUOTED_BLOCK_LINE_REJECTED' };
    }
    const kv = trimmed.match(/^([a-z_]+)\s*:\s*(.*)$/i);
    if (kv && !trimmed.startsWith('-')) {
      const key = kv[1].toLowerCase();
      const val = kv[2].trim();
      if (listSet.has(key)) {
        activeListKey = key;
        if (val) {
          for (const item of val.split(',').map((s) => s.trim()).filter(Boolean)) {
            listFields[key].push(item);
          }
        }
      } else {
        activeListKey = null;
        fields[key] = val;
      }
      continue;
    }
    if (activeListKey && /^[-*]\s+/.test(trimmed)) {
      listFields[activeListKey].push(trimmed.replace(/^[-*]\s+/, '').trim());
    }
  }
  return { ok: true, fields, listFields };
}

function parsePlanBodyLines(blockLines, projectConfig) {
  const parsedKv = parseKeyValueLines(blockLines, ['files', 'checks', 'steps', 'external_services']);
  if (!parsedKv.ok) {
    return {
      ok: false,
      reason: parsedKv.reason === 'QUOTED_BLOCK_LINE_REJECTED' ? 'QUOTED_PLAN_LINE_REJECTED' : parsedKv.reason,
    };
  }
  const { fields, listFields } = parsedKv;

  const planId = String(fields.plan_id || '').trim();
  const projectId = String(fields.project_id || '').trim();
  const goal = String(fields.goal || '').trim();
  const scopeConstraints = String(fields.scope_constraints || '').trim() || null;
  const parentTaskId = String(fields.parent_task_id || '').trim() || null;
  const parentPlanId = String(fields.parent_plan_id || '').trim() || null;
  const revisionScope = String(fields.revision_scope || '').trim() || null;
  const projectDirField = String(fields.project_dir || fields.folder || fields.target_dir || '').trim() || null;
  const deploymentField = String(fields.deployment || '').trim() || null;
  const capabilityExpansionField = String(fields.capability_expansion || '').trim() || null;
  const goalChangeField = String(fields.goal_change || '').trim() || null;

  if (!PLAN_ID_RE.test(planId)) {
    return { ok: false, reason: 'INVALID_OR_MISSING_PLAN_ID' };
  }
  if (projectId !== String(projectConfig.projectId || '').trim()) {
    return { ok: false, reason: `PLAN_PROJECT_ID_MISMATCH: expected=${projectConfig.projectId} got=${projectId || 'none'}` };
  }
  if (!goal) {
    return { ok: false, reason: 'MISSING_PLAN_GOAL' };
  }
  if (listFields.files.length === 0) {
    return { ok: false, reason: 'MISSING_PLAN_FILES' };
  }

  const canonicalObj = {
    plan_id: planId,
    project_id: projectId,
    goal,
    files: listFields.files,
    checks: listFields.checks,
    steps: listFields.steps,
    scope_constraints: scopeConstraints,
    parent_task_id: parentTaskId,
    parent_plan_id: parentPlanId,
    revision_scope: revisionScope,
    ...(projectDirField ? { project_dir: projectDirField } : {}),
    ...(listFields.external_services.length > 0 ? { external_services: listFields.external_services } : {}),
    ...(deploymentField ? { deployment: deploymentField } : {}),
    ...(capabilityExpansionField ? { capability_expansion: capabilityExpansionField } : {}),
    ...(goalChangeField ? { goal_change: goalChangeField } : {}),
  };
  const planSha256 = sha256(JSON.stringify(canonicalObj));

  return {
    ok: true,
    data: {
      ...canonicalObj,
      external_services: listFields.external_services,
      project_dir: projectDirField,
      deployment: deploymentField,
      capability_expansion: capabilityExpansionField,
      goal_change: goalChangeField,
      rawBlockText: blockLines.join('\n'),
      planSha256,
      shortHash: planSha256.slice(0, 12),
    },
  };
}

function parseAuditBodyLines(blockLines) {
  const parsedKv = parseKeyValueLines(blockLines, ['blocking_issues', 'checks_verified']);
  if (!parsedKv.ok) return parsedKv;
  const { fields, listFields } = parsedKv;

  const taskId = String(fields.task_id || '').trim();
  const planId = String(fields.plan_id || '').trim();
  const verdict = String(fields.verdict || '').trim().toUpperCase();
  const summary = String(fields.summary || '').trim();

  if (!taskId) return { ok: false, reason: 'MISSING_AUDIT_TASK_ID' };
  if (!planId) return { ok: false, reason: 'MISSING_AUDIT_PLAN_ID' };
  if (!['PASS', 'REVISION_REQUIRED', 'REJECTED'].includes(verdict)) {
    return { ok: false, reason: `INVALID_AUDIT_VERDICT: ${verdict || 'empty'}` };
  }
  return {
    ok: true,
    data: {
      task_id: taskId,
      plan_id: planId,
      verdict,
      summary,
      checks_verified: listFields.checks_verified,
      blocking_issues: listFields.blocking_issues,
    },
  };
}

const ALIGNMENT_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'only', 'fix', 'bug', 'bugfix',
  'test', 'tests', 'check', 'checks', 'update', 'revision', 'revisi', 'perbaikan', 'teknis',
  'perbaiki', 'sesuai', 'hasil', 'audit', 'dalam', 'lingkup', 'rencana', 'dan', 'yang', 'untuk',
  'pada', 'atau', 'tidak', 'tanpa', 'agar', 'bisa', 'dapat', 'lebih', 'file', 'files', 'code',
]);

const BILINGUAL_CANONICAL_TOKENS = {
  calculator: 'calc',
  kalkulator: 'calc',
  division: 'div',
  pembagian: 'div',
  divide: 'div',
  zero: 'zero',
  nol: 'zero',
  div0: 'zero',
  decimal: 'decimal',
  desimal: 'decimal',
  reset: 'reset',
  clear: 'reset',
  hapus: 'reset',
  local: 'local',
  lokal: 'local',
  offline: 'local',
  web: 'web',
  subtract: 'sub',
  kurang: 'sub',
  multiply: 'mul',
  kali: 'mul',
  add: 'add',
  tambah: 'add',
  error: 'error',
  galat: 'error',
};

function tokenizeAlignmentTerms(text) {
  const tokens = new Set();
  const raw = String(text || '').toLowerCase();
  for (const m of raw.matchAll(/[a-z0-9_.-]{3,}/g)) {
    const w = m[0].replace(/^\.+|\.+$/g, '');
    if (!w || ALIGNMENT_STOPWORDS.has(w)) continue;
    tokens.add(BILINGUAL_CANONICAL_TOKENS[w] || w);
    const dotParts = w.split('.').filter((p) => p.length >= 3 && !ALIGNMENT_STOPWORDS.has(p));
    for (const part of dotParts) {
      tokens.add(BILINGUAL_CANONICAL_TOKENS[part] || part);
    }
  }
  return tokens;
}

export function stripNegationPhrases(text) {
  return String(text || '')
    .toLowerCase()
    // Remove diagnostic tokens and explicit prohibitions, never the following action.
    .replace(/\bexternal_or_network_ref_in_[^\s:]+:(?:xmlhttprequest|websocket)\b/g, ' ')
    .replace(/\b(?:periksa alasan penggunaan|hapus referensi|audit referensi)\s+(?:xmlhttprequest|websocket)\s+pada\s+tests\/[\w./-]+(?=\s|$)/g, ' ')
    .replace(/\btidak mengubah (?:kebutuhan fungsional,\s*)?(?:folder proyek,\s*)?layanan eksternal (?:atau|dan) deployment\b/g, ' ')
    .replace(/\b(?:tanpa|no|zero|without|never|jangan|tidak(?:\s+ada)?)\s+(?:any\s+)?(?:external\s+)?(?:layanan\s+eksternal|external\s+services?|cdn\/?fonts?\/?api|cdn|apis?|network|server\s+eksternal|deploy(?:ment)?|database|auth(?:entication)?|publishing)\b/gi, ' ');
}

function normalizeRelFile(f) {
  return String(f || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

function isLocalTestFile(relPath) {
  const clean = normalizeRelFile(relPath);
  if (!clean || clean.includes('..') || /^[a-z]:\//i.test(clean) || clean.startsWith('/')) return false;
  return /^(?:tests?\/)?[a-z0-9_.-]*(?:test|spec|verify|check)[a-z0-9_.-]*\.(?:m?js|cjs|html)$/.test(clean);
}

function isExplicitEmptyNoneValue(v) {
  const s = String(v || '').trim().toLowerCase();
  return !s || /^(none|no|false|null|n\/a|tidak|tidak ada|kosong|zero|local only|lokal saja)$/i.test(s);
}

/**
 * Deterministic multi-signal verifier deciding whether a GPT-proposed revision plan
 * after `REVISION_REQUIRED` stays strictly within the root human-approved scope.
 * IMPORTANT: NEVER trusts `revision_scope` alone as positive proof.
 */
const templateUrl = /(?<!\S)https:\/\/github\.com\/jeje116\/Autonomous-Vibe-Code-Agent\.git(?=\s|$)/g;
export function localPathText(text) {
  return text.replace(templateUrl, ' ');
}

export function evaluateRevisionWithinApprovedScope({
  rootPlan,
  parentPlan,
  parentTask,
  auditRow = null,
  revisionPlan,
  projectConfig,
}) {
  const reasons = [];
  let requiresNewApproval = false;
  let requiresClarification = false;

  if (!rootPlan || !parentPlan || !parentTask || !revisionPlan || !projectConfig) {
    return {
      withinApprovedScope: false,
      decision: 'CLARIFICATION_REQUIRED',
      reasons: ['MISSING_REVISION_LINEAGE_OR_AUDIT_CONTEXT'],
      evidence: {},
    };
  }

  // 1. Lineage & audit grounding
  if (parentTask.status !== 'audited_needs_revision' || String(parentTask.audit_verdict || '').toUpperCase() !== 'REVISION_REQUIRED') {
    requiresClarification = true;
    reasons.push(`PARENT_TASK_NOT_REVISION_REQUIRED: status=${parentTask.status} verdict=${parentTask.audit_verdict}`);
  }
  if (String(revisionPlan.parent_task_id || '').trim() !== parentTask.task_id) {
    requiresClarification = true;
    reasons.push('REVISION_PARENT_TASK_MISMATCH');
  }
  if (revisionPlan.parent_plan_id && String(revisionPlan.parent_plan_id).trim() !== parentPlan.plan_id) {
    requiresClarification = true;
    reasons.push('REVISION_PARENT_PLAN_MISMATCH');
  }
  if (String(revisionPlan.project_id || '') !== String(rootPlan.project_id || '') || revisionPlan.project_id !== projectConfig.projectId) {
    requiresNewApproval = true;
    reasons.push('REVISION_PROJECT_ID_MISMATCH');
  }

  const revTurn = Number(revisionPlan.turnIndex);
  if (projectConfig.executor?.dangerouslySkipPermissions === true) {
    let previous;
    try { previous = JSON.parse(parentTask.executor_result_json || '{}').effectivePolicy; } catch {}
    if (previous?.dangerouslySkipPermissions !== true) {
      requiresNewApproval = true;
      reasons.push('CLI_TOOL_PERMISSION_EXPANSION');
    }
  }
  const auditTurn = Number(parentTask.audit_turn_index);
  const deliveryTurn = Number(parentTask.delivery_confirmed_turn_index ?? -1);
  if (!Number.isFinite(auditTurn) || !parentTask.audit_text_sha256 || !Number.isFinite(revTurn) || revTurn < auditTurn || revTurn <= deliveryTurn) {
    requiresClarification = true;
    reasons.push('REVISION_TURN_OR_AUDIT_BINDING_INCOMPLETE');
  }

  let parsedTaskAudit = {};
  try {
    parsedTaskAudit = parentTask.audit_json ? JSON.parse(parentTask.audit_json) : {};
  } catch {
    parsedTaskAudit = {};
  }
  const auditSummary = String(auditRow?.summary ?? parsedTaskAudit?.summary ?? '').trim();
  const auditBlocking = Array.isArray(auditRow?.blocking_issues)
    ? auditRow.blocking_issues
    : Array.isArray(parsedTaskAudit?.blocking_issues)
      ? parsedTaskAudit.blocking_issues
      : Array.isArray(parsedTaskAudit?.blockingIssues)
        ? parsedTaskAudit.blockingIssues
        : [];
  const auditIssuesText = auditBlocking.map((x) => String(x || '').trim()).filter(Boolean);
  if (!auditSummary && auditIssuesText.length === 0) {
    requiresClarification = true;
    reasons.push('AUDIT_DEFECT_DESCRIPTION_MISSING');
  }

  let rootPlanJson = {};
  let parentPlanJson = {};
  try {
    rootPlanJson = typeof rootPlan.plan_json === 'string' ? JSON.parse(rootPlan.plan_json) : rootPlan.plan_json || {};
  } catch {
    rootPlanJson = {};
  }
  try {
    parentPlanJson = typeof parentPlan.plan_json === 'string' ? JSON.parse(parentPlan.plan_json) : parentPlan.plan_json || {};
  } catch {
    parentPlanJson = {};
  }

  // 2. Project directory & path boundary verification
  if (revisionPlan.project_dir && normalizeFsPath(revisionPlan.project_dir) !== normalizeFsPath(projectConfig.projectDir)) {
    requiresNewApproval = true;
    reasons.push(`PROJECT_DIR_CHANGED: expected=${projectConfig.projectDir} got=${revisionPlan.project_dir}`);
  }

  const expectedProjNorm = normalizeFsPath(projectConfig.projectDir);
  const protectedDirs = [PROTO_ROOT, PRIMARY_V3_WORK_ROOT, PRIMARY_V3_CORE_DIR, SIBLING_V4_EXPERIMENT_DIR].map((d) =>
    normalizeFsPath(d)
  );
  const fullRevInspectText = [
    revisionPlan.rawBlockText || '',
    revisionPlan.goal || '',
    ...(revisionPlan.files || []),
    ...(revisionPlan.steps || []),
    ...(revisionPlan.checks || []),
    revisionPlan.scope_constraints || '',
    revisionPlan.revision_scope || '',
  ].join('\n');

  const localText = localPathText(fullRevInspectText).toLowerCase();
  if (localText !== fullRevInspectText.toLowerCase() && !String(rootPlanJson.rawBlockText || '').match(templateUrl)) {
    requiresNewApproval = true;
    reasons.push('NEW_TEMPLATE_REPOSITORY_REFERENCE');
  }
  for (const dirNorm of new Set(protectedDirs)) {
    const dirBase = dirNorm.split(/[\\/]/).pop();
    if (localText.includes(dirNorm) || (dirBase && localText.includes(dirBase))) {
      requiresNewApproval = true;
      reasons.push(`PROTECTED_PATH_REFERENCED: ${dirBase}`);
    }
  }

  const winAbsMatches = fullRevInspectText.match(/[A-Za-z]:\\[^\s"'`,;]+/g) || [];
  for (const absPath of winAbsMatches) {
    const normAbs = normalizeFsPath(absPath);
    if (normAbs !== expectedProjNorm && !normAbs.startsWith(`${expectedProjNorm}\\`)) {
      requiresNewApproval = true;
      reasons.push(`OUTSIDE_PROJECT_DIR_ABSOLUTE_PATH: ${absPath}`);
    }
  }
  for (const f of revisionPlan.files || []) {
    const rawF = String(f || '').trim();
    if (rawF.includes('..') || rawF.startsWith('/') || rawF.startsWith('\\') || rawF.startsWith('~') || /^[a-z]:/i.test(rawF)) {
      requiresNewApproval = true;
      reasons.push(`UNSAFE_OR_EXTERNAL_FILE_PATH: ${rawF}`);
    }
  }

  // 3. Explicit scope-change fields & negation-aware drift scanning
  const extSvcs = (revisionPlan.external_services || []).filter((s) => !isExplicitEmptyNoneValue(s));
  if (extSvcs.length > 0) {
    requiresNewApproval = true;
    reasons.push(`EXTERNAL_SERVICE_SPECIFIED: ${extSvcs.join(', ')}`);
  }
  if (!isExplicitEmptyNoneValue(revisionPlan.deployment)) {
    requiresNewApproval = true;
    reasons.push(`DEPLOYMENT_CHANGE_SPECIFIED: ${revisionPlan.deployment}`);
  }
  if (!isExplicitEmptyNoneValue(revisionPlan.capability_expansion)) {
    requiresNewApproval = true;
    reasons.push(`CAPABILITY_EXPANSION_SPECIFIED: ${revisionPlan.capability_expansion}`);
  }
  if (!isExplicitEmptyNoneValue(revisionPlan.goal_change)) {
    requiresNewApproval = true;
    reasons.push(`GOAL_CHANGE_SPECIFIED: ${revisionPlan.goal_change}`);
  }

  const rootPositiveText = stripNegationPhrases(
    [rootPlan.goal_text || '', rootPlanJson.goal || '', ...(rootPlanJson.files || []), ...(rootPlanJson.steps || []), rootPlanJson.scope_constraints || ''].join('\n')
  );
  const revPositiveText = stripNegationPhrases(fullRevInspectText);
  const urls = text => text.match(/https?:\/\/[^\s'"]+/gi) || [];
  const priorUrls = new Set(urls(rootPositiveText));
  if (urls(revPositiveText).some(url => !priorUrls.has(url))) {
    requiresNewApproval = true;
    reasons.push('NEW_EXTERNAL_URL');
  }

  const externalPatterns = [
    ['URL_SCHEME', /https?:\/\/|wss?:\/\//i],
    ['NETWORK_CLIENT', /\b(?:fetch\s*\(|XMLHttpRequest|axios|WebSocket)\b/i],
    ['EXTERNAL_SERVICE', /\b(?:cdn|googleapis|google\s+fonts|firebase|supabase|postgres(?:ql)?|mysql|mongodb|redis|openai|anthropic|gemini\s+api|webhook|oauth|api[_\s-]?key|telemetry|analytics|npm\s+install|cloud\s+api|layanan\s+eksternal|external\s+service|express\s+server|http\s+server|backend\s+api)\b/i],
  ];
  for (const [label, re] of externalPatterns) {
    const original = new Set([...rootPositiveText.matchAll(new RegExp(re.source,'gi'))].map(m=>m[0]));
    const m = [...revPositiveText.matchAll(new RegExp(re.source,'gi'))].find(m=>!original.has(m[0]));
    if (m) {
      requiresNewApproval = true;
      reasons.push(`EXTERNAL_SERVICE_DRIFT_${label}:${m[0]}`);
    }
  }

  if (/\b(?:tambah(?:kan)?|aktifkan|gunakan|izinkan|enable|gunakanlah|allow|add|integrate)\s+(?:akses\s+)?(?:database|api eksternal|koneksi jaringan|websocket|xmlhttprequest|layanan eksternal|hak akses|admin|full access|automatic tool approval|auto-approve)\b|\b(?:disable|matikan|nonaktifkan)\s+sandbox\b/i.test(revPositiveText)) {
    requiresNewApproval = true;
    reasons.push('EXPLICIT_NEW_CAPABILITY_OR_PERMISSION');
  }
  const deployRe = /\b(?:deploy(?:ment)?|vercel|netlify|cloudflare|heroku|railway|fly\.io|docker(?:file)?|kubernetes|gh-pages|publish\s+online|production\s+domain|web\s+hosting|ci\/cd|github\s+actions)\b/i;
  const depM = revPositiveText.match(deployRe);
  if (depM && !deployRe.test(rootPositiveText)) {
    requiresNewApproval = true;
    reasons.push(`DEPLOYMENT_DRIFT:${depM[0]}`);
  }

  const capRe = /\b(?:authentication|login|signup|multi[- ]?user|database|sqlite|mcp\s+server|payment|billing|checkout|currency|mata\s+uang|unit\s+converter|scientific\s+graph|graphing|plotting|cloud\s+sync|ai\s+chat|chatbot|plugin|daemon|fitur\s+tambahan\s+baru)\b/i;
  const capabilities = text => [...text.matchAll(new RegExp(capRe.source,'gi'))].map(m=>m[0]);
  const approvedCaps = new Set(capabilities(rootPositiveText));
  const capM = capabilities(revPositiveText).find(term => !approvedCaps.has(term));
  if (capM) {
    requiresNewApproval = true;
    reasons.push(`CAPABILITY_EXPANSION_DRIFT:${capM}`);
  }

  const goalReplaceRe = /\b(?:ganti\s+tujuan|ubah\s+tujuan|replace\s+(?:calculator|app)\s+with|switch\s+to\s+building|buat\s+aplikasi\s+(?:baru|lain))\b/i;
  const gRepM = revPositiveText.match(goalReplaceRe);
  if (gRepM) {
    requiresNewApproval = true;
    reasons.push(`GOAL_REPLACEMENT_DETECTED:${gRepM[0]}`);
  }

  // 4. File set boundedness against root approved plan
  const allowedFiles = new Set([
    ...(rootPlanJson.files || []).map(normalizeRelFile),
    ...(parentPlanJson.files || []).map(normalizeRelFile),
  ].filter(Boolean));
  const infraExtRe = /(?:^|\/)(?:dockerfile|package\.json|package-lock\.json|\.env(?:\..+)?)$|\.(?:ps1|bat|cmd|sh|exe|dll|yml|yaml|toml)$/i;
  const unplannedNonTestFiles = [];
  for (const rawFile of revisionPlan.files || []) {
    const normF = normalizeRelFile(rawFile);
    if (!normF) continue;
    if (allowedFiles.has(normF)) continue;
    if (infraExtRe.test(normF)) {
      requiresNewApproval = true;
      reasons.push(`INFRA_OR_PACKAGING_FILE_OUTSIDE_ROOT_PLAN:${rawFile}`);
      continue;
    }
    if (isLocalTestFile(normF)) continue;
    if (normF === '.agents/agents.md' && allowedFiles.has('.agents/')) continue;
    unplannedNonTestFiles.push(rawFile);
  }
  if (unplannedNonTestFiles.length > 0) {
    requiresClarification = true;
    reasons.push(`UNPLANNED_NON_TEST_FILES:${unplannedNonTestFiles.join(',')}`);
  }

  // 5. Objective & Audit alignment WITHOUT using `revision_scope` as positive evidence!
  const rootAnchorTokens = tokenizeAlignmentTerms(
    [rootPlan.goal_text || '', rootPlanJson.goal || '', ...(rootPlanJson.files || [])].join(' ')
  );
  const auditAnchorTokens = tokenizeAlignmentTerms([auditSummary, ...auditIssuesText].join(' '));
  const revCandidateTokens = tokenizeAlignmentTerms(
    [revisionPlan.goal || '', ...(revisionPlan.files || []), ...(revisionPlan.checks || []), ...(revisionPlan.steps || [])].join(' ')
  );
  const revGoalOnlyTokens = tokenizeAlignmentTerms(
    [revisionPlan.goal || '', ...(revisionPlan.files || [])].join(' ')
  );

  const rootOverlap = [...revGoalOnlyTokens].filter((t) => rootAnchorTokens.has(t));
  const auditOverlap = auditAnchorTokens.size === 0 ? ['__empty__'] : [...revCandidateTokens].filter((t) => auditAnchorTokens.has(t));

  if (rootOverlap.length === 0) {
    requiresClarification = true;
    reasons.push('REVISION_GOAL_DOES_NOT_ALIGN_WITH_ROOT_GOAL_OR_FILES');
  }
  if (auditOverlap.length === 0) {
    requiresClarification = true;
    reasons.push('REVISION_DOES_NOT_ADDRESS_AUDITED_BLOCKING_ISSUES');
  }

  const decision = requiresNewApproval
    ? 'NEW_APPROVAL_REQUIRED'
    : requiresClarification
      ? 'CLARIFICATION_REQUIRED'
      : 'AUTO_REVISE_WITHIN_ROOT_SCOPE';

  return {
    withinApprovedScope: decision === 'AUTO_REVISE_WITHIN_ROOT_SCOPE',
    decision,
    reasons: decision === 'AUTO_REVISE_WITHIN_ROOT_SCOPE' ? ['WITHIN_ROOT_APPROVED_SCOPE_AND_AUDIT_BOUND'] : reasons,
    evidence: {
      rootOverlap,
      auditOverlap,
      unplannedNonTestFiles,
      ignoredModelRevisionScopeAsProof: true,
    },
  };
}

/**
 * Strip markdown code fences, inline backticks, and blockquote lines so discussion prose,
 * examples, or quotes like `kata "Approved"` can NEVER authorize execution.
 */
function extractUnquotedHumanLines(rawText) {
  const norm = normalizeText(rawText);
  const noFences = norm.replace(/```[\s\S]*?```/g, '\n');
  const out = [];
  for (const rawLine of noFences.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('>')) continue; // ignore blockquotes
    if (trimmed.includes('`')) continue; // ignore inline code citations
    if (/["“”'‘’]/.test(trimmed)) continue; // ignore quoted prose on the directive line
    if (/\b(jangan|tidak|bukan|belum|contoh|do\s+not|don't|not)\b/i.test(trimmed)) continue;
    out.push(trimmed);
  }
  return out;
}

function findPlanMatchesInCurrentSnapshot(turns, plan) {
  const matches = [];
  const expectedTurnTextSha =
    typeof plan?.turn_text_sha256 === 'string' && plan.turn_text_sha256.trim()
      ? plan.turn_text_sha256.trim().toLowerCase()
      : null;

  if (plan?.turn_text_sha256 === null || plan?.turn_text_sha256 === '') {
    return { ok: false, reason: 'PLAN_TURN_TEXT_SHA256_MISSING', matches: [] };
  }

  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i];
    const role = String(t?.role || '').trim().toLowerCase();
    if (role !== 'assistant' || t?.streaming) continue;
    if (typeof t?.text !== 'string') continue;

    const normText = normalizeText(t.text);
    const recomputedTurnSha = sha256(normText).toLowerCase();

    if (expectedTurnTextSha) {
      if (recomputedTurnSha === expectedTurnTextSha) {
        matches.push({ arrayIndex: i, turn: t, recomputedTurnSha });
      }
      continue;
    }

    // Legacy fallback ONLY when caller omitted `turn_text_sha256` (undefined):
    // match unique finalized assistant turn containing exact registered `plan_id` + `plan_sha256`.
    const expectedPlanSha = String(plan?.plan_sha256 || '').trim().toLowerCase();
    if (!expectedPlanSha) continue;
    const rawText = String(t.text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = rawText.split('\n');
    let inBlock = false;
    let blockLines = [];
    let matchedTurnBlock = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!inBlock) {
        if (trimmed === PLAN_BLOCK_START) {
          inBlock = true;
          blockLines = [];
        }
        continue;
      }
      if (trimmed === PLAN_BLOCK_END) {
        inBlock = false;
        const parsed = parsePlanBodyLines(blockLines, { projectId: plan.project_id });
        if (
          parsed.ok &&
          parsed.data.plan_id === plan.plan_id &&
          String(parsed.data.planSha256 || '').toLowerCase() === expectedPlanSha
        ) {
          matchedTurnBlock = true;
        }
        blockLines = [];
        continue;
      }
      blockLines.push(line);
    }
    if (matchedTurnBlock) {
      matches.push({ arrayIndex: i, turn: t, recomputedTurnSha });
    }
  }

  if (matches.length === 0) {
    return { ok: false, reason: 'PLAN_NOT_IN_CURRENT_SNAPSHOT', matches: [] };
  }
  if (matches.length > 1) {
    return { ok: false, reason: 'AMBIGUOUS_PLAN_IN_CURRENT_SNAPSHOT', matches };
  }
  return { ok: true, match: matches[0], matches };
}

/**
 * Parses strictly an explicit human `APPROVE PLAN <planId> [SHA256 <hash>]` directive on a turn
 * verified as `human_user` that occurred strictly AFTER the matching finalized assistant plan turn
 * in the current snapshot's turn array (resilient to DOM virtualization turn_index shifts).
 */
export function parseExplicitHumanApproval(snapshot, { registeredPlans = [], outgoingSends = [] } = {}) {
  if (!isUsableSnapshot(snapshot)) {
    return { approved: false, reason: 'SNAPSHOT_NOT_OK', candidatesRejected: [] };
  }
  if (snapshot.isFinalSnapshot === false || isSnapshotStreamingOrChanging(snapshot)) {
    return { approved: false, reason: 'SNAPSHOT_NOT_FINAL_FOR_APPROVAL', candidatesRejected: [] };
  }

  const planById = new Map();
  for (const p of registeredPlans || []) {
    if (p?.plan_id) planById.set(p.plan_id, p);
  }

  const turns = Array.isArray(snapshot.turns) ? snapshot.turns : [];
  const candidatesRejected = [];
  const matches = [];

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    const turnIndex = Number.isInteger(turn.turnIndex) ? turn.turnIndex : i;
    const prov = classifyTurnProvenance(turn, outgoingSends);

    if (!prov.humanEligibleForApproval) {
      if (/approve|disetujui|setuju|approved/i.test(String(turn.text || ''))) {
        candidatesRejected.push({
          turnIndex,
          origin: prov.origin,
          reason:
            prov.origin === 'bridge_system'
              ? 'BRIDGE_PROVENANCE_CANNOT_APPROVE'
              : `NON_HUMAN_ORIGIN_${prov.origin.toUpperCase()}`,
        });
      }
      continue;
    }

    const lines = extractUnquotedHumanLines(turn.text);
    for (const line of lines) {
      const m = line.match(APPROVAL_LINE_RE);
      if (!m) continue;

      const targetPlanId = m[1];
      const suppliedHash = m[2] ? m[2].toLowerCase() : null;
      const plan = planById.get(targetPlanId) || null;

      if (!plan) {
        candidatesRejected.push({ turnIndex, origin: 'human_user', planId: targetPlanId, reason: 'PLAN_ID_UNKNOWN' });
        continue;
      }
      if (plan.status !== 'registered') {
        candidatesRejected.push({
          turnIndex,
          origin: 'human_user',
          planId: targetPlanId,
          reason: `PLAN_NOT_PENDING_APPROVAL: status=${plan.status}`,
        });
        continue;
      }
      if (suppliedHash && !String(plan.plan_sha256 || '').toLowerCase().startsWith(suppliedHash)) {
        candidatesRejected.push({
          turnIndex,
          origin: 'human_user',
          planId: targetPlanId,
          reason: 'APPROVAL_SHA256_MISMATCH',
        });
        continue;
      }

      const planMatchRes = findPlanMatchesInCurrentSnapshot(turns, plan);
      if (!planMatchRes.ok) {
        candidatesRejected.push({
          turnIndex,
          origin: 'human_user',
          planId: targetPlanId,
          reason: planMatchRes.reason,
        });
        continue;
      }

      const planMatch = planMatchRes.match;
      const planTurnIndex = Number.isInteger(planMatch.turn.turnIndex)
        ? planMatch.turn.turnIndex
        : planMatch.arrayIndex;

      if (!(i > planMatch.arrayIndex)) {
        candidatesRejected.push({
          turnIndex,
          origin: 'human_user',
          planId: targetPlanId,
          reason: 'STALE_OR_PRE_PLAN_TURN',
        });
        continue;
      }

      const normTurnSha = sha256(normalizeText(turn.text));
      matches.push({
        plan,
        planId: plan.plan_id,
        planSha256: plan.plan_sha256,
        planTurnIndex,
        planArrayIndex: planMatch.arrayIndex,
        approvalTurnIndex: turnIndex,
        approvalArrayIndex: i,
        approvalTextSha256: normTurnSha,
        suppliedHash,
      });
    }
  }

  if (matches.length === 0) {
    return { approved: false, reason: 'NO_VALID_EXPLICIT_APPROVAL_FOUND', candidatesRejected };
  }
  if (matches.length > 1) {
    return {
      approved: false,
      reason: 'AMBIGUOUS_MULTIPLE_PLAN_APPROVALS',
      matches: matches.map((m) => ({ planId: m.planId, turnIndex: m.approvalTurnIndex })),
      candidatesRejected,
    };
  }

  const chosen = matches[0];
  return {
    approved: true,
    ...chosen,
    candidatesRejected,
  };
}

export function buildPilotExecutorPrompt({ projectConfig, planRow, taskRow, parentTask = null }) {
  const planObj = typeof planRow.plan_json === 'string' ? JSON.parse(planRow.plan_json) : planRow.plan_json || {};
  let parentAudit = null;
  if (parentTask?.audit_json) {
    try {
      parentAudit = JSON.parse(parentTask.audit_json);
    } catch {
      parentAudit = null;
    }
  }
  let parentVerify = null;
  if (parentTask?.verification_result_json) {
    try {
      parentVerify = JSON.parse(parentTask.verification_result_json);
    } catch {
      parentVerify = null;
    }
  }
  const parentBlocking = Array.isArray(parentAudit?.blocking_issues)
    ? parentAudit.blocking_issues
    : Array.isArray(parentAudit?.blockingIssues)
      ? parentAudit.blockingIssues
      : [];
  const failedBridgeTests = Array.isArray(parentVerify?.bridgeLogicTests?.tests)
    ? parentVerify.bridgeLogicTests.tests.filter((t) => !t.ok).map((t) => `${t.name}: ${t.detail}`)
    : [];

  if (projectConfig?.bridgeMode === 'account_rooms') {
    const scopeConstraints = Array.isArray(planObj.scope_constraints)
      ? planObj.scope_constraints
      : typeof planObj.scope_constraints === 'string' ? [planObj.scope_constraints]
      : Array.isArray(planObj.constraints)
        ? planObj.constraints
        : [];
    const genericLines = [
      `You are the Antigravity executor for project '${projectConfig.projectId}'.`,
      `WORKSPACE & EDITING RULES (LOCAL SANDBOX):`,
      `1. Write/edit code and test files ONLY inside the project folder: ${projectConfig.projectDir}`,
      `2. DO NOT run arbitrary shell, bash, terminal, or Node commands from your session — the separate Bridge Verification Runner will execute verification after you finish writing files.`,
      `3. DO NOT modify Bridge source, V3, Bridge SQLite ledger, or any files outside the project folder.`,
      `4. Follow only the approved plan's goal, files, steps, checks, and scope constraints.`,
      ``,
      `APPROVED TASK & PLAN IDENTITY:`,
      `- project_id: ${projectConfig.projectId}`,
      `- task_id: ${taskRow.task_id}`,
      `- plan_id: ${planRow.plan_id}`,
      `- root_plan_id: ${taskRow.root_plan_id || planRow.root_plan_id || planRow.plan_id}`,
      `- parent_task_id: ${taskRow.parent_task_id || 'none'}`,
      `- cycle_seq: ${taskRow.cycle_seq || 1}`,
      `- authorization_source: ${taskRow.authorization_source || 'explicit_human_approval'}`,
      `- plan_sha256: ${planRow.plan_sha256}`,
      `- approval_turn_index: ${taskRow.approval_turn_index}`,
      `- project_dir: ${projectConfig.projectDir}`,
      `- goal: ${planObj.goal || planRow.goal_text || ''}`,
      `- Account verifier: use checks planned_files, syntax, offline_assets (offline HTML only), node_tests (approved tests/*.test.js). No legacy calc_logic.mjs requirement. Keep functional acceptance criteria in steps. Report browser evidence separately.`,
      `- planned_files: ${(planObj.files || []).join(', ') || '(none specified)'}`,
      `- planned_checks: ${(planObj.checks || []).join('; ') || '(none specified)'}`,
      ...(scopeConstraints.length > 0 ? [`- scope_constraints: ${scopeConstraints.join('; ')}`] : []),
      ...(parentAudit?.summary ? [`- prior_audit_summary: ${parentAudit.summary}`] : []),
      ...(parentBlocking.length > 0 ? [`- prior_audit_blocking_issues: ${parentBlocking.join('; ')}`] : []),
      ...(parentTask?.verification_status ? [`- prior_runner_verification_status: ${parentTask.verification_status}`] : []),
      ...(failedBridgeTests.length > 0 ? [`- prior_runner_failed_checks: ${failedBridgeTests.join(' | ')}`] : []),
      ...(Array.isArray(planObj.steps) && planObj.steps.length > 0
        ? [`- steps:`, ...planObj.steps.map((s) => `  * ${s}`)]
        : []),
      ``,
      `REQUIRED FINAL FORMAT:`,
      `End your response with the exact block below (without running shell commands):`,
      RESULT_BLOCK_START,
      `status: SUCCESS or FAILED`,
      `entry_file: ${(planObj.files || [])[0] || '<primary_entry_file>'}`,
      `run_command: <how to run or verify locally, or none>`,
      `checks_summary: <summary of files and checks implemented for the Bridge runner>`,
      RESULT_BLOCK_END,
    ];
    return genericLines.join('\n');
  }

  const lines = [
    `Anda adalah Antigravity executor untuk proyek pilot '${projectConfig.projectId}'.`,
    `ATURAN KERAS WORKSPACE & MODE PENYUNTINGAN (OPSI A):`,
    `1. Tulis/perbaiki kode dan file tes HANYA di dalam folder proyek: ${projectConfig.projectDir}`,
    `2. JANGAN menjalankan perintah shell, bash, terminal, atau Node dari sesi Anda sendiri — Bridge Verification Runner terpisah akan mengeksekusi verifikasi setelah Anda selesai menulis file.`,
    `3. JANGAN mengubah source Bridge, V3, SQLite ledger Bridge, atau file di luar folder proyek.`,
    `4. Aplikasi kalkulator web harus 100% lokal (zero external URL/CDN/fonts/API/fetch/services).`,
    `5. Pastikan seluruh fitur wajib bekerja: +, -, ×, ÷, desimal, hapus/reset (C, CE, BACKSPACE), dan penanganan pembagian nol yang jelas & tidak crash (tidak boleh Infinity/NaN).`,
    ``,
    `KONTRAK KODE & EKSPOR WAJIB (DIUJI OLEH RUNNER INDEPENDEN BRIDGE):`,
    `- File logika murni (ES module tanpa DOM): calc_logic.mjs`,
    `  * export function calculate(a, operator, b) -> menerima operator '+', '-', '*', '/'; return { ok: true, value: number } atau { ok: false, error: string } (pembagian nol atau input tak valid wajib { ok: false, error }, bukan Infinity/NaN).`,
    `  * export function createCalculator() -> return { press(key), getState() }:`,
    `    - press(key) mendukung '0'..'9', '.', '+', '-', '*', '/', '=', 'C' (reset total ke display='0', error=null), 'CE' (bersihkan entri aktif/error ke display='0'), 'BACKSPACE' (hapus karakter terakhir operand aktif -> '0' bila kosong).`,
    `    - Abaikan titik desimal ganda dalam satu operand (mis. '1','.','5','.','5' tetap menjadi '1.55').`,
    `    - getState() return { display: string, error: string | null }.`,
    `- UI web lokal: index.html (+ styles.css opsional) & app.js (<script type="module" src="./app.js"> yang mengimpor './calc_logic.mjs').`,
    `- Tes tambahan opsional buatan executor: test_calc.mjs (ES module mandiri tanpa dependensi eksternal; hanya menjadi bukti tambahan, bukan bukti tunggal).`,
    ``,
    `IDENTITAS TASK & RENCANA TERSETUJUI:`,
    `- task_id: ${taskRow.task_id}`,
    `- plan_id: ${planRow.plan_id}`,
    `- root_plan_id: ${taskRow.root_plan_id || planRow.root_plan_id || planRow.plan_id}`,
    `- parent_task_id: ${taskRow.parent_task_id || 'none'}`,
    `- cycle_seq: ${taskRow.cycle_seq || 1}`,
    `- authorization_source: ${taskRow.authorization_source || 'explicit_human_approval'}`,
    `- plan_sha256: ${planRow.plan_sha256}`,
    `- approval_turn_index: ${taskRow.approval_turn_index}`,
    `- goal: ${planObj.goal || planRow.goal_text}`,
    `- planned_files: ${(planObj.files || []).join(', ')}`,
    `- planned_checks: ${(planObj.checks || []).join('; ') || 'verifikasi independen Bridge pada calc_logic.mjs & aset statis UI'}`,
    ...(parentAudit?.summary ? [`- prior_audit_summary: ${parentAudit.summary}`] : []),
    ...(parentBlocking.length > 0 ? [`- prior_audit_blocking_issues: ${parentBlocking.join('; ')}`] : []),
    ...(parentTask?.verification_status ? [`- prior_runner_verification_status: ${parentTask.verification_status}`] : []),
    ...(failedBridgeTests.length > 0 ? [`- prior_runner_failed_checks: ${failedBridgeTests.join(' | ')}`] : []),
    ...(Array.isArray(planObj.steps) && planObj.steps.length > 0
      ? [`- steps:`, ...planObj.steps.map((s) => `  * ${s}`)]
      : []),
    ``,
    `FORMAT AKHIR WAJIB:`,
    `Akhiri jawaban Anda dengan blok tepat seperti berikut (tanpa menjalankan shell):`,
    RESULT_BLOCK_START,
    `status: SUCCESS atau FAILED`,
    `entry_file: index.html`,
    `run_command: buka index.html secara lokal di browser`,
    `checks_summary: <ringkasan file/kontrak yang Anda tulis untuk diuji Bridge runner>`,
    RESULT_BLOCK_END,
  ];
  return lines.join('\n');
}

export function parseExecutorResultSummary(rawResponse) {
  const text = String(rawResponse || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const startIdx = text.indexOf(RESULT_BLOCK_START);
  const endIdx = startIdx >= 0 ? text.indexOf(RESULT_BLOCK_END, startIdx + RESULT_BLOCK_START.length) : -1;
  if (startIdx < 0 || endIdx < 0) {
    return { structuredFound: false, fields: {}, rawExcerpt: text.trim().slice(0, 1200) };
  }
  const inner = text.slice(startIdx + RESULT_BLOCK_START.length, endIdx);
  const fields = {};
  for (const line of inner.split('\n')) {
    const m = line.trim().match(/^([a-z_]+)\s*:\s*(.*)$/i);
    if (m) fields[m[1].toLowerCase()] = m[2].trim();
  }
  return { structuredFound: true, fields, rawExcerpt: text.trim().slice(0, 1200) };
}

export function formatPilotResultForRoom({
  projectConfig,
  taskRow,
  planRow,
  executorOutcome,
  verificationOutcome = null,
  fsDiff,
  idempotencyTag,
  marker,
}) {
  const execSummary = parseExecutorResultSummary(executorOutcome?.response || '');
  const vRes =
    verificationOutcome ||
    (taskRow.verification_result_json ? (() => { try { return JSON.parse(taskRow.verification_result_json); } catch { return null; } })() : null);
  const vStatus = vRes?.verificationStatus || taskRow.verification_status || 'not_run';
  const vOk = Boolean(vRes ? vRes.verificationOk : Number(taskRow.verification_ok) === 1);
  const testedHashes = vRes?.testedFilesSha256
    ? Object.entries(vRes.testedFilesSha256)
        .map(([f, info]) => `${f}=${String(info?.sha256 || '').slice(0, 12)}`)
        .join(', ')
    : '(belum dihash)';
  const logicTestsSummary = Array.isArray(vRes?.bridgeLogicTests?.tests) && vRes.bridgeLogicTests.tests.length > 0
    ? vRes.bridgeLogicTests.tests.map((t) => `${t.name}:${t.ok ? 'PASS' : `FAIL(${t.detail})`}`).join('; ')
    : vRes?.bridgeLogicTests?.reason || 'not_executed';
  const runnerStdoutSlice = String(vRes?.bridgeLogicTests?.stdout || vRes?.executorSupplementalTests?.stdout || '')
    .trim()
    .slice(0, 800);
  const runnerStderrSlice = String(vRes?.bridgeLogicTests?.stderr || vRes?.executorSupplementalTests?.stderr || '')
    .trim()
    .slice(0, 500);

  const bodyLines = [
    `bridge_message_type: PILOT_EXECUTOR_AND_VERIFIER_RESULT`,
    `project_id: ${projectConfig.projectId}`,
    `project_dir: ${projectConfig.projectDir}`,
    `task_id: ${taskRow.task_id}`,
    `plan_id: ${planRow.plan_id}`,
    `root_plan_id: ${taskRow.root_plan_id || planRow.root_plan_id || planRow.plan_id}`,
    `parent_task_id: ${taskRow.parent_task_id || 'none'}`,
    `cycle_seq: ${taskRow.cycle_seq || 1}`,
    `authorization_source: ${taskRow.authorization_source || 'explicit_human_approval'}`,
    'GPT: root_approval_scoped_revision memakai izin master. Untuk revisi teknis berikutnya jangan meminta approval, SHA256 atau menuliskan WAITING_APPROVAL sebelum ada PLAN_READY baru. Laporkan menunggu evaluasi Bridge. Jangan mengulang revisi yang gagal identik tanpa bukti baru.',
    `source_audit_turn_index: ${taskRow.source_audit_turn_index ?? 'none'}`,
    `plan_sha256: ${planRow.plan_sha256}`,
    `approval_turn_index: ${taskRow.approval_turn_index}`,
    ``,
    `[STATUS 1 — HASIL PENYUNTINGAN EXECUTOR]`,
    `executor_kind: ${taskRow.executor_kind}`,
    `executor_policy: ${JSON.stringify(executorOutcome?.effectivePolicy || { executionMode: 'accept-edits', sandbox: true, dangerouslySkipPermissions: false })}`,
    `executor_ok: ${Boolean(executorOutcome?.ok)}`,
    `executor_edit_status: ${taskRow.executor_edit_status || (executorOutcome?.ok ? 'succeeded' : 'failed')}`,
    `executor_exit_code: ${executorOutcome?.exitCode ?? 'null'}`,
    `executor_status: ${executorOutcome?.status || (executorOutcome?.ok ? 'SUCCESS' : 'FAILED')}`,
    `executor_conversation_id: ${executorOutcome?.conversationId || 'none'}`,
    ...(Array.isArray(executorOutcome?.deniedActions) && executorOutcome.deniedActions.length > 0
      ? [`executor_denied_actions: ${JSON.stringify(executorOutcome.deniedActions)}`]
      : []),
    `files_created: ${fsDiff?.created?.length ? fsDiff.created.join(', ') : '(tidak ada)'}`,
    `files_modified: ${fsDiff?.modified?.length ? fsDiff.modified.join(', ') : '(tidak ada)'}`,
    `files_total_after: ${fsDiff?.totalFilesAfter ?? 0}`,
    ...(execSummary.fields.entry_file ? [`entry_file: ${execSummary.fields.entry_file}`] : []),
    ...(execSummary.fields.run_command ? [`run_command: ${execSummary.fields.run_command}`] : []),
    ...(execSummary.fields.checks_summary ? [`executor_claimed_checks_summary: ${execSummary.fields.checks_summary}`] : []),
    ...(executorOutcome?.permissionNote ? [`executor_permission_note: ${executorOutcome.permissionNote}`] : []),
    ...(executorOutcome?.error ? [`executor_error: ${executorOutcome.error}`] : []),
    `executor_output_excerpt:`,
    `\`\`\`text`,
    execSummary.rawExcerpt || '(kosong)',
    `\`\`\``,
    ``,
    `[STATUS 2 — HASIL VERIFIKASI INDEPENDEN RUNNER BRIDGE]`,
    `verification_status: ${vStatus}`,
    `verification_ok: ${vOk}`,
    `tested_files_sha256: ${testedHashes}`,
    `runner_node_path: ${vRes?.nodeExecutablePath || '(tidak dijalankan)'}`,
    `runner_static_ui_checks_ok: ${Boolean(vRes?.staticUiChecks?.ok)} (issues: ${(vRes?.staticUiChecks?.issues || []).join('; ') || 'none'})`,
    ...(vRes?.accountPlanChecks ? [
      'Account verifier checks: planned_files, syntax, offline_assets (HTML), node_tests (approved tests/*.test.js). No legacy calc_logic.mjs requirement. Keep functional criteria in steps. Browser proof separate.',
      'account_checks: '+JSON.stringify(vRes.accountPlanChecks.checks).slice(0,1800),
      'node_test_results: '+JSON.stringify(vRes.accountPlanChecks.nodeTests || []).slice(0,1800),
    ] : []),
    `runner_logic_tests: ${logicTestsSummary}`,
    `runner_supplemental_executor_tests: ${
      vRes?.executorSupplementalTests?.present
        ? `present=true ok=${vRes.executorSupplementalTests.ok} exit=${vRes.executorSupplementalTests.exitCode} (supplementalOnly)`
        : 'not_present'
    }`,
    `runner_ui_runtime_proof: ${vRes?.uiRuntimeProof?.status || 'NOT_PROVEN_LOGIC_AND_STATIC_ONLY'}`,
    `runner_security_note: ${vRes?.securityNote || 'Runner host bukan isolasi OS / allowlist executable bukan sandbox.'}`,
    ...(runnerStdoutSlice ? [`runner_stdout_excerpt: ${runnerStdoutSlice}`] : []),
    ...(runnerStderrSlice ? [`runner_stderr_excerpt: ${runnerStderrSlice}`] : []),
    ``,
    `[STATUS 3 — PENGIRIMAN & STATUS 4 — AUDIT GPT]`,
    `delivery_status: pending_confirmation_in_transcript`,
    `audit_status: awaiting_gpt_audit`,
    `overall_task_verdict_rule: File dibuat saja TIDAK berarti berhasil. Keluarkan verdict: PASS HANYA jika executor_ok=true DAN verification_ok=true (verification_status=passed). Jika verification_status!=passed atau ada denied_actions, keluarkan REVISION_REQUIRED (atau REJECTED).`,
    ``,
    `Instruksi ke GPT Auditor: Tolong audit bukti penyuntingan + hasil runner independen di atas terhadap rencana ${planRow.plan_id}, lalu keluarkan blok berikut tepat pada akhir balasan:`,
    `${AUDIT_BLOCK_START}`,
    `task_id: ${taskRow.task_id}`,
    `plan_id: ${planRow.plan_id}`,
    `verdict: PASS atau REVISION_REQUIRED atau REJECTED`,
    `summary: <ringkasan hasil audit>`,
    `blocking_issues: <kosong atau daftar isu kegagalan tes/kontrak>`,
    `${AUDIT_BLOCK_END}`,
    `Jika perlu perbaikan teknis dalam lingkup rencana awal (implementasi, uji, bugfix tanpa ubah tujuan/folder proyek/layanan eksternal/deployment/kemampuan), sertakan blok <<<BRIDGE_PLAN>>> baru dengan plan_id baru serta parent_task_id: ${taskRow.task_id} dan parent_plan_id: ${planRow.plan_id}. Perbaikan teknis terikat lingkup otomatis berjalan pada siklus berikutnya; perubahan tujuan/lingkup atau lingkup yang belum jelas otomatis ditahan untuk persetujuan/klarifikasi pengguna.`,
  ];

  return buildProvenancePayload({
    runId: taskRow.run_id,
    roomId: projectConfig.chatgptRoomId,
    roomTitle: projectConfig.roomTitle || projectConfig.expectedRoomTitle || projectConfig.projectId,
    marker,
    idempotencyTag,
    bodyLines,
  });
}
