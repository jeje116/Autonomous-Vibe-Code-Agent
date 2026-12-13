(function (root) {
  'use strict';

  const DOM_BUILD_ID = 'v4ext-dom-20261207-r15';

  function normalizeText(text) {
    return String(text ?? '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/\u00a0/g, ' ')
      .trim();
  }

  function parseAccountUrl(u,scope){
  if (!/^account:[^\s:]+$/u.test(scope||'')) return null;
  const m=u.pathname.match(/^\/(?:g\/g-p-[a-f0-9]{32}(?:-[^/]+)?\/)?c\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/?$/i);
  return {valid:Boolean(m&&!u.username&&!u.password&&!u.hash),origin:u.origin,projectUrlId:scope,roomId:m?.[1]?.toLowerCase()||null,url:u.href};
}
  function parseRoomUrl(rawUrl, expectedOrigin = 'https://chatgpt.com', scope = null) {
    const url = String(rawUrl || '').trim();
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { valid: false, url, origin: null, projectUrlId: null, roomId: null };
    }
    if (expectedOrigin && parsed.origin !== expectedOrigin) {
      return { valid: false, url, origin: parsed.origin, projectUrlId: null, roomId: null };
    }
    const account = parseAccountUrl(parsed,scope);
    if (account) return account;
    const m = parsed.pathname.match(
      /^\/g\/(g-p-[a-f0-9]{32})(?:-[^/]+)?\/c\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/?$/i
    );
    if (!m) {
      return { valid: false, url, origin: parsed.origin, projectUrlId: null, roomId: null };
    }
    return {
      valid: true,
      url,
      origin: parsed.origin,
      projectUrlId: m[1].toLowerCase(),
      roomId: m[2].toLowerCase(),
    };
  }

  async function sha256Hex(text) {
    const enc = new TextEncoder().encode(String(text ?? ''));
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function findComposerElement(doc) {
    return (
      doc.querySelector('#prompt-textarea') ||
      doc.querySelector('div[contenteditable="true"][role="textbox"]') ||
      doc.querySelector('textarea[name="prompt-textarea"]') ||
      null
    );
  }

  function findSendButton(doc) {
    return (
      doc.querySelector('[data-testid="send-button"]') ||
      doc.querySelector('button[aria-label*="Send" i]') ||
      doc.querySelector('button[aria-label*="Kirim" i]') ||
      null
    );
  }

  function readNormalizedComposerText(el) {
    if (!el) return { found: false, empty: true, text: '', tag: null };
    const tag = el.tagName.toLowerCase();
    let raw = '';
    if (tag === 'textarea' || tag === 'input') {
      raw = el.value || '';
    } else {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('.ProseMirror-trailingBreak').forEach((n) => n.remove());
      const ps = Array.from(clone.querySelectorAll(':scope > p'));
      if (ps.length > 0) {
        raw = ps
          .map((p) => {
            if (p.classList.contains('placeholder') || p.hasAttribute('data-placeholder')) {
              const inner = (p.textContent || '').replace(/\u200b/g, '');
              if (!inner.trim()) return '';
            }
            return (p.textContent || '').replace(/\u200b/g, '');
          })
          .join('\n');
      } else {
        raw = (clone.textContent || '').replace(/\u200b/g, '');
      }
    }
    const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\u00a0/g, ' ');
    const isEmpty = normalized.trim().length === 0;
    return {
      found: true,
      tag,
      empty: isEmpty,
      text: isEmpty ? '' : normalizeText(normalized),
    };
  }

  function getComposerFocusState(doc, composerEl) {
    const hasDocumentFocus = typeof doc.hasFocus === 'function' ? Boolean(doc.hasFocus()) : false;
    const visibilityState = doc.visibilityState || 'unknown';
    const composerActiveElement = Boolean(
      composerEl &&
        doc.activeElement &&
        (doc.activeElement === composerEl ||
          (typeof composerEl.contains === 'function' && composerEl.contains(doc.activeElement)))
    );
    const isBackgroundHidden = visibilityState === 'hidden' && !hasDocumentFocus;
    return {
      hasDocumentFocus,
      visibilityState,
      composerActiveElement,
      composerFocused: Boolean(composerActiveElement && !isBackgroundHidden),
      dormantActiveElementInHiddenTab: Boolean(composerActiveElement && isBackgroundHidden),
    };
  }

  async function readComposerPrivacySafeState(doc) {
    const el = findComposerElement(doc);
    if (!el) {
      const focusState = getComposerFocusState(doc, null);
      return {
        found: false,
        empty: true,
        charLen: 0,
        draftSha256: null,
        composerFocused: false,
        composerActiveElement: false,
        dormantActiveElementInHiddenTab: false,
        hasDocumentFocus: focusState.hasDocumentFocus,
        visibilityState: focusState.visibilityState,
      };
    }
    const read = readNormalizedComposerText(el);
    const focusState = getComposerFocusState(doc, el);
    const draftSha256 = read.empty ? null : await sha256Hex(read.text);
    return {
      found: true,
      tag: read.tag,
      empty: read.empty,
      charLen: read.empty ? 0 : read.text.length,
      draftSha256,
      composerFocused: focusState.composerFocused,
      composerActiveElement: focusState.composerActiveElement,
      dormantActiveElementInHiddenTab: focusState.dormantActiveElementInHiddenTab,
      hasDocumentFocus: focusState.hasDocumentFocus,
      visibilityState: focusState.visibilityState,
    };
  }

  function detectConflicts(doc) {
    const stopBtn =
      doc.querySelector('[data-testid="stop-button"]') ||
      doc.querySelector('button[aria-label*="Stop" i]') ||
      doc.querySelector('button[aria-label*="Hentikan" i]');
    const streamingAttr = doc.querySelector('[data-is-streaming="true"], .result-streaming');
    const isStreaming = Boolean(stopBtn || streamingAttr);

    // Detect inline message editing inside conversation turns or user message bubbles
    const editTextareas = Array.from(
      doc.querySelectorAll('article textarea, [data-testid^="conversation-turn-"] textarea, [data-user-message-bubble] textarea')
    ).filter((t) => t.id !== 'prompt-textarea');
    const editSaveBtn = Array.from(
      doc.querySelectorAll('article button, [data-testid^="conversation-turn-"] button, [data-user-message-bubble] button')
    ).find((b) => /^(save\s*&\s*submit|save|simpan\s*&\s*kirim)$/i.test((b.textContent || '').trim()));
    const hasActiveInlineEdit = editTextareas.length > 0 || Boolean(editSaveBtn);

    return {
      isStreaming,
      hasActiveInlineEdit,
      visibilityState: doc.visibilityState || 'unknown',
      hasFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : false,
    };
  }

  function extractCodeBlock(preEl) {
    const codeEl = preEl.querySelector('code');
    if (codeEl) {
      let lang = '';
      const cls = codeEl.className || '';
      const m = cls.match(/language-([^\s]+)/);
      if (m) lang = m[1];
      if (!lang) {
        const headerEl = preEl.querySelector('div > span, div > div');
        if (headerEl && headerEl.textContent && !headerEl.contains(codeEl)) {
          lang = headerEl.textContent.trim().split('\n')[0].trim();
        }
      }
      const code = (codeEl.textContent || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      return { lang, code };
    }
    return { lang: '', code: (preEl.textContent || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n') };
  }

  function isSelfHiddenSync(el, win) {
    if (!el || el.nodeType !== 1) return null;
    if (el.hidden || (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden'))) return 'attr_hidden';
    if (el.getAttribute('aria-hidden') === 'true') return 'aria_hidden';
    if (el.classList?.contains('sr-only')) return 'sr_only';
    if (el.style?.display === 'none') return 'inline_display_none';
    if (el.style?.visibility === 'hidden') return 'inline_visibility_hidden';
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const cs = win.getComputedStyle(el);
        if (cs) {
          if (cs.display === 'none') return 'css_display_none';
          if (cs.visibility === 'hidden') return 'css_visibility_hidden';
          if (cs.contentVisibility === 'hidden') return 'css_content_visibility_hidden';
        }
      } catch {
        // ignore detached/cross-realm style errors
      }
    }
    return null;
  }

  function extractFormattedTurn(rootNode, win = null) {
    const chunks = [];
    const codeBlocks = [];

    function ensureNewline() {
      const joined = chunks.join('');
      if (joined.length > 0 && !joined.endsWith('\n')) {
        chunks.push('\n');
      }
    }

    function walk(node) {
      if (node.nodeType === 3 /* TEXT_NODE */) {
        if (node.nodeValue) chunks.push(node.nodeValue);
        return;
      }
      if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
      const el = node;
      const tag = el.tagName.toLowerCase();

      if (
        tag === 'button' ||
        tag === 'svg' ||
        tag === 'script' ||
        tag === 'style' ||
        tag === 'template' ||
        tag === 'noscript' ||
        el.getAttribute('role') === 'toolbar' ||
        Boolean(isSelfHiddenSync(el, win))
      ) {
        return;
      }
      if (tag === 'br') {
        chunks.push('\n');
        return;
      }
      if (tag === 'pre') {
        ensureNewline();
        const cb = extractCodeBlock(el);
        codeBlocks.push(cb);
        const fence = '```' + (cb.lang || '');
        const body = cb.code.endsWith('\n') ? cb.code.slice(0, -1) : cb.code;
        chunks.push(`${fence}\n${body}\n\`\`\`\n`);
        return;
      }
      if (tag === 'table') {
        ensureNewline();
        const rows = Array.from(el.querySelectorAll('tr'));
        for (const tr of rows) {
          const cells = Array.from(tr.querySelectorAll('th, td')).map((c) =>
            (c.textContent || '').replace(/\s+/g, ' ').trim()
          );
          chunks.push(cells.join(' | ') + '\n');
        }
        return;
      }

      const isBlock = /^(p|div|li|h[1-6]|blockquote|section|article|tr)$/.test(tag);
      if (isBlock && tag !== 'div') ensureNewline();
      if (tag === 'li') chunks.push('- ');
      for (const child of el.childNodes) walk(child);
      if (isBlock) ensureNewline();
    }

    walk(rootNode);
    return {
      text: chunks.join('').replace(/\n{3,}/g, '\n\n').trim(),
      codeBlocks,
    };
  }

  const EMPTY_STATE_TEXT_RE =
    /^(what can i help with|how can i help(?:\s+you(?:\s+today)?)?|where should we begin|what's on the agenda|start a new chat|apa yang bisa saya bantu|belum ada percakapan(?:\s+di room ini)?|no messages yet)[?.!]?$/i;
  const LOADING_TEXT_RE =
    /^(loading|memuat|fetching|synchronizing|please wait|loading conversation|memuat percakapan)\.{0,3}$/i;
  const ERROR_BANNER_TEXT_RE =
    /^(unable to load conversation|unable to load|conversation not found|error loading|failed to load|something went wrong|gagal memuat)/i;

  const DEFAULT_DIAG_MARKERS = Object.freeze({
    primaryMarker: 'MK-V4EXT001-Q7R9',
    endMarkerLabel: 'END_MARKER',
    exactEndMarker: '<<END_MK_V4EXT001_Q7R9>>',
  });

  function notInSidebar(el) {
    return !el || typeof el.closest !== 'function' ? true : !el.closest('nav, aside');
  }

  function getPassiveHiddenState(el, win, cache = null) {
    if (!el || el.nodeType !== 1) return { isHidden: false, hiddenReasons: [] };
    if (cache && cache.has(el)) return cache.get(el);
    const reasons = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 35) {
      const selfReason = isSelfHiddenSync(cur, win);
      if (selfReason && !reasons.includes(selfReason)) {
        reasons.push(selfReason);
      }
      cur = cur.parentElement;
      depth += 1;
    }
    const res = { isHidden: reasons.length > 0, hiddenReasons: reasons };
    if (cache) cache.set(el, res);
    return res;
  }

  function checkMarkerHitsInText(text, markers = DEFAULT_DIAG_MARKERS) {
    const s = String(text || '');
    return {
      primaryMarker: Boolean(markers.primaryMarker && s.includes(markers.primaryMarker)),
      endMarkerLabel: Boolean(markers.endMarkerLabel && s.includes(markers.endMarkerLabel)),
      exactEndMarker: Boolean(markers.exactEndMarker && s.includes(markers.exactEndMarker)),
    };
  }

  function measureNonSidebarTextAndMarkers(rootNode, win, cache, {
    skipElementsSet = null,
    onlyVisible = false,
    onlyHidden = false,
    skipFormsAndUi = false,
    markers = DEFAULT_DIAG_MARKERS,
  } = {}) {
    let charLen = 0;
    const hits = { primaryMarker: false, endMarkerLabel: false, exactEndMarker: false };
    if (!rootNode) return { charLen, markerHits: hits };

    const parts = [];
    function walk(node, ancestorHidden) {
      if (!node) return;
      if (node.nodeType === 3 /* TEXT_NODE */) {
        if (onlyVisible && ancestorHidden) return;
        if (onlyHidden && !ancestorHidden) return;
        const t = node.nodeValue || '';
        if (t) {
          parts.push(t);
          charLen += normalizeText(t).length;
        }
        return;
      }
      if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
      const el = node;
      if (skipElementsSet && skipElementsSet.has(el)) return;
      const tag = el.tagName.toLowerCase();
      if (tag === 'nav' || tag === 'aside' || tag === 'script' || tag === 'style' || tag === 'noscript') {
        return;
      }
      if (skipFormsAndUi) {
        const roleAttr = el.getAttribute('role') || '';
        if (
          tag === 'header' ||
          tag === 'footer' ||
          tag === 'form' ||
          tag === 'button' ||
          tag === 'svg' ||
          el.id === 'prompt-textarea' ||
          el.getAttribute('contenteditable') === 'true' ||
          roleAttr === 'toolbar'
        ) {
          return;
        }
      }
      const selfHidden = Boolean(isSelfHiddenSync(el, win)) || tag === 'template';
      const nowHidden = ancestorHidden || selfHidden;
      if (onlyVisible && nowHidden) return;
      for (const child of el.childNodes) {
        walk(child, nowHidden);
      }
    }

    const startHidden = rootNode.nodeType === 1 ? getPassiveHiddenState(rootNode, win, cache).isHidden : false;
    walk(rootNode, startHidden);
    const combined = parts.join(' ');
    const checked = checkMarkerHitsInText(combined, markers);
    hits.primaryMarker = checked.primaryMarker;
    hits.endMarkerLabel = checked.endMarkerLabel;
    hits.exactEndMarker = checked.exactEndMarker;
    return { charLen, markerHits: hits };
  }

  function querySelectorCountsInRoot(root, win, hiddenCache, { isWholeDocument = false } = {}) {
    const scope = root || null;
    if (!scope || typeof scope.querySelectorAll !== 'function') {
      const zero = {
        articleConversationTurn: 0,
        anyConversationTurn: 0,
        dataMessageAuthorRole: 0,
        dataMessageId: 0,
        dataTurnAttr: 0,
        mainArticle: 0,
        markdownOrPreWrap: 0,
        messageTestIdAny: 0,
        dataTestIdUserOrAssistant: 0,
        userMessageBubble: 0,
        userMessageHasPrompt: 0,
        chatgptAssistantResponse: 0,
        assistantResponseBody: 0,
      };
      return { total: { ...zero }, visible: { ...zero }, hiddenCount: { ...zero }, elements: {} };
    }

    function filterScope(sel, dedupNested = false) {
      const raw = Array.from(scope.querySelectorAll(sel)).filter((el) => {
        if (!notInSidebar(el)) return false;
        if (isWholeDocument && typeof el.closest === 'function') {
          const m = el.closest('main');
          if (m && !notInSidebar(m)) return false;
        }
        return true;
      });
      const list = dedupNested ? raw.filter((el) => !raw.some((other) => other !== el && other.contains(el))) : raw;
      const vis = [];
      let hid = 0;
      for (const el of list) {
        if (getPassiveHiddenState(el, win, hiddenCache).isHidden) {
          hid += 1;
        } else {
          vis.push(el);
        }
      }
      return { all: list, visible: vis, hidden: hid };
    }

    const sets = {
      articleConversationTurn: filterScope('article[data-testid^="conversation-turn-"]'),
      anyConversationTurn: filterScope('[data-testid^="conversation-turn-"]'),
      dataMessageAuthorRole: filterScope('[data-message-author-role]', true),
      dataMessageId: filterScope('[data-message-id]'),
      dataTurnAttr: filterScope('[data-turn], [data-turn-id]'),
      mainArticle: filterScope('article'),
      markdownOrPreWrap: filterScope('.markdown, .whitespace-pre-wrap'),
      messageTestIdAny: filterScope('[data-testid*="message" i], [data-testid*="turn" i]'),
      dataTestIdUserOrAssistant: filterScope('[data-testid*="user" i], [data-testid*="assistant" i]'),
      userMessageBubble: filterScope('[data-user-message-bubble]', true),
      userMessageHasPrompt: filterScope('[data-user-message-has-prompt]', true),
      chatgptAssistantResponse: filterScope('[data-chatgpt-assistant-response]', true),
      assistantResponseBody: filterScope('[data-response-body]', true),
    };

    const total = {};
    const visible = {};
    const hiddenCount = {};
    for (const [k, v] of Object.entries(sets)) {
      total[k] = v.all.length;
      visible[k] = v.visible.length;
      hiddenCount[k] = v.hidden;
    }
    return { total, visible, hiddenCount, sets };
  }

  function analyzeMainContainers(doc, win, hiddenCache, composerEl, markers = DEFAULT_DIAG_MARKERS) {
    const mains = Array.from(doc.querySelectorAll('main'));
    if (mains.length === 0) {
      return {
        mainContainersCount: 0,
        selectedMainIndex: null,
        selectedMainEl: doc.body || doc,
        mainContainers: [],
      };
    }

    const descriptors = mains.map((m, idx) => {
      const inSidebar = Boolean(m.closest('nav, aside'));
      const hid = getPassiveHiddenState(m, win, hiddenCache);
      const containsComposer = Boolean(composerEl && m.contains(composerEl));
      const counts = querySelectorCountsInRoot(m, win, hiddenCache);
      const visTurnCandidates =
        counts.visible.articleConversationTurn +
        counts.visible.anyConversationTurn +
        counts.visible.dataMessageAuthorRole +
        counts.visible.userMessageBubble;
      const visAnyCandidates =
        counts.visible.articleConversationTurn +
        counts.visible.anyConversationTurn +
        counts.visible.dataMessageAuthorRole +
        counts.visible.userMessageBubble +
        counts.visible.dataMessageId +
        counts.visible.dataTurnAttr +
        counts.visible.mainArticle +
        counts.visible.markdownOrPreWrap +
        counts.visible.messageTestIdAny;
      const totAnyCandidates =
        counts.total.articleConversationTurn +
        counts.total.anyConversationTurn +
        counts.total.dataMessageAuthorRole +
        counts.total.userMessageBubble +
        counts.total.dataMessageId +
        counts.total.dataTurnAttr +
        counts.total.mainArticle +
        counts.total.markdownOrPreWrap +
        counts.total.messageTestIdAny;
      const visStats = measureNonSidebarTextAndMarkers(m, win, hiddenCache, {
        onlyVisible: true,
        skipFormsAndUi: true,
        markers,
      });
      const allStats = measureNonSidebarTextAndMarkers(m, win, hiddenCache, {
        onlyVisible: false,
        skipFormsAndUi: false,
        markers,
      });

      const score =
        (inSidebar ? -1000 : 0) +
        (visTurnCandidates > 0 ? 100 : 0) +
        (!hid.isHidden ? 20 : 0) +
        (containsComposer ? 10 : 0) +
        (visAnyCandidates > 0 ? 5 : 0) +
        (visStats.charLen > 0 ? 1 : 0);

      return {
        index: idx,
        id: m.id ? String(m.id).slice(0, 48) : null,
        inSidebar,
        isHidden: hid.isHidden,
        hiddenReasons: hid.hiddenReasons,
        containsComposer,
        visibleTurnCandidateCount: visTurnCandidates,
        visibleCandidateCount: visAnyCandidates,
        totalCandidateCount: totAnyCandidates,
        visibleNonUiTextCharLen: visStats.charLen,
        markerHits: allStats.markerHits,
        score,
        _el: m,
      };
    });

    const nonSidebarMains = descriptors.filter((d) => !d.inSidebar);
    const pool = nonSidebarMains.length > 0 ? nonSidebarMains : descriptors;
    let best = pool[0];
    for (const d of pool) {
      if (d.score > best.score) best = d;
    }

    return {
      mainContainersCount: mains.length,
      selectedMainIndex: best.index,
      selectedMainEl: best._el,
      mainContainers: descriptors.map(({ _el, score, ...pub }) => pub),
    };
  }

  function sanitizeNodeSummary(el, win, hiddenCache) {
    const tag = el.tagName ? el.tagName.toLowerCase() : 'node';
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 8)
      : [];
    const dataAttrNames = el.getAttributeNames
      ? el.getAttributeNames().filter((n) => n.startsWith('data-')).slice(0, 12)
      : [];
    const hid = getPassiveHiddenState(el, win, hiddenCache);
    const ariaLabelRaw = el.getAttribute?.('aria-label') || '';
    return {
      tag,
      id: el.id ? String(el.id).slice(0, 48) : null,
      isHidden: hid.isHidden,
      hiddenReasons: hid.hiddenReasons,
      role: el.getAttribute?.('role') || null,
      dataTestId: el.getAttribute?.('data-testid') ? String(el.getAttribute('data-testid')).slice(0, 80) : null,
      dataMessageAuthorRole: el.getAttribute?.('data-message-author-role') || null,
      hasDataMessageId: Boolean(el.getAttribute?.('data-message-id')),
      dataTurn: el.getAttribute?.('data-turn') || null,
      hasDataTurnId: Boolean(el.getAttribute?.('data-turn-id')),
      ariaLabel: ariaLabelRaw ? ariaLabelRaw.slice(0, 64) : null,
      dir: el.getAttribute?.('dir') || null,
      hiddenAttr: Boolean(el.hidden || el.hasAttribute?.('hidden')),
      ariaHidden: el.getAttribute?.('aria-hidden') || null,
      classTokens: cls,
      dataAttrNames,
    };
  }

  function inspectCandidateStructures(doc, win, hiddenCache, selectedMainEl, mainContainersInfo, docCounts, markers = DEFAULT_DIAG_MARKERS) {
    const candidateMap = new Map();
    const recordCandidate = (el, via) => {
      if (!el || el.nodeType !== 1 || !notInSidebar(el)) return;
      if (!candidateMap.has(el)) {
        if (candidateMap.size >= 20) return;
        candidateMap.set(el, new Set());
      }
      candidateMap.get(el).add(via);
    };

    const keyToLabel = [
      ['markdownOrPreWrap', 'markdownOrPreWrap'],
      ['anyConversationTurn', 'anyConversationTurn'],
      ['dataMessageAuthorRole', 'dataMessageAuthorRole'],
      ['userMessageBubble', 'userMessageBubble'],
      ['chatgptAssistantResponse', 'chatgptAssistantResponse'],
      ['assistantResponseBody', 'assistantResponseBody'],
      ['dataMessageId', 'dataMessageId'],
      ['dataTurnAttr', 'dataTurnAttr'],
      ['mainArticle', 'mainArticle'],
      ['messageTestIdAny', 'messageTestIdAny'],
      ['dataTestIdUserOrAssistant', 'dataTestIdUserOrAssistant'],
    ];

    // If markers exist anywhere outside sidebar, prioritize finding deepest non-sidebar element holding marker first
    if (doc.body && (markers.primaryMarker || markers.exactEndMarker)) {
      const roots = selectedMainEl && selectedMainEl !== doc.body ? [selectedMainEl, doc.body] : [doc.body];
      const seenScan = new Set();
      for (const scanRoot of roots) {
        const candidates = Array.from(scanRoot.querySelectorAll('div, section, article, p, pre, span, code, li'))
          .filter((el) => {
            if (seenScan.has(el)) return false;
            seenScan.add(el);
            return notInSidebar(el) && !el.closest('script, style, template, noscript');
          })
          .slice(0, 1500);
        for (const el of candidates) {
          if (candidateMap.size >= 8) break;
          const txt = el.textContent || '';
          const hits = checkMarkerHitsInText(txt, markers);
          if (!hits.primaryMarker && !hits.exactEndMarker) continue;
          const hasChildWithSameHit = Array.from(el.children || []).some((ch) => {
            const chHits = checkMarkerHitsInText(ch.textContent || '', markers);
            return (hits.primaryMarker && chHits.primaryMarker) || (hits.exactEndMarker && chHits.exactEndMarker);
          });
          if (!hasChildWithSameHit) {
            recordCandidate(el, 'markerContainer');
          }
        }
      }
    }

    for (const [k, label] of keyToLabel) {
      for (const el of docCounts.sets[k]?.all || []) {
        recordCandidate(el, label);
      }
    }

    const summarizeSiblingNode = (sib) => {
      if (!sib || sib.nodeType !== 1 || !notInSidebar(sib)) return null;
      const sSum = sanitizeNodeSummary(sib, win, hiddenCache);
      return {
        tag: sSum.tag,
        role: sSum.role,
        dataTestId: sSum.dataTestId,
        dataMessageAuthorRole: sSum.dataMessageAuthorRole,
        dataAttrNames: sSum.dataAttrNames.slice(0, 8),
        classTokens: sSum.classTokens.slice(0, 4),
      };
    };

    const mainList = Array.from(doc.querySelectorAll('main'));
    const out = [];
    let cIdx = 0;
    for (const [el, viaSet] of candidateMap.entries()) {
      const parentMain = typeof el.closest === 'function' ? el.closest('main') : null;
      const mainIndex = parentMain ? mainList.indexOf(parentMain) : null;
      const summary = sanitizeNodeSummary(el, win, hiddenCache);
      const ancestors = [];
      let cur = el.parentElement;
      while (cur && cur.nodeType === 1 && cur !== doc.documentElement && ancestors.length < 10) {
        const aSum = sanitizeNodeSummary(cur, win, hiddenCache);
        ancestors.push({
          tag: aSum.tag,
          id: aSum.id,
          role: aSum.role,
          dataTestId: aSum.dataTestId,
          dataTurn: aSum.dataTurn,
          dataMessageAuthorRole: aSum.dataMessageAuthorRole,
          hasDataMessageId: aSum.hasDataMessageId,
          isHidden: aSum.isHidden,
          classTokens: aSum.classTokens.slice(0, 6),
          dataAttrNames: aSum.dataAttrNames.slice(0, 10),
        });
        cur = cur.parentElement;
      }
      const siblingsSummary = [];
      for (const sib of [el.previousElementSibling, el.nextElementSibling, el.parentElement?.previousElementSibling, el.parentElement?.nextElementSibling]) {
        const s = summarizeSiblingNode(sib);
        if (s) siblingsSummary.push(s);
      }
      out.push({
        candidateIndex: cIdx++,
        matchedVia: Array.from(viaSet),
        inSelectedMain: Boolean(selectedMainEl && (el === selectedMainEl || selectedMainEl.contains(el))),
        mainIndex: mainIndex >= 0 ? mainIndex : null,
        inSidebar: false,
        isHidden: summary.isHidden,
        hiddenReasons: summary.hiddenReasons,
        tag: summary.tag,
        id: summary.id,
        textCharLen: normalizeText(el.textContent || '').length,
        markerHits: checkMarkerHitsInText(el.textContent || '', markers),
        semanticAttrs: {
          role: summary.role,
          dataTestId: summary.dataTestId,
          dataMessageAuthorRole: summary.dataMessageAuthorRole,
          hasDataMessageId: summary.hasDataMessageId,
          dataTurn: summary.dataTurn,
          hasDataTurnId: summary.hasDataTurnId,
          ariaLabel: summary.ariaLabel,
          dir: summary.dir,
          hiddenAttr: summary.hiddenAttr,
          ariaHidden: summary.ariaHidden,
          classTokens: summary.classTokens,
          dataAttrNames: summary.dataAttrNames,
        },
        ancestors,
        siblingsSummary,
      });
    }
    return out;
  }

  function detectLoadingIndicators(doc, mainEl) {
    const readyState = String(doc.readyState || 'unknown');
    const readyStateComplete = readyState === 'complete';
    const root = mainEl || doc.body || doc;
    const spinnerCount = Array.from(
      doc.querySelectorAll('[role="progressbar"], [aria-busy="true"], .animate-spin, [data-testid*="loading" i], [data-testid*="spinner" i]')
    ).filter(notInSidebar).length;
    const skeletonCount = Array.from(
      root.querySelectorAll('.animate-pulse, [class*="skeleton" i], [data-testid*="skeleton" i]')
    ).filter(notInSidebar).length;

    let loadingTextCount = 0;
    let errorBannerCount = 0;
    const candidateTextNodes = [
      ...Array.from(root.querySelectorAll('[role="status"], [role="alert"], [data-testid*="error" i]')).filter(notInSidebar),
      ...Array.from(root.querySelectorAll('p, div, span, h1, h2, h3'))
        .filter((el) => notInSidebar(el) && (!el.children || el.children.length <= 2))
        .slice(0, 250),
    ];
    for (const el of candidateTextNodes) {
      if (
        el.closest('[contenteditable="true"], #prompt-textarea, [data-testid^="conversation-turn-"], [data-message-author-role], [data-user-message-bubble]')
      ) {
        continue;
      }
      if (el.children && el.children.length > 2) continue;
      const txt = normalizeText(el.textContent || '');
      if (!txt || txt.length > 140) continue;
      if (LOADING_TEXT_RE.test(txt)) loadingTextCount += 1;
      if (ERROR_BANNER_TEXT_RE.test(txt)) errorBannerCount += 1;
    }

    return {
      readyState,
      readyStateComplete,
      spinnerCount,
      skeletonCount,
      loadingTextCount,
      errorBannerCount,
      isLoading: Boolean(!readyStateComplete || spinnerCount > 0 || skeletonCount > 0 || loadingTextCount > 0),
    };
  }

  function pickCombinedTurnCandidates(sets) {
    const tiers = [
      { key: 'articleConversationTurn', name: 'article_conversation_turn' },
      { key: 'anyConversationTurn', name: 'any_conversation_turn' },
      { key: 'dataMessageAuthorRole', name: 'data_message_author_role' },
      { key: 'userMessageBubble', name: 'user_message_bubble' },
      { key: 'chatgptAssistantResponse', name: 'chatgpt_assistant_response' },
      { key: 'assistantResponseBody', name: 'assistant_response_body' },
    ];
    const kept = [];
    const contributedStrategies = new Set();
    const hiddenEls = new Set();

    for (const tier of tiers) {
      const bucket = sets[tier.key];
      if (!bucket) continue;
      for (const el of bucket.all || []) {
        if (!bucket.visible.includes(el)) hiddenEls.add(el);
      }
      for (const el of bucket.visible || []) {
        if (kept.some((existing) => existing === el || existing.contains(el))) {
          continue;
        }
        for (let i = kept.length - 1; i >= 0; i -= 1) {
          if (el.contains(kept[i])) kept.splice(i, 1);
        }
        kept.push(el);
        contributedStrategies.add(tier.name);
      }
    }

    if (kept.length === 0) {
      return { els: [], strategy: 'none', hiddenUniqueCount: hiddenEls.size };
    }

    kept.sort((a, b) => {
      if (a === b) return 0;
      if (typeof a.compareDocumentPosition === 'function') {
        const pos = a.compareDocumentPosition(b);
        if (pos & 4) return -1;
        if (pos & 2) return 1;
      }
      return 0;
    });

    const strategy =
      contributedStrategies.size === 1
        ? Array.from(contributedStrategies)[0]
        : 'multi_semantic_turns';
    return { els: kept, strategy, hiddenUniqueCount: hiddenEls.size };
  }

  function selectTurnCandidates(doc, win, mainEl, hiddenCache) {
    const selectedCounts = querySelectorCountsInRoot(mainEl || doc.body || doc, win, hiddenCache);
    const docCounts = querySelectorCountsInRoot(doc, win, hiddenCache, { isWholeDocument: true });

    const inSelected = pickCombinedTurnCandidates(selectedCounts.sets);
    let turnEls = inSelected.els;
    let selectedStrategy = inSelected.strategy;
    let extractedOutsideSelectedMain = false;
    let hiddenTurnCandidatesSkipped = inSelected.hiddenUniqueCount;

    if (turnEls.length === 0) {
      const inDoc = pickCombinedTurnCandidates(docCounts.sets);
      if (inDoc.els.length > 0) {
        turnEls = inDoc.els;
        selectedStrategy = inDoc.strategy;
        extractedOutsideSelectedMain = true;
        hiddenTurnCandidatesSkipped = inDoc.hiddenUniqueCount;
      }
    }

    return {
      turnEls,
      selectedStrategy,
      extractedOutsideSelectedMain,
      hiddenTurnCandidatesSkipped,
      selectorCandidateCounts: { ...selectedCounts.visible },
      documentVsContainerCounts: {
        selectedContainer: {
          total: selectedCounts.total,
          visible: selectedCounts.visible,
          hiddenCount: selectedCounts.hiddenCount,
        },
        documentNonSidebar: {
          total: docCounts.total,
          visible: docCounts.visible,
          hiddenCount: docCounts.hiddenCount,
        },
      },
      docCounts,
    };
  }

  function analyzeEmptyAndUnextractedDom(doc, win, mainEl, turnEls, hiddenCache) {
    const scope = mainEl || doc.body;
    const explicitEmptyEls = Array.from(
      scope.querySelectorAll(
        '[data-testid="empty-conversation"], [data-testid="empty-state"], [data-empty-room="true"], [data-testid="starter-prompts"], [data-testid="conversation-empty-state"]'
      )
    ).filter((el) => notInSidebar(el) && !getPassiveHiddenState(el, win, hiddenCache).isHidden);

    const turnSet = new Set(turnEls || []);
    const emptySet = new Set(explicitEmptyEls);
    let emptyStateTextMatches = 0;
    let unextractedMainTextCharLen = 0;
    let unextractedMainBlockCount = 0;
    let hiddenMainTextCharLen = 0;

    function walkUnextracted(node, ancestorHidden) {
      if (!node) return;
      if (node.nodeType === 3 /* TEXT_NODE */) {
        const clean = normalizeText(node.nodeValue || '');
        if (!clean) return;
        if (ancestorHidden) {
          hiddenMainTextCharLen += clean.length;
          return;
        }
        if (!EMPTY_STATE_TEXT_RE.test(clean) && !LOADING_TEXT_RE.test(clean) && !ERROR_BANNER_TEXT_RE.test(clean)) {
          unextractedMainTextCharLen += clean.length;
          unextractedMainBlockCount += 1;
        }
        return;
      }
      if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
      const el = node;
      if (turnSet.has(el) || emptySet.has(el)) return;
      const tag = el.tagName.toLowerCase();
      const roleAttr = el.getAttribute('role') || '';
      const testIdAttr = el.getAttribute('data-testid') || '';
      const clsAttr = typeof el.className === 'string' ? el.className : '';
      if (
        tag === 'nav' ||
        tag === 'aside' ||
        tag === 'header' ||
        tag === 'footer' ||
        tag === 'form' ||
        tag === 'button' ||
        tag === 'svg' ||
        tag === 'script' ||
        tag === 'style' ||
        tag === 'noscript' ||
        el.id === 'prompt-textarea' ||
        el.getAttribute('contenteditable') === 'true' ||
        el.classList?.contains('animate-pulse') ||
        el.classList?.contains('animate-spin') ||
        roleAttr === 'toolbar' ||
        roleAttr === 'progressbar' ||
        roleAttr === 'status' ||
        roleAttr === 'alert' ||
        el.getAttribute('aria-busy') === 'true' ||
        /skeleton/i.test(clsAttr) ||
        /loading|spinner|skeleton/i.test(testIdAttr)
      ) {
        return;
      }
      const nowHidden = ancestorHidden || Boolean(isSelfHiddenSync(el, win)) || tag === 'template';
      if (!el.children || el.children.length === 0) {
        const clean = normalizeText(el.textContent || '');
        if (!clean) return;
        if (nowHidden) {
          hiddenMainTextCharLen += clean.length;
          return;
        }
        if (EMPTY_STATE_TEXT_RE.test(clean)) {
          emptyStateTextMatches += 1;
          return;
        }
        if (LOADING_TEXT_RE.test(clean) || ERROR_BANNER_TEXT_RE.test(clean)) {
          return;
        }
        unextractedMainTextCharLen += clean.length;
        unextractedMainBlockCount += 1;
        return;
      }
      for (const child of el.childNodes) {
        walkUnextracted(child, nowHidden);
      }
    }

    const turnList = Array.isArray(turnEls) ? turnEls : [];
    if (scope) {
      const startHidden = scope.nodeType === 1 ? getPassiveHiddenState(scope, win, hiddenCache).isHidden : false;
      walkUnextracted(scope, startHidden);
    }

    const notInsideTurn = (el) => !turnList.some((t) => t === el || t.contains(el));
    const docScope = doc.body || scope || doc;
    const rawUnextractedMd = Array.from(docScope.querySelectorAll('.markdown, .whitespace-pre-wrap, [data-markdown-text-style]'))
      .filter((el) =>
        notInSidebar(el) &&
        !el.closest('script, style, template, noscript, #prompt-textarea, [contenteditable="true"]') &&
        notInsideTurn(el) &&
        !getPassiveHiddenState(el, win, hiddenCache).isHidden
      );
    const unextractedMarkdownOrPreWrapCount = rawUnextractedMd.filter(
      (el) => !rawUnextractedMd.some((other) => other !== el && other.contains(el))
    ).length;

    const rawUnextractedAttrTurns = Array.from(
      docScope.querySelectorAll('[data-testid^="conversation-turn-"], [data-message-author-role], [data-user-message-bubble], [data-chatgpt-assistant-response], [data-response-body], [data-message-id]')
    ).filter((el) =>
      notInSidebar(el) &&
      !el.closest('script, style, template, noscript') &&
      notInsideTurn(el) &&
      !getPassiveHiddenState(el, win, hiddenCache).isHidden
    );
    const unextractedTurnAttrCount = rawUnextractedAttrTurns.filter(
      (el) => !rawUnextractedAttrTurns.some((other) => other !== el && other.contains(el))
    ).length;

    return {
      emptyStateSelectorCount: explicitEmptyEls.length,
      emptyStateTextMatches,
      emptyRoomIndicatorDetected: explicitEmptyEls.length > 0 || emptyStateTextMatches > 0,
      unextractedMainTextCharLen,
      unextractedMainBlockCount,
      hiddenMainTextCharLen,
      unextractedMarkdownOrPreWrapCount,
      unextractedTurnAttrCount,
    };
  }

  function computePayloadVerification(
    turns = [],
    { markers = DEFAULT_DIAG_MARKERS, referencePayload = null, referenceSha256 = null } = {}
  ) {
    const list = Array.isArray(turns) ? turns : [];
    let userTurnsCount = 0;
    let assistantTurnsCount = 0;
    let unknownRoleTurnsCount = 0;
    let codeBlocksCount = 0;
    let hasNonAsciiUnicode = false;
    const assistantRoleSources = new Set();
    const userTurnEvaluations = [];

    const refNorm = typeof referencePayload === 'string' && referencePayload.length > 0 ? normalizeText(referencePayload) : null;
    const hasReference = Boolean(refNorm || (typeof referenceSha256 === 'string' && /^[a-f0-9]{64}$/i.test(referenceSha256)));

    for (let idx = 0; idx < list.length; idx += 1) {
      const t = list[idx];
      const text = String(t.text || '');
      const turnIdx = Number.isInteger(t.turnIndex) ? t.turnIndex : idx;
      const tCodeCount = Array.isArray(t.codeBlocks) ? t.codeBlocks.length : 0;
      const tHasUnicode = /[^\x00-\x7f]/.test(text);
      codeBlocksCount += tCodeCount;
      if (tHasUnicode) hasNonAsciiUnicode = true;

      if (t.role === 'user') {
        userTurnsCount += 1;
        const m = checkMarkerHitsInText(text, markers);
        const hasAllTargetFeatures = Boolean(
          m.primaryMarker && m.exactEndMarker && tCodeCount > 0 && tHasUnicode
        );
        const isShortMarkerOnly = Boolean(
          m.primaryMarker && !m.endMarkerLabel && !m.exactEndMarker && tCodeCount === 0 && text.length <= 64
        );
        let exactRefMatch = false;
        if (hasReference) {
          if (refNorm !== null && normalizeText(text) === refNorm) {
            exactRefMatch = true;
          } else if (
            referenceSha256 &&
            typeof t.textSha256 === 'string' &&
            t.textSha256.toLowerCase() === String(referenceSha256).toLowerCase()
          ) {
            exactRefMatch = true;
          }
        }
        userTurnEvaluations.push({
          turnIndex: turnIdx,
          roleSource: t.roleSource || null,
          charLen: text.length,
          hasPrimaryMarker: m.primaryMarker,
          hasEndMarkerLabel: m.endMarkerLabel,
          hasExactEndMarker: m.exactEndMarker,
          codeBlocksCount: tCodeCount,
          hasNonAsciiUnicode: tHasUnicode,
          hasAllTargetFeatures,
          isShortMarkerOnly,
          exactReferenceMatch: exactRefMatch,
        });
      } else if (t.role === 'assistant') {
        assistantTurnsCount += 1;
        if (typeof t.roleSource === 'string' && t.roleSource) {
          assistantRoleSources.add(t.roleSource);
        }
      } else {
        unknownRoleTurnsCount += 1;
      }
    }

    const matchedPrimaryTurnIndices = userTurnEvaluations
      .filter((u) => u.hasPrimaryMarker)
      .map((u) => u.turnIndex);
    const anyUserPrimary = userTurnEvaluations.some((u) => u.hasPrimaryMarker);
    const anyUserEndLabel = userTurnEvaluations.some((u) => u.hasEndMarkerLabel);
    const anyUserExactEnd = userTurnEvaluations.some((u) => u.hasExactEndMarker);
    const anyUserCode = userTurnEvaluations.some((u) => u.codeBlocksCount > 0);
    const anyUserUnicode = userTurnEvaluations.some((u) => u.hasNonAsciiUnicode);

    const singleTurnAllFeatures = userTurnEvaluations.find((u) => u.hasAllTargetFeatures) || null;
    const singleTurnAllFeaturesPresent = Boolean(singleTurnAllFeatures);
    const featuresSplitAcrossTurns = Boolean(
      !singleTurnAllFeaturesPresent &&
      userTurnEvaluations.length > 1 &&
      (anyUserPrimary || anyUserExactEnd) &&
      ((anyUserPrimary && anyUserExactEnd) || (anyUserPrimary && anyUserCode) || (anyUserPrimary && anyUserUnicode))
    );
    const shortMarkerOnlyDetected = Boolean(
      !singleTurnAllFeaturesPresent &&
      !featuresSplitAcrossTurns &&
      userTurnEvaluations.some((u) => u.isShortMarkerOnly) &&
      !anyUserExactEnd &&
      !anyUserEndLabel
    );

    const exactMatchedTurn = userTurnEvaluations.find((u) => u.exactReferenceMatch) || null;
    const referenceComparison = {
      referenceProvided: hasReference,
      referenceSha256: referenceSha256 ? String(referenceSha256).toLowerCase() : null,
      matchedTurnIndex: exactMatchedTurn ? exactMatchedTurn.turnIndex : null,
      exactMatch: Boolean(exactMatchedTurn),
      status: hasReference
        ? (exactMatchedTurn ? 'EXACT_REFERENCE_MATCH' : 'REFERENCE_NOT_FOUND_IN_INSPECTED_TURNS')
        : 'NO_REFERENCE_PAYLOAD_PROVIDED',
    };

    // Element presence alone is NOT full payload equality: both single-turn features AND exact reference match on the SAME turn are required
    const fullTestPayloadProven = Boolean(
      singleTurnAllFeatures &&
      exactMatchedTurn &&
      singleTurnAllFeatures.turnIndex === exactMatchedTurn.turnIndex
    );

    let payloadStatus = 'not_found_in_inspected_dom_scope';
    if (list.length > 0) {
      if (fullTestPayloadProven) payloadStatus = 'single_turn_reference_matched';
      else if (singleTurnAllFeaturesPresent && hasReference) payloadStatus = 'single_turn_reference_mismatch';
      else if (singleTurnAllFeaturesPresent) payloadStatus = 'single_turn_features_present_uncompared';
      else if (featuresSplitAcrossTurns) payloadStatus = 'features_split_across_turns_not_matched';
      else if (shortMarkerOnlyDetected) payloadStatus = 'short_marker_only_in_inspected_dom_scope';
      else if (anyUserPrimary || anyUserExactEnd) payloadStatus = 'partial_features_in_inspected_dom_scope';
      else payloadStatus = 'turns_present_no_target_marker_in_scope';
    }

    const scopeHonestyNote = fullTestPayloadProven
      ? 'Payload acuan cocok penuh pada satu user turn di dalam cakupan DOM yang diperiksa.'
      : 'Payload lengkap belum ditemukan atau belum terverifikasi terhadap payload acuan dalam cakupan DOM yang diperiksa (bukan bukti bahwa pesan tidak pernah ada).';

    return {
      turnsCount: list.length,
      userTurnsCount,
      assistantTurnsCount,
      unknownRoleTurnsCount,
      assistantRoleDetected: assistantTurnsCount > 0,
      assistantRoleSources: Array.from(assistantRoleSources),
      liveAssistantDomValidated: false,
      singleUserTurnFeaturePresence: {
        matchedPrimaryMarkerTurnIndices: matchedPrimaryTurnIndices.slice(0, 20),
        singleTurnAllFeaturesPresent,
        singleTurnMatchTurnIndex: singleTurnAllFeatures ? singleTurnAllFeatures.turnIndex : null,
        shortMarkerOnlyDetected,
        featuresSplitAcrossTurns,
        userTurnCountEvaluated: userTurnEvaluations.length,
        userTurnSummaries: userTurnEvaluations.slice(0, 30),
      },
      aggregateInformationalOnly: {
        anyTurnPrimaryMarkerFound: list.some((t) => checkMarkerHitsInText(t.text, markers).primaryMarker),
        anyTurnEndMarkerLabelFound: list.some((t) => checkMarkerHitsInText(t.text, markers).endMarkerLabel),
        anyTurnExactEndMarkerFound: list.some((t) => checkMarkerHitsInText(t.text, markers).exactEndMarker),
        anyTurnCodeBlocksTotal: codeBlocksCount,
        anyTurnHasNonAsciiUnicode: hasNonAsciiUnicode,
      },
      referenceComparison,
      fullTestPayloadProven,
      payloadStatus,
      scopeHonestyNote,
    };
  }

  function computeMarkerPresence(doc, win, hiddenCache, selectedMainEl, turns = [], markers = DEFAULT_DIAG_MARKERS) {
    const nonSidebarDoc = measureNonSidebarTextAndMarkers(doc.body || doc, win, hiddenCache, { markers });
    const mainAll = measureNonSidebarTextAndMarkers(selectedMainEl, win, hiddenCache, { markers });
    const mainVisible = measureNonSidebarTextAndMarkers(selectedMainEl, win, hiddenCache, {
      onlyVisible: true,
      markers,
    });
    const hiddenNonSidebar = measureNonSidebarTextAndMarkers(doc.body || doc, win, hiddenCache, {
      onlyHidden: true,
      markers,
    });
    const skipSelected = selectedMainEl && selectedMainEl !== doc.body ? new Set([selectedMainEl]) : null;
    const outsideMain = skipSelected
      ? measureNonSidebarTextAndMarkers(doc.body || doc, win, hiddenCache, {
          skipElementsSet: skipSelected,
          markers,
        })
      : { charLen: 0, markerHits: { primaryMarker: false, endMarkerLabel: false, exactEndMarker: false } };
    const turnsCombined = (turns || []).map((t) => String(t.text || '')).join('\n');
    const turnsHits = checkMarkerHitsInText(turnsCombined, markers);

    return {
      markersChecked: [markers.primaryMarker, markers.endMarkerLabel, markers.exactEndMarker],
      nonSidebarDocument: nonSidebarDoc.markerHits,
      selectedMainAll: mainAll.markerHits,
      selectedMainVisible: mainVisible.markerHits,
      outsideSelectedMainNonSidebar: outsideMain.markerHits,
      hiddenElementsNonSidebar: hiddenNonSidebar.markerHits,
      extractedTurns: turnsHits,
    };
  }

  function collectPassivePageDiagnostics(doc, win, {
    expectedProjectUrlId,
    expectedRoomId,
    expectedOrigin = 'https://chatgpt.com',
    extractedTurnsCount = null,
    turns = [],
    mainInfo = null,
    candidateInfo = null,
    loadingInfo = null,
    emptyAndUnextracted = null,
    hiddenCache = null,
    markers = DEFAULT_DIAG_MARKERS,
  }) {
    const urlInfo = parseRoomUrl(win.location.href, expectedOrigin, expectedProjectUrlId);
    if (
      !urlInfo.valid ||
      urlInfo.projectUrlId !== String(expectedProjectUrlId || '').toLowerCase() ||
      urlInfo.roomId !== String(expectedRoomId || '').toLowerCase()
    ) {
      return { ok: false, reason: 'ROOM_OR_PROJECT_MISMATCH' };
    }

    const cache = hiddenCache || new Map();
    const composerEl = findComposerElement(doc);
    const mains = mainInfo || analyzeMainContainers(doc, win, cache, composerEl, markers);
    const mainEl = mains.selectedMainEl;
    const documentTitle = doc.title || '';
    const isLoginOrChallenge = Boolean(
      doc.querySelector('form[action*="login"], input[name="password"]') ||
      /just a moment|verify you are human|attention required/i.test(documentTitle) ||
      doc.querySelector('#challenge-running, #challenge-stage, iframe[src*="challenges.cloudflare.com"]')
    );
    const loading = loadingInfo || detectLoadingIndicators(doc, mainEl);
    const cand = candidateInfo || selectTurnCandidates(doc, win, mainEl, cache);
    const emptyInfo = emptyAndUnextracted || analyzeEmptyAndUnextractedDom(doc, win, mainEl, cand.turnEls, cache);
    const candidateStructures = inspectCandidateStructures(
      doc,
      win,
      cache,
      mainEl,
      mains,
      cand.docCounts,
      markers
    );
    const markerPresence = computeMarkerPresence(doc, win, cache, mainEl, turns, markers);

    return {
      ok: true,
      actualUrl: win.location.href,
      roomId: urlInfo.roomId,
      projectUrlId: urlInfo.projectUrlId,
      documentTitle,
      readyState: loading.readyState,
      visibilityState: doc.visibilityState || 'unknown',
      documentHasFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : false,
      mainElementFound: mains.mainContainersCount > 0,
      mainContainersCount: mains.mainContainersCount,
      selectedMainIndex: mains.selectedMainIndex,
      mainContainers: mains.mainContainers,
      composerFound: Boolean(composerEl),
      isLoginOrChallenge,
      loadingIndicators: {
        isLoading: loading.isLoading,
        readyStateComplete: loading.readyStateComplete,
        spinnerCount: loading.spinnerCount,
        skeletonCount: loading.skeletonCount,
        loadingTextCount: loading.loadingTextCount,
        errorBannerCount: loading.errorBannerCount,
      },
      selectorCandidateCounts: cand.selectorCandidateCounts,
      documentVsContainerCounts: cand.documentVsContainerCounts,
      selectedStrategy: cand.selectedStrategy,
      extractedOutsideSelectedMain: cand.extractedOutsideSelectedMain,
      hiddenTurnCandidatesSkipped: cand.hiddenTurnCandidatesSkipped,
      extractedTurnsCount: extractedTurnsCount !== null ? extractedTurnsCount : cand.turnEls.length,
      unextractedMainTextCharLen: emptyInfo.unextractedMainTextCharLen,
      unextractedMainBlockCount: emptyInfo.unextractedMainBlockCount,
      hiddenMainTextCharLen: emptyInfo.hiddenMainTextCharLen,
      unextractedMarkdownOrPreWrapCount: emptyInfo.unextractedMarkdownOrPreWrapCount,
      unextractedTurnAttrCount: emptyInfo.unextractedTurnAttrCount,
      emptyStateSelectorCount: emptyInfo.emptyStateSelectorCount,
      emptyStateTextMatches: emptyInfo.emptyStateTextMatches,
      emptyRoomIndicatorDetected: emptyInfo.emptyRoomIndicatorDetected,
      markerPresence,
      payloadVerification: computePayloadVerification(turns),
      candidateStructures,
    };
  }

  async function extractRoomSnapshot(doc, win, { expectedProjectUrlId, expectedRoomId, expectedOrigin = 'https://chatgpt.com' }) {
    const urlInfo = parseRoomUrl(win.location.href, expectedOrigin, expectedProjectUrlId);
    const documentTitle = doc.title || '';
    const hiddenCache = new Map();
    const composerEl = findComposerElement(doc);
    const mainInfo = analyzeMainContainers(doc, win, hiddenCache, composerEl, DEFAULT_DIAG_MARKERS);
    const mainEl = mainInfo.selectedMainEl;
    const loading = detectLoadingIndicators(doc, mainEl);
    const isLoginOrChallenge = Boolean(
      doc.querySelector('form[action*="login"], input[name="password"]') ||
      /just a moment|verify you are human|attention required/i.test(documentTitle) ||
      doc.querySelector('#challenge-running, #challenge-stage, iframe[src*="challenges.cloudflare.com"]')
    );

    const conflicts = detectConflicts(doc);
    const composer = await readComposerPrivacySafeState(doc);
    const sendBtn = findSendButton(doc);

    if (!urlInfo.valid || urlInfo.projectUrlId !== expectedProjectUrlId || urlInfo.roomId !== expectedRoomId) {
      return {
        ok: false,
        error: 'ROOM_OR_PROJECT_MISMATCH',
        urlInfo,
        documentTitle,
        isLoginOrChallenge,
        conflicts,
        composer,
        turns: [],
      };
    }

    const cand = selectTurnCandidates(doc, win, mainEl, hiddenCache);
    const turnEls = cand.turnEls;

    const turns = [];
    for (let idx = 0; idx < turnEls.length; idx += 1) {
      const el = turnEls[idx];
      const roleEl = el.hasAttribute('data-message-author-role')
        ? el
        : el.querySelector('[data-message-author-role]');
      const bubbleEl = el.hasAttribute('data-user-message-bubble')
        ? el
        : el.querySelector('[data-user-message-bubble]');
      const assistantContainerEl = el.hasAttribute('data-chatgpt-assistant-response')
        ? el
        : el.querySelector('[data-chatgpt-assistant-response]');
      const responseBodyEl = el.hasAttribute('data-response-body')
        ? el
        : el.querySelector('[data-response-body]');
      const attrRole = roleEl?.getAttribute('data-message-author-role')?.trim() || '';
      const hasUserBubbleAttr = Boolean(bubbleEl);
      const hasAssistantAttr = Boolean(assistantContainerEl || responseBodyEl);

      let role = '';
      let roleSource = 'unknown';
      if (attrRole) {
        // Guard against contradictory semantic markup inside one container
        if (hasUserBubbleAttr && attrRole !== 'user') {
          role = 'unknown';
          roleSource = 'conflicting_user_bubble_and_author_role';
        } else if (hasAssistantAttr && attrRole !== 'assistant') {
          role = 'unknown';
          roleSource = 'conflicting_assistant_response_and_author_role';
        } else {
          role = attrRole;
          roleSource = 'data_message_author_role';
        }
      } else if (hasUserBubbleAttr && hasAssistantAttr) {
        role = 'unknown';
        roleSource = 'conflicting_user_bubble_and_assistant_response';
      } else if (hasUserBubbleAttr) {
        role = 'user';
        roleSource = 'data_user_message_bubble';
      } else if (assistantContainerEl) {
        role = 'assistant';
        roleSource = 'data_chatgpt_assistant_response';
      } else if (responseBodyEl) {
        role = 'assistant';
        roleSource = 'data_response_body';
      } else {
        const sr = Array.from(el.querySelectorAll('.sr-only')).map((s) => (s.textContent || '').trim());
        if (sr.some((s) => /you said/i.test(s))) {
          role = 'user';
          roleSource = 'sr_only';
        } else if (sr.some((s) => /chatgpt said/i.test(s))) {
          role = 'assistant';
          roleSource = 'sr_only';
        } else {
          role = 'unknown';
          roleSource = 'unknown';
        }
      }
      const messageId =
        el.getAttribute('data-message-id') ||
        roleEl?.getAttribute('data-message-id') ||
        assistantContainerEl?.getAttribute('data-chatgpt-search-message-ids') ||
        el.querySelector('[data-chatgpt-selection-message-id]')?.getAttribute('data-chatgpt-selection-message-id') ||
        el.querySelector('[data-dil-source-message-id]')?.getAttribute('data-dil-source-message-id') ||
        el.querySelector('[data-dil-message-id]')?.getAttribute('data-dil-message-id') ||
        null;
      const turnTestId = el.getAttribute('data-testid') || null;
      const turnStreaming = Boolean(
        el.querySelector('[data-is-streaming="true"], .result-streaming') ||
        el.getAttribute('data-is-streaming') === 'true'
      );
      const roleScope = roleEl || bubbleEl || responseBodyEl || assistantContainerEl || el;
      const mdNodes = Array.from(roleScope.querySelectorAll('.markdown, .whitespace-pre-wrap, [data-markdown-text-style]')).filter(
        (n) => !getPassiveHiddenState(n, win, hiddenCache).isHidden
      );
      const topMdNodes = mdNodes.filter((n) => !mdNodes.some((other) => other !== n && other.contains(n)));
      const contentRoot = topMdNodes.length === 1 ? topMdNodes[0] : roleScope;
      const extracted = extractFormattedTurn(contentRoot, win);
      const collapseButtons = Array.from(el.querySelectorAll('button'))
        .filter((b) => /^(show more|see more|lihat lebih banyak)$/i.test((b.textContent || '').trim()))
        .map((b) => (b.textContent || '').trim());
      const turnWrapper = typeof el.closest === 'function' ? el.closest('[data-turn-key], [data-virtualized-turn]') : null;
      const wrapperTurnCount = turnWrapper
        ? turnWrapper.querySelectorAll('[data-user-message-bubble], [data-chatgpt-assistant-response], [data-response-body], [data-message-author-role]').length
        : 0;
      const toolbarScope = turnWrapper && wrapperTurnCount <= 1 ? turnWrapper : el;
      const hasCopyToolbar = Boolean(
        toolbarScope.querySelector('[data-testid="copy-turn-action-button"], button[aria-label*="Copy" i], button[aria-label*="Salin" i]')
      );
      const hasFinalResponse = Boolean(
        el.hasAttribute('data-final-response') ||
        assistantContainerEl?.hasAttribute('data-final-response') ||
        el.querySelector('[data-final-response]')
      );
      turns.push({
        turnIndex: idx,
        role,
        roleSource,
        messageId,
        turnTestId,
        streaming: turnStreaming,
        hasCopyToolbar,
        hasFinalResponse,
        hasCollapsedContent: collapseButtons.length > 0,
        collapseButtons,
        text: extracted.text,
        codeBlocks: extracted.codeBlocks,
        charLen: extracted.text.length,
        textSha256: await sha256Hex(extracted.text),
      });
    }

    const emptyAndUnextracted = analyzeEmptyAndUnextractedDom(doc, win, mainEl, turnEls, hiddenCache);
    const domDiagnostics = collectPassivePageDiagnostics(doc, win, {
      expectedProjectUrlId,
      expectedRoomId,
      expectedOrigin,
      extractedTurnsCount: turns.length,
      turns,
      mainInfo,
      candidateInfo: cand,
      loadingInfo: loading,
      emptyAndUnextracted,
      hiddenCache,
      markers: DEFAULT_DIAG_MARKERS,
    });

    return {
      ok: true,
      url: win.location.href,
      roomId: urlInfo.roomId,
      projectUrlId: urlInfo.projectUrlId,
      documentTitle,
      isLoginOrChallenge,
      conflicts,
      domDiagnostics,
      composer,
      sendButton: sendBtn
        ? {
            found: true,
            disabled: Boolean(sendBtn.disabled || sendBtn.getAttribute('aria-disabled') === 'true'),
          }
        : { found: false, disabled: true },
      turnsCount: turns.length,
      turns,
    };
  }

  function computeSnapshotCompleteness(snap, secondPassSnap = null) {
    const reasons = [];
    if (!snap || !snap.ok) {
      return {
        completenessStatus: 'incomplete',
        diagnosisCategory: 'snapshot_invalid',
        isFinalSnapshot: false,
        contentChanging: false,
        incompleteReasons: ['snapshot_invalid'],
      };
    }
    if (snap.conflicts?.isStreaming) {
      reasons.push('streaming_in_progress');
    }
    let contentChanging = false;
    if (secondPassSnap && secondPassSnap.ok) {
      if (secondPassSnap.turnsCount !== snap.turnsCount) {
        contentChanging = true;
      } else {
        for (let i = 0; i < secondPassSnap.turns.length; i += 1) {
          if (secondPassSnap.turns[i].textSha256 !== snap.turns[i]?.textSha256) {
            contentChanging = true;
            break;
          }
        }
      }
      if (contentChanging) {
        reasons.push('content_changing');
      }
      if (secondPassSnap.conflicts?.isStreaming && !reasons.includes('streaming_in_progress')) {
        reasons.push('streaming_in_progress');
      }
    }

    const targetSnap = secondPassSnap && secondPassSnap.ok ? secondPassSnap : snap;
    const turns = targetSnap.turns || [];
    const diag = targetSnap.domDiagnostics || {};
    const loading = diag.loadingIndicators || {};
    const counts = diag.selectorCandidateCounts || {};
    const docVisCounts = diag.documentVsContainerCounts?.documentNonSidebar?.visible || {};

    if (targetSnap.isLoginOrChallenge) {
      reasons.push('login_or_challenge_detected');
    }
    if (diag.readyState && !loading.readyStateComplete) {
      reasons.push(`document_readyState_${diag.readyState}`);
    }
    if (loading.spinnerCount > 0 || loading.skeletonCount > 0 || loading.loadingTextCount > 0) {
      reasons.push('loading_indicator_present');
    }

    if (turns.some((t) => t.streaming)) {
      reasons.push('turn_streaming');
    }
    const lastTurn = turns[turns.length - 1];
    if (lastTurn && lastTurn.role === 'assistant' && !lastTurn.hasCopyToolbar && !lastTurn.hasFinalResponse) {
      reasons.push('missing_end_toolbar');
    }
    if (turns.some((t) => t.hasCollapsedContent)) {
      reasons.push('collapsed_content_unexpanded');
    }

    if (turns.length > 0) {
      if (turns.some((t) => !t.role || t.role === 'unknown')) {
        reasons.push('turn_role_unconfirmed');
      }
      if (turns.every((t) => !normalizeText(t.text))) {
        reasons.push('extracted_turns_empty_text');
      }
      if (
        Math.max(
          counts.anyConversationTurn || 0,
          docVisCounts.anyConversationTurn || 0,
          counts.userMessageBubble || 0,
          docVisCounts.userMessageBubble || 0,
          counts.chatgptAssistantResponse || 0,
          docVisCounts.chatgptAssistantResponse || 0
        ) > turns.length ||
        (diag.unextractedMarkdownOrPreWrapCount || 0) > 0 ||
        (diag.unextractedTurnAttrCount || 0) > 0
      ) {
        reasons.push('partial_turn_extraction');
      }
      if (
        (diag.markerPresence?.nonSidebarDocument?.primaryMarker && !diag.markerPresence?.extractedTurns?.primaryMarker) ||
        (diag.markerPresence?.nonSidebarDocument?.exactEndMarker && !diag.markerPresence?.extractedTurns?.exactEndMarker)
      ) {
        reasons.push('marker_present_in_dom_unextracted');
      }
    } else {
      const anyCandidatePresent =
        Object.values(counts).some((c) => Number(c) > 0) ||
        Object.values(docVisCounts).some((c) => Number(c) > 0);
      if (anyCandidatePresent) {
        reasons.push('selector_candidates_present_zero_extracted');
      }
      if ((diag.unextractedMainTextCharLen || 0) > 0 || (diag.unextractedMainBlockCount || 0) > 0) {
        reasons.push('selector_mismatch_unextracted_dom_text');
      }
      if (diag.markerPresence?.nonSidebarDocument?.primaryMarker || diag.markerPresence?.nonSidebarDocument?.exactEndMarker) {
        reasons.push('marker_present_in_dom_unextracted');
      }
      if ((loading.errorBannerCount || 0) > 0) {
        reasons.push('error_banner_in_main');
      }
      if (diag.mainElementFound === false) {
        reasons.push('main_container_missing');
      }
      if (!targetSnap.composer?.found) {
        reasons.push('composer_not_found');
      }
      if (
        !anyCandidatePresent &&
        (diag.unextractedMainTextCharLen || 0) === 0 &&
        (diag.unextractedMainBlockCount || 0) === 0 &&
        !diag.markerPresence?.nonSidebarDocument?.primaryMarker &&
        !diag.markerPresence?.nonSidebarDocument?.exactEndMarker &&
        (loading.errorBannerCount || 0) === 0 &&
        diag.mainElementFound !== false &&
        Boolean(targetSnap.composer?.found) &&
        !diag.emptyRoomIndicatorDetected &&
        !loading.isLoading
      ) {
        reasons.push('zero_turns_without_empty_room_proof');
      }
    }

    const dedupReasons = Array.from(new Set(reasons));
    let completenessStatus = 'complete';
    let diagnosisCategory = turns.length > 0 ? 'complete' : 'empty_room_proven';

    if (dedupReasons.length > 0) {
      if (dedupReasons.includes('login_or_challenge_detected')) {
        completenessStatus = 'incomplete';
        diagnosisCategory = 'login_or_challenge';
      } else if (
        dedupReasons.includes('loading_indicator_present') ||
        dedupReasons.some((r) => r.startsWith('document_readyState_'))
      ) {
        completenessStatus = 'incomplete';
        diagnosisCategory = 'loading';
      } else if (
        dedupReasons.includes('selector_candidates_present_zero_extracted') ||
        dedupReasons.includes('selector_mismatch_unextracted_dom_text') ||
        dedupReasons.includes('marker_present_in_dom_unextracted') ||
        dedupReasons.includes('turn_role_unconfirmed') ||
        dedupReasons.includes('extracted_turns_empty_text') ||
        dedupReasons.includes('partial_turn_extraction')
      ) {
        completenessStatus = 'incomplete';
        diagnosisCategory = 'selector_mismatch';
      } else if (
        dedupReasons.includes('streaming_in_progress') ||
        dedupReasons.includes('content_changing') ||
        dedupReasons.includes('turn_streaming') ||
        dedupReasons.includes('missing_end_toolbar') ||
        dedupReasons.includes('collapsed_content_unexpanded')
      ) {
        completenessStatus = 'incomplete';
        diagnosisCategory = 'streaming_or_changing';
      } else {
        completenessStatus = 'unknown';
        diagnosisCategory = 'messages_unavailable_in_dom';
      }
    }

    return {
      completenessStatus,
      diagnosisCategory,
      isFinalSnapshot: completenessStatus === 'complete' && dedupReasons.length === 0,
      contentChanging,
      incompleteReasons: dedupReasons,
    };
  }

  function populateDomProseMirrorNoFocus(doc, win, el, payloadText) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'input') {
      const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(el, payloadText);
      else el.value = payloadText;
      el.dispatchEvent(new win.Event('input', { bubbles: true }));
      el.dispatchEvent(new win.Event('change', { bubbles: true }));
      return 'dom_textarea_no_focus';
    }
    while (el.firstChild) el.removeChild(el.firstChild);
    const lines = payloadText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    for (const line of lines) {
      const p = doc.createElement('p');
      if (line.length === 0) {
        const br = doc.createElement('br');
        br.className = 'ProseMirror-trailingBreak';
        p.appendChild(br);
      } else {
        p.appendChild(doc.createTextNode(line));
      }
      el.appendChild(p);
    }
    try {
      el.dispatchEvent(new win.InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: payloadText }));
    } catch {
      // beforeinput may be restricted in some environments
    }
    el.dispatchEvent(new win.InputEvent('input', { bubbles: true, inputType: 'insertText', data: payloadText }));
    return 'dom_prosemirror_p_no_focus';
  }

  function validatePreActionSync(doc, win, {
    expectedOrigin = 'https://chatgpt.com',
    expectedProjectUrlId,
    expectedRoomId,
    expectedNormalizedPayload = null,
    requireComposerMatch = false,
    requireSendButtonEnabled = false,
    allowVisibleInMock = false,
    lastUserActivityAt = 0,
    userIdleCooldownMs = 12000,
    armedConfig = null,
    isCancelledFn = null,
  } = {}) {
    if (typeof isCancelledFn === 'function') {
      const cancelReason = isCancelledFn();
      if (cancelReason) return { ok: false, reason: cancelReason };
    }
    if (!armedConfig || !armedConfig.armToken) {
      return { ok: false, reason: 'TRANSPORT_NOT_ARMED' };
    }
    if (
      String(armedConfig.projectUrlId || '').toLowerCase() !== String(expectedProjectUrlId || '').toLowerCase() ||
      String(armedConfig.roomId || '').toLowerCase() !== String(expectedRoomId || '').toLowerCase()
    ) {
      return { ok: false, reason: 'ARM_CONFIG_MISMATCH' };
    }
    if (win.top !== win) {
      return { ok: false, reason: 'NOT_TOP_FRAME' };
    }
    const urlInfo = parseRoomUrl(win.location.href, expectedOrigin, expectedProjectUrlId);
    if (
      !urlInfo.valid ||
      urlInfo.projectUrlId !== String(expectedProjectUrlId || '').toLowerCase() ||
      urlInfo.roomId !== String(expectedRoomId || '').toLowerCase()
    ) {
      return { ok: false, reason: 'ROOM_OR_NAVIGATION_CHANGED' };
    }
    const titleProof = validateRoomTitle(doc,armedConfig);
    if (!titleProof.ok) return titleProof;
    if (!allowVisibleInMock && (doc.visibilityState === 'visible' || (typeof doc.hasFocus === 'function' && doc.hasFocus()))) {
      return { ok: false, reason: 'STOP_TAB_VISIBLE_OR_FOCUSED' };
    }
    const conflicts = detectConflicts(doc);
    if (conflicts.isStreaming) {
      return { ok: false, reason: 'DEFER_ASSISTANT_STREAMING' };
    }
    if (conflicts.hasActiveInlineEdit) {
      return { ok: false, reason: 'DEFER_USER_INLINE_EDIT' };
    }
    if (lastUserActivityAt > 0 && (Date.now() - lastUserActivityAt) < userIdleCooldownMs) {
      return { ok: false, reason: 'DEFER_USER_RECENTLY_TYPED' };
    }
    const composerEl = findComposerElement(doc);
    if (!composerEl || !composerEl.isConnected || !doc.contains(composerEl)) {
      return { ok: false, reason: 'COMPOSER_NOT_CONNECTED' };
    }
    const compFocus = getComposerFocusState(doc, composerEl);
    if (compFocus.composerFocused) {
      return { ok: false, reason: 'DEFER_COMPOSER_FOCUSED' };
    }
    const comp = readNormalizedComposerText(composerEl);
    if (requireComposerMatch) {
      if (!comp.found || comp.empty) {
        return { ok: false, reason: 'PRE_CLICK_COMPOSER_EMPTY' };
      }
      if (normalizeText(comp.text) !== normalizeText(expectedNormalizedPayload)) {
        return { ok: false, reason: 'PRE_CLICK_COMPOSER_MISMATCH' };
      }
    } else if (!comp.empty && expectedNormalizedPayload !== null) {
      if (normalizeText(comp.text) !== normalizeText(expectedNormalizedPayload)) {
        return { ok: false, reason: 'ABORT_FOREIGN_DRAFT_PRESENT' };
      }
    }

    if (requireSendButtonEnabled) {
      const sendBtn = findSendButton(doc);
      if (!sendBtn || !sendBtn.isConnected || !doc.contains(sendBtn)) {
        return { ok: false, reason: 'SEND_BUTTON_NOT_CONNECTED' };
      }
      if (sendBtn.disabled || sendBtn.getAttribute('aria-disabled') === 'true') {
        return { ok: false, reason: 'SEND_BUTTON_DISABLED' };
      }
      return { ok: true, composerEl, sendBtn, url: win.location.href };
    }

    return { ok: true, composerEl, composerEmpty: comp.empty, url: win.location.href };
  }

  async function populateComposerSafely(doc, win, payloadText, expectedSha256, {
    allowDomFocusFallback = false,
    beforeMutateCheck = null,
    checkCancelled = null,
    pollDelayMs = 90,
  } = {}) {
    const expectedNorm = normalizeText(payloadText);

    const guardBeforeMutate = () => {
      if (typeof checkCancelled === 'function') {
        const c = checkCancelled();
        if (c) return { ok: false, reason: c, cancelled: true };
      }
      if (typeof beforeMutateCheck === 'function') {
        const g = beforeMutateCheck();
        if (!g.ok) return { ok: false, reason: g.reason, cancelled: true };
      }
      return { ok: true };
    };

    const g1 = guardBeforeMutate();
    if (!g1.ok) return g1;

    const el = findComposerElement(doc);
    if (!el || !el.isConnected) return { ok: false, reason: 'COMPOSER_NOT_CONNECTED' };

    const method1 = populateDomProseMirrorNoFocus(doc, win, el, payloadText);
    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setTimeout(r, pollDelayMs));
      if (typeof checkCancelled === 'function') {
        const c = checkCancelled();
        if (c) return { ok: false, reason: c, cancelled: true };
      }
      if (!el.isConnected) return { ok: false, reason: 'COMPOSER_DETACHED_DURING_POLL' };
      const read = readNormalizedComposerText(el);
      const btn = findSendButton(doc);
      if (
        !read.empty &&
        normalizeText(read.text) === expectedNorm &&
        btn &&
        btn.isConnected &&
        !btn.disabled &&
        btn.getAttribute('aria-disabled') !== 'true'
      ) {
        const h = await sha256Hex(read.text);
        if (typeof checkCancelled === 'function') {
          const c = checkCancelled();
          if (c) return { ok: false, reason: c, cancelled: true };
        }
        return { ok: true, method: method1, draftSha256: h, sendEnabled: true };
      }
    }

    if (!allowDomFocusFallback) {
      return { ok: false, reason: 'PROSEMIRROR_NO_FOCUS_DID_NOT_ENABLE_SEND', methodAttempted: method1 };
    }

    const g2 = guardBeforeMutate();
    if (!g2.ok) return g2;

    // Strategy 2 (strictly opt-in for background tab testing): Selection + execCommand insertText
    while (el.firstChild) el.removeChild(el.firstChild);
    const p = doc.createElement('p');
    const br = doc.createElement('br');
    br.className = 'ProseMirror-trailingBreak';
    p.appendChild(br);
    el.appendChild(p);

    el.focus({ preventScroll: true });
    const sel = win.getSelection();
    const range = doc.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    doc.execCommand('insertText', false, payloadText);

    for (let i = 0; i < 6; i += 1) {
      await new Promise((r) => setTimeout(r, pollDelayMs));
      if (typeof checkCancelled === 'function') {
        const c = checkCancelled();
        if (c) return { ok: false, reason: c, cancelled: true };
      }
      if (!el.isConnected) return { ok: false, reason: 'COMPOSER_DETACHED_DURING_POLL' };
      const read = readNormalizedComposerText(el);
      const btn = findSendButton(doc);
      if (
        !read.empty &&
        normalizeText(read.text) === expectedNorm &&
        btn &&
        btn.isConnected &&
        !btn.disabled &&
        btn.getAttribute('aria-disabled') !== 'true'
      ) {
        const h = await sha256Hex(read.text);
        if (typeof checkCancelled === 'function') {
          const c = checkCancelled();
          if (c) return { ok: false, reason: c, cancelled: true };
        }
        return { ok: true, method: 'exec_command_with_dom_focus', draftSha256: h, sendEnabled: true };
      }
    }

    return { ok: false, reason: 'COMPOSER_POPULATE_FAILED_SEND_DISABLED', methodAttempted: 'exec_command_with_dom_focus' };
  }

  function parseProjectIndexUrl(rawUrl, expectedOrigin = 'https://chatgpt.com') {
    const url = String(rawUrl || '').trim();
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { valid: false, url, origin: null, projectUrlId: null };
    }
    if (expectedOrigin && parsed.origin !== expectedOrigin) {
      return { valid: false, url, origin: parsed.origin, projectUrlId: null };
    }
    const m = parsed.pathname.match(/^\/g\/(g-p-[a-f0-9]{32})(?:-[^/]+)?(?:\/project)?\/?$/i);
    if (!m) {
      return { valid: false, url, origin: parsed.origin, projectUrlId: null };
    }
    return {
      valid: true,
      url: `${parsed.origin}${parsed.pathname}`,
      origin: parsed.origin,
      projectUrlId: m[1].toLowerCase(),
    };
  }

  function classifyRoomTitle(rawTitle, { prefix = 'JMA - ', excludeSuffix = '- DONE' } = {}) {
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

  function extractAnchorRoomTitle(anchorEl) {
    if (!anchorEl) return '';
    const titleNode = anchorEl.querySelector?.('[data-testid*="title" i], h1, h2, h3');
    if (titleNode && !titleNode.closest('button, svg')) {
      const t = normalizeText(titleNode.textContent || '');
      if (t) return t.split('\n')[0].trim();
    }
    const parts = [];
    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        if (node.nodeValue) parts.push(node.nodeValue);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      if (tag === 'button' || tag === 'svg' || tag === 'script' || tag === 'style' || tag === 'time') return;
      if (node.getAttribute?.('aria-hidden') === 'true' || node.getAttribute?.('role') === 'menu') return;
      const isBlock = /^(div|p|span|li|h[1-6])$/.test(tag);
      for (const ch of node.childNodes) walk(ch);
      if (isBlock) parts.push('\n');
    }
    walk(anchorEl);
    const lines = parts
      .join('')
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    return lines[0] || normalizeText(anchorEl.textContent || '').split('\n')[0].trim();
  }

  // Bounded, passive evidence from the verified Project page only.
  // Never reads framework state, credentials, composer values, or message bodies.
  function collectProjectListDiagnostics(doc) {
    const describe = el => ({
      tag: el.tagName.toLowerCase(), role: el.getAttribute('role'),
      testId: el.getAttribute('data-testid'), href: el.getAttribute('href'),
      dataAttributeNames: Array.from(el.attributes).map(a => a.name).filter(n => n.startsWith('data-')),
    });
    const titleNodes = Array.from(doc.querySelectorAll('a, button, h2, h3, span, div'))
      .filter(el => notInSidebar(el) && el.children.length === 0 && /^JMA\s*-\s*[^\n]{1,100}$/.test((el.textContent || '').trim()))
      .slice(0, 30);
    return {
      mainCount: doc.querySelectorAll('main').length,
      headings: Array.from(doc.querySelectorAll('h1, h2, [role="tab"]')).filter(notInSidebar).slice(0, 20).map(el => ({...describe(el), text: (el.textContent || '').trim().slice(0, 100)})),
      roomTitleNodes: titleNodes.map(el => {
        const ancestors = []; let cur = el;
        for (let i = 0; cur && i < 5; i++, cur = cur.parentElement) ancestors.push(describe(cur));
        return {title: el.textContent.trim(), inMain: Boolean(el.closest('main')), ancestors};
      }),
      links: Array.from(doc.querySelectorAll('a[href]')).filter(notInSidebar).slice(0, 80).map(el => ({...describe(el), title: extractAnchorRoomTitle(el).slice(0, 100)})),
    };
  }

  function scanProjectAnchorsInDom(doc, win, { expectedProjectUrlId, expectedOrigin = 'https://chatgpt.com' } = {}) {
    const expectedProj = String(expectedProjectUrlId || '').trim().toLowerCase();
    if (!/^g-p-[a-f0-9]{32}$/i.test(expectedProj)) {
      return { ok: false, reason: 'INVALID_EXPECTED_PROJECT_URL_ID' };
    }
    let currentOrigin = null;
    try {
      currentOrigin = new URL(win.location.href).origin;
    } catch {
      currentOrigin = null;
    }
    if (expectedOrigin && currentOrigin !== expectedOrigin) {
      return { ok: false, reason: 'INVALID_DISCOVERY_ORIGIN' };
    }

    const indexMap = new Map();
    const roomMap = new Map();

    const addIndexAnchor = (url, text, source) => {
      const key = String(url || '').toLowerCase();
      if (!key) return;
      if (!indexMap.has(key)) {
        indexMap.set(key, { url, text: String(text || '').trim(), source });
      }
    };

    const upsertRoom = ({ roomId, roomUrl, title, source }) => {
      const cleanId = String(roomId || '').toLowerCase();
      if (!cleanId) return;
      const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
      const prev = roomMap.get(cleanId);
      if (!prev) {
        roomMap.set(cleanId, { roomId: cleanId, roomUrl, title: cleanTitle, source });
        return;
      }
      const prevIsSidebar = prev.source === 'sidebar_anchor';
      const nextIsMain = source === 'project_dom_anchor';
      if ((!prev.title && cleanTitle) || (prevIsSidebar && nextIsMain && cleanTitle)) {
        roomMap.set(cleanId, { roomId: cleanId, roomUrl, title: cleanTitle || prev.title, source });
      }
    };

    const curIndex = parseProjectIndexUrl(win.location.href, expectedOrigin);
    const currentPageIsProjectIndex = Boolean(curIndex.valid && curIndex.projectUrlId === expectedProj);
    if (currentPageIsProjectIndex) {
      addIndexAnchor(curIndex.url, doc.title || '', 'current_url');
    }

    const anchors = Array.from(doc.querySelectorAll('a[href]'));
    for (const a of anchors) {
      const rawHref = a.getAttribute('href');
      if (!rawHref || rawHref.trim().startsWith('#')) continue;
      let resolved;
      try {
        resolved = new URL(rawHref, win.location.href).href;
      } catch {
        continue;
      }
      const inSidebar = Boolean(a.closest?.('nav, aside'));
      const pIdx = parseProjectIndexUrl(resolved, expectedOrigin);
      if (pIdx.valid && pIdx.projectUrlId === expectedProj) {
        addIndexAnchor(pIdx.url, extractAnchorRoomTitle(a), inSidebar ? 'sidebar_anchor' : 'main_anchor');
        continue;
      }
      const directRoom = new URL(resolved).pathname.match(/^\/c\/([a-f0-9-]{36})\/?$/i);
      if (currentPageIsProjectIndex && !inSidebar && a.closest?.('main') && directRoom && new URL(resolved).origin === expectedOrigin) {
        const scopedUrl = `${expectedOrigin}/g/${expectedProj}/c/${directRoom[1]}`;
        const scopedRoom = parseRoomUrl(scopedUrl, expectedOrigin);
        if (scopedRoom.valid) upsertRoom({ roomId: scopedRoom.roomId, roomUrl: scopedUrl, title: extractAnchorRoomTitle(a), source: 'project_dom_anchor' });
        continue;
      }
      const pRoom = parseRoomUrl(resolved, expectedOrigin);
      if (pRoom.valid && pRoom.projectUrlId === expectedProj && !new URL(resolved).hash) {
        upsertRoom({
          roomId: pRoom.roomId,
          roomUrl: pRoom.url,
          title: extractAnchorRoomTitle(a),
          source: inSidebar ? 'sidebar_anchor' : 'project_dom_anchor',
        });
      }
    }

    const curRoom = parseRoomUrl(win.location.href, expectedOrigin);
    if (curRoom.valid && curRoom.projectUrlId === expectedProj) {
      const existing = roomMap.get(curRoom.roomId);
      const docTitleClean = String(doc.title || '')
        .replace(/\s*[|\-\u2013]\s*ChatGPT\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      const chosenTitle = existing?.title || docTitleClean;
      if (!existing || (!existing.title && chosenTitle)) {
        upsertRoom({
          roomId: curRoom.roomId,
          roomUrl: curRoom.url,
          title: chosenTitle,
          source: 'current_tab_url',
        });
      }
    }

    const documentTitle = doc.title || '';
    const isLoginOrChallenge = Boolean(
      doc.querySelector('form[action*="login"], input[name="password"]') ||
        /just a moment|verify you are human|attention required/i.test(documentTitle) ||
        doc.querySelector('#challenge-running, #challenge-stage, iframe[src*="challenges.cloudflare.com"]')
    );
    const mainEl = doc.querySelector('main') || doc.body;
    const loadingIndicators = detectLoadingIndicators(doc, mainEl);

    return {
      ok: true,
      currentUrl: win.location.href,
      documentTitle,
      projectUrlId: expectedProj,
      currentPageIsProjectIndex,
      projectListDiagnostics: currentPageIsProjectIndex ? collectProjectListDiagnostics(doc) : null,
      isLoginOrChallenge,
      loadingIndicators,
      projectIndexAnchors: Array.from(indexMap.values()),
      discoveredRooms: Array.from(roomMap.values()),
    };
  }

  function findProjectLoadMoreButton(doc, win, hiddenCache) {
    const scope = doc.querySelector('main') || doc.body;
    if (!scope) return null;
    const btns = Array.from(scope.querySelectorAll('button')).filter(
      (b) =>
        notInSidebar(b) &&
        !b.disabled &&
        b.getAttribute('aria-disabled') !== 'true' &&
        !getPassiveHiddenState(b, win, hiddenCache).isHidden
    );
    return (
      btns.find((b) =>
        /^(load more|show more|see more|view more|more chats|more conversations|tampilkan lebih banyak|muat lebih banyak)$/i.test(
          normalizeText(b.textContent || '')
        )
      ) || null
    );
  }

  function findProjectScrollContainer(doc, expectedProj) {
    const mainEl = doc.querySelector('main');
    if (mainEl) {
      const candidates = [mainEl, ...Array.from(mainEl.querySelectorAll('div, section, ul, ol'))].filter(notInSidebar);
      for (const el of candidates) {
        const hasScroll = Number(el.scrollHeight || 0) > Number(el.clientHeight || 0) + 2;
        if (!hasScroll) continue;
        const hasProjectLink = Array.from(el.querySelectorAll('a[href]')).some((a) => {
          try {
            const p = parseRoomUrl(new URL(a.getAttribute('href'), doc.location?.href || 'https://chatgpt.com').href);
            return p.valid && p.projectUrlId === expectedProj;
          } catch {
            return false;
          }
        });
        if (hasProjectLink || el === mainEl) return el;
      }
    }
    const se = doc.scrollingElement || doc.documentElement;
    if (se && Number(se.scrollHeight || 0) > Number(se.clientHeight || 0) + 2) {
      return se;
    }
    return null;
  }

  async function paginateAndCollectProjectDom(
    doc,
    win,
    {
      expectedProjectUrlId,
      expectedOrigin = 'https://chatgpt.com',
      maxSteps = 10,
      stepWaitMs = 150,
      allowVisibleInMock = false,
      isCancelledFn = null,
    } = {}
  ) {
    const expectedProj = String(expectedProjectUrlId || '').trim().toLowerCase();
    const checkSyncGuard = () => {
      if (win.top !== win) return 'NOT_TOP_FRAME';
      if (typeof isCancelledFn === 'function') {
        const c = isCancelledFn();
        if (c) return c;
      }
      if (!allowVisibleInMock && (doc.visibilityState === 'visible' || (typeof doc.hasFocus === 'function' && doc.hasFocus()))) {
        return 'STOP_DISCOVERY_TAB_VISIBLE_OR_FOCUSED';
      }
      const pIdx = parseProjectIndexUrl(win.location.href, expectedOrigin);
      if (!pIdx.valid || pIdx.projectUrlId !== expectedProj) {
        return 'DISCOVERY_TAB_NOT_ON_PROJECT_INDEX';
      }
      return null;
    };

    const mergedRooms = new Map();
    const mergedIndexAnchors = new Map();
    const mergeScan = (scan) => {
      for (const a of scan.projectIndexAnchors || []) {
        const k = String(a.url || '').toLowerCase();
        if (k && !mergedIndexAnchors.has(k)) mergedIndexAnchors.set(k, a);
      }
      for (const r of scan.discoveredRooms || []) {
        const prev = mergedRooms.get(r.roomId);
        if (!prev || (!prev.title && r.title) || (prev.source === 'sidebar_anchor' && r.source === 'project_dom_anchor' && r.title)) {
          mergedRooms.set(r.roomId, r);
        }
      }
    };

    const initGuard = checkSyncGuard();
    const initialScan = scanProjectAnchorsInDom(doc, win, { expectedProjectUrlId: expectedProj, expectedOrigin });
    if (initialScan.ok) mergeScan(initialScan);

    if (initGuard) {
      return {
        ok: false,
        reason: initGuard,
        completeness: 'partial',
        paginationEndProven: false,
        incompleteReasons: [initGuard],
        stepsExecuted: 0,
        projectIndexAnchors: Array.from(mergedIndexAnchors.values()),
        discoveredRooms: Array.from(mergedRooms.values()),
      };
    }

    if (!initialScan.ok) {
      return {
        ok: false,
        reason: initialScan.reason || 'DISCOVERY_SCAN_FAILED',
        completeness: 'partial',
        paginationEndProven: false,
        incompleteReasons: [initialScan.reason || 'DISCOVERY_SCAN_FAILED'],
        stepsExecuted: 0,
        projectIndexAnchors: [],
        discoveredRooms: [],
      };
    }

    if (initialScan.isLoginOrChallenge) {
      return {
        ok: false,
        reason: 'LOGIN_OR_CHALLENGE_DETECTED',
        completeness: 'partial',
        paginationEndProven: false,
        incompleteReasons: ['login_or_challenge_detected'],
        stepsExecuted: 0,
        projectIndexAnchors: Array.from(mergedIndexAnchors.values()),
        discoveredRooms: Array.from(mergedRooms.values()),
      };
    }

    const boundedMaxSteps = Math.max(1, Math.min(25, Number(maxSteps || 10)));
    const waitMs = Math.max(10, Math.min(1000, Number(stepWaitMs || 150)));
    let stepsExecuted = 0;
    let paginationEndProven = false;
    const incompleteReasons = [];
    let lastScan = initialScan;

    for (let step = 0; step < boundedMaxSteps; step += 1) {
      const g = checkSyncGuard();
      if (g) {
        incompleteReasons.push(g);
        return {
          ok: false,
          reason: g,
          completeness: 'partial',
          paginationEndProven: false,
          incompleteReasons,
          stepsExecuted,
          projectIndexAnchors: Array.from(mergedIndexAnchors.values()),
          discoveredRooms: Array.from(mergedRooms.values()),
        };
      }

      if (!lastScan.discoveredRooms?.some(r => r.source === 'project_dom_anchor') && step < boundedMaxSteps - 1) {
        stepsExecuted += 1;
        await new Promise(r => setTimeout(r, Math.max(waitMs, 500)));
        lastScan = scanProjectAnchorsInDom(doc, win, { expectedProjectUrlId: expectedProj, expectedOrigin });
        if (lastScan.ok) mergeScan(lastScan);
        continue;
      }
      const hiddenCache = new Map();
      const loadMoreBtn = findProjectLoadMoreButton(doc, win, hiddenCache);
      const scrollEl = findProjectScrollContainer(doc, expectedProj);
      const prevRoomCount = mergedRooms.size;
      const prevScrollHeight = scrollEl ? Number(scrollEl.scrollHeight || 0) : 0;
      const canScrollMore = Boolean(
        scrollEl && Number(scrollEl.scrollTop || 0) + Number(scrollEl.clientHeight || 0) < prevScrollHeight - 2
      );

      if (loadMoreBtn) {
        stepsExecuted += 1;
        loadMoreBtn.click();
        await new Promise((r) => setTimeout(r, waitMs));
      } else if (canScrollMore) {
        stepsExecuted += 1;
        scrollEl.scrollTop = prevScrollHeight;
        await new Promise((r) => setTimeout(r, waitMs));
      } else {
        // No load-more button and not scrollable further -> verify finality
        if (lastScan.loadingIndicators?.isLoading) {
          stepsExecuted += 1;
          await new Promise((r) => setTimeout(r, waitMs));
        } else {
          const hasMain = Boolean(doc.querySelector('main'));
          const readyComplete = String(doc.readyState || '') === 'complete';
          const hasErr = Number(lastScan.loadingIndicators?.errorBannerCount || 0) > 0;
          if (hasMain && readyComplete && !hasErr && !lastScan.isLoginOrChallenge) {
            // Absence of a recognized pagination control is not end-of-list proof.
            incompleteReasons.push('project_list_end_not_verified');
          } else {
            if (!hasMain) incompleteReasons.push('main_container_missing');
            if (!readyComplete) incompleteReasons.push(`document_readyState_${doc.readyState || 'unknown'}`);
            if (hasErr) incompleteReasons.push('error_banner_in_main');
          }
          break;
        }
      }

      const gAfter = checkSyncGuard();
      if (gAfter) {
        incompleteReasons.push(gAfter);
        return {
          ok: false,
          reason: gAfter,
          completeness: 'partial',
          paginationEndProven: false,
          incompleteReasons,
          stepsExecuted,
          projectIndexAnchors: Array.from(mergedIndexAnchors.values()),
          discoveredRooms: Array.from(mergedRooms.values()),
        };
      }

      lastScan = scanProjectAnchorsInDom(doc, win, { expectedProjectUrlId: expectedProj, expectedOrigin });
      if (lastScan.ok) mergeScan(lastScan);
      if (lastScan.isLoginOrChallenge) {
        incompleteReasons.push('login_or_challenge_detected');
        return {
          ok: false,
          reason: 'LOGIN_OR_CHALLENGE_DETECTED',
          completeness: 'partial',
          paginationEndProven: false,
          incompleteReasons,
          stepsExecuted,
          projectIndexAnchors: Array.from(mergedIndexAnchors.values()),
          discoveredRooms: Array.from(mergedRooms.values()),
        };
      }

      const afterBtn = findProjectLoadMoreButton(doc, win, new Map());
      const afterScrollEl = findProjectScrollContainer(doc, expectedProj);
      const afterScrollMore = Boolean(
        afterScrollEl && Number(afterScrollEl.scrollTop || 0) + Number(afterScrollEl.clientHeight || 0) < Number(afterScrollEl.scrollHeight || 0) - 2
      );
      if (!afterBtn && !afterScrollMore && !lastScan.loadingIndicators?.isLoading && mergedRooms.size === prevRoomCount) {
        const hasMain = Boolean(doc.querySelector('main'));
        const readyComplete = String(doc.readyState || '') === 'complete';
        const hasErr = Number(lastScan.loadingIndicators?.errorBannerCount || 0) > 0;
        if (hasMain && readyComplete && !hasErr) {
          // Absence of a recognized pagination control is not end-of-list proof.
            incompleteReasons.push('project_list_end_not_verified');
          break;
        }
      }
    }

    if (!paginationEndProven && incompleteReasons.length === 0) {
      if (lastScan.loadingIndicators?.isLoading) {
        incompleteReasons.push('loading_indicator_present');
      } else {
        incompleteReasons.push('max_pagination_steps_reached');
      }
    }

    return {
      ok: true,
      completeness: paginationEndProven ? 'complete' : 'partial',
      paginationEndProven,
      incompleteReasons: Array.from(new Set(incompleteReasons)),
      stepsExecuted,
      currentUrl: win.location.href,
      documentTitle: doc.title || '',
      projectUrlId: expectedProj,
      projectDomDiagnostics: {
        structure: collectProjectListDiagnostics(doc),
        mainFound: Boolean(doc.querySelector('main')),
        readyState: doc.readyState,
        mainLinks: Array.from(doc.querySelectorAll('main a[href]')).slice(0, 80).map(a => ({ href: a.getAttribute('href'), title: extractAnchorRoomTitle(a).slice(0, 160) })),
        loadingIndicators: lastScan.loadingIndicators || null,
      },
      projectIndexAnchors: Array.from(mergedIndexAnchors.values()),
      discoveredRooms: Array.from(mergedRooms.values()),
    };
  }

function scanAccountRoomLinks(doc, win, userId, expectedOrigin) {
  if (win.location.origin !== expectedOrigin || typeof userId !== 'string' || !userId.trim()) {
    return {ok:false, reason:'INVALID_ACCOUNT_SCAN_CONTEXT'};
  }
  const rooms = new Map();
  const projectIndexes = new Set();
  const index = parseProjectIndexUrl(win.location.href, expectedOrigin);
  const selector = 'nav a[href], aside a[href], [data-testid="history-sidebar"] a[href]' + (index.valid ? ', main a[href]' : '');
  for (const link of doc.querySelectorAll(selector)) {
    const raw = link.getAttribute('href');
    if (!raw || raw.startsWith('#')) continue;
    let url;
    try { url = new URL(raw, win.location.href); } catch { continue; }
    if (url.origin !== expectedOrigin || url.hash || url.username || url.password) continue;
    if (parseProjectIndexUrl(url.href, expectedOrigin).valid) projectIndexes.add(url.origin + url.pathname);
    const match = url.pathname.match(/^\/(?:g\/g-p-[a-f\d]{32}(?:-[^/]+)?\/)?c\/([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\/?$/i);
    if (!match) continue;
    const title = extractAnchorRoomTitle(link);
    const split = title.indexOf(' - ');
    if (split < 1 || title.slice(0,split).toLowerCase() !== userId.trim().toLowerCase()) continue;
    const parsed = classifyRoomTitle(title,{prefix:userId.trim()+' - '});
    if (!parsed.eligible && parsed.status !== 'excluded_done') continue;
    const roomId = match[1].toLowerCase();
    rooms.set(roomId,{roomId,roomUrl:url.origin+url.pathname,title,source:'account_dom_anchor'});
  }
  return {ok:true,discoveredRooms:[...rooms.values()],projectIndexes:[...projectIndexes],completeness:'partial'};
}

  function validateRoomTitle(doc, armedConfig) {
    if (armedConfig.requireRoomTitleProof) {
      // Re-evaluated synchronously at ARM, before mutation and immediately before click.
      // Generic/missing titles are not evidence; no sidebar title fallback.
      const liveTitle = String(doc.title || '').replace(/^ChatGPT\s*[-|]\s*/i, '').replace(/\s*[-|]\s*ChatGPT$/i, '').replace(/\s+/g, ' ').trim();
      const titleClass = classifyRoomTitle(liveTitle, {
        prefix: armedConfig.roomTitlePrefix || 'JMA - ',
        excludeSuffix: armedConfig.excludeTitleSuffix || '- DONE',
      });
      if (!titleClass.eligible) return { ok: false, reason: titleClass.status === 'excluded_done' ? 'DEFER_ROOM_DONE' : 'DEFER_ROOM_TITLE_UNVERIFIED' };
      const expectedTitle = String(armedConfig.expectedRoomTitle || '').replace(/\s+/g, ' ').trim();
      if (!expectedTitle || liveTitle.toLowerCase() !== expectedTitle.toLowerCase()) return { ok: false, reason: 'DEFER_ROOM_TITLE_CHANGED' };
    }
    return {ok:true};
  }

  root.__BRIDGE_V4_DOM__ = {
    validateRoomTitle,
    scanAccountRoomLinks,
    DOM_BUILD_ID,
    normalizeText,
    parseRoomUrl,
    parseProjectIndexUrl,
    classifyRoomTitle,
    scanProjectAnchorsInDom,
    paginateAndCollectProjectDom,
    sha256Hex,
    findComposerElement,
    findSendButton,
    getComposerFocusState,
    readNormalizedComposerText,
    readComposerPrivacySafeState,
    detectConflicts,
    detectLoadingIndicators,
    collectPassivePageDiagnostics,
    extractRoomSnapshot,
    computePayloadVerification,
    computeSnapshotCompleteness,
    validatePreActionSync,
    populateComposerSafely,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
