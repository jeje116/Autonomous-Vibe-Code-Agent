(function (root) {
  'use strict';

  const CONTENT_BUILD_ID = 'v4ext-cs-20261207-r15';

  function createContentBridge({
    doc = document,
    win = window,
    runtimeApi = typeof chrome !== 'undefined' ? chrome.runtime : null,
    expectedOrigin = 'https://chatgpt.com',
    allowVisibleInMock = false,
    userIdleCooldownMs = 12000,
    pollDelayMs = 90,
  } = {}) {
    if (win.top !== win) return null;
    if (win.location.origin !== expectedOrigin) return null;

    const DOM = root.__BRIDGE_V4_DOM__;
    if (!DOM) return null;

    let lastUserActivityAt = 0;
    let lastKnownHref = win.location.href;
    let transportArmedConfig = null; // { projectUrlId, roomId, armToken, mode, opGeneration }
    let cancelGeneration = 0;
    let activeCancelReason = null;
    let discoveryActive = false;
    let discoveryCancelReason = null;

    function nowIso() {
      return new Date().toISOString();
    }

    function notifyStop(reason, extra = {}) {
      if (!runtimeApi || typeof runtimeApi.sendMessage !== 'function') return;
      const disposition = /^(USER_EXPLICIT_STOP|EMERGENCY)/i.test(String(reason || '')) ? 'hard_stop' : 'pause';
      Promise.resolve(
        runtimeApi.sendMessage({
          type: 'USER_STOP_SIGNAL',
          reason,
          disposition,
          url: win.location.href,
          tsIso: nowIso(),
          ...extra,
        })
      ).catch(() => {});
    }

    function notifyContentReady() {
      if (!runtimeApi || typeof runtimeApi.sendMessage !== 'function') return;
      const parsed = DOM.parseRoomUrl(win.location.href, expectedOrigin);
      if (!parsed.valid) return;
      Promise.resolve(
        runtimeApi.sendMessage({
          type: 'CONTENT_READY',
          url: win.location.href,
          tsIso: nowIso(),
          contentBuildId: CONTENT_BUILD_ID,
          domBuildId: DOM.DOM_BUILD_ID || null,
        })
      ).catch(() => {});
    }

    function cancelAndDisarm(reason, { notify = false, extra = {} } = {}) {
      cancelGeneration += 1;
      activeCancelReason = reason;
      const wasArmed = Boolean(transportArmedConfig);
      transportArmedConfig = null;
      if (notify && wasArmed) {
        notifyStop(reason, extra);
      }
      return cancelGeneration;
    }

    function markUserTypingActivity(eventType) {
      lastUserActivityAt = Date.now();
      if (discoveryActive) {
        discoveryCancelReason = `USER_ACTIVITY_IN_DISCOVERY_TAB_${String(eventType || 'input').toUpperCase()}`;
      }
      if (transportArmedConfig && transportArmedConfig.mode === 'send') {
        const parsed = DOM.parseRoomUrl(win.location.href, expectedOrigin);
        if (parsed.valid && parsed.roomId === transportArmedConfig.roomId) {
          cancelAndDisarm('USER_TYPING_IN_TRANSPORT_ROOM', { notify: true, extra: { eventType } });
        }
      }
    }

    const onKeyDown = () => markUserTypingActivity('keydown');
    const onInput = (ev) => {
      if (ev.isTrusted) markUserTypingActivity('input');
    };
    const onCompStart = () => markUserTypingActivity('compositionstart');
    const onPointerOrWheel = (ev) => {
      if (discoveryActive && (!ev || ev.isTrusted !== false)) {
        discoveryCancelReason = `USER_ACTIVITY_IN_DISCOVERY_TAB_${String(ev?.type || 'pointer').toUpperCase()}`;
      }
    };
    const onFocusIn = (ev) => {
      const hasDocFocus = typeof doc.hasFocus === 'function' ? Boolean(doc.hasFocus()) : false;
      if (!allowVisibleInMock && doc.visibilityState === 'hidden' && !hasDocFocus) {
        return;
      }
      if (discoveryActive) {
        discoveryCancelReason = 'USER_FOCUSED_DISCOVERY_TAB';
      }
      const t = ev.target;
      if (t && (t.id === 'prompt-textarea' || t.closest?.('#prompt-textarea') || t.tagName === 'TEXTAREA')) {
        markUserTypingActivity('focusin_composer');
      }
    };
    const onVisChange = () => {
      if (discoveryActive && !allowVisibleInMock && doc.visibilityState === 'visible') {
        discoveryCancelReason = 'USER_ACTIVATED_DISCOVERY_TAB_VISIBLE';
      }
      if (transportArmedConfig && transportArmedConfig.mode === 'send' && !allowVisibleInMock && doc.visibilityState === 'visible') {
        cancelAndDisarm('USER_ACTIVATED_TRANSPORT_TAB_VISIBLE', { notify: true });
      }
    };
    const onWinFocus = () => {
      if (discoveryActive && !allowVisibleInMock) {
        discoveryCancelReason = 'USER_FOCUSED_DISCOVERY_WINDOW';
      }
      if (transportArmedConfig && transportArmedConfig.mode === 'send' && !allowVisibleInMock) {
        cancelAndDisarm('USER_FOCUSED_TRANSPORT_WINDOW', { notify: true });
      }
    };

    function checkNavigationChange() {
      const cur = win.location.href;
      if (cur !== lastKnownHref) {
        lastKnownHref = cur;
        if (transportArmedConfig) {
          const parsed = DOM.parseRoomUrl(cur, expectedOrigin, transportArmedConfig?.projectUrlId);
          if (
            !parsed.valid ||
            parsed.projectUrlId !== transportArmedConfig.projectUrlId ||
            parsed.roomId !== transportArmedConfig.roomId
          ) {
            cancelAndDisarm('USER_CHANGED_NAVIGATION', { notify: true, extra: { newUrl: cur } });
          }
        }
        notifyContentReady();
      }
    }

    doc.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('input', onInput, true);
    doc.addEventListener('compositionstart', onCompStart, true);
    doc.addEventListener('pointerdown', onPointerOrWheel, true);
    doc.addEventListener('wheel', onPointerOrWheel, true);
    doc.addEventListener('focusin', onFocusIn, true);
    doc.addEventListener('visibilitychange', onVisChange);
    win.addEventListener('focus', onWinFocus);

    const onNavigateEvt = () => setTimeout(checkNavigationChange, 0);
    if (win.navigation && typeof win.navigation.addEventListener === 'function') {
      win.navigation.addEventListener('navigate', onNavigateEvt);
    }
    win.addEventListener('popstate', checkNavigationChange);
    const titleObs = new MutationObserver(checkNavigationChange);
    if (doc.documentElement) {
      titleObs.observe(doc.documentElement, { childList: true, subtree: true });
    }
    notifyContentReady();

    async function handleMessage(msg) {
      if (msg?.type === 'ARM_TRANSPORT_ROOM') {
        const expectedProjectUrlId = String(msg.projectUrlId || '').toLowerCase();
        const expectedRoomId = String(msg.roomId || '').toLowerCase();
        const armToken = String(msg.armToken || '');
        const mode = msg.mode === 'read' ? 'read' : 'send';
        const titleGuard = {
          requireRoomTitleProof: msg.requireRoomTitleProof === true,
          expectedRoomTitle: String(msg.expectedRoomTitle || ''),
          roomTitlePrefix: msg.roomTitlePrefix != null ? String(msg.roomTitlePrefix) : null,
          excludeTitleSuffix: msg.excludeTitleSuffix != null ? String(msg.excludeTitleSuffix) : null,
        };
        if (!expectedProjectUrlId || !expectedRoomId || !armToken) {
          return { ok: false, armed: false, reason: 'INVALID_ARM_PAYLOAD' };
        }
        checkNavigationChange();

        if (mode === 'read') {
          if (win.top !== win) {
            return { ok: false, armed: false, reason: 'NOT_TOP_FRAME' };
          }
          const urlInfo = DOM.parseRoomUrl(win.location.href, expectedOrigin, expectedProjectUrlId);
          if (!urlInfo.valid || urlInfo.projectUrlId !== expectedProjectUrlId || urlInfo.roomId !== expectedRoomId) {
            return { ok: false, armed: false, reason: 'ROOM_OR_NAVIGATION_CHANGED' };
          }
        } else {
          const candidateArm = { projectUrlId: expectedProjectUrlId, roomId: expectedRoomId, armToken, ...titleGuard };
          const gate = DOM.validatePreActionSync(doc, win, {
            expectedOrigin,
            expectedProjectUrlId,
            expectedRoomId,
            expectedNormalizedPayload: null,
            requireComposerMatch: false,
            requireSendButtonEnabled: false,
            allowVisibleInMock,
            lastUserActivityAt,
            userIdleCooldownMs,
            armedConfig: candidateArm,
          });
          if (!gate.ok) {
            return { ok: false, armed: false, reason: gate.reason };
          }
        }

        cancelGeneration += 1;
        activeCancelReason = null;
        transportArmedConfig = {
          ...titleGuard,
          projectUrlId: expectedProjectUrlId,
          roomId: expectedRoomId,
          armToken,
          mode,
          opGeneration: cancelGeneration,
        };
        return {
          ok: true,
          armed: true,
          mode,
          armToken,
          opGeneration: cancelGeneration,
          url: win.location.href,
          contentBuildId: CONTENT_BUILD_ID,
          domBuildId: DOM.DOM_BUILD_ID || null,
        };
      }

      if (msg?.type === 'DISARM_TRANSPORT_ROOM' || msg?.type === 'CANCEL_ACTIVE_OPERATION') {
        const cReason = String(msg.reason || 'DISARMED_OR_CANCELLED');
        if (discoveryActive) {
          discoveryCancelReason = cReason;
        }
        const gen = cancelAndDisarm(cReason, { notify: false });
        return { ok: true, disarmed: true, cancelGeneration: gen, contentBuildId: CONTENT_BUILD_ID, domBuildId: DOM.DOM_BUILD_ID || null };
      }

      if (msg?.type === 'GET_ARM_STATE') {
        return {
          ok: true,
          armed: Boolean(transportArmedConfig),
          mode: transportArmedConfig?.mode || null,
          armToken: transportArmedConfig?.armToken || null,
          cancelGeneration,
          activeCancelReason,
          contentBuildId: CONTENT_BUILD_ID,
          domBuildId: DOM.DOM_BUILD_ID || null,
        };
      }

      if (msg?.type === 'CMD_GET_TAB_DIAGNOSTICS') {
        const expectedProjectUrlId = String(msg.projectUrlId || '').toLowerCase();
        const expectedRoomId = String(msg.roomId || '').toLowerCase();
        const urlInfo = DOM.parseRoomUrl(win.location.href, expectedOrigin, expectedProjectUrlId);
        if (!urlInfo.valid || urlInfo.projectUrlId !== expectedProjectUrlId || urlInfo.roomId !== expectedRoomId) {
          return { ok: false, reason: 'ROOM_OR_PROJECT_MISMATCH', contentBuildId: CONTENT_BUILD_ID, domBuildId: DOM.DOM_BUILD_ID || null };
        }
        const domDiag =
          typeof DOM.collectPassivePageDiagnostics === 'function'
            ? DOM.collectPassivePageDiagnostics(doc, win, {
                expectedProjectUrlId,
                expectedRoomId,
                expectedOrigin,
              })
            : null;
        return {
          ok: true,
          roomId: urlInfo.roomId,
          visibilityState: doc.visibilityState || 'unknown',
          documentHasFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : false,
          readyState: doc.readyState || 'unknown',
          domDiagnostics: domDiag,
          contentBuildId: CONTENT_BUILD_ID,
          domBuildId: DOM.DOM_BUILD_ID || null,
        };
      }

      if (msg?.type === 'CMD_READ_TRANSCRIPT') {
        const expectedProjectUrlId = String(msg.projectUrlId || '').toLowerCase();
        const expectedRoomId = String(msg.roomId || '').toLowerCase();
        const passiveWaitMs = Math.max(0, Math.min(500, Number(msg.passiveChangeCheckMs ?? 120)));
        if (msg.requireArm !== false) {
          if (!transportArmedConfig || !msg.armToken || transportArmedConfig.armToken !== msg.armToken) {
            return { ok: false, reason: 'TRANSPORT_NOT_ARMED', snapshot: { ok: false, error: 'TRANSPORT_NOT_ARMED' } };
          }
        }
        const myGen = transportArmedConfig?.opGeneration ?? cancelGeneration;
        if (expectedProjectUrlId.startsWith('account:')) {
          const proof = DOM.validateRoomTitle(doc,{...transportArmedConfig,requireRoomTitleProof:true});
          if (!proof.ok) return proof;
        }
        const snap1 = await DOM.extractRoomSnapshot(doc, win, {
          expectedProjectUrlId,
          expectedRoomId,
          expectedOrigin,
        });
        if (msg.requireArm !== false && (!transportArmedConfig || transportArmedConfig.opGeneration !== myGen)) {
          return {
            ok: false,
            reason: activeCancelReason || 'CANCELLED_DURING_READ',
            snapshot: { ok: false, error: activeCancelReason || 'CANCELLED_DURING_READ' },
          };
        }
        let snap2 = null;
        if (snap1.ok && passiveWaitMs > 0) {
          await new Promise((r) => setTimeout(r, passiveWaitMs));
          if (msg.requireArm !== false && (!transportArmedConfig || transportArmedConfig.opGeneration !== myGen)) {
            return {
              ok: false,
              reason: activeCancelReason || 'CANCELLED_DURING_READ',
              snapshot: { ok: false, error: activeCancelReason || 'CANCELLED_DURING_READ' },
            };
          }
          if (expectedProjectUrlId.startsWith('account:')) {
          const proof = DOM.validateRoomTitle(doc,{...transportArmedConfig,requireRoomTitleProof:true});
          if (!proof.ok) return proof;
        }
        snap2 = await DOM.extractRoomSnapshot(doc, win, {
            expectedProjectUrlId,
            expectedRoomId,
            expectedOrigin,
          });
        }
        if (expectedProjectUrlId.startsWith('account:')) {
          const proof = DOM.validateRoomTitle(doc,{...transportArmedConfig,requireRoomTitleProof:true});
          if (!proof.ok) return proof;
        }
        const finalSnap = (snap2 && snap2.ok) ? snap2 : snap1;
        const completeness = DOM.computeSnapshotCompleteness(snap1, snap2);
        const enrichedSnap = finalSnap.ok ? { ...finalSnap, ...completeness } : finalSnap;

        return {
          ok: enrichedSnap.ok,
          snapshot: enrichedSnap,
          contentBuildId: CONTENT_BUILD_ID,
          domBuildId: DOM.DOM_BUILD_ID || null,
          diagnostics: {
            roomId: enrichedSnap.roomId || expectedRoomId,
            visibilityState: doc.visibilityState || 'unknown',
            documentHasFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : false,
            readyState: enrichedSnap.domDiagnostics?.readyState || doc.readyState || 'unknown',
            domDiagnostics: enrichedSnap.domDiagnostics || null,
          },
          idleForMs: lastUserActivityAt ? Date.now() - lastUserActivityAt : null,
        };
      }

      if (msg?.type === 'CMD_EXECUTE_SEND_STEP') {
        const expectedProjectUrlId = String(msg.projectUrlId || '').toLowerCase();
        const expectedRoomId = String(msg.roomId || '').toLowerCase();
        const armToken = String(msg.armToken || '');
        const payloadText = String(msg.payloadText || '');
        const expectedNorm = DOM.normalizeText(payloadText);

        if (!transportArmedConfig || !armToken || transportArmedConfig.armToken !== armToken || transportArmedConfig.mode !== 'send') {
          return { ok: false, certainty: 'not_sent', stage: 'arm_check', reason: 'TRANSPORT_NOT_ARMED' };
        }
        const myGen = transportArmedConfig.opGeneration;
        const checkCancelled = () => {
          checkNavigationChange();
          if (
            cancelGeneration !== myGen ||
            !transportArmedConfig ||
            transportArmedConfig.opGeneration !== myGen ||
            transportArmedConfig.armToken !== armToken
          ) {
            return activeCancelReason || 'CANCELLED_DURING_OPERATION';
          }
          return null;
        };

        const syncCheck = (requireComposerMatch, requireSendButtonEnabled) =>
          DOM.validatePreActionSync(doc, win, {
            expectedOrigin,
            expectedProjectUrlId,
            expectedRoomId,
            expectedNormalizedPayload: expectedNorm,
            requireComposerMatch,
            requireSendButtonEnabled,
            allowVisibleInMock,
            lastUserActivityAt,
            userIdleCooldownMs,
            armedConfig: transportArmedConfig,
            isCancelledFn: checkCancelled,
          });

        // Pre-async synchronous gate
        const preSync = syncCheck(false, false);
        if (!preSync.ok) {
          return { ok: false, certainty: 'not_sent', stage: 'pre_async_sync_gate', reason: preSync.reason };
        }

        const expectedSha = await DOM.sha256Hex(expectedNorm);
        const cancelAfterHash = checkCancelled();
        if (cancelAfterHash) {
          return { ok: false, certainty: 'not_sent', stage: 'post_hash_cancel_check', reason: cancelAfterHash };
        }

        // Snapshot read (async) followed immediately by synchronous re-validation
        const preSnap = await DOM.extractRoomSnapshot(doc, win, {
          expectedProjectUrlId,
          expectedRoomId,
          expectedOrigin,
        });
        if (!preSnap.ok) {
          return { ok: false, certainty: 'not_sent', stage: 'pre_fill_snapshot', reason: preSnap.error || 'SNAPSHOT_INVALID' };
        }
        if (preSnap.isLoginOrChallenge) {
          return { ok: false, certainty: 'not_sent', stage: 'pre_fill_snapshot', reason: 'LOGIN_OR_CHALLENGE_DETECTED' };
        }

        const gateAfterSnap = syncCheck(false, false);
        if (!gateAfterSnap.ok) {
          return { ok: false, certainty: 'not_sent', stage: 'post_snapshot_sync_gate', reason: gateAfterSnap.reason };
        }

        // Fill composer if empty (re-checks synchronously before mutating & after every polling await)
        let populateMethod = 'reused_matching_draft';
        if (gateAfterSnap.composerEmpty) {
          const pop = await DOM.populateComposerSafely(doc, win, payloadText, expectedSha, {
            allowDomFocusFallback: Boolean(msg.allowDomFocusFallback),
            beforeMutateCheck: () => syncCheck(false, false),
            checkCancelled,
            pollDelayMs,
          });
          if (!pop.ok) {
            return { ok: false, certainty: 'not_sent', stage: 'populate_composer', ...pop };
          }
          populateMethod = pop.method;
        }

        // FINAL SYNCHRONOUS PRE-CLICK GATE — ZERO AWAIT between this verification and sendBtn.click()!
        const finalGate = syncCheck(true, true);
        if (!finalGate.ok) {
          return { ok: false, certainty: 'not_sent', stage: 'pre_click_sync_gate', reason: finalGate.reason };
        }

        finalGate.sendBtn.click();
        return {
          ok: true,
          certainty: 'sent',
          populateMethod,
          preSendTurnsCount: preSnap.turnsCount,
          url: win.location.href,
          contentBuildId: CONTENT_BUILD_ID,
          domBuildId: DOM.DOM_BUILD_ID || null,
        };
      }

      if (msg?.type === 'CMD_SCAN_ACCOUNT_ROOMS') {
        return { ...DOM.scanAccountRoomLinks(doc, win, msg.userId, expectedOrigin), contentBuildId: CONTENT_BUILD_ID, domBuildId: DOM.DOM_BUILD_ID || null };
      }

      if (msg?.type === 'CMD_SCAN_PROJECT_ANCHORS') {
        const expectedProjectUrlId = String(msg.projectUrlId || '').toLowerCase();
        if (typeof DOM.scanProjectAnchorsInDom !== 'function') {
          return { ok: false, reason: 'SCAN_PROJECT_ANCHORS_UNSUPPORTED', contentBuildId: CONTENT_BUILD_ID, domBuildId: DOM.DOM_BUILD_ID || null };
        }
        const scan = DOM.scanProjectAnchorsInDom(doc, win, {
          expectedProjectUrlId,
          expectedOrigin,
        });
        return {
          ...scan,
          visibilityState: doc.visibilityState || 'unknown',
          documentHasFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : false,
          readyState: doc.readyState || 'unknown',
          contentBuildId: CONTENT_BUILD_ID,
          domBuildId: DOM.DOM_BUILD_ID || null,
        };
      }

      if (msg?.type === 'CMD_DISCOVER_PROJECT_LIST') {
        if (msg.extensionOwnedDiscoveryTab !== true) {
          return {
            ok: false,
            reason: 'DISCOVERY_REQUIRES_EXTENSION_OWNED_TAB',
            completeness: 'partial',
            paginationEndProven: false,
            contentBuildId: CONTENT_BUILD_ID,
            domBuildId: DOM.DOM_BUILD_ID || null,
          };
        }
        if (typeof DOM.paginateAndCollectProjectDom !== 'function') {
          return {
            ok: false,
            reason: 'DISCOVER_PROJECT_LIST_UNSUPPORTED',
            completeness: 'partial',
            paginationEndProven: false,
            contentBuildId: CONTENT_BUILD_ID,
            domBuildId: DOM.DOM_BUILD_ID || null,
          };
        }
        const expectedProjectUrlId = String(msg.projectUrlId || '').toLowerCase();
        discoveryActive = true;
        discoveryCancelReason = null;
        try {
          const disc = await DOM.paginateAndCollectProjectDom(doc, win, {
            expectedProjectUrlId,
            expectedOrigin,
            maxSteps: msg.maxSteps ?? 10,
            stepWaitMs: msg.stepWaitMs ?? 150,
            allowVisibleInMock,
            isCancelledFn: () => discoveryCancelReason,
          });
          return {
            ...disc,
            contentBuildId: CONTENT_BUILD_ID,
            domBuildId: DOM.DOM_BUILD_ID || null,
          };
        } finally {
          discoveryActive = false;
        }
      }

      return { ok: false, reason: 'UNKNOWN_CONTENT_CMD' };
    }

    function destroy() {
      doc.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('input', onInput, true);
      doc.removeEventListener('compositionstart', onCompStart, true);
      doc.removeEventListener('pointerdown', onPointerOrWheel, true);
      doc.removeEventListener('wheel', onPointerOrWheel, true);
      doc.removeEventListener('focusin', onFocusIn, true);
      doc.removeEventListener('visibilitychange', onVisChange);
      win.removeEventListener('focus', onWinFocus);
      if (win.navigation && typeof win.navigation.removeEventListener === 'function') {
        win.navigation.removeEventListener('navigate', onNavigateEvt);
      }
      win.removeEventListener('popstate', checkNavigationChange);
      titleObs.disconnect();
    }

    return {
      handleMessage,
      checkNavigationChange,
      markUserTypingActivity,
      cancelAndDisarm,
      destroy,
    };
  }

  root.__BRIDGE_V4_CREATE_CONTENT__ = createContentBridge;

  // Auto-mount only in real Chrome extension isolated world on https://chatgpt.com
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    const bridge = createContentBridge({
      doc: document,
      win: window,
      runtimeApi: chrome.runtime,
      expectedOrigin: 'https://chatgpt.com',
      allowVisibleInMock: false,
    });
    if (!bridge) return;

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (sender && sender.id && sender.id !== chrome.runtime.id) {
        return false;
      }
      bridge
        .handleMessage(msg)
        .then((res) => sendResponse(res))
        .catch((err) => {
          sendResponse({ ok: false, certainty: 'ambiguous', error: String(err?.message || err) });
        });
      return true;
    });
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
