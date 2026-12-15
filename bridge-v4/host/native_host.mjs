import { proveConfirmedCollapsedTurns } from './confirmed_snapshot.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNativeMessageReader, writeNativeMessage } from './framing.mjs';
import { ACTION_TO_MODE, ExtensionLedger, classifyStopCategory, nowIsoLocal, sha256 } from './ledger.mjs';
import {
  classifyRoomTitle,
  isForbiddenRoomId,
  isProjectModeConfig,
  isValidProjectUrlId,
  isValidUuid,
  parseChatGptProjectUrl,
  parseChatGptRoomUrl,
} from '../extension/sw_core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROTO_ROOT = path.resolve(__dirname, '..');
export const EXTENSION_DISK_FILES = Object.freeze([
  'manifest.json',
  'sw.js',
  'sw_core.mjs',
  'content.js',
  'dom_logic.js',
]);

export const PROVENANCE_HEADER =
  '[BRIDGE_V4_SYSTEM_DATA / AUTOMATED_WORKER_TRANSPORT — BUKAN_PERSETUJUAN_MANUSIA]';

export const ALLOWED_COMMANDS = new Set([
  'ping',
  'get_state',
  'report_content_ready',
  'report_tab_diagnostics',
  'report_discovery_result',
  'sync_transcript',
  'build_provenance_payload',
  'record_pre_send',
  'record_click_outcome',
  'reconcile_transcript',
  'report_stop_event',
  'report_pause_event',
  'record_focus_sample',
  'record_cmd_result',
]);



const MAX_TEXT_BYTES = 200000;
const MAX_TURNS = 2000;

export function loadStaticConfig(configDir = path.join(PROTO_ROOT, 'config')) {
  const allowedRoom = JSON.parse(fs.readFileSync(path.join(configDir, 'allowed_room.json'), 'utf8'));
  const extIdentity = JSON.parse(fs.readFileSync(path.join(configDir, 'extension_identity.json'), 'utf8'));
  if (allowedRoom.bridgeMode === 'account_rooms') {
    const id = String(allowedRoom.userId || '').trim();
    if (!id || /[\r\n]/.test(id)) throw Error('INVALID_USER_ID');
    allowedRoom.projectUrlId = 'account:' + id.toLowerCase();
    allowedRoom.roomTitlePrefix = id + ' - ';
  }
  return { allowedRoom, extIdentity };
}

function assertCleanPayloadKeys(obj, allowedKeys, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    const err = new Error(`INVALID_SCHEMA: ${label} must be a plain object`);
    err.code = 'INVALID_SCHEMA';
    throw err;
  }
  for (const k of Object.keys(obj)) {
    if (!allowedKeys.has(k)) {
      const err = new Error(`INVALID_SCHEMA: unexpected key "${k}" in ${label}`);
      err.code = 'INVALID_SCHEMA';
      throw err;
    }
  }
}

const SENDER_META_KEYS = new Set([
  'extensionId',
  'origin',
  'frameId',
  'tabId',
  'tabActive',
  'windowFocused',
  'visibilityState',
  'documentHasFocus',
  'url',
  'projectUrlId',
  'roomId',
]);

export function validateSenderMeta(
  senderMeta,
  extIdentity,
  allowedRoom,
  { requireBackgroundTab = false, preSnapshot = null, ledger = null, requireEligibleInRegistry = false } = {}
) {
  assertCleanPayloadKeys(senderMeta, SENDER_META_KEYS, 'senderMeta');
  if (senderMeta.extensionId !== extIdentity.extensionId) {
    throw Object.assign(new Error('INVALID_EXTENSION_ID'), { code: 'INVALID_EXTENSION_ID' });
  }
  if (senderMeta.origin !== extIdentity.allowedWebOrigin) {
    throw Object.assign(new Error('INVALID_SENDER_ORIGIN'), { code: 'INVALID_SENDER_ORIGIN' });
  }
  if (senderMeta.frameId !== extIdentity.allowedFrameId) {
    throw Object.assign(new Error('INVALID_FRAME_ID'), { code: 'INVALID_FRAME_ID' });
  }
  if (!Number.isInteger(senderMeta.tabId) || senderMeta.tabId <= 0) {
    throw Object.assign(new Error('INVALID_TAB_ID'), { code: 'INVALID_TAB_ID' });
  }
  if (requireBackgroundTab && senderMeta.tabActive === true) {
    const metaHiddenUnfocused =
      senderMeta.windowFocused === false &&
      senderMeta.visibilityState === 'hidden' &&
      senderMeta.documentHasFocus === false;
    const snapHiddenUnfocused =
      !preSnapshot ||
      (preSnapshot?.conflicts?.visibilityState === 'hidden' && preSnapshot?.conflicts?.hasFocus === false);
    if (!metaHiddenUnfocused || !snapHiddenUnfocused) {
      throw Object.assign(new Error('STOP_TAB_ACTIVE_DURING_TRANSPORT'), { code: 'STOP_TAB_ACTIVE_DURING_TRANSPORT' });
    }
  }

  const parsed = parseChatGptRoomUrl(senderMeta.url, undefined, allowedRoom.projectUrlId);
  if (!parsed.valid) {
    throw Object.assign(new Error('INVALID_CHATGPT_ROOM_URL'), { code: 'ROOM_NOT_ALLOWED' });
  }
  if (isForbiddenRoomId(parsed.roomId, allowedRoom)) {
    throw Object.assign(new Error('FORBIDDEN_V3_ROOM_BLOCKED'), { code: 'ROOM_NOT_ALLOWED' });
  }
  if (!allowedRoom.configured) {
    throw Object.assign(new Error('ROOM_NOT_CONFIGURED'), { code: 'ROOM_NOT_CONFIGURED' });
  }
  if (parsed.projectUrlId !== allowedRoom.projectUrlId.toLowerCase()) {
    throw Object.assign(new Error('DISALLOWED_PROJECT_URL_ID'), { code: 'ROOM_NOT_ALLOWED' });
  }
  if (senderMeta.projectUrlId && String(senderMeta.projectUrlId).toLowerCase() !== parsed.projectUrlId) {
    throw Object.assign(new Error('SENDER_PROJECT_ID_MISMATCH'), { code: 'ROOM_NOT_ALLOWED' });
  }
  if (senderMeta.roomId && String(senderMeta.roomId).toLowerCase() !== parsed.roomId) {
    throw Object.assign(new Error('SENDER_ROOM_ID_MISMATCH'), { code: 'ROOM_NOT_ALLOWED' });
  }

  if (isProjectModeConfig(allowedRoom)) {
    if (requireEligibleInRegistry && ledger) {
      const reg = ledger.getRoom(parsed.projectUrlId, parsed.roomId);
      if (!reg || Number(reg.eligible) !== 1) {
        throw Object.assign(new Error(`ROOM_NOT_ELIGIBLE_IN_REGISTRY: ${parsed.roomId}`), { code: 'ROOM_NOT_ALLOWED' });
      }
    }
  } else {
    if (parsed.roomId !== allowedRoom.allowedRoomId.toLowerCase()) {
      throw Object.assign(new Error('ROOM_NOT_ALLOWED'), { code: 'ROOM_NOT_ALLOWED' });
    }
    if (senderMeta.roomId && String(senderMeta.roomId).toLowerCase() !== allowedRoom.allowedRoomId.toLowerCase()) {
      throw Object.assign(new Error('SENDER_ROOM_ID_MISMATCH'), { code: 'ROOM_NOT_ALLOWED' });
    }
  }
  return parsed;
}

function validateSnapshot(snapshot, allowedRoom, expectedRoomId = null) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw Object.assign(new Error('INVALID_SNAPSHOT'), { code: 'INVALID_SCHEMA' });
  }
  const snapRoomId = String(snapshot.roomId || '').toLowerCase();
  const effectiveExpectedRoomId = expectedRoomId
    ? String(expectedRoomId).toLowerCase()
    : (!isProjectModeConfig(allowedRoom) ? String(allowedRoom.allowedRoomId || '').toLowerCase() : null);
  if (!isValidUuid(snapRoomId) || isForbiddenRoomId(snapRoomId, allowedRoom)) {
    throw Object.assign(new Error('SNAPSHOT_ROOM_NOT_ALLOWED'), { code: 'ROOM_NOT_ALLOWED' });
  }
  if (effectiveExpectedRoomId && snapRoomId !== effectiveExpectedRoomId) {
    throw Object.assign(new Error('SNAPSHOT_ROOM_NOT_ALLOWED'), { code: 'ROOM_NOT_ALLOWED' });
  }
  if (String(snapshot.projectUrlId || '').toLowerCase() !== allowedRoom.projectUrlId.toLowerCase()) {
    throw Object.assign(new Error('SNAPSHOT_PROJECT_NOT_ALLOWED'), { code: 'ROOM_NOT_ALLOWED' });
  }
  const turns = snapshot.turns;
  if (!Array.isArray(turns) || turns.length > MAX_TURNS) {
    throw Object.assign(new Error('INVALID_OR_TOO_MANY_TURNS'), { code: 'PAYLOAD_TOO_LARGE' });
  }
  for (const t of turns) {
    if (typeof t.text !== 'string' || Buffer.byteLength(t.text, 'utf8') > MAX_TEXT_BYTES) {
      throw Object.assign(new Error('TURN_TEXT_TOO_LARGE_OR_INVALID'), { code: 'PAYLOAD_TOO_LARGE' });
    }
  }
}

function cleanBuildField(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, 128) : null;
}

export function sanitizeRuntimeIdentity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cleaned = {
    swBuildId: cleanBuildField(raw.swBuildId),
    swEntryBuildId: cleanBuildField(raw.swEntryBuildId),
    manifestVersion: cleanBuildField(raw.manifestVersion),
    contentBuildId: cleanBuildField(raw.contentBuildId),
    domBuildId: cleanBuildField(raw.domBuildId),
  };
  if (
    !cleaned.swBuildId &&
    !cleaned.swEntryBuildId &&
    !cleaned.manifestVersion &&
    !cleaned.contentBuildId &&
    !cleaned.domBuildId
  ) {
    return null;
  }
  return cleaned;
}

export function computeDiskExtensionIdentity(extensionDir = path.join(PROTO_ROOT, 'extension')) {
  const files = {};
  const texts = {};
  for (const name of EXTENSION_DISK_FILES) {
    const fullPath = path.join(extensionDir, name);
    if (!fs.existsSync(fullPath)) {
      files[name] = { exists: false, sha256: null, bytes: null, mtimeIso: null };
      continue;
    }
    const buf = fs.readFileSync(fullPath);
    const st = fs.statSync(fullPath);
    files[name] = {
      exists: true,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      bytes: st.size,
      mtimeIso: new Date(st.mtimeMs).toISOString(),
    };
    texts[name] = buf.toString('utf8');
  }

  let manifestVersion = null;
  if (texts['manifest.json']) {
    try {
      manifestVersion = cleanBuildField(JSON.parse(texts['manifest.json']).version);
    } catch {
      manifestVersion = null;
    }
  }
  const swBuildMatch = texts['sw_core.mjs']?.match(/export\s+const\s+SW_BUILD_ID\s*=\s*['"]([^'"]+)['"]/);
  const swEntryMatch = texts['sw.js']?.match(/const\s+SW_ENTRYPOINT_BUILD_ID\s*=\s*['"]([^'"]+)['"]/);
  const contentMatch = texts['content.js']?.match(/const\s+CONTENT_BUILD_ID\s*=\s*['"]([^'"]+)['"]/);
  const domMatch = texts['dom_logic.js']?.match(/const\s+DOM_BUILD_ID\s*=\s*['"]([^'"]+)['"]/);

  return {
    source: 'on_disk_extension_files',
    extensionDir,
    computedAt: nowIsoLocal(),
    summary: {
      manifestVersion,
      swBuildId: swBuildMatch ? swBuildMatch[1] : null,
      swEntryBuildId: swEntryMatch ? swEntryMatch[1] : null,
      contentBuildId: contentMatch ? contentMatch[1] : null,
      domBuildId: domMatch ? domMatch[1] : null,
    },
    files,
  };
}

export function compareRuntimeVsDiskIdentity(runtimeIdentity, diskIdentity) {
  const diskSummary = diskIdentity?.summary || {};
  if (!runtimeIdentity) {
    return {
      status: 'LEGACY_SW_NO_RUNTIME_IDENTITY',
      matchesAll: false,
      swMatches: false,
      contentChecked: false,
      contentMatches: null,
      diffs: ['runtimeIdentity missing from runtime message'],
      runtimeReported: null,
      diskExpected: diskSummary,
    };
  }

  const diffs = [];
  const compareField = (field) => {
    const rt = runtimeIdentity[field] || null;
    const dk = diskSummary[field] || null;
    if (!rt) {
      diffs.push(`${field}: missing at runtime (disk=${dk})`);
      return false;
    }
    if (dk && rt !== dk) {
      diffs.push(`${field}: runtime=${rt} != disk=${dk}`);
      return false;
    }
    return true;
  };

  const swOk = [
    compareField('swBuildId'),
    compareField('swEntryBuildId'),
    compareField('manifestVersion'),
  ].every(Boolean);
  const swMatches = swOk;

  const hasContent = Boolean(runtimeIdentity.contentBuildId || runtimeIdentity.domBuildId);
  let contentMatches = null;
  if (hasContent) {
    contentMatches = [compareField('contentBuildId'), compareField('domBuildId')].every(Boolean);
  }

  let status;
  if (!swMatches || contentMatches === false) {
    status = 'MISMATCH';
  } else if (!hasContent) {
    status = 'MATCH_SW_ONLY_NO_CONTENT';
  } else {
    status = 'MATCH';
  }

  return {
    status,
    matchesAll: status === 'MATCH',
    swMatches,
    contentChecked: hasContent,
    contentMatches,
    diffs,
    runtimeReported: runtimeIdentity,
    diskExpected: diskSummary,
  };
}

function sanitizeSelectorCountMap(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    articleConversationTurn: Number(obj.articleConversationTurn || 0),
    anyConversationTurn: Number(obj.anyConversationTurn || 0),
    dataMessageAuthorRole: Number(obj.dataMessageAuthorRole || 0),
    dataMessageId: Number(obj.dataMessageId || 0),
    dataTurnAttr: Number(obj.dataTurnAttr || 0),
    mainArticle: Number(obj.mainArticle || 0),
    markdownOrPreWrap: Number(obj.markdownOrPreWrap || 0),
    messageTestIdAny: Number(obj.messageTestIdAny || 0),
    dataTestIdUserOrAssistant: Number(obj.dataTestIdUserOrAssistant || 0),
    userMessageBubble: Number(obj.userMessageBubble || 0),
    userMessageHasPrompt: Number(obj.userMessageHasPrompt || 0),
    chatgptAssistantResponse: Number(obj.chatgptAssistantResponse || 0),
    assistantResponseBody: Number(obj.assistantResponseBody || 0),
  };
}

function sanitizeMarkerHits(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    primaryMarker: Boolean(obj.primaryMarker),
    endMarkerLabel: Boolean(obj.endMarkerLabel),
    exactEndMarker: Boolean(obj.exactEndMarker),
  };
}

function sanitizeStringList(raw, maxItems, maxLen, pattern = null) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, maxItems)) {
    if (typeof item !== 'string') continue;
    const s = item.trim().slice(0, maxLen);
    if (!s) continue;
    if (pattern && !pattern.test(s)) continue;
    out.push(s);
  }
  return out;
}

function sanitizeMainContainers(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.slice(0, 10).map((m, i) => ({
    index: Number.isInteger(m?.index) ? m.index : i,
    id: typeof m?.id === 'string' ? m.id.slice(0, 48) : null,
    inSidebar: Boolean(m?.inSidebar),
    isHidden: Boolean(m?.isHidden),
    hiddenReasons: sanitizeStringList(m?.hiddenReasons, 8, 40),
    containsComposer: Boolean(m?.containsComposer),
    visibleTurnCandidateCount: Number(m?.visibleTurnCandidateCount || 0),
    visibleCandidateCount: Number(m?.visibleCandidateCount || 0),
    totalCandidateCount: Number(m?.totalCandidateCount || 0),
    visibleNonUiTextCharLen: Number(m?.visibleNonUiTextCharLen || 0),
    markerHits: sanitizeMarkerHits(m?.markerHits),
  }));
}

function sanitizePayloadVerification(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!obj) return null;
  const sfpRaw = obj.singleUserTurnFeaturePresence && typeof obj.singleUserTurnFeaturePresence === 'object'
    ? obj.singleUserTurnFeaturePresence
    : {};
  const aggRaw = obj.aggregateInformationalOnly && typeof obj.aggregateInformationalOnly === 'object'
    ? obj.aggregateInformationalOnly
    : {};
  const refRaw = obj.referenceComparison && typeof obj.referenceComparison === 'object'
    ? obj.referenceComparison
    : {};
  const userTurnSummaries = Array.isArray(sfpRaw.userTurnSummaries)
    ? sfpRaw.userTurnSummaries.slice(0, 30).map((u, idx) => ({
        turnIndex: Number.isInteger(u?.turnIndex) ? u.turnIndex : idx,
        roleSource: typeof u?.roleSource === 'string' ? u.roleSource.slice(0, 48) : null,
        charLen: Number(u?.charLen || 0),
        hasPrimaryMarker: Boolean(u?.hasPrimaryMarker),
        hasEndMarkerLabel: Boolean(u?.hasEndMarkerLabel),
        hasExactEndMarker: Boolean(u?.hasExactEndMarker),
        codeBlocksCount: Number(u?.codeBlocksCount || 0),
        hasNonAsciiUnicode: Boolean(u?.hasNonAsciiUnicode),
        hasAllTargetFeatures: Boolean(u?.hasAllTargetFeatures),
        isShortMarkerOnly: Boolean(u?.isShortMarkerOnly),
        exactReferenceMatch: Boolean(u?.exactReferenceMatch),
      }))
    : [];
  const matchedIndices = Array.isArray(sfpRaw.matchedPrimaryMarkerTurnIndices)
    ? sfpRaw.matchedPrimaryMarkerTurnIndices.slice(0, 20).filter((n) => Number.isInteger(n))
    : [];

  return {
    turnsCount: Number(obj.turnsCount || 0),
    userTurnsCount: Number(obj.userTurnsCount || 0),
    assistantTurnsCount: Number(obj.assistantTurnsCount || 0),
    unknownRoleTurnsCount: Number(obj.unknownRoleTurnsCount || 0),
    assistantRoleDetected: Boolean(obj.assistantRoleDetected),
    assistantRoleSources: sanitizeStringList(obj.assistantRoleSources, 8, 48),
    liveAssistantDomValidated: false,
    singleUserTurnFeaturePresence: {
      matchedPrimaryMarkerTurnIndices: matchedIndices,
      singleTurnAllFeaturesPresent: Boolean(sfpRaw.singleTurnAllFeaturesPresent),
      singleTurnMatchTurnIndex: Number.isInteger(sfpRaw.singleTurnMatchTurnIndex) ? sfpRaw.singleTurnMatchTurnIndex : null,
      shortMarkerOnlyDetected: Boolean(sfpRaw.shortMarkerOnlyDetected),
      featuresSplitAcrossTurns: Boolean(sfpRaw.featuresSplitAcrossTurns),
      userTurnCountEvaluated: Number(sfpRaw.userTurnCountEvaluated || 0),
      userTurnSummaries,
    },
    aggregateInformationalOnly: {
      anyTurnPrimaryMarkerFound: Boolean(aggRaw.anyTurnPrimaryMarkerFound),
      anyTurnEndMarkerLabelFound: Boolean(aggRaw.anyTurnEndMarkerLabelFound),
      anyTurnExactEndMarkerFound: Boolean(aggRaw.anyTurnExactEndMarkerFound),
      anyTurnCodeBlocksTotal: Number(aggRaw.anyTurnCodeBlocksTotal || 0),
      anyTurnHasNonAsciiUnicode: Boolean(aggRaw.anyTurnHasNonAsciiUnicode),
    },
    referenceComparison: {
      referenceProvided: Boolean(refRaw.referenceProvided),
      referenceSha256: typeof refRaw.referenceSha256 === 'string' && /^[a-f0-9]{64}$/i.test(refRaw.referenceSha256)
        ? refRaw.referenceSha256.toLowerCase()
        : null,
      matchedTurnIndex: Number.isInteger(refRaw.matchedTurnIndex) ? refRaw.matchedTurnIndex : null,
      exactMatch: Boolean(refRaw.exactMatch),
      status: typeof refRaw.status === 'string' ? refRaw.status.slice(0, 64) : 'NO_REFERENCE_PAYLOAD_PROVIDED',
    },
    fullTestPayloadProven: Boolean(obj.fullTestPayloadProven),
    payloadStatus: typeof obj.payloadStatus === 'string' ? obj.payloadStatus.slice(0, 64) : 'not_found_in_inspected_dom_scope',
    scopeHonestyNote: typeof obj.scopeHonestyNote === 'string' ? obj.scopeHonestyNote.slice(0, 240) : null,
  };
}

function sanitizeCandidateStructures(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.slice(0, 20).map((c, idx) => {
    const attrs = c?.semanticAttrs && typeof c.semanticAttrs === 'object' ? c.semanticAttrs : {};
    const ancestors = Array.isArray(c?.ancestors)
      ? c.ancestors.slice(0, 10).map((a) => ({
          tag: typeof a?.tag === 'string' ? a.tag.slice(0, 24) : null,
          id: typeof a?.id === 'string' ? a.id.slice(0, 48) : null,
          role: typeof a?.role === 'string' ? a.role.slice(0, 32) : null,
          dataTestId: typeof a?.dataTestId === 'string' ? a.dataTestId.slice(0, 80) : null,
          dataTurn: typeof a?.dataTurn === 'string' ? a.dataTurn.slice(0, 48) : null,
          dataMessageAuthorRole: typeof a?.dataMessageAuthorRole === 'string' ? a.dataMessageAuthorRole.slice(0, 32) : null,
          hasDataMessageId: Boolean(a?.hasDataMessageId),
          isHidden: Boolean(a?.isHidden),
          classTokens: sanitizeStringList(a?.classTokens, 6, 48),
          dataAttrNames: sanitizeStringList(a?.dataAttrNames, 10, 48, /^data-[a-z0-9_:-]+$/i),
        }))
      : [];
    const siblingsSummary = Array.isArray(c?.siblingsSummary)
      ? c.siblingsSummary.slice(0, 6).map((s) => ({
          tag: typeof s?.tag === 'string' ? s.tag.slice(0, 24) : null,
          role: typeof s?.role === 'string' ? s.role.slice(0, 32) : null,
          dataTestId: typeof s?.dataTestId === 'string' ? s.dataTestId.slice(0, 80) : null,
          dataMessageAuthorRole: typeof s?.dataMessageAuthorRole === 'string' ? s.dataMessageAuthorRole.slice(0, 32) : null,
          dataAttrNames: sanitizeStringList(s?.dataAttrNames, 8, 48, /^data-[a-z0-9_:-]+$/i),
          classTokens: sanitizeStringList(s?.classTokens, 4, 48),
        }))
      : [];
    return {
      candidateIndex: Number.isInteger(c?.candidateIndex) ? c.candidateIndex : idx,
      matchedVia: sanitizeStringList(c?.matchedVia, 8, 48),
      inSelectedMain: Boolean(c?.inSelectedMain),
      mainIndex: Number.isInteger(c?.mainIndex) ? c.mainIndex : null,
      inSidebar: Boolean(c?.inSidebar),
      isHidden: Boolean(c?.isHidden),
      hiddenReasons: sanitizeStringList(c?.hiddenReasons, 8, 40),
      tag: typeof c?.tag === 'string' ? c.tag.slice(0, 24) : null,
      id: typeof c?.id === 'string' ? c.id.slice(0, 48) : null,
      textCharLen: Number(c?.textCharLen || 0),
      markerHits: sanitizeMarkerHits(c?.markerHits),
      semanticAttrs: {
        role: typeof attrs.role === 'string' ? attrs.role.slice(0, 32) : null,
        dataTestId: typeof attrs.dataTestId === 'string' ? attrs.dataTestId.slice(0, 80) : null,
        dataMessageAuthorRole: typeof attrs.dataMessageAuthorRole === 'string' ? attrs.dataMessageAuthorRole.slice(0, 32) : null,
        hasDataMessageId: Boolean(attrs.hasDataMessageId),
        dataTurn: typeof attrs.dataTurn === 'string' ? attrs.dataTurn.slice(0, 48) : null,
        hasDataTurnId: Boolean(attrs.hasDataTurnId),
        ariaLabel: typeof attrs.ariaLabel === 'string' ? attrs.ariaLabel.slice(0, 64) : null,
        dir: typeof attrs.dir === 'string' ? attrs.dir.slice(0, 16) : null,
        hiddenAttr: Boolean(attrs.hiddenAttr),
        ariaHidden: typeof attrs.ariaHidden === 'string' ? attrs.ariaHidden.slice(0, 16) : null,
        classTokens: sanitizeStringList(attrs.classTokens, 8, 48),
        dataAttrNames: sanitizeStringList(attrs.dataAttrNames, 12, 48, /^data-[a-z0-9_:-]+$/i),
      },
      ancestors,
      siblingsSummary,
    };
  });
}

function sanitizeDomDiagnostics(rawDiag, allowedRoom, expectedRoomId = null) {
  if (!rawDiag || typeof rawDiag !== 'object' || Array.isArray(rawDiag)) return null;
  const allowedId = String(expectedRoomId || allowedRoom.allowedRoomId || '').toLowerCase();
  const allowedProj = allowedRoom.projectUrlId.toLowerCase();
  const diagRoomId = String(rawDiag.roomId || '').toLowerCase();
  const diagProjId = String(rawDiag.projectUrlId || '').toLowerCase();
  if (!allowedId || (diagRoomId && diagRoomId !== allowedId)) return null;
  if (diagProjId && diagProjId !== allowedProj) return null;

  let actualUrl = null;
  if (typeof rawDiag.actualUrl === 'string' && rawDiag.actualUrl.trim()) {
    try {
      const u = new URL(rawDiag.actualUrl.trim());
      const parsedPath = parseChatGptRoomUrl(`https://chatgpt.com${u.pathname}`, undefined, allowedRoom.projectUrlId);
      if (!parsedPath.valid || parsedPath.projectUrlId !== allowedProj || parsedPath.roomId !== allowedId) {
        return null;
      }
      actualUrl = rawDiag.actualUrl.trim().slice(0, 512);
    } catch {
      return null;
    }
  }

  const rawLoad = rawDiag.loadingIndicators && typeof rawDiag.loadingIndicators === 'object'
    ? rawDiag.loadingIndicators
    : {};
  const rawDocVsCont = rawDiag.documentVsContainerCounts && typeof rawDiag.documentVsContainerCounts === 'object'
    ? rawDiag.documentVsContainerCounts
    : null;
  const rawMp = rawDiag.markerPresence && typeof rawDiag.markerPresence === 'object'
    ? rawDiag.markerPresence
    : null;

  return {
    actualUrl,
    roomId: allowedId,
    projectUrlId: allowedProj,
    documentTitle: typeof rawDiag.documentTitle === 'string' ? rawDiag.documentTitle.slice(0, 200) : null,
    readyState: typeof rawDiag.readyState === 'string' ? rawDiag.readyState.slice(0, 32) : null,
    visibilityState: typeof rawDiag.visibilityState === 'string' ? rawDiag.visibilityState.slice(0, 32) : null,
    documentHasFocus: typeof rawDiag.documentHasFocus === 'boolean' ? rawDiag.documentHasFocus : null,
    mainElementFound: typeof rawDiag.mainElementFound === 'boolean' ? rawDiag.mainElementFound : null,
    mainContainersCount: Number.isInteger(rawDiag.mainContainersCount) ? rawDiag.mainContainersCount : null,
    selectedMainIndex: Number.isInteger(rawDiag.selectedMainIndex) ? rawDiag.selectedMainIndex : null,
    mainContainers: sanitizeMainContainers(rawDiag.mainContainers),
    composerFound: typeof rawDiag.composerFound === 'boolean' ? rawDiag.composerFound : null,
    isLoginOrChallenge: typeof rawDiag.isLoginOrChallenge === 'boolean' ? rawDiag.isLoginOrChallenge : null,
    loadingIndicators: {
      isLoading: Boolean(rawLoad.isLoading),
      readyStateComplete: typeof rawLoad.readyStateComplete === 'boolean' ? rawLoad.readyStateComplete : null,
      spinnerCount: Number(rawLoad.spinnerCount || 0),
      skeletonCount: Number(rawLoad.skeletonCount || 0),
      loadingTextCount: Number(rawLoad.loadingTextCount || 0),
      errorBannerCount: Number(rawLoad.errorBannerCount || 0),
    },
    selectorCandidateCounts: sanitizeSelectorCountMap(rawDiag.selectorCandidateCounts),
    documentVsContainerCounts: rawDocVsCont
      ? {
          selectedContainer: {
            total: sanitizeSelectorCountMap(rawDocVsCont.selectedContainer?.total),
            visible: sanitizeSelectorCountMap(rawDocVsCont.selectedContainer?.visible),
            hiddenCount: sanitizeSelectorCountMap(rawDocVsCont.selectedContainer?.hiddenCount),
          },
          documentNonSidebar: {
            total: sanitizeSelectorCountMap(rawDocVsCont.documentNonSidebar?.total),
            visible: sanitizeSelectorCountMap(rawDocVsCont.documentNonSidebar?.visible),
            hiddenCount: sanitizeSelectorCountMap(rawDocVsCont.documentNonSidebar?.hiddenCount),
          },
        }
      : null,
    selectedStrategy: typeof rawDiag.selectedStrategy === 'string' ? rawDiag.selectedStrategy.slice(0, 64) : null,
    extractedOutsideSelectedMain: Boolean(rawDiag.extractedOutsideSelectedMain),
    hiddenTurnCandidatesSkipped: Number(rawDiag.hiddenTurnCandidatesSkipped || 0),
    extractedTurnsCount: Number.isFinite(Number(rawDiag.extractedTurnsCount)) ? Number(rawDiag.extractedTurnsCount) : null,
    unextractedMainTextCharLen: Number(rawDiag.unextractedMainTextCharLen || 0),
    unextractedMainBlockCount: Number(rawDiag.unextractedMainBlockCount || 0),
    hiddenMainTextCharLen: Number(rawDiag.hiddenMainTextCharLen || 0),
    unextractedMarkdownOrPreWrapCount: Number(rawDiag.unextractedMarkdownOrPreWrapCount || 0),
    unextractedTurnAttrCount: Number(rawDiag.unextractedTurnAttrCount || 0),
    emptyStateSelectorCount: Number(rawDiag.emptyStateSelectorCount || 0),
    emptyStateTextMatches: Number(rawDiag.emptyStateTextMatches || 0),
    emptyRoomIndicatorDetected: Boolean(rawDiag.emptyRoomIndicatorDetected),
    markerPresence: rawMp
      ? {
          markersChecked: sanitizeStringList(rawMp.markersChecked, 5, 64),
          nonSidebarDocument: sanitizeMarkerHits(rawMp.nonSidebarDocument),
          selectedMainAll: sanitizeMarkerHits(rawMp.selectedMainAll),
          selectedMainVisible: sanitizeMarkerHits(rawMp.selectedMainVisible),
          outsideSelectedMainNonSidebar: sanitizeMarkerHits(rawMp.outsideSelectedMainNonSidebar),
          hiddenElementsNonSidebar: sanitizeMarkerHits(rawMp.hiddenElementsNonSidebar),
          extractedTurns: sanitizeMarkerHits(rawMp.extractedTurns),
        }
      : null,
    payloadVerification: sanitizePayloadVerification(rawDiag.payloadVerification),
    candidateStructures: sanitizeCandidateStructures(rawDiag.candidateStructures),
  };
}

function sanitizeTabDiagnostics(rawTabs, allowedRoom, expectedRoomId = null) {
  if (!Array.isArray(rawTabs)) return [];
  const allowedId = String(expectedRoomId || allowedRoom.allowedRoomId || '').toLowerCase();
  if (!allowedId) return [];
  const out = [];
  for (const d of rawTabs) {
    if (!d || typeof d !== 'object') continue;
    if (String(d.roomId || '').toLowerCase() !== allowedId) continue; // strictly limit to target room
    out.push({
      tabId: Number.isInteger(d.tabId) ? d.tabId : null,
      windowId: Number.isInteger(d.windowId) ? d.windowId : null,
      active: Boolean(d.active),
      windowFocused: typeof d.windowFocused === 'boolean' ? d.windowFocused : null,
      roomId: allowedId,
      visibilityState: typeof d.visibilityState === 'string' ? d.visibilityState : null,
      documentHasFocus: typeof d.documentHasFocus === 'boolean' ? d.documentHasFocus : null,
      readyState: typeof d.readyState === 'string' ? d.readyState.slice(0, 32) : null,
      domDiagnostics: sanitizeDomDiagnostics(d.domDiagnostics, allowedRoom, allowedId),
      contentBuildId: cleanBuildField(d.contentBuildId),
      domBuildId: cleanBuildField(d.domBuildId),
    });
  }
  return out;
}

export function buildProvenancePayload({ runId, roomId, roomTitle, marker, idempotencyTag, bodyLines = [] }) {
  const lines = [
    PROVENANCE_HEADER,
    `provenance: local_worker_native_messaging_prototype`,
    `human_approval: false`,
    `actual_dom_role_note: Pesan ini dikirim worker via composer web (role DOM: user, bukan assistant)`,
    `idempotency_tag: ${idempotencyTag}`,
    `run_id: ${runId}`,
    `room_id: ${roomId}`,
    `room_title: ${roomTitle}`,
    `marker: ${marker}`,
    ...bodyLines,
  ];
  return lines.join('\n');
}

export function handleHostRequest(
  req,
  { ledger, allowedRoom, extIdentity, extensionDir = path.join(PROTO_ROOT, 'extension') }
) {
  const reqId = req?.reqId ?? null;
  try {
    assertCleanPayloadKeys(req, new Set(['reqId', 'cmd', 'payload', 'senderMeta', 'runtimeIdentity']), 'request');
    const cmd = req.cmd;
    if (typeof cmd !== 'string' || !ALLOWED_COMMANDS.has(cmd)) {
      return { reqId, ok: false, error: 'UNKNOWN_COMMAND', message: `Unsupported command: ${String(cmd)}` };
    }
    let payload = req.payload ?? {};
    if (typeof payload !== 'object' || Array.isArray(payload)) {
      return { reqId, ok: false, error: 'INVALID_SCHEMA', message: 'payload must be object' };
    }
    const topRuntimeIdentity = sanitizeRuntimeIdentity(req.runtimeIdentity);
    const resolveRuntimeIdentity = () => sanitizeRuntimeIdentity(payload.runtimeIdentity) || topRuntimeIdentity;

    if (cmd === 'ping') {
      assertCleanPayloadKeys(payload, new Set([]), 'ping.payload');
      return { reqId, ok: true, pong: true, tsIso: nowIsoLocal(), hostVersion: '0.1.0' };
    }

    if (cmd === 'get_state') {
      assertCleanPayloadKeys(payload, new Set(['runtimeIdentity']), 'get_state.payload');
      const runtimeIdentity = resolveRuntimeIdentity();
      const diskIdentity = computeDiskExtensionIdentity(extensionDir);
      const identityComparison = compareRuntimeVsDiskIdentity(runtimeIdentity, diskIdentity);
      const projectMode = isProjectModeConfig(allowedRoom);
      const eligibleRooms = projectMode
        ? ledger.listRooms({ projectUrlId: allowedRoom.projectUrlId, onlyEligible: true }).map((r) => ({
            roomId: r.room_id,
            roomUrl: r.room_url,
            title: r.title,
            extractedProjectId: r.extracted_project_id,
            eligible: Boolean(r.eligible),
            paused: Boolean(r.paused),
          }))
        : [];
      const discState = projectMode ? ledger.getProjectDiscoveryState(allowedRoom.projectUrlId) : null;
      // A fresh GPT database must bootstrap discovery from the extension handshake,
      // without requiring an already-open conversation or seeded runtime evidence.
      if (projectMode && runtimeIdentity) {
        const previous = ledger.db.prepare("SELECT detail_json FROM audit_events WHERE event_type = 'TRANSPORT_RUNTIME_READY' ORDER BY id DESC LIMIT 1").get();
        const detail = { runtimeIdentity, comparisonStatus: identityComparison.status };
        if (!previous || previous.detail_json !== JSON.stringify(detail)) {
          ledger.logEvent('TRANSPORT_RUNTIME_READY', detail);
        }
      }
      return {
        reqId,
        ok: true,
        allowedConfig: allowedRoom,
        state: ledger.getTransportState(),
        eligibleRooms,
        projectIndexUrl: discState?.project_index_url || allowedRoom.projectIndexUrl || null,
        runtimeIdentity,
        diskIdentity,
        identityComparison,
      };
    }

    if (cmd === 'report_stop_event') {
      assertCleanPayloadKeys(payload, new Set(['reason', 'detail', 'disposition', 'hardStop']), 'report_stop_event.payload');
      if (req.senderMeta) {
        // Validate origin/extId/frameId even for stop events; tab might have navigated to a new URL!
        assertCleanPayloadKeys(req.senderMeta, SENDER_META_KEYS, 'senderMeta');
        if (req.senderMeta.extensionId !== extIdentity.extensionId) {
          throw Object.assign(new Error('INVALID_EXTENSION_ID'), { code: 'INVALID_EXTENSION_ID' });
        }
        if (req.senderMeta.origin !== extIdentity.allowedWebOrigin) {
          throw Object.assign(new Error('INVALID_SENDER_ORIGIN'), { code: 'INVALID_SENDER_ORIGIN' });
        }
        if (req.senderMeta.frameId !== extIdentity.allowedFrameId) {
          throw Object.assign(new Error('INVALID_FRAME_ID'), { code: 'INVALID_FRAME_ID' });
        }
      }
      const reason = String(payload.reason || 'STOP_EVENT');
      const category = classifyStopCategory(reason);
      if (payload.disposition === 'pause' && payload.hardStop !== true && category === 'user_interaction') {
        const state = ledger.recordRecoverablePause(reason, {
          tabId: req.senderMeta?.tabId ?? null,
          url: String(req.senderMeta?.url || ''),
          detail: payload.detail || {},
          pauseCategory: category,
        });
        return { reqId, ok: true, disposition: 'pause', state };
      }
      const state = ledger.latchStop(reason, {
        tabId: req.senderMeta?.tabId ?? null,
        url: String(req.senderMeta?.url || ''),
        detail: payload.detail || {},
      });
      return { reqId, ok: true, disposition: 'hard_stop', state };
    }

    if (cmd === 'report_pause_event') {
      assertCleanPayloadKeys(payload, new Set(['reason', 'detail']), 'report_pause_event.payload');
      if (req.senderMeta) {
        assertCleanPayloadKeys(req.senderMeta, SENDER_META_KEYS, 'senderMeta');
        if (req.senderMeta.extensionId !== extIdentity.extensionId) {
          throw Object.assign(new Error('INVALID_EXTENSION_ID'), { code: 'INVALID_EXTENSION_ID' });
        }
        if (req.senderMeta.origin !== extIdentity.allowedWebOrigin) {
          throw Object.assign(new Error('INVALID_SENDER_ORIGIN'), { code: 'INVALID_SENDER_ORIGIN' });
        }
        if (req.senderMeta.frameId !== extIdentity.allowedFrameId) {
          throw Object.assign(new Error('INVALID_FRAME_ID'), { code: 'INVALID_FRAME_ID' });
        }
      }
      const reason = String(payload.reason || 'RECOVERABLE_PAUSE');
      const category = classifyStopCategory(reason);
      if (category === 'emergency') {
        const state = ledger.latchStop(reason, {
          tabId: req.senderMeta?.tabId ?? null,
          url: String(req.senderMeta?.url || ''),
          detail: payload.detail || {},
          stopCategory: 'emergency',
        });
        return { reqId, ok: true, disposition: 'hard_stop', state };
      }
      if (isProjectModeConfig(allowedRoom)) {
        const parsedMetaUrl = req.senderMeta?.url ? parseChatGptRoomUrl(req.senderMeta.url, undefined, allowedRoom.projectUrlId) : { valid: false };
        const targetPauseRoomId = String(
          (parsedMetaUrl.valid ? parsedMetaUrl.roomId : null) ||
            req.senderMeta?.roomId ||
            payload.detail?.targetRoomId ||
            ''
        )
          .trim()
          .toLowerCase();
        if (isValidUuid(targetPauseRoomId)) {
          const roomState = ledger.recordRoomRecoverablePause(allowedRoom.projectUrlId, targetPauseRoomId, reason, {
            tabId: req.senderMeta?.tabId ?? null,
            url: String(req.senderMeta?.url || ''),
            detail: payload.detail || {},
            pauseCategory: category,
          });
          return { reqId, ok: true, disposition: 'room_pause', roomId: targetPauseRoomId, roomState, state: ledger.getTransportState() };
        }
      }
      const state = ledger.recordRecoverablePause(reason, {
        tabId: req.senderMeta?.tabId ?? null,
        url: String(req.senderMeta?.url || ''),
        detail: payload.detail || {},
        pauseCategory: category,
      });
      return { reqId, ok: true, disposition: 'pause', state };
    }

    if (cmd === 'report_discovery_result') {
      assertCleanPayloadKeys(
        payload,
        new Set([
          'cmdId',
          'runId',
          'projectUrlId',
          'projectIndexUrl',
          'anchorSource',
          'completeness',
          'paginationEndProven',
          'incompleteReasons',
          'discoveredRooms',
          'rawEvidence',
          'runtimeIdentity',
        ]),
        'report_discovery_result.payload'
      );
      if (req.senderMeta) {
        assertCleanPayloadKeys(req.senderMeta, SENDER_META_KEYS, 'senderMeta');
        if (req.senderMeta.extensionId !== extIdentity.extensionId) {
          throw Object.assign(new Error('INVALID_EXTENSION_ID'), { code: 'INVALID_EXTENSION_ID' });
        }
        if (req.senderMeta.origin !== extIdentity.allowedWebOrigin) {
          throw Object.assign(new Error('INVALID_SENDER_ORIGIN'), { code: 'INVALID_SENDER_ORIGIN' });
        }
        if (req.senderMeta.frameId !== extIdentity.allowedFrameId) {
          throw Object.assign(new Error('INVALID_FRAME_ID'), { code: 'INVALID_FRAME_ID' });
        }
        if (!Number.isInteger(req.senderMeta.tabId) || req.senderMeta.tabId <= 0) {
          throw Object.assign(new Error('INVALID_TAB_ID'), { code: 'INVALID_TAB_ID' });
        }
        if (req.senderMeta.url) {
          const pRoom = parseChatGptRoomUrl(req.senderMeta.url, undefined, allowedRoom.projectUrlId);
          const pProj = parseChatGptProjectUrl(req.senderMeta.url);
          if (!pRoom.valid && !pProj.valid) {
            throw Object.assign(new Error('INVALID_DISCOVERY_SENDER_URL'), { code: 'ROOM_NOT_ALLOWED' });
          }
          const senderProj = pRoom.valid ? pRoom.projectUrlId : pProj.projectUrlId;
          if (senderProj !== allowedRoom.projectUrlId.toLowerCase()) {
            throw Object.assign(new Error('DISALLOWED_PROJECT_URL_ID'), { code: 'ROOM_NOT_ALLOWED' });
          }
        }
      }
      const reqProjId = String(payload.projectUrlId || '').trim().toLowerCase();
      if ((allowedRoom.bridgeMode !== 'account_rooms' && !isValidProjectUrlId(reqProjId)) || reqProjId !== allowedRoom.projectUrlId.toLowerCase()) {
        throw Object.assign(new Error('DISALLOWED_DISCOVERY_PROJECT_ID'), { code: 'ROOM_NOT_ALLOWED' });
      }
      const runtimeIdentity = resolveRuntimeIdentity();
      const diskIdentity = computeDiskExtensionIdentity(extensionDir);
      const identityComparison = compareRuntimeVsDiskIdentity(runtimeIdentity, diskIdentity);

      const rec = ledger.reconcileDiscoveredRooms({
        discoveryRunId: payload.runId || payload.cmdId || `disc_${Date.now()}`,
        projectUrlId: reqProjId,
        projectIndexUrl: payload.projectIndexUrl || null,
        anchorSource: payload.anchorSource || null,
        completeness: payload.completeness || 'partial',
        paginationEndProven: Boolean(payload.paginationEndProven),
        incompleteReasons: Array.isArray(payload.incompleteReasons) ? payload.incompleteReasons : [],
        discoveredRooms: Array.isArray(payload.discoveredRooms) ? payload.discoveredRooms : [],
        rawEvidence: payload.rawEvidence || null,
        allowedRoom,
      });

      return {
        reqId,
        ok: true,
        ...rec,
        registrySummary: {
          eligibleCount: rec.eligibleCount,
          doneCount: rec.doneCount,
          forbiddenCount: rec.forbiddenCount,
          conflictCount: rec.conflictCount,
        },
        comparisonStatus: identityComparison.status,
      };
    }

    if (cmd === 'record_focus_sample') {
      assertCleanPayloadKeys(payload, new Set(['runId', 'opName', 'summary', 'typingIntact']), 'record_focus_sample.payload');
      ledger.recordFocusMeasurement({
        runId: payload.runId || null,
        opName: String(payload.opName || 'unnamed'),
        summary: payload.summary || {},
        typingIntact: payload.typingIntact ?? null,
      });
      return { reqId, ok: true };
    }

    if (cmd === 'record_cmd_result') {
      assertCleanPayloadKeys(
        payload,
        new Set(['cmdId', 'action', 'mode', 'ok', 'result', 'runtimeIdentity']),
        'record_cmd_result.payload'
      );
      if (req.senderMeta) {
        assertCleanPayloadKeys(req.senderMeta, SENDER_META_KEYS, 'senderMeta');
        if (req.senderMeta.extensionId !== extIdentity.extensionId) {
          throw Object.assign(new Error('INVALID_EXTENSION_ID'), { code: 'INVALID_EXTENSION_ID' });
        }
      }
      const runtimeIdentity =
        resolveRuntimeIdentity() || sanitizeRuntimeIdentity(payload.result?.runtimeIdentity);
      const diskIdentity = computeDiskExtensionIdentity(extensionDir);
      const identityComparison = compareRuntimeVsDiskIdentity(runtimeIdentity, diskIdentity);
      const resolvedAction = payload.action || payload.result?.action || null;
      const resolvedMode =
        payload.mode ||
        payload.result?.mode ||
        (resolvedAction && Object.prototype.hasOwnProperty.call(ACTION_TO_MODE, resolvedAction)
          ? ACTION_TO_MODE[resolvedAction]
          : null);
      const existingCmd = payload.cmdId ? ledger.getCommand(String(payload.cmdId)) : null;
      if (isProjectModeConfig(allowedRoom)) {
        const reject = (error) => ({ reqId, ok: false, error });
        if (!existingCmd) return reject('COMMAND_NOT_FOUND');
        if (existingCmd.target_project_url_id !== allowedRoom.projectUrlId.toLowerCase()) return reject('COMMAND_PROJECT_MISMATCH');
        if (resolvedAction !== existingCmd.action || resolvedMode !== existingCmd.mode) return reject('COMMAND_ACTION_MODE_MISMATCH');
        if (payload.result?.action && payload.result.action !== existingCmd.action) return reject('COMMAND_ACTION_MODE_MISMATCH');
        if (payload.result?.mode && payload.result.mode !== existingCmd.mode) return reject('COMMAND_ACTION_MODE_MISMATCH');
        if (payload.result?.cmdId && payload.result.cmdId !== existingCmd.cmd_id) return reject('COMMAND_ID_MISMATCH');
        const meta = req.senderMeta;
        if (meta && (meta.origin !== extIdentity.allowedWebOrigin || meta.frameId !== extIdentity.allowedFrameId)) return reject('INVALID_COMMAND_RESULT_SENDER');
        const isDiscovery = existingCmd.action === 'DISCOVER_PROJECT_ROOMS';
        if (!isDiscovery) {
          const room = existingCmd.target_room_id;
          if (!room || !isValidUuid(room)) return reject('COMMAND_TARGET_ROOM_REQUIRED');
          if (meta?.roomId && String(meta.roomId).toLowerCase() !== room) return reject('CROSS_ROOM_COMMAND_RESULT_MISMATCH');
          if (meta?.projectUrlId && String(meta.projectUrlId).toLowerCase() !== existingCmd.target_project_url_id) return reject('COMMAND_PROJECT_MISMATCH');
          if (meta?.url) {
            const parsed = parseChatGptRoomUrl(meta.url, undefined, allowedRoom.projectUrlId);
            if (!parsed.valid || parsed.roomId !== room || parsed.projectUrlId !== existingCmd.target_project_url_id) return reject('COMMAND_RESULT_URL_MISMATCH');
          }
          if (payload.result?.targetRoomId && String(payload.result.targetRoomId).toLowerCase() !== room) return reject('CROSS_ROOM_COMMAND_RESULT_MISMATCH');
          if (payload.ok && (!meta?.roomId || !payload.result?.targetRoomId)) return reject('COMMAND_RESULT_ROOM_PROOF_REQUIRED');
        }
        if (existingCmd.status !== 'dispatched') return reject('COMMAND_RESULT_INVALID_STATE');
      }
      const resultRoomId =
        (req.senderMeta?.roomId && isValidUuid(req.senderMeta.roomId) ? String(req.senderMeta.roomId).toLowerCase() : null) ||
        (payload.result?.targetRoomId && isValidUuid(payload.result.targetRoomId)
          ? String(payload.result.targetRoomId).toLowerCase()
          : null) ||
        (existingCmd?.target_room_id ? String(existingCmd.target_room_id).toLowerCase() : null) ||
        (!isProjectModeConfig(allowedRoom) && allowedRoom.allowedRoomId ? allowedRoom.allowedRoomId.toLowerCase() : null);
      ledger.completeCommand(String(payload.cmdId || ''), Boolean(payload.ok), payload.result || {}, {
        action: resolvedAction,
        mode: resolvedMode,
        runtimeIdentity,
        diskIdentity,
        comparisonStatus: identityComparison.status,
        roomId: resultRoomId,
      });
      return { reqId, ok: true, comparisonStatus: identityComparison.status };
    }

    // All remaining commands MUST pass strict room & sender & frame validation
    if (!req.senderMeta) {
      return { reqId, ok: false, error: 'MISSING_SENDER_META' };
    }
    const requireBg = cmd === 'record_pre_send';
    const requireEligibleInRegistry =
      isProjectModeConfig(allowedRoom) &&
      (cmd === 'sync_transcript' || cmd === 'record_pre_send' || cmd === 'reconcile_transcript');
    const parsedSender = validateSenderMeta(req.senderMeta, extIdentity, allowedRoom, {
      requireBackgroundTab: requireBg,
      preSnapshot: cmd === 'record_pre_send' ? payload.preSnapshot : null,
      ledger,
      requireEligibleInRegistry,
    });
    const targetRoomId = parsedSender.roomId;
    const projectMode = isProjectModeConfig(allowedRoom);

    if (cmd === 'report_content_ready') {
      assertCleanPayloadKeys(payload, new Set(['url', 'tsIso', 'runtimeIdentity']), 'report_content_ready.payload');
      const runtimeIdentity = resolveRuntimeIdentity();
      const diskIdentity = computeDiskExtensionIdentity(extensionDir);
      const identityComparison = compareRuntimeVsDiskIdentity(runtimeIdentity, diskIdentity);
      ledger.logEvent('CONTENT_SCRIPT_READY', {
        tabId: req.senderMeta.tabId,
        tabActive: req.senderMeta.tabActive,
        url: String(payload.url || req.senderMeta.url || ''),
        clientTsIso: payload.tsIso || null,
        runtimeIdentity,
        diskIdentitySummary: diskIdentity.summary,
        comparisonStatus: identityComparison.status,
      }, { roomId: targetRoomId });
      if (projectMode) {
        const roomState = ledger.getRoom(parsedSender.projectUrlId, targetRoomId);
        if (
          roomState &&
          Number(roomState.paused) === 1 &&
          /^(USER_CHANGED_NAVIGATION|TRANSPORT_TAB_CLOSED|TRANSPORT_TAB_NOT_FOUND_OPEN_ALLOWED_ROOM)$/.test(
            String(roomState.pause_reason || '')
          )
        ) {
          ledger.clearRoomRecoverablePause(parsedSender.projectUrlId, targetRoomId, 'CONTENT_READY_IN_ALLOWED_ROOM', {
            tabId: req.senderMeta.tabId,
            url: String(payload.url || req.senderMeta.url || ''),
          });
        }
      } else {
        const curState = ledger.getTransportState();
        if (
          Number(curState?.stopped) === 0 &&
          Number(curState?.paused) === 1 &&
          /^(USER_CHANGED_NAVIGATION|TRANSPORT_TAB_CLOSED|TRANSPORT_TAB_NOT_FOUND_OPEN_ALLOWED_ROOM)$/.test(
            String(curState?.pause_reason || '')
          )
        ) {
          ledger.clearRecoverablePause('CONTENT_READY_IN_ALLOWED_ROOM', {
            tabId: req.senderMeta.tabId,
            url: String(payload.url || req.senderMeta.url || ''),
          });
        }
      }
      return { reqId, ok: true, state: ledger.getTransportState(), comparisonStatus: identityComparison.status };
    }

    if (cmd === 'report_tab_diagnostics') {
      assertCleanPayloadKeys(
        payload,
        new Set(['cmdId', 'runId', 'action', 'mode', 'tabs', 'runtimeIdentity']),
        'report_tab_diagnostics.payload'
      );
      const tabs = sanitizeTabDiagnostics(payload.tabs, allowedRoom, targetRoomId);
      const runtimeIdentity = resolveRuntimeIdentity();
      const diskIdentity = computeDiskExtensionIdentity(extensionDir);
      const identityComparison = compareRuntimeVsDiskIdentity(runtimeIdentity, diskIdentity);
      const action = payload.action ? String(payload.action) : null;
      const mode =
        payload.mode ||
        (action && Object.prototype.hasOwnProperty.call(ACTION_TO_MODE, action) ? ACTION_TO_MODE[action] : null);
      ledger.logEvent('TAB_DIAGNOSTICS', {
        cmdId: payload.cmdId || null,
        action,
        mode,
        tabs,
        runtimeIdentity,
        diskIdentitySummary: diskIdentity.summary,
        comparisonStatus: identityComparison.status,
      }, { runId: payload.runId || null, roomId: targetRoomId });
      return { reqId, ok: true, tabs, comparisonStatus: identityComparison.status };
    }

    if (cmd === 'sync_transcript') {
      assertCleanPayloadKeys(
        payload,
        new Set(['cmdId', 'action', 'mode', 'runId', 'snapshot', 'tabDiagnostics', 'runtimeIdentity']),
        'sync_transcript.payload'
      );
      validateSnapshot(payload.snapshot, allowedRoom, targetRoomId);
      payload = {...payload, snapshot: proveConfirmedCollapsedTurns(payload.snapshot, targetRoomId, ledger.getConfirmedOutgoingPayloadsForRoom(targetRoomId))};
      const tabDiagnostics = sanitizeTabDiagnostics(payload.tabDiagnostics, allowedRoom, targetRoomId);
      const domDiagnostics = sanitizeDomDiagnostics(payload.snapshot.domDiagnostics, allowedRoom, targetRoomId);
      const runtimeIdentity = resolveRuntimeIdentity();
      const diskIdentity = computeDiskExtensionIdentity(extensionDir);
      const identityComparison = compareRuntimeVsDiskIdentity(runtimeIdentity, diskIdentity);
      const action = payload.action ? String(payload.action) : 'READ_TRANSCRIPT';
      const mode =
        payload.mode ||
        (Object.prototype.hasOwnProperty.call(ACTION_TO_MODE, action) ? ACTION_TO_MODE[action] : 'read');
      const isStreaming = Boolean(payload.snapshot.conflicts?.isStreaming);
      const contentChanging = Boolean(payload.snapshot.contentChanging);
      ledger.recordTurns(targetRoomId, payload.snapshot.turns, {
        isStreaming,
        contentChanging,
      });
      const snapMeta = ledger.recordTranscriptSnapshot({
        runId: payload.runId || null,
        cmdId: payload.cmdId || null,
        action,
        mode,
        snapshot: { ...payload.snapshot, domDiagnostics },
        tabDiagnostics,
        domDiagnostics,
        runtimeIdentity,
        diskIdentity,
      });
      if (projectMode) {
        const latestSnapRow = ledger.getLatestSnapshot(targetRoomId);
        ledger.updateRoomReadStats(parsedSender.projectUrlId, targetRoomId, {
          snapshotId: latestSnapRow?.id ?? null,
          lastError: null,
        });
      }
      const reconciledSends =
        !isStreaming && !contentChanging && payload.snapshot.isFinalSnapshot !== false
          ? ledger.reconcilePendingSendsFromSnapshot({
              roomId: targetRoomId,
              postSnapshot: payload.snapshot,
            })
          : [];
      const curStateAfterSync = ledger.getTransportState();
      const curRoomAfterSync = projectMode ? ledger.getRoom(parsedSender.projectUrlId, targetRoomId) : null;
      const isPaused = projectMode
        ? Number(curRoomAfterSync?.paused) === 1
        : Number(curStateAfterSync?.paused) === 1;
      let pauseAutoResumed = false;
      if (Number(curStateAfterSync?.stopped) === 0 && isPaused) {
        const isSafeSendTab = (d) =>
          Boolean(
            d &&
              d.visibilityState === 'hidden' &&
              d.documentHasFocus === false &&
              (d.active === false || d.windowFocused === false)
          );
        const tabsSafeForSend = tabDiagnostics.length > 0 && tabDiagnostics.every(isSafeSendTab);
        const composerSafeForSend = Boolean(
          payload.snapshot.composer?.found &&
            payload.snapshot.composer?.empty &&
            !payload.snapshot.composer?.composerFocused
        );
        const roomSafeForSend = Boolean(
          !isStreaming &&
            !contentChanging &&
            !payload.snapshot.conflicts?.hasActiveInlineEdit &&
            composerSafeForSend &&
            tabsSafeForSend
        );
        if (roomSafeForSend) {
          if (projectMode) {
            ledger.clearRoomRecoverablePause(parsedSender.projectUrlId, targetRoomId, 'SAFE_BACKGROUND_SNAPSHOT_VERIFIED', {
              cmdId: payload.cmdId || null,
            });
          } else {
            ledger.clearRecoverablePause('SAFE_BACKGROUND_SNAPSHOT_VERIFIED', {
              cmdId: payload.cmdId || null,
            });
          }
          pauseAutoResumed = true;
        }
      }
      ledger.logEvent('TRANSCRIPT_SYNCED', {
        cmdId: payload.cmdId || null,
        action,
        mode,
        turnsCount: payload.snapshot.turnsCount,
        isStreaming,
        contentChanging,
        reconciledSends,
        pauseAutoResumed,
        ...snapMeta,
        tabDiagnostics,
        runtimeIdentity,
        diskIdentitySummary: diskIdentity.summary,
        comparisonStatus: identityComparison.status,
      }, { runId: payload.runId || null, roomId: targetRoomId });
      return {
        reqId,
        ok: true,
        roomId: targetRoomId,
        turnsCount: payload.snapshot.turnsCount,
        isStreaming,
        contentChanging,
        reconciledSends,
        pauseAutoResumed,
        ...snapMeta,
        tabDiagnostics,
        comparisonStatus: identityComparison.status,
      };
    }

    if (cmd === 'build_provenance_payload') {
      assertCleanPayloadKeys(payload, new Set(['runId', 'marker', 'idempotencyTag', 'bodyLines']), 'build_provenance_payload.payload');
      const runId = String(payload.runId || '').trim();
      const marker = String(payload.marker || '').trim();
      const idempotencyTag = String(payload.idempotencyTag || '').trim();
      if (!runId || !marker || !idempotencyTag) {
        return { reqId, ok: false, error: 'INVALID_SCHEMA', message: 'runId, marker, idempotencyTag required' };
      }
      const regRoom = projectMode ? ledger.getRoom(parsedSender.projectUrlId, targetRoomId) : null;
      const roomTitle = regRoom?.title || allowedRoom.allowedTitle || targetRoomId;
      const bodyLines = Array.isArray(payload.bodyLines) ? payload.bodyLines.map(String) : [];
      const text = buildProvenancePayload({
        runId,
        roomId: targetRoomId,
        roomTitle,
        marker,
        idempotencyTag,
        bodyLines,
      });
      if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
        return { reqId, ok: false, error: 'PAYLOAD_TOO_LARGE' };
      }
      return { reqId, ok: true, payloadText: text, payloadSha256: sha256(text), actualDomRole: 'user', humanApproval: false };
    }

    if (cmd === 'record_pre_send') {
      assertCleanPayloadKeys(
        payload,
        new Set(['runId', 'kind', 'turnSeq', 'payloadText', 'marker', 'idempotencyTag', 'preSnapshot']),
        'record_pre_send.payload'
      );
      if (typeof payload.payloadText !== 'string' || Buffer.byteLength(payload.payloadText, 'utf8') > MAX_TEXT_BYTES) {
        return { reqId, ok: false, error: 'PAYLOAD_TOO_LARGE' };
      }
      if (!payload.payloadText.includes(PROVENANCE_HEADER)) {
        return { reqId, ok: false, error: 'MISSING_PROVENANCE_HEADER' };
      }
      validateSnapshot(payload.preSnapshot, allowedRoom, targetRoomId);
      if (projectMode) {
        const regRoom = ledger.getRoom(parsedSender.projectUrlId, targetRoomId);
        const liveTitle = String(payload.preSnapshot.documentTitle || '').replace(/^ChatGPT\s*[-|]\s*/i, '').replace(/\s*[-|]\s*ChatGPT$/i, '').replace(/\s+/g, ' ').trim();
        const titleClass = classifyRoomTitle(liveTitle, { prefix: allowedRoom.roomTitlePrefix || 'JMA - ', excludeSuffix: allowedRoom.excludeTitleSuffix || '- DONE' });
        if (!titleClass.eligible || !regRoom || liveTitle.toLowerCase() !== String(regRoom.title).toLowerCase()) {
          return { reqId, ok: false, approved: false, reason: titleClass.status === 'excluded_done' ? 'DEFER_ROOM_DONE' : 'DEFER_ROOM_TITLE_UNVERIFIED_OR_CHANGED' };
        }
        if (regRoom && Number(regRoom.paused) === 1) {
          return {
            reqId,
            ok: false,
            approved: false,
            reason: `ROOM_PAUSED_RECOVERABLE: ${regRoom.pause_reason || 'user_interaction'}`,
          };
        }
      }
      const auth = ledger.authorizePreSend({
        runId: String(payload.runId || ''),
        roomId: targetRoomId,
        kind: String(payload.kind || ''),
        turnSeq: Number(payload.turnSeq),
        payloadText: payload.payloadText,
        provenanceTag: PROVENANCE_HEADER,
        marker: String(payload.marker || ''),
        idempotencyTag: String(payload.idempotencyTag || ''),
        preSnapshot: payload.preSnapshot,
      });
      return { reqId, ok: auth.approved, ...auth };
    }

    if (cmd === 'record_click_outcome') {
      assertCleanPayloadKeys(
        payload,
        new Set(['idempotencyKey', 'certainty', 'populateMethod', 'error']),
        'record_click_outcome.payload'
      );
      const existingSend = ledger.getSend(String(payload.idempotencyKey || ''));
      if (existingSend && String(existingSend.room_id || '').toLowerCase() !== targetRoomId) {
        return { reqId, ok: false, error: 'CROSS_ROOM_CLICK_OUTCOME_MISMATCH' };
      }
      const rec = ledger.recordClickOutcome({
        idempotencyKey: String(payload.idempotencyKey || ''),
        certainty: String(payload.certainty || 'ambiguous'),
        populateMethod: payload.populateMethod ? String(payload.populateMethod) : null,
        error: payload.error ? String(payload.error) : null,
      });
      return { reqId, ok: true, record: rec };
    }

    if (cmd === 'reconcile_transcript') {
      assertCleanPayloadKeys(payload, new Set(['runId', 'idempotencyKey', 'postSnapshot']), 'reconcile_transcript.payload');
      validateSnapshot(payload.postSnapshot, allowedRoom, targetRoomId);
      const existingSend = ledger.getSend(String(payload.idempotencyKey || ''));
      if (existingSend && String(existingSend.room_id || '').toLowerCase() !== targetRoomId) {
        return { reqId, ok: false, error: 'CROSS_ROOM_RECONCILE_MISMATCH' };
      }
      const runtimeIdentity = resolveRuntimeIdentity();
      const diskIdentity = computeDiskExtensionIdentity(extensionDir);
      ledger.recordTranscriptSnapshot({
        runId: payload.runId || null,
        action: 'SEND_ONCE_WITH_RECONCILE',
        mode: 'send',
        snapshot: payload.postSnapshot,
        runtimeIdentity,
        diskIdentity,
      });
      const rec = ledger.reconcileTranscript({
        idempotencyKey: String(payload.idempotencyKey || ''),
        postSnapshot: payload.postSnapshot,
      });
      return { reqId, ...rec };
    }

    return { reqId, ok: false, error: 'UNKNOWN_COMMAND' };
  } catch (err) {
    return {
      reqId,
      ok: false,
      error: err.code || 'HOST_ERROR',
      message: err.message,
    };
  }
}

export function runStdioHost({ configDir, dbPath } = {}) {
  const { allowedRoom, extIdentity } = loadStaticConfig(configDir);
  const projectMode = isProjectModeConfig(allowedRoom);
  const effectiveDbPath =
    dbPath ||
    (projectMode && allowedRoom.gptOnlyDbPath
      ? path.resolve(PROTO_ROOT, allowedRoom.gptOnlyDbPath)
      : path.join(PROTO_ROOT, 'state', 'v4ext_ledger.sqlite'));
  const ledger = new ExtensionLedger(effectiveDbPath);

  const pollTimer = setInterval(() => {
    try {
      const state = ledger.getTransportState();
      if (state.stopped) return;
      const next = ledger.claimNextQueuedCommand({ projectMode });
      if (!next) return;
      const resolvedMode =
        next.mode ||
        (Object.prototype.hasOwnProperty.call(ACTION_TO_MODE, next.action) ? ACTION_TO_MODE[next.action] : null);
      writeNativeMessage(process.stdout, {
        type: 'HOST_CMD',
        cmdId: next.cmd_id,
        action: next.action,
        mode: resolvedMode,
        targetProjectUrlId: next.target_project_url_id || allowedRoom.projectUrlId,
        targetRoomId: next.target_room_id || (projectMode ? null : allowedRoom.allowedRoomId),
        runId: next.run_id,
        kind: next.kind,
        turnSeq: next.turn_seq,
        payloadText: next.payload_text,
        marker: next.marker,
        idempotencyTag: next.idempotency_tag,
        allowDomFocusFallback: Boolean(next.allow_dom_focus_fallback),
      });
    } catch {
      // ignore transient SQLite busy
    }
  }, 400);

  createNativeMessageReader(
    process.stdin,
    (msg) => {
      const resp = handleHostRequest(msg, { ledger, allowedRoom, extIdentity });
      writeNativeMessage(process.stdout, resp);
    },
    (err) => {
      writeNativeMessage(process.stdout, {
        reqId: null,
        ok: false,
        error: err.code || 'FRAMING_ERROR',
        message: err.message,
      });
      if (err.code === 'PAYLOAD_TOO_LARGE') {
        process.exitCode = 1;
      }
    }
  );

  process.stdin.on('end', () => {
    clearInterval(pollTimer);
    ledger.close();
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runStdioHost();
}
