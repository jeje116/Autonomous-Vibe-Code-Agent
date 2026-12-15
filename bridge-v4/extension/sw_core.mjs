export const SW_BUILD_ID = 'v4ext-sw-20261207-r15';

function isEmergencyHardStopReason(reason) {
  return /DUPLICATE_|DISTURBANCE_|EMERGENCY|AMBIGUOUS_SEND_HALT|TAMPER|USER_EXPLICIT_STOP|OPERATOR_STOP/i.test(
    String(reason || '')
  );
}

function isRecoverablePauseReason(reason) {
  return /^(STOP_USER_ACTIVE_IN_TRANSPORT_ROOM_TAB|STOP_TAB_VISIBLE_OR_FOCUSED|DEFER_|ABORT_FOREIGN_DRAFT_PRESENT|USER_ACTIVATED_|USER_TYPING_|USER_FOCUSED_|USER_CHANGED_NAVIGATION|TRANSPORT_TAB_CLOSED|TRANSPORT_TAB_NOT_FOUND_OPEN_ALLOWED_ROOM|ARM_UNCONFIRMED:\s*(STOP_TAB_VISIBLE_OR_FOCUSED|DEFER_|ABORT_FOREIGN_DRAFT_PRESENT))/i.test(
    String(reason || '')
  );
}
export const ACTION_TO_MODE = Object.freeze({
  READ_TRANSCRIPT: 'read',
  SEND_ONCE_WITH_RECONCILE: 'send',
  DISCOVER_PROJECT_ROOMS: 'discover',
});

export function resolveActionMode(action, providedMode = null) {
  if (!Object.prototype.hasOwnProperty.call(ACTION_TO_MODE, action)) {
    throw new Error(`UNKNOWN_HOST_ACTION: ${action}`);
  }
  const expectedMode = ACTION_TO_MODE[action];
  if (providedMode !== null && providedMode !== undefined && providedMode !== expectedMode) {
    throw new Error(`ACTION_MODE_MISMATCH: action=${action} providedMode=${providedMode} expected=${expectedMode}`);
  }
  return expectedMode;
}

export const ALLOWED_WEB_ORIGIN = 'https://chatgpt.com';
export const FORBIDDEN_V3_ROOM_IDS = new Set([
  '6b0d0360-41bc',
  '6b0d950c-d25c',
  '6afda8d1-28cc',
  '6afcfa9f-68ec',
]);

export function isValidUuid(id) {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(String(id || '').trim());
}

export function isValidProjectUrlId(id) {
  return /^g-p-[a-f0-9]{32}$/i.test(String(id || '').trim());
}

export function isForbiddenRoomId(roomId, allowedConfig = null) {
  const clean = String(roomId || '').trim().toLowerCase();
  if (!clean) return false;
  if (FORBIDDEN_V3_ROOM_IDS.has(clean.slice(0, 13))) return true;
  if (Array.isArray(allowedConfig?.forbiddenRoomIds)) {
    return allowedConfig.forbiddenRoomIds.some((x) => String(x || '').trim().toLowerCase() === clean);
  }
  return false;
}

export function isProjectModeConfig(allowedConfig) {
  return Boolean(allowedConfig && ['gpt_project', 'account_rooms'].includes(allowedConfig.bridgeMode));
}

export function parseChatGptProjectUrl(rawUrl, allowedOrigin = ALLOWED_WEB_ORIGIN) {
  const url = String(rawUrl || '').trim();
  let u;
  try {
    u = new URL(url);
  } catch {
    return { valid: false, origin: null, projectUrlId: null };
  }
  if (allowedOrigin && u.origin !== allowedOrigin) {
    return { valid: false, origin: u.origin, projectUrlId: null };
  }
  const m = u.pathname.match(/^\/g\/(g-p-[a-f0-9]{32})(?:-[^/]+)?(?:\/project)?\/?$/i);
  if (!m) {
    return { valid: false, origin: u.origin, projectUrlId: null };
  }
  return {
    valid: true,
    origin: u.origin,
    projectUrlId: m[1].toLowerCase(),
    url: `${u.origin}${u.pathname}`,
  };
}

export function classifyRoomTitle(rawTitle, { prefix = 'JMA - ', excludeSuffix = '- DONE' } = {}) {
  const cleanTitle = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  const normalizedTitle = cleanTitle.toLowerCase();
  if (!cleanTitle) {
    return {
      eligible: false,
      status: 'excluded_empty_title',
      cleanTitle,
      normalizedTitle,
      extractedProjectId: null,
      normalizedProjectId: null,
    };
  }
  const suffixClean = String(excludeSuffix || '- DONE').trim();
  const suffixRe =
    suffixClean.toLowerCase() === '- done'
      ? /(?:^|\s)[-\u2013]\s*DONE$/i
      : new RegExp(`(?:^|\\s)${suffixClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  if (suffixRe.test(cleanTitle)) {
    return {
      eligible: false,
      status: 'excluded_done',
      cleanTitle,
      normalizedTitle,
      extractedProjectId: null,
      normalizedProjectId: null,
    };
  }
  const prefixClean = String(prefix || 'JMA - ').trim();
  const prefixRe =
    prefixClean.toLowerCase() === 'jma -'
      ? /^JMA\s+-\s+(.+)$/i
      : new RegExp(`^${prefixClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(.+)$`, 'i');
  const m = cleanTitle.match(prefixRe);
  if (!m || !m[1] || !m[1].trim()) {
    return {
      eligible: false,
      status: 'excluded_non_jma_title',
      cleanTitle,
      normalizedTitle,
      extractedProjectId: null,
      normalizedProjectId: null,
    };
  }
  const extractedProjectId = m[1].trim();
  return {
    eligible: true,
    status: 'eligible',
    cleanTitle,
    normalizedTitle,
    extractedProjectId,
    normalizedProjectId: extractedProjectId.toLowerCase(),
  };
}

function parseAccountUrl(u,scope){
  if (!/^account:[^\s:]+$/u.test(scope||'')) return null;
  const m=u.pathname.match(/^\/(?:g\/g-p-[a-f0-9]{32}(?:-[^/]+)?\/)?c\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/?$/i);
  return {valid:Boolean(m&&!u.username&&!u.password&&!u.hash),origin:u.origin,projectUrlId:scope,roomId:m?.[1]?.toLowerCase()||null,url:u.href};
}

export function parseChatGptRoomUrl(rawUrl, allowedOrigin = ALLOWED_WEB_ORIGIN, scope = null) {
  const url = String(rawUrl || '').trim();
  let u;
  try {
    u = new URL(url);
  } catch {
    return { valid: false, origin: null, projectUrlId: null, roomId: null };
  }
  if (allowedOrigin && u.origin !== allowedOrigin) {
    return { valid: false, origin: u.origin, projectUrlId: null, roomId: null };
  }
  const account = parseAccountUrl(u,scope);
  if (account) return account;
  const m = u.pathname.match(
    /^\/g\/(g-p-[a-f0-9]{32})(?:-[^/]+)?\/c\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/?$/i
  );
  if (!m) {
    return { valid: false, origin: u.origin, projectUrlId: null, roomId: null };
  }
  return {
    valid: true,
    origin: u.origin,
    projectUrlId: m[1].toLowerCase(),
    roomId: m[2].toLowerCase(),
    url,
  };
}

export function validateContentSender(
  sender,
  expectedExtensionId,
  allowedConfig,
  allowedOrigin = ALLOWED_WEB_ORIGIN
) {
  if (!sender || sender.id !== expectedExtensionId) {
    return { ok: false, reason: 'INVALID_SENDER_EXTENSION_ID' };
  }
  if (sender.frameId !== 0) {
    return { ok: false, reason: 'INVALID_FRAME_ID_MUST_BE_TOP_LEVEL' };
  }
  if (sender.origin !== allowedOrigin) {
    return { ok: false, reason: 'INVALID_SENDER_ORIGIN' };
  }
  if (!sender.tab || !Number.isInteger(sender.tab.id) || sender.tab.id <= 0) {
    return { ok: false, reason: 'MISSING_SENDER_TAB' };
  }
  const candidateUrl = sender.url || sender.tab.url || '';
  const parsed = parseChatGptRoomUrl(candidateUrl, allowedOrigin, allowedConfig?.projectUrlId);
  if (!parsed.valid) {
    return { ok: false, reason: 'INVALID_CHATGPT_ROOM_URL' };
  }
  if (isForbiddenRoomId(parsed.roomId, allowedConfig)) {
    return { ok: false, reason: 'FORBIDDEN_V3_ROOM' };
  }
  if (!allowedConfig) {
    return { ok: false, reason: 'ALLOWED_ROOM_CONFIG_UNAVAILABLE' };
  }
  if (!allowedConfig.configured) {
    return { ok: false, reason: 'ALLOWED_ROOM_NOT_CONFIGURED' };
  }
  if (parsed.projectUrlId !== allowedConfig.projectUrlId.toLowerCase()) {
    return { ok: false, reason: 'DISALLOWED_PROJECT_ID' };
  }
  if (!isProjectModeConfig(allowedConfig)) {
    if (parsed.roomId !== String(allowedConfig.allowedRoomId || '').toLowerCase()) {
      return { ok: false, reason: 'DISALLOWED_ROOM_ID' };
    }
  }
  return {
    ok: true,
    senderMeta: {
      extensionId: sender.id,
      origin: sender.origin,
      frameId: sender.frameId,
      tabId: sender.tab.id,
      tabActive: Boolean(sender.tab.active),
      url: candidateUrl,
      projectUrlId: parsed.projectUrlId,
      roomId: parsed.roomId,
    },
  };
}

export class ExtensionController {
  constructor({
    expectedExtensionId,
    allowedOrigin = ALLOWED_WEB_ORIGIN,
    callNativeHost,
    tabsApi,
    windowsApi = null,
    storageApi = null,
    reconcilePollAttempts = 12,
    reconcilePollDelayMs = 350,
    swEntryBuildId = null,
    manifestVersion = null,
  }) {
    this.expectedExtensionId = expectedExtensionId;
    this.allowedOrigin = allowedOrigin;
    this.callNativeHost = callNativeHost;
    this.tabsApi = tabsApi;
    this.windowsApi = windowsApi;
    this.storageApi = storageApi;
    this.reconcilePollAttempts = reconcilePollAttempts;
    this.reconcilePollDelayMs = reconcilePollDelayMs;

    this.swBuildId = SW_BUILD_ID;
    this.swEntryBuildId = swEntryBuildId;
    this.manifestVersion = manifestVersion;
    this.latestContentBuildId = null;
    this.latestDomBuildId = null;

    this.cachedAllowedConfig = null;
    this.cachedEligibleRooms = new Map();
    this.cachedProjectIndexUrl = null;
    this.transportTabId = null;
    this.transportTabIdByRoom = new Map();
    this.ownedDiscoveryTabIds = new Set();
    this.ownedBackgroundRoomTabIds = new Set();
    this.discoveryCancelReasonByTab = new Map();
    this.globalCancelGeneration = 0;
    this.roomCancelGeneration = new Map();
    this.activeOp = null;
    this.activeOpsByRoom = new Map();
    this.opSeq = 0;
    this._commandChain = Promise.resolve();
  }

  recordContentBuildIdentity(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.contentBuildId === 'string' && payload.contentBuildId.trim()) {
      this.latestContentBuildId = payload.contentBuildId.trim();
    }
    if (typeof payload.domBuildId === 'string' && payload.domBuildId.trim()) {
      this.latestDomBuildId = payload.domBuildId.trim();
    }
  }

  getRuntimeIdentity() {
    return {
      swBuildId: this.swBuildId,
      swEntryBuildId: this.swEntryBuildId,
      manifestVersion: this.manifestVersion,
      contentBuildId: this.latestContentBuildId,
      domBuildId: this.latestDomBuildId,
    };
  }

  async getAuthoritativeHostState() {
    const res = await this.callNativeHost('get_state', {
      runtimeIdentity: this.getRuntimeIdentity(),
    });
    if (res?.allowedConfig) {
      this.cachedAllowedConfig = res.allowedConfig;
    }
    if (Array.isArray(res?.eligibleRooms)) {
      this.cachedEligibleRooms = new Map(
        res.eligibleRooms
          .filter((r) => r && r.roomId)
          .map((r) => [String(r.roomId).toLowerCase(), r])
      );
    }
    if (typeof res?.projectIndexUrl === 'string' && res.projectIndexUrl.trim()) {
      this.cachedProjectIndexUrl = res.projectIndexUrl.trim();
    } else if (typeof res?.allowedConfig?.projectIndexUrl === 'string' && res.allowedConfig.projectIndexUrl.trim()) {
      this.cachedProjectIndexUrl = res.allowedConfig.projectIndexUrl.trim();
    }
    return res;
  }

  async collectExperimentTabDiagnostics(allowedConfig, matchingTabs, targetRoomId = null) {
    const effectiveRoomId = String(targetRoomId || allowedConfig.allowedRoomId || '').toLowerCase();
    const effectiveProjId = String(allowedConfig.projectUrlId || '').toLowerCase();
    const out = [];
    for (const t of matchingTabs) {
      const p = parseChatGptRoomUrl(t.url, this.allowedOrigin, effectiveProjId);
      if (
        !p.valid ||
        p.projectUrlId !== effectiveProjId ||
        p.roomId !== effectiveRoomId
      ) {
        continue; // strictly limited to target room tabs
      }
      let windowFocused = null;
      if (this.windowsApi && typeof this.windowsApi.get === 'function' && Number.isInteger(t.windowId)) {
        const winInfo = await this.windowsApi.get(t.windowId).catch(() => null);
        if (winInfo && typeof winInfo.focused === 'boolean') {
          windowFocused = winInfo.focused;
        }
      }
      const pageDiag = await this.tabsApi
        .sendMessage(
          t.id,
          {
            type: 'CMD_GET_TAB_DIAGNOSTICS',
            projectUrlId: effectiveProjId,
            roomId: effectiveRoomId,
          },
          { frameId: 0 }
        )
        .catch(() => null);
      if (pageDiag?.ok) {
        this.recordContentBuildIdentity(pageDiag);
      }
      out.push({
        tabId: t.id,
        windowId: t.windowId ?? null,
        active: Boolean(t.active),
        windowFocused,
        roomId: p.roomId,
        visibilityState: pageDiag?.ok ? pageDiag.visibilityState : null,
        documentHasFocus: pageDiag?.ok ? Boolean(pageDiag.documentHasFocus) : null,
        readyState: pageDiag?.ok ? pageDiag.readyState || null : null,
        domDiagnostics: pageDiag?.ok ? pageDiag.domDiagnostics || null : null,
        contentBuildId: pageDiag?.ok ? pageDiag.contentBuildId || null : null,
        domBuildId: pageDiag?.ok ? pageDiag.domBuildId || null : null,
      });
    }
    return out;
  }

  async resolveCanonicalTransportTab(allowedConfig, { mode = 'send', targetRoomId = null } = {}) {
    if (!allowedConfig?.configured) {
      throw new Error('ALLOWED_ROOM_NOT_CONFIGURED');
    }
    const effectiveProjId = String(allowedConfig.projectUrlId || '').toLowerCase();
    const effectiveRoomId = String(targetRoomId || allowedConfig.allowedRoomId || '').toLowerCase();
    if (!isValidUuid(effectiveRoomId) || isForbiddenRoomId(effectiveRoomId, allowedConfig)) {
      throw new Error('TARGET_ROOM_NOT_ALLOWED');
    }

    const tabs = await this.tabsApi.query({ url: `${this.allowedOrigin}/*` });
    let matching = tabs.filter((t) => {
      const p = parseChatGptRoomUrl(t.url, this.allowedOrigin, effectiveProjId);
      return (
        p.valid &&
        p.projectUrlId === effectiveProjId &&
        p.roomId === effectiveRoomId
      );
    });

    if (matching.length === 0 && isProjectModeConfig(allowedConfig) && typeof this.tabsApi.create === 'function') {
      const enrolled = this.cachedEligibleRooms.get(effectiveRoomId);
      if (enrolled?.roomUrl) {
        const created = await this.tabsApi.create({ url: enrolled.roomUrl, active: false }).catch(() => null);
        if (created && Number.isInteger(created.id)) {
          if (created.active === true) {
            await this.tabsApi.remove?.(created.id).catch(() => {});
            throw new Error('STOP_USER_ACTIVE_IN_TRANSPORT_ROOM_TAB');
          }
          this.ownedBackgroundRoomTabIds.add(created.id);
          // Poll briefly until content script mounts in the new background tab
          for (let i = 0; i < 12; i += 1) {
            const diag = await this.tabsApi
              .sendMessage(
                created.id,
                { type: 'CMD_GET_TAB_DIAGNOSTICS', projectUrlId: effectiveProjId, roomId: effectiveRoomId },
                { frameId: 0 }
              )
              .catch(() => null);
            if (diag?.ok && diag.readyState === 'complete') {
              this.recordContentBuildIdentity(diag);
              break;
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          const latestTab = (await this.tabsApi.get?.(created.id).catch(() => null)) || created;
          matching = [latestTab];
        }
      }
    }

    if (matching.length === 0) {
      throw new Error('TRANSPORT_TAB_NOT_FOUND_OPEN_ALLOWED_ROOM');
    }

    let tabDiagnostics = await this.collectExperimentTabDiagnostics(allowedConfig, matching, effectiveRoomId);
    let diagByTabId = new Map(tabDiagnostics.map((d) => [d.tabId, d]));
    const isReachable = (d) => Boolean(d && ['hidden', 'visible'].includes(d.visibilityState) && typeof d.documentHasFocus === 'boolean');

    let pool;
    if (mode === 'send') {
      // A selected tab in an unfocused window is eligible ONLY when visibilityState === 'hidden' && documentHasFocus === false.
      // If any matching room tab is foreground/visible/focused, SEND must defer cleanly.
      const hasIneligibleActiveTab = matching.some((t) => {
        if (!t.active) return false;
        const d = diagByTabId.get(t.id);
        return !(d && d.windowFocused === false && d.visibilityState === 'hidden' && d.documentHasFocus === false);
      });
      if (hasIneligibleActiveTab) {
        const err = new Error('STOP_USER_ACTIVE_IN_TRANSPORT_ROOM_TAB');
        err.tabDiagnostics = tabDiagnostics;
        throw err;
      }
      if (matching.some((t) => !isReachable(diagByTabId.get(t.id)))) {
        const err = new Error('DEFER_TAB_DIAGNOSTICS_UNAVAILABLE');
        err.tabDiagnostics = tabDiagnostics;
        throw err;
      }
      const bgTabs = matching.filter((t) => !t.active);
      pool = bgTabs.length > 0 ? bgTabs : matching;
    } else {
      // For READ_TRANSCRIPT, prefer a matching tab whose diagnostics are available.
      // If none are reachable, create at most one hidden recovery tab per room and reuse it across attempts.
      let reachableTabs = matching.filter((t) => isReachable(diagByTabId.get(t.id)));
      if (reachableTabs.length === 0 && isProjectModeConfig(allowedConfig) && typeof this.tabsApi.create === 'function') {
        const hasOwnedRecoveryTab = matching.some((t) => this.ownedBackgroundRoomTabIds.has(t.id));
        const recoveryUrl = this.cachedEligibleRooms.get(effectiveRoomId)?.roomUrl || matching[0]?.url || null;
        if (!hasOwnedRecoveryTab && recoveryUrl) {
          const created = await this.tabsApi.create({ url: recoveryUrl, active: false }).catch(() => null);
          if (created && Number.isInteger(created.id)) {
            if (created.active === true) {
              await this.tabsApi.remove?.(created.id).catch(() => {});
              throw new Error('STOP_USER_ACTIVE_IN_TRANSPORT_ROOM_TAB');
            }
            this.ownedBackgroundRoomTabIds.add(created.id);
            for (let i = 0; i < 12; i += 1) {
              const diag = await this.tabsApi
                .sendMessage(
                  created.id,
                  { type: 'CMD_GET_TAB_DIAGNOSTICS', projectUrlId: effectiveProjId, roomId: effectiveRoomId },
                  { frameId: 0 }
                )
                .catch(() => null);
              if (diag?.ok && diag.readyState === 'complete') {
                this.recordContentBuildIdentity(diag);
                break;
              }
              await new Promise((r) => setTimeout(r, 150));
            }
            const latestTab = (await this.tabsApi.get?.(created.id).catch(() => null)) || created;
            matching = [...matching, latestTab];
            const extraDiag = await this.collectExperimentTabDiagnostics(allowedConfig, [latestTab], effectiveRoomId);
            tabDiagnostics = [...tabDiagnostics, ...extraDiag];
            diagByTabId = new Map(tabDiagnostics.map((d) => [d.tabId, d]));
            reachableTabs = matching.filter((t) => isReachable(diagByTabId.get(t.id)));
          }
        }
      }
      const candidateTabs = reachableTabs.length > 0 ? reachableTabs : matching;
      const bgTabs = candidateTabs.filter((t) => !t.active);
      pool = bgTabs.length > 0 ? bgTabs : candidateTabs;
    }

    const preferredTabId = this.transportTabIdByRoom.get(effectiveRoomId) || (!isProjectModeConfig(allowedConfig) ? this.transportTabId : null);
    const chosen = (preferredTabId && pool.find((t) => t.id === preferredTabId)) || pool[0];
    this.transportTabIdByRoom.set(effectiveRoomId, chosen.id);
    this.transportTabId = chosen.id;
    if (this.storageApi) {
      await this.storageApi.set({ cachedTransportTabId: chosen.id }).catch(() => {});
    }
    return { tab: chosen, chosenDiag: diagByTabId.get(chosen.id) || null, tabDiagnostics };
  }

  _findRoomIdByTabId(tabId) {
    for (const [rId, tId] of this.transportTabIdByRoom.entries()) {
      if (tId === tabId) return rId;
    }
    return null;
  }

  async pauseTransportAndCancelActive(reason, senderMeta = null, detail = {}, { cancelRead = false, targetRoomId = null } = {}) {
    const projectMode = isProjectModeConfig(this.cachedAllowedConfig);
    const effectiveRoomId = String(targetRoomId || senderMeta?.roomId || '').toLowerCase() || null;

    let cancelGen;
    let op;
    if (projectMode && effectiveRoomId) {
      cancelGen = (this.roomCancelGeneration.get(effectiveRoomId) || 0) + 1;
      this.roomCancelGeneration.set(effectiveRoomId, cancelGen);
      op = this.activeOpsByRoom.get(effectiveRoomId) || (this.activeOp?.roomId === effectiveRoomId ? this.activeOp : null);
    } else {
      this.globalCancelGeneration += 1;
      cancelGen = this.globalCancelGeneration;
      op = this.activeOp;
    }

    let cancelledActiveOp = false;
    if (op && (op.mode === 'send' || cancelRead)) {
      op.cancelled = true;
      op.cancelReason = reason;
      cancelledActiveOp = true;
      await this.tabsApi
        .sendMessage(
          op.tabId,
          { type: 'CANCEL_ACTIVE_OPERATION', reason, cancelGeneration: cancelGen },
          { frameId: 0 }
        )
        .catch(() => {});
    }
    const pauseRes = await this.callNativeHost(
      'report_pause_event',
      { reason, detail: { ...detail, targetRoomId: effectiveRoomId, cancelGeneration: cancelGen, cancelledActiveOp } },
      senderMeta
    ).catch((err) => ({ ok: false, error: err.message }));
    return { cancelGeneration: cancelGen, hadActiveOp: Boolean(op), cancelledActiveOp, targetRoomId: effectiveRoomId, pauseRes };
  }

  async cancelActiveOperation(reason, senderMeta = null, detail = {}) {
    this.globalCancelGeneration += 1;
    const cancelGen = this.globalCancelGeneration;
    const opsToCancel = new Set();
    if (this.activeOp) opsToCancel.add(this.activeOp);
    for (const op of this.activeOpsByRoom.values()) opsToCancel.add(op);
    for (const op of opsToCancel) {
      op.cancelled = true;
      op.cancelReason = reason;
      await this.tabsApi
        .sendMessage(
          op.tabId,
          { type: 'CANCEL_ACTIVE_OPERATION', reason, cancelGeneration: cancelGen },
          { frameId: 0 }
        )
        .catch(() => {});
    }
    const stopRes = await this.callNativeHost(
      'report_stop_event',
      { reason, detail: { ...detail, cancelGeneration: cancelGen } },
      senderMeta
    ).catch((err) => ({ ok: false, error: err.message }));
    return { cancelGeneration: cancelGen, hadActiveOp: opsToCancel.size > 0, stopRes };
  }

  async handleContentMessage(msg, sender) {
    if (!sender || sender.id !== this.expectedExtensionId || sender.frameId !== 0 || sender.origin !== this.allowedOrigin) {
      return { ok: false, reason: 'INVALID_SENDER_OR_FRAME_OR_ORIGIN' };
    }
    if (!this.cachedAllowedConfig) {
      await this.getAuthoritativeHostState().catch(() => null);
    }
    const check = validateContentSender(sender, this.expectedExtensionId, this.cachedAllowedConfig, this.allowedOrigin);
    if (!check.ok) {
      return { ok: false, reason: check.reason };
    }
    if (msg?.type === 'CONTENT_READY') {
      this.transportTabIdByRoom.set(check.senderMeta.roomId, check.senderMeta.tabId);
      this.transportTabId = check.senderMeta.tabId;
      this.recordContentBuildIdentity(msg);
      const runtimeIdentity = this.getRuntimeIdentity();
      const hostRes = await this.callNativeHost(
        'report_content_ready',
        {
          url: String(msg.url || check.senderMeta.url || ''),
          tsIso: msg.tsIso || null,
          runtimeIdentity,
        },
        check.senderMeta
      ).catch((err) => ({ ok: false, error: err.message }));
      return {
        ok: Boolean(hostRes?.ok),
        tabId: check.senderMeta.tabId,
        runtimeIdentity,
        state: hostRes?.state || null,
      };
    }
    if (msg?.type === 'USER_STOP_SIGNAL') {
      this.transportTabIdByRoom.set(check.senderMeta.roomId, check.senderMeta.tabId);
      this.transportTabId = check.senderMeta.tabId;
      this.recordContentBuildIdentity(msg);
      const reason = String(msg.reason || 'USER_ACTIVITY_SIGNAL');
      const extraDetail = { url: msg.url, eventType: msg.eventType || null, tsIso: msg.tsIso || null };
      if (msg.disposition === 'hard_stop' || isEmergencyHardStopReason(reason)) {
        const cancelInfo = await this.cancelActiveOperation(reason, check.senderMeta, extraDetail);
        return { ok: true, hostAck: Boolean(cancelInfo.stopRes?.ok), cancelInfo };
      }
      const pauseInfo = await this.pauseTransportAndCancelActive(reason, check.senderMeta, extraDetail, {
        cancelRead: reason === 'USER_CHANGED_NAVIGATION',
        targetRoomId: check.senderMeta.roomId,
      });
      return { ok: true, hostAck: Boolean(pauseInfo.pauseRes?.ok), pauseInfo };
    }
    return { ok: false, reason: 'UNKNOWN_SW_MSG' };
  }

  async handleTabActivated(activeInfo) {
    if (this.ownedDiscoveryTabIds.has(activeInfo.tabId)) {
      this.discoveryCancelReasonByTab.set(activeInfo.tabId, 'USER_ACTIVATED_DISCOVERY_TAB');
      await this.tabsApi
        .sendMessage(
          activeInfo.tabId,
          { type: 'CANCEL_ACTIVE_OPERATION', reason: 'USER_ACTIVATED_DISCOVERY_TAB' },
          { frameId: 0 }
        )
        .catch(() => {});
      return { cancelledDiscoveryTabId: activeInfo.tabId };
    }

    if (!this.cachedAllowedConfig) {
      await this.getAuthoritativeHostState().catch(() => null);
    }
    const tab = await this.tabsApi.get(activeInfo.tabId).catch(() => null);
    if (!tab) return null;
    const parsed = parseChatGptRoomUrl(tab.url, this.allowedOrigin, this.cachedAllowedConfig?.projectUrlId);
    const projectMode = isProjectModeConfig(this.cachedAllowedConfig);
    const expectedProj = String(this.cachedAllowedConfig?.projectUrlId || '').toLowerCase();

    let matchedRoomId = null;
    if (projectMode) {
      if (
        Boolean(this.cachedAllowedConfig?.configured) &&
        parsed.valid &&
        parsed.projectUrlId === expectedProj &&
        !isForbiddenRoomId(parsed.roomId, this.cachedAllowedConfig)
      ) {
        matchedRoomId = parsed.roomId;
      } else {
        matchedRoomId = this._findRoomIdByTabId(activeInfo.tabId);
      }
      if (!matchedRoomId) return null;
      this.transportTabIdByRoom.set(matchedRoomId, activeInfo.tabId);
      return this.pauseTransportAndCancelActive(
        'USER_ACTIVATED_TRANSPORT_TAB',
        {
          extensionId: this.expectedExtensionId,
          origin: this.allowedOrigin,
          frameId: 0,
          tabId: activeInfo.tabId,
          tabActive: true,
          url: tab.url || '',
          projectUrlId: expectedProj,
          roomId: matchedRoomId,
        },
        { tabId: activeInfo.tabId, windowId: activeInfo.windowId, roomId: matchedRoomId },
        { cancelRead: false, targetRoomId: matchedRoomId }
      );
    }

    const matchesTarget =
      Boolean(this.cachedAllowedConfig?.configured) &&
      parsed.valid &&
      parsed.projectUrlId === expectedProj &&
      parsed.roomId === String(this.cachedAllowedConfig.allowedRoomId || '').toLowerCase();

    if (activeInfo.tabId === this.transportTabId || matchesTarget) {
      this.transportTabId = activeInfo.tabId;
      // Recoverable status pause only: cancels active SEND (never active READ) and does not latch global hard stop
      return this.pauseTransportAndCancelActive(
        'USER_ACTIVATED_TRANSPORT_TAB',
        {
          extensionId: this.expectedExtensionId,
          origin: this.allowedOrigin,
          frameId: 0,
          tabId: activeInfo.tabId,
          tabActive: true,
          url: tab.url || '',
        },
        { tabId: activeInfo.tabId, windowId: activeInfo.windowId },
        { cancelRead: false }
      );
    }
    return null;
  }

  async handleTabUpdated(tabId, changeInfo, tab) {
    if (this.ownedDiscoveryTabIds.has(tabId)) {
      if (changeInfo?.url) {
        const pIdx = parseChatGptProjectUrl(changeInfo.url, this.allowedOrigin);
        const expectedProj = String(this.cachedAllowedConfig?.projectUrlId || '').toLowerCase();
        if (!pIdx.valid || pIdx.projectUrlId !== expectedProj) {
          this.discoveryCancelReasonByTab.set(tabId, 'DISCOVERY_TAB_NAVIGATION_CHANGED');
        }
      }
      return null;
    }

    const projectMode = isProjectModeConfig(this.cachedAllowedConfig);
    const trackedRoomId = projectMode ? this._findRoomIdByTabId(tabId) : (tabId === this.transportTabId ? String(this.cachedAllowedConfig?.allowedRoomId || '').toLowerCase() : null);
    if (!trackedRoomId || !changeInfo?.url) return null;

    const parsed = parseChatGptRoomUrl(changeInfo.url, this.allowedOrigin, this.cachedAllowedConfig?.projectUrlId);
    const stillAllowed =
      Boolean(this.cachedAllowedConfig?.configured) &&
      parsed.valid &&
      parsed.projectUrlId === String(this.cachedAllowedConfig.projectUrlId || '').toLowerCase() &&
      parsed.roomId === trackedRoomId;
    if (!stillAllowed) {
      return this.pauseTransportAndCancelActive(
        'USER_CHANGED_NAVIGATION',
        {
          extensionId: this.expectedExtensionId,
          origin: this.allowedOrigin,
          frameId: 0,
          tabId,
          tabActive: Boolean(tab?.active),
          url: changeInfo.url,
          projectUrlId: String(this.cachedAllowedConfig?.projectUrlId || '').toLowerCase(),
          roomId: trackedRoomId,
        },
        { tabId, newUrl: changeInfo.url, roomId: trackedRoomId },
        { cancelRead: true, targetRoomId: trackedRoomId }
      );
    }
    return null;
  }

  async handleTabRemoved(tabId) {
    if (this.ownedDiscoveryTabIds.has(tabId)) {
      this.discoveryCancelReasonByTab.set(tabId, 'DISCOVERY_TAB_CLOSED');
      this.ownedDiscoveryTabIds.delete(tabId);
      return null;
    }
    this.ownedBackgroundRoomTabIds.delete(tabId);

    const projectMode = isProjectModeConfig(this.cachedAllowedConfig);
    if (projectMode) {
      const trackedRoomId = this._findRoomIdByTabId(tabId);
      if (!trackedRoomId) return null;
      this.transportTabIdByRoom.delete(trackedRoomId);
      if (this.transportTabId === tabId) this.transportTabId = null;
      return this.pauseTransportAndCancelActive(
        'TRANSPORT_TAB_CLOSED',
        {
          extensionId: this.expectedExtensionId,
          origin: this.allowedOrigin,
          frameId: 0,
          tabId,
          tabActive: false,
          url: '',
          projectUrlId: String(this.cachedAllowedConfig?.projectUrlId || '').toLowerCase(),
          roomId: trackedRoomId,
        },
        { tabId, roomId: trackedRoomId },
        { cancelRead: true, targetRoomId: trackedRoomId }
      );
    }

    if (tabId !== this.transportTabId) return null;
    this.transportTabId = null;
    return this.pauseTransportAndCancelActive(
      'TRANSPORT_TAB_CLOSED',
      {
        extensionId: this.expectedExtensionId,
        origin: this.allowedOrigin,
        frameId: 0,
        tabId,
        tabActive: false,
        url: '',
      },
      { tabId },
      { cancelRead: true }
    );
  }

  async readAccountIndex(url,userId){
    const previous=this.accountIndexReadPending || Promise.resolve();
    const next=previous.catch(()=>null).then(()=>this._readAccountIndex(url,userId));
    this.accountIndexReadPending=next;
    return next;
  }

  async _readAccountIndex(url,userId){
 // Reuse matching tabs without navigation, focus changes, or ownership.
 const candidates=await this.tabsApi.query({url:this.allowedOrigin+'/*'});
 const normalize=value=>{try{const u=new URL(value);return u.origin+u.pathname.replace(/\/$/,'');}catch{return '';}}
 const existing=candidates.filter(t=>Number.isInteger(t.id)&&normalize(t.url)===normalize(url));
 if(existing.length){
   for(const tab of existing){
     const scan=await this.tabsApi.sendMessage(tab.id,{type:'CMD_SCAN_ACCOUNT_ROOMS',userId},{frameId:0}).catch(()=>null);
     if(scan?.ok){this.recordContentBuildIdentity(scan);return scan;}
   }
   return null; // A loading tab must not cause a duplicate.
 }
 const tab=await this.tabsApi.create({url,active:false});
 if(!Number.isInteger(tab?.id)||tab.active)return null;
 this.ownedDiscoveryTabIds.add(tab.id);
 try {
   for(let attempt=0;attempt<12;attempt++){
     if(this.discoveryCancelReasonByTab.has(tab.id))return null;
     const current=await this.tabsApi.get(tab.id).catch(()=>null);
     if(!current||current.active)return null;
     if(current.status==='complete'){
       const scan=await this.tabsApi.sendMessage(tab.id,{type:'CMD_SCAN_ACCOUNT_ROOMS',userId},{frameId:0}).catch(()=>null);
       if(scan?.ok && (scan.discoveredRooms.length || scan.projectIndexes?.length)){this.recordContentBuildIdentity(scan);return scan;}
     }
     await new Promise(resolve=>setTimeout(resolve,250));
   }
   return null;
 } finally {
   const current=await this.tabsApi.get(tab.id).catch(()=>null);
   const cancelled=this.discoveryCancelReasonByTab.has(tab.id);
   this.ownedDiscoveryTabIds.delete(tab.id);
   this.discoveryCancelReasonByTab.delete(tab.id);
   if(current && !current.active && !cancelled)await this.tabsApi.remove(tab.id).catch(()=>{});
 }
}

  async scanAccount(msg,state){
 const config=state.allowedConfig;
 const userId=String(config.userId||'').trim();
 const scope='account:'+userId.toLowerCase();
 if(!userId || config.projectUrlId!==scope || msg.targetProjectUrlId!==scope)throw Error('ACCOUNT_SCOPE_MISMATCH');
 const tabs=await this.tabsApi.query({url:this.allowedOrigin+'/*'});
 const indexes=new Set();
 let scans=0;
 const rooms=[];
 for(const tab of tabs){
   if(!Number.isInteger(tab.id))continue;
   const scan=await this.tabsApi.sendMessage(tab.id,{type:'CMD_SCAN_ACCOUNT_ROOMS',userId},{frameId:0}).catch(()=>null);
   if(!scan?.ok)continue;
   this.recordContentBuildIdentity(scan);
   scans++;
   rooms.push(...scan.discoveredRooms);
   for(const href of scan.projectIndexes||[]) if(parseChatGptProjectUrl(href,this.allowedOrigin).valid) indexes.add(href);
 }
 const runtimeIdentity=this.getRuntimeIdentity();
 const common={cmdId:msg.cmdId,action:msg.action,mode:'discover',runtimeIdentity};
 if(this.tabsApi.create && this.tabsApi.get){
   const home=scans===0?await this.readAccountIndex(this.allowedOrigin+'/',userId):null;
   if(home){
     scans++; rooms.push(...home.discoveredRooms);
     for(const href of home.projectIndexes||[]) if(parseChatGptProjectUrl(href,this.allowedOrigin).valid) indexes.add(href);
   }
   for(const href of indexes){
     const scan=await this.readAccountIndex(href,userId);
     if(scan){scans++; rooms.push(...scan.discoveredRooms);}
   }
 }
 const report=scans?await this.callNativeHost('report_discovery_result',{cmdId:msg.cmdId,runId:msg.runId,projectUrlId:scope,anchorSource:'account_dom_anchor',completeness:'partial',paginationEndProven:false,discoveredRooms:rooms,runtimeIdentity},null):null;
 const result={...common,ok:!!report?.ok,discoveredCount:new Set(rooms.map(r=>r.roomId)).size,completeness:'partial',error:report?.error||(!scans?'NO_ACCOUNT_INDEX_AVAILABLE':undefined)};
 await this.callNativeHost('record_cmd_result',{...common,ok:result.ok,result},null);
 return result;
}

  async _handleDiscoveryCommand(msg, state) {
    if (state.allowedConfig?.bridgeMode === 'account_rooms') return this.scanAccount(msg,state);
    const { cmdId, action, runId } = msg;
    const mode = 'discover';
    const expectedProjId = String(state.allowedConfig?.projectUrlId || '').toLowerCase();
    const requestedProjId = String(msg.targetProjectUrlId || expectedProjId).toLowerCase();
    if (!isValidProjectUrlId(expectedProjId) || requestedProjId !== expectedProjId) {
      throw new Error(`DISALLOWED_DISCOVERY_PROJECT_ID: ${requestedProjId}`);
    }

    const tabs = await this.tabsApi.query({ url: `${this.allowedOrigin}/*` });
    const mergedRooms = new Map();
    const indexAnchors = [];
    const seenIndexUrls = new Set();
    let passiveSenderMeta = null;
    const passiveProjectDiagnostics = [];

    const addRooms = (rooms = []) => {
      for (const r of rooms) {
        if (!r || !r.roomId) continue;
        const cleanId = String(r.roomId).toLowerCase();
        const prev = mergedRooms.get(cleanId);
        if (!prev || (!prev.title && r.title) || (prev.source === 'sidebar_anchor' && r.source === 'project_dom_anchor' && r.title)) {
          mergedRooms.set(cleanId, {
            roomId: cleanId,
            roomUrl: r.roomUrl,
            title: String(r.title || '').replace(/\s+/g, ' ').trim(),
            source: r.source || 'dom',
          });
        }
      }
    };

    const addIndexAnchors = (anchors = []) => {
      for (const a of anchors) {
        if (!a || !a.url) continue;
        const p = parseChatGptProjectUrl(a.url, this.allowedOrigin);
        if (!p.valid || p.projectUrlId !== expectedProjId) continue;
        const k = p.url.toLowerCase();
        if (!seenIndexUrls.has(k)) {
          seenIndexUrls.add(k);
          indexAnchors.push({ url: p.url, text: a.text || '', source: a.source || 'dom_anchor' });
        }
      }
    };

    // Step 1: Passive scan of existing open ChatGPT tabs (NEVER clicks/scrolls/focuses user tabs)
    for (const t of tabs) {
      if (!t || !Number.isInteger(t.id)) continue;
      const scanRes = await this.tabsApi
        .sendMessage(
          t.id,
          { type: 'CMD_SCAN_PROJECT_ANCHORS', projectUrlId: expectedProjId },
          { frameId: 0 }
        )
        .catch(() => null);
      if (scanRes?.ok) {
        this.recordContentBuildIdentity(scanRes);
        if (scanRes.projectListDiagnostics) passiveProjectDiagnostics.push({tabId: t.id, url: scanRes.currentUrl, structure: scanRes.projectListDiagnostics});
        addIndexAnchors(scanRes.projectIndexAnchors);
        addRooms(scanRes.discoveredRooms);
        if (!passiveSenderMeta) {
          passiveSenderMeta = {
            extensionId: this.expectedExtensionId,
            origin: this.allowedOrigin,
            frameId: 0,
            tabId: t.id,
            tabActive: Boolean(t.active),
            url: t.url || '',
            projectUrlId: expectedProjId,
          };
        }
      }
    }

    // Step 2: Derive matching project anchor from existing page DOM OR explicitly configured index URL; NEVER invent URL!
    let projectIndexUrl = indexAnchors[0]?.url || null;
    let anchorSource = projectIndexUrl ? 'existing_tab_dom' : null;
    if (!projectIndexUrl) {
      const cfgIdx = state.projectIndexUrl || state.allowedConfig?.projectIndexUrl || this.cachedProjectIndexUrl || null;
      if (cfgIdx) {
        const parsedCfg = parseChatGptProjectUrl(cfgIdx, this.allowedOrigin);
        if (parsedCfg.valid && parsedCfg.projectUrlId === expectedProjId) {
          projectIndexUrl = parsedCfg.url;
          anchorSource = 'configured_index_url';
        }
      }
    }

    if (!projectIndexUrl) {
      const runtimeIdentity = this.getRuntimeIdentity();
      const partialRes = await this.callNativeHost(
        'report_discovery_result',
        {
          cmdId: cmdId || null,
          runId: runId || null,
          projectUrlId: expectedProjId,
          projectIndexUrl: null,
          anchorSource: 'missing_anchor',
          completeness: 'partial',
          paginationEndProven: false,
          incompleteReasons: ['PROJECT_INDEX_LINK_REQUIRED'],
          discoveredRooms: Array.from(mergedRooms.values()),
          runtimeIdentity,
        },
        passiveSenderMeta
      ).catch((e) => ({ ok: false, error: e.message }));

      const failResult = {
        ok: false,
        error: 'PROJECT_INDEX_LINK_REQUIRED',
        cmdId,
        action,
        mode,
        completeness: 'partial',
        paginationEndProven: false,
        incompleteReasons: ['PROJECT_INDEX_LINK_REQUIRED'],
        passiveRoomsCount: mergedRooms.size,
        hostReport: partialRes,
        runtimeIdentity,
      };
      await this.callNativeHost(
        'record_cmd_result',
        { cmdId, action, mode, ok: false, runtimeIdentity, result: failResult },
        passiveSenderMeta
      ).catch(() => {});
      return failResult;
    }

    // Step 3: Safe load-more/scroll ONLY inside extension-owned hidden background tab (active: false)
    if (typeof this.tabsApi.create !== 'function') {
      throw new Error('DISCOVERY_TABS_CREATE_UNAVAILABLE');
    }

    let discTab = null;
    let discRes = null;
    let discSenderMeta = passiveSenderMeta;
    try {
      discTab = await this.tabsApi.create({ url: projectIndexUrl, active: false });
      if (!discTab || !Number.isInteger(discTab.id)) {
        throw new Error('DISCOVERY_TAB_CREATE_FAILED');
      }
      if (discTab.active === true) {
        throw new Error('STOP_DISCOVERY_TAB_ACTIVE_ON_CREATE');
      }
      this.ownedDiscoveryTabIds.add(discTab.id);
      this.discoveryCancelReasonByTab.delete(discTab.id);

      let tabReady = false;
      for (let i = 0; i < 16; i += 1) {
        if (this.discoveryCancelReasonByTab.has(discTab.id)) {
          throw new Error(this.discoveryCancelReasonByTab.get(discTab.id));
        }
        const probe = await this.tabsApi
          .sendMessage(
            discTab.id,
            { type: 'CMD_SCAN_PROJECT_ANCHORS', projectUrlId: expectedProjId },
            { frameId: 0 }
          )
          .catch(() => null);
        if (probe?.ok) {
          this.recordContentBuildIdentity(probe);
          addRooms(probe.discoveredRooms);
          if (probe.readyState === 'complete' && !probe.loadingIndicators?.isLoading) {
            tabReady = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 150));
      }

      if (this.discoveryCancelReasonByTab.has(discTab.id)) {
        throw new Error(this.discoveryCancelReasonByTab.get(discTab.id));
      }

      const currentDiscTab = (await this.tabsApi.get?.(discTab.id).catch(() => null)) || discTab;
      if (currentDiscTab.active === true) {
        throw new Error('USER_ACTIVATED_DISCOVERY_TAB');
      }
      discSenderMeta = {
        extensionId: this.expectedExtensionId,
        origin: this.allowedOrigin,
        frameId: 0,
        tabId: discTab.id,
        tabActive: Boolean(currentDiscTab.active),
        url: currentDiscTab.url || projectIndexUrl,
        projectUrlId: expectedProjId,
      };

      discRes = await this.tabsApi.sendMessage(
        discTab.id,
        {
          type: 'CMD_DISCOVER_PROJECT_LIST',
          projectUrlId: expectedProjId,
          extensionOwnedDiscoveryTab: true,
          maxSteps: msg.maxSteps ?? 10,
          stepWaitMs: msg.stepWaitMs ?? 150,
        },
        { frameId: 0 }
      );
      if (discRes) {
        this.recordContentBuildIdentity(discRes);
        addRooms(discRes.discoveredRooms);
      }

      const completeness = discRes?.completeness === 'complete' && discRes?.paginationEndProven === true ? 'complete' : 'partial';
      const paginationEndProven = Boolean(discRes?.paginationEndProven === true && completeness === 'complete');
      const incompleteReasons = Array.isArray(discRes?.incompleteReasons) ? [...discRes.incompleteReasons] : [];
      if (!tabReady && !paginationEndProven && !incompleteReasons.includes('discovery_tab_not_ready_complete')) {
        incompleteReasons.push('discovery_tab_not_ready_complete');
      }
      if (!discRes?.ok && discRes?.reason && !incompleteReasons.includes(discRes.reason)) {
        incompleteReasons.push(discRes.reason);
      }

      const runtimeIdentity = this.getRuntimeIdentity();
      const hostRes = await this.callNativeHost(
        'report_discovery_result',
        {
          cmdId: cmdId || null,
          runId: runId || null,
          projectUrlId: expectedProjId,
          projectIndexUrl,
          anchorSource,
          completeness,
          paginationEndProven,
          incompleteReasons,
          discoveredRooms: Array.from(mergedRooms.values()),
          rawEvidence: {
            passiveProjectDiagnostics,
            stepsExecuted: discRes?.stepsExecuted ?? 0,
            projectDomDiagnostics: discRes?.projectDomDiagnostics || null,
            currentUrl: discRes?.currentUrl || projectIndexUrl,
            documentTitle: discRes?.documentTitle || null,
            tabReady,
          },
          runtimeIdentity,
        },
        discSenderMeta
      );

      const finalResult = {
        ok: Boolean(hostRes?.ok && discRes?.ok !== false),
        cmdId,
        action,
        mode,
        projectUrlId: expectedProjId,
        projectIndexUrl,
        anchorSource,
        completeness,
        paginationEndProven,
        incompleteReasons,
        discoveredCount: mergedRooms.size,
        registrySummary: hostRes?.registrySummary || null,
        runtimeIdentity,
      };
      await this.callNativeHost(
        'record_cmd_result',
        { cmdId, action, mode, ok: finalResult.ok, runtimeIdentity, result: finalResult },
        discSenderMeta
      ).catch(() => {});
      return finalResult;
    } finally {
      if (discTab && Number.isInteger(discTab.id)) {
        this.ownedDiscoveryTabIds.delete(discTab.id);
        this.discoveryCancelReasonByTab.delete(discTab.id);
        await this.tabsApi.remove?.(discTab.id).catch(() => {});
      }
    }
  }

  handleHostCommand(msg) {
    const run = () => this._executeHostCommand(msg);
    const next = this._commandChain.then(run, run);
    this._commandChain = next.catch(() => {});
    return next;
  }

  async _executeHostCommand(msg) {
    const {
      cmdId,
      action,
      mode: hostProvidedMode,
      runId,
      kind,
      turnSeq,
      payloadText,
      marker,
      idempotencyTag,
      allowDomFocusFallback,
      targetProjectUrlId: msgTargetProj,
      targetRoomId: msgTargetRoom,
    } = msg;
    let mode = null;
    let tab = null;
    let tabDiagnostics = [];
    let armToken = null;
    let senderMeta = null;
    let targetRoomId = null;
    let targetProjectUrlId = null;
    const opGen = ++this.globalCancelGeneration;
    let roomOpGen = null;
    this.opSeq += 1;

    const assertOpActive = () => {
      const currentOp = targetRoomId ? this.activeOpsByRoom.get(targetRoomId) || this.activeOp : this.activeOp;
      const roomGenOk =
        !targetRoomId ||
        roomOpGen === null ||
        (this.roomCancelGeneration.get(targetRoomId) || 0) === roomOpGen;
      if (
        !currentOp ||
        currentOp.generation !== opGen ||
        currentOp.cancelled ||
        this.globalCancelGeneration !== opGen ||
        !roomGenOk
      ) {
        throw new Error(`OPERATION_CANCELLED: ${currentOp?.cancelReason || 'CANCELLED_OR_SUPERSEDED'}`);
      }
    };

    try {
      mode = resolveActionMode(action, hostProvidedMode ?? null);
      const state = await this.getAuthoritativeHostState();
      if (!state?.ok) throw new Error(state?.error || 'HOST_STATE_FAILED');
      if (state.state?.stopped) {
        throw new Error(`TRANSPORT_STOPPED_IN_SQLITE: ${state.state.stop_reason}`);
      }

      if (action === 'DISCOVER_PROJECT_ROOMS') {
        return await this._handleDiscoveryCommand(msg, state);
      }

      const projectMode = isProjectModeConfig(state.allowedConfig);
      targetProjectUrlId = String(state.allowedConfig?.projectUrlId || '').toLowerCase();
      if (msgTargetProj && String(msgTargetProj).toLowerCase() !== targetProjectUrlId) {
        throw new Error(`TARGET_PROJECT_MISMATCH: expected=${targetProjectUrlId} got=${msgTargetProj}`);
      }

      if (projectMode) {
        if (!msgTargetRoom || !isValidUuid(msgTargetRoom)) {
          throw new Error('TARGET_ROOM_ID_REQUIRED_UUID');
        }
        targetRoomId = String(msgTargetRoom).toLowerCase();
        if (isForbiddenRoomId(targetRoomId, state.allowedConfig)) {
          throw new Error(`FORBIDDEN_V3_ROOM: ${targetRoomId}`);
        }
        const regRoom = this.cachedEligibleRooms.get(targetRoomId);
        if (!regRoom || !regRoom.eligible) {
          throw new Error(`TARGET_ROOM_NOT_ELIGIBLE: ${targetRoomId}`);
        }
      } else {
        const legacyAllowedId = String(state.allowedConfig?.allowedRoomId || '').toLowerCase();
        if (msgTargetRoom && String(msgTargetRoom).toLowerCase() !== legacyAllowedId) {
          throw new Error(`ROOM_TARGET_MISMATCH: expected=${legacyAllowedId} got=${msgTargetRoom}`);
        }
        targetRoomId = legacyAllowedId;
      }

      roomOpGen = (this.roomCancelGeneration.get(targetRoomId) || 0) + 1;
      this.roomCancelGeneration.set(targetRoomId, roomOpGen);

      const resolved = await this.resolveCanonicalTransportTab(state.allowedConfig, { mode, targetRoomId });
      tab = resolved.tab;
      const chosenDiag = resolved.chosenDiag;
      tabDiagnostics = resolved.tabDiagnostics;
      armToken = `arm_${opGen}_${this.opSeq}_${Date.now()}`;
      const opObj = {
        cmdId,
        action,
        mode,
        projectUrlId: targetProjectUrlId,
        roomId: targetRoomId,
        tabId: tab.id,
        generation: opGen,
        roomGeneration: roomOpGen,
        armToken,
        idempotencyKey: null,
        clickDispatched: false,
        cancelled: false,
        cancelReason: null,
      };
      this.activeOp = opObj;
      this.activeOpsByRoom.set(targetRoomId, opObj);

      senderMeta = {
        extensionId: this.expectedExtensionId,
        origin: this.allowedOrigin,
        frameId: 0,
        tabId: tab.id,
        tabActive: Boolean(tab.active),
        ...(chosenDiag
          ? {
              windowFocused: chosenDiag.windowFocused ?? null,
              visibilityState: chosenDiag.visibilityState ?? null,
              documentHasFocus: chosenDiag.documentHasFocus ?? null,
            }
          : {}),
        url: tab.url,
        projectUrlId: targetProjectUrlId,
        roomId: targetRoomId,
      };

      await this.callNativeHost('report_tab_diagnostics', {
        cmdId: cmdId || null,
        runId: runId || null,
        action,
        mode,
        tabs: tabDiagnostics,
        runtimeIdentity: this.getRuntimeIdentity(),
      }, senderMeta).catch(() => {});

      // Step 1: Explicit ARM_TRANSPORT_ROOM confirmation before any operation
      const armRes = await this.tabsApi.sendMessage(
        tab.id,
        {
          type: 'ARM_TRANSPORT_ROOM',
          projectUrlId: targetProjectUrlId,
          roomId: targetRoomId,
          requireRoomTitleProof: projectMode && mode === 'send',
          expectedRoomTitle: projectMode ? this.cachedEligibleRooms.get(targetRoomId)?.title : null,
          roomTitlePrefix: state.allowedConfig?.roomTitlePrefix ?? null,
          excludeTitleSuffix: state.allowedConfig?.excludeTitleSuffix ?? null,
          armToken,
          mode,
        },
        { frameId: 0 }
      );
      this.recordContentBuildIdentity(armRes);
      if (!armRes?.ok || !armRes?.armed || armRes?.armToken !== armToken) {
        throw new Error(`ARM_UNCONFIRMED: ${armRes?.reason || 'NO_ARM_CONFIRMATION'}`);
      }
      assertOpActive();

      if (action === 'READ_TRANSCRIPT') {
        const readRes = await this.tabsApi.sendMessage(
          tab.id,
          {
            type: 'CMD_READ_TRANSCRIPT',
            projectUrlId: targetProjectUrlId,
            roomId: targetRoomId,
            armToken,
            requireArm: true,
            passiveChangeCheckMs: msg.passiveChangeCheckMs ?? 120,
          },
          { frameId: 0 }
        );
        this.recordContentBuildIdentity(readRes);
        assertOpActive();
        if (!readRes?.ok) {
          throw new Error(readRes?.reason || readRes?.snapshot?.error || 'CONTENT_READ_FAILED');
        }
        const mergedDiag = tabDiagnostics.map((d) =>
          d.tabId === tab.id && readRes.diagnostics
            ? {
                ...d,
                visibilityState: readRes.diagnostics.visibilityState,
                documentHasFocus: readRes.diagnostics.documentHasFocus,
                readyState:
                  readRes.diagnostics.readyState ||
                  readRes.snapshot?.domDiagnostics?.readyState ||
                  d.readyState ||
                  null,
                domDiagnostics:
                  readRes.snapshot?.domDiagnostics ||
                  readRes.diagnostics.domDiagnostics ||
                  d.domDiagnostics ||
                  null,
                contentBuildId: readRes.contentBuildId || d.contentBuildId || null,
                domBuildId: readRes.domBuildId || d.domBuildId || null,
              }
            : d
        );
        const runtimeIdentity = this.getRuntimeIdentity();
        const synced = await this.callNativeHost(
          'sync_transcript',
          {
            cmdId,
            action,
            mode,
            runId,
            snapshot: readRes.snapshot,
            tabDiagnostics: mergedDiag,
            runtimeIdentity,
          },
          senderMeta
        );
        const fullResult = {
          ...synced,
          cmdId,
          action,
          mode,
          targetRoomId,
          runtimeIdentity,
          tabDiagnostics: mergedDiag,
        };
        await this.callNativeHost(
          'record_cmd_result',
          { cmdId, action, mode, ok: Boolean(synced?.ok), runtimeIdentity, result: fullResult },
          senderMeta
        ).catch(() => {});
        return fullResult;
      }

      if (action === 'SEND_ONCE_WITH_RECONCILE') {
        const preRead = await this.tabsApi.sendMessage(
          tab.id,
          {
            type: 'CMD_READ_TRANSCRIPT',
            projectUrlId: targetProjectUrlId,
            roomId: targetRoomId,
            armToken,
            requireArm: true,
            passiveChangeCheckMs: 0,
          },
          { frameId: 0 }
        );
        this.recordContentBuildIdentity(preRead);
        assertOpActive();
        if (!preRead?.ok) {
          throw new Error(preRead?.reason || preRead?.snapshot?.error || 'PRE_SEND_READ_FAILED');
        }

        const auth = await this.callNativeHost(
          'record_pre_send',
          {
            runId,
            kind,
            turnSeq,
            payloadText,
            marker,
            idempotencyTag,
            preSnapshot: preRead.snapshot,
          },
          senderMeta
        );
        if (!auth?.ok || !auth?.approved) {
          throw new Error(auth?.error || auth?.reason || 'SQLITE_DENIED_SEND');
        }
        opObj.idempotencyKey = auth.idempotencyKey;

        // If stop arrived right after record_pre_send, click hasn't fired -> roll back cleanly as not_sent
        try {
          assertOpActive();
        } catch (cancelErr) {
          await this.callNativeHost(
            'record_click_outcome',
            { idempotencyKey: auth.idempotencyKey, certainty: 'not_sent', error: cancelErr.message },
            senderMeta
          ).catch(() => {});
          throw cancelErr;
        }

        opObj.clickDispatched = true;
        let clickRes;
        try {
          clickRes = await this.tabsApi.sendMessage(
            tab.id,
            {
              type: 'CMD_EXECUTE_SEND_STEP',
              projectUrlId: targetProjectUrlId,
              roomId: targetRoomId,
              armToken,
              payloadText,
              allowDomFocusFallback: Boolean(allowDomFocusFallback),
            },
            { frameId: 0 }
          );
        } catch (rpcErr) {
          // Click RPC state is ambiguous -> preserve sending_ambiguous in SQLite, NEVER auto-retry
          await this.callNativeHost(
            'record_click_outcome',
            {
              idempotencyKey: auth.idempotencyKey,
              certainty: 'ambiguous',
              error: String(rpcErr?.message || rpcErr),
            },
            senderMeta
          ).catch(() => {});
          throw rpcErr;
        }

        const reportedCertainty = clickRes?.certainty || (clickRes?.ok ? 'sent' : 'ambiguous');
        this.recordContentBuildIdentity(clickRes);
        await this.callNativeHost(
          'record_click_outcome',
          {
            idempotencyKey: auth.idempotencyKey,
            certainty: reportedCertainty,
            populateMethod: clickRes?.populateMethod || null,
            error: clickRes?.ok ? null : (clickRes?.reason || clickRes?.error || 'CLICK_FAILED'),
          },
          senderMeta
        );

        if (!clickRes?.ok) {
          const err = new Error(clickRes?.reason || clickRes?.error || 'DOM_SEND_ABORTED');
          err.sendFailureDetail = {
            stage: clickRes?.stage || null,
            certainty: clickRes?.certainty || null,
            methodAttempted: clickRes?.methodAttempted || null,
            reason: clickRes?.reason || clickRes?.error || null,
          };
          throw err;
        }

        // Click already happened -> even if stop arrived right after click, perform read-only transcript reconciliation!
        let postRead = null;
        for (let attempt = 0; attempt < this.reconcilePollAttempts; attempt += 1) {
          if (this.reconcilePollDelayMs > 0) {
            await new Promise((r) => setTimeout(r, this.reconcilePollDelayMs));
          }
          postRead = await this.tabsApi
            .sendMessage(
              tab.id,
              {
                type: 'CMD_READ_TRANSCRIPT',
                projectUrlId: targetProjectUrlId,
                roomId: targetRoomId,
                requireArm: false,
              },
              { frameId: 0 }
            )
            .catch(() => null);
          if (postRead?.ok) {
            this.recordContentBuildIdentity(postRead);
          }
          const found = (postRead?.snapshot?.turns || []).some(
            (t) => t.role === 'user' && String(t.text || '').includes(idempotencyTag)
          );
          if (found) break;
        }

        const runtimeIdentity = this.getRuntimeIdentity();
        const rec = await this.callNativeHost(
          'reconcile_transcript',
          {
            runId,
            idempotencyKey: auth.idempotencyKey,
            postSnapshot: postRead?.snapshot || null,
          },
          senderMeta
        );

        const cancelledAfterClick = opObj?.cancelled ? opObj.cancelReason : null;
        const finalResult = {
          ...rec,
          cmdId,
          action,
          mode,
          targetRoomId,
          runtimeIdentity,
          cancelledAfterClick,
        };
        await this.callNativeHost(
          'record_cmd_result',
          { cmdId, action, mode, ok: Boolean(rec?.ok), runtimeIdentity, result: finalResult },
          senderMeta
        ).catch(() => {});
        return finalResult;
      }

      throw new Error(`UNKNOWN_HOST_ACTION: ${action}`);
    } catch (err) {
      const errDiag = err.tabDiagnostics || tabDiagnostics || [];
      const runtimeIdentity = this.getRuntimeIdentity();
      const effectiveMode = mode ?? hostProvidedMode ?? null;
      const errMsg = String(err?.message || err);
      const curOp = targetRoomId ? this.activeOpsByRoom.get(targetRoomId) || this.activeOp : this.activeOp;
      if (!curOp?.clickDispatched && isRecoverablePauseReason(errMsg)) {
        await this.callNativeHost(
          'report_pause_event',
          {
            reason: errMsg,
            detail: { cmdId: cmdId || null, action, mode: effectiveMode, targetRoomId },
          },
          senderMeta || (targetRoomId && targetProjectUrlId ? {
            extensionId: this.expectedExtensionId,
            origin: this.allowedOrigin,
            frameId: 0,
            tabId: tab?.id || 1,
            tabActive: Boolean(tab?.active),
            url: tab?.url || `${this.allowedOrigin}/g/${targetProjectUrlId}/c/${targetRoomId}`,
            projectUrlId: targetProjectUrlId,
            roomId: targetRoomId,
          } : null)
        ).catch(() => {});
      }
      await this.callNativeHost(
        'record_cmd_result',
        {
          cmdId,
          action,
          mode: effectiveMode,
          ok: false,
          runtimeIdentity,
          result: {
            error: String(err?.message || err),
            sendFailureDetail: err?.sendFailureDetail || null,
            cmdId,
            action,
            mode: effectiveMode,
            targetRoomId,
            runtimeIdentity,
            tabDiagnostics: errDiag,
          },
        },
        senderMeta
      ).catch(() => {});
      return {
        ok: false,
        error: String(err?.message || err),
        sendFailureDetail: err?.sendFailureDetail || null,
        cmdId,
        action,
        mode: effectiveMode,
        targetRoomId,
        runtimeIdentity,
        tabDiagnostics: errDiag,
      };
    } finally {
      if (tab && armToken) {
        await this.tabsApi
          .sendMessage(
            tab.id,
            {
              type: 'DISARM_TRANSPORT_ROOM',
              armToken,
              reason: (targetRoomId ? this.activeOpsByRoom.get(targetRoomId)?.cancelReason : null) || this.activeOp?.cancelReason || 'OP_COMPLETE',
            },
            { frameId: 0 }
          )
          .catch(() => {});
      }
      if (targetRoomId && this.activeOpsByRoom.get(targetRoomId)?.generation === opGen) {
        this.activeOpsByRoom.delete(targetRoomId);
      }
      if (this.activeOp && this.activeOp.generation === opGen) {
        this.activeOp = null;
      }
    }
  }
}
