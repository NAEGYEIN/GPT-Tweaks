(() => {
  'use strict';

  const APP = 'cgpui';
  const VERSION = '0.8.5';
  const STORE_KEYS = {
    settings: 'cgpui.settings.v1',
  };
  const TEXT_PASTE_THRESHOLD_VALUES = [1000, 2500, 5000];
  const DEFAULTS = {
    settings: {
      newChatLink: true, menuLinks: true,
      pasteTextThreshold: 1000,
      screenOptimization: true,
      zipAutoMode: true,
    },
  };
  let state = clone(DEFAULTS);
  const SETTINGS_DB = 'cgpui.settings';
  const SETTINGS_STORE = 'settings';
  let settingsRevision = -1;
  let settingsDb = null;
  let settingsChannel = null;
  let settingsReady = null;
  let runtimeStarted = false;
  let overlayTarget = null;
  // Validated public ChatGPT destinations. Prefer an existing real href when available.
  // Canva's official "Try Canva in ChatGPT" destination uses ?hints=canva.
  const MENU_LINKS = [
   {id: 'space', destination: 'builtin:space', label: '스페이스', names: ['스페이스', 'Space'], path: '/space?tab=suggested'},
   {id: 'scheduled', destination: 'builtin:automations', label: '예약', names: ['예약', '예약됨', 'Scheduled', 'Tasks'], path: '/scheduled'},
   {id: 'library', label: '라이브러리', names: ['라이브러리', 'Library'], path: '/library'},
   {id: 'plugins', destination: 'builtin:customize', label: '플러그인', names: ['플러그인', 'Plugins'], path: '/plugins'},
   {id: 'projects', destination: 'builtin:projects', label: '프로젝트', names: ['프로젝트', 'Projects'], path: '/projects', explore: true},
   {id: 'maps', destination: 'builtin:maps', label: '지도', names: ['지도', 'Maps'], path: '/maps', explore: true},
   {id: 'images', destination: 'builtin:images', label: '이미지', names: ['이미지', 'Images'], path: '/images', explore: true},
   {id: 'gpts', destination: 'builtin:gpts', label: 'GPT', names: ['GPT', 'GPTs', 'Explore GPTs'], path: '/gpts', explore: true},
   {id: 'sites', destination: 'builtin:sites', label: '사이트', names: ['사이트', 'Sites'], path: '/sites', explore: true},
   {id: 'canva', label: 'Canva', names: ['Canva'], path: '/?hints=canva', explore: true},
 ];
  const menuOverlays = new Map();
  let currentSurface = 'unknown';
  let surfaceSerial = 0;
  let surfaceSettleTimer = 0;
  let surfaceTransitionTimer = 0;
  let pendingSurfaceRequest = null;
  let lastProjectMiddleOpen = null;

  function publishSurfaceState(surface, bump = false) {
    if (!document.documentElement) return;
    if (bump) surfaceSerial += 1;
    document.documentElement.dataset.cgpuiSurface = surface;
    document.documentElement.dataset.cgpuiSurfaceSerial = String(surfaceSerial);
  }


  function publishAttachmentSettings() {
    if (!document.documentElement) return;
    document.documentElement.dataset.cgpuiAttachmentSettings = JSON.stringify({
      pasteTextThreshold: state.settings.pasteTextThreshold,
      zipAutoMode: state.settings.zipAutoMode,
    });
  }

  // Clipboard handling is extension-native in src/content.js. Keep a single paste path.

  function clone(v) { return JSON.parse(JSON.stringify(v)); }


  function normalizeSlice(name, value) {
     const result = clone(DEFAULTS[name]);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    for (const key of Object.keys(result)) {
      if (name === 'settings' && key === 'pasteTextThreshold') {
        const threshold = value[key];
        if (typeof threshold !== 'number' && (typeof threshold !== 'string' || !threshold.trim())) continue;
        const parsed = Number(threshold);
        if (TEXT_PASTE_THRESHOLD_VALUES.includes(parsed)) result[key] = parsed;
      } else if (typeof result[key] === 'boolean') {
        if (typeof value[key] === 'boolean') result[key] = value[key];
      } else if (typeof result[key] === 'string') {
        if (key in value) result[key] = value[key];
      } else if (Number.isFinite(Number(value[key]))) {
        result[key] = Number(value[key]);
      }
    }
    return result;
  }

  function normalizeState(value) {
    return Object.fromEntries(Object.keys(STORE_KEYS).map(name => [name, normalizeSlice(name, value?.[name])]));
  }

  function readLegacySettings() {
    // Read only when the transactional record does not exist. Never rewrite
    // or delete the legacy value, even when initialization or a write fails.
    const raw = localStorage.getItem(STORE_KEYS.settings);
    let value;
    try { value = raw == null ? undefined : JSON.parse(raw); } catch {}
    return normalizeSlice('settings', value);
  }

  function openSettingsDb() {
    if (settingsDb) return settingsDb;
    const opening = new Promise((resolve, reject) => {
      const request = globalThis.indexedDB.open(SETTINGS_DB, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(SETTINGS_STORE);
      };
      request.onerror = () => reject(request.error || new Error('설정 저장소를 열 수 없습니다.'));
      request.onblocked = () => {
        console.warn('[ChatGPT Tweaks] settings database open blocked');
      };
      request.onsuccess = () => {
        const db = request.result;
        const reset = () => {
          db.close();
          if (settingsDb === opening) settingsDb = null;
        };
        db.onversionchange = reset;
        db.onclose = reset;
        resolve(db);
      };
    });
    settingsDb = opening;
    opening.catch(() => { if (settingsDb === opening) settingsDb = null; });
    return opening;
  }

  async function settingsTransaction(mode, transform, initialize = false) {
    const db = await openSettingsDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(SETTINGS_STORE, mode);
      const store = tx.objectStore(SETTINGS_STORE);
      let record, failure;
      tx.oncomplete = () => resolve(record);
      tx.onabort = () => reject(failure || tx.error || new Error('설정 저장에 실패했습니다.'));
      const request = store.get(STORE_KEYS.settings);
      request.onsuccess = () => {
        try {
          const saved = request.result;
          if (saved === undefined) {
            if (!initialize) throw new Error('설정 저장소가 초기화되지 않았습니다.');
            record = {revision: 0, settings: readLegacySettings()};
            store.add(record, STORE_KEYS.settings);
          } else {
            if (!saved || !Number.isSafeInteger(saved.revision) || saved.revision < 0 ||
                !saved.settings || typeof saved.settings !== 'object' || Array.isArray(saved.settings)) {
              throw new Error('설정 저장소의 형식이 올바르지 않습니다.');
            }
            record = {revision: saved.revision, settings: normalizeSlice('settings', saved.settings)};
          }
          if (transform) {
            const next = normalizeState(transform({settings: clone(record.settings)}));
            if (JSON.stringify(next.settings) !== JSON.stringify(record.settings)) {
              if (record.revision >= Number.MAX_SAFE_INTEGER) throw new Error('설정 변경 번호 한도에 도달했습니다.');
              record = {revision: record.revision + 1, settings: next.settings};
              store.put(record, STORE_KEYS.settings);
            }
          }
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    });
  }

  function acceptSettings(record) {
    // Read transactions/notifications can finish out of order. A committed
    // older snapshot must never undo a newer acknowledged one in this tab.
    if (record.revision <= settingsRevision) return false;
    settingsRevision = record.revision;
    state = {settings: record.settings};
    publishAttachmentSettings();
    return true;
  }

  async function updateSettings(update) {
    await settingsReady;
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request !== 'function') throw new Error('설정 동기화 잠금을 사용할 수 없습니다.');
    // Keep the existing writer ordering; transactional get/put is the actual
    // consistency boundary, not the renderer's localStorage cache.
    return locks.request(STORE_KEYS.settings, async () => {
      const committed = await settingsTransaction('readwrite', update);
      try { settingsChannel.postMessage('changed'); }
      catch (error) { console.warn('[ChatGPT Tweaks] settings notification failed', error); }
      acceptSettings(committed);
    });
  }

  async function refreshSettingsFromStorage() {
    await settingsReady;
    const committed = await settingsTransaction('readonly');
    if (acceptSettings(committed) && runtimeStarted) applyAll();
  }

  function setupCrossTabSync() {
    // Register before initialization. Notifications only invalidate the cache;
    // never consume their payload as settings. Resume also reconciles missed events.
    settingsChannel = new globalThis.BroadcastChannel(STORE_KEYS.settings);
    const reconcile = () => {
      return refreshSettingsFromStorage().catch(error => {
        console.warn('[ChatGPT Tweaks] settings refresh failed', error);
      });
    };
    settingsChannel.onmessage = reconcile;
    window.addEventListener('pageshow', reconcile);
    window.addEventListener('focus', reconcile);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reconcile();
    });
    return settingsTransaction('readwrite', null, true).then(acceptSettings);
  }

  function textOf(el) {
    return (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function visible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  }


  function debounce(fn, ms) {
    let t = 0;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  }

  function semanticBlob(el) {
    return [
      el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid'),
      el.getAttribute('href'), textOf(el)
    ].filter(Boolean).join(' | ').toLowerCase();
  }

  const SURFACE_CONTROL_SELECTOR = 'button,[role="tab"],[role="radio"],[role="menuitemradio"],[aria-pressed],[aria-selected],[aria-checked],[data-state]';
  const SURFACE_LABELS = {
    chat: new Set(['chat', '채팅', '챗']),
    work: new Set(['work', '워크', '작업']),
  };

  function normalizedSurfaceLabel(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function surfaceFromLabel(value) {
    const label = normalizedSurfaceLabel(value);
    if (!label) return null;
    if (SURFACE_LABELS.chat.has(label)) return 'chat';
    if (SURFACE_LABELS.work.has(label)) return 'work';
    return null;
  }

  function surfaceFromControl(el) {
    if (!el) return null;
    for (const value of [el.getAttribute('aria-label'), el.getAttribute('title'), textOf(el)]) {
      const surface = surfaceFromLabel(value);
      if (surface) return surface;
    }
    return null;
  }

  function controlHasSelectedState(el) {
    const state = String(el?.getAttribute?.('data-state') || '').toLowerCase();
    const ariaCurrent = String(el?.getAttribute?.('aria-current') || '').toLowerCase();
    return el?.getAttribute?.('aria-selected') === 'true'
      || el?.getAttribute?.('aria-pressed') === 'true'
      || el?.getAttribute?.('aria-checked') === 'true'
      || el?.getAttribute?.('data-active') === 'true'
      || el?.getAttribute?.('data-selected') === 'true'
      || (ariaCurrent && ariaCurrent !== 'false')
      || ['active', 'on', 'checked', 'selected'].includes(state);
  }

  function isLikelySurfaceSwitcherControl(el) {
    if (!el) return false;
    const meta = [
      el.id || '',
      el.getAttribute('data-testid') || '',
      el.getAttribute('data-slot') || '',
      el.getAttribute('name') || '',
      el.getAttribute('role') || '',
    ].join(' ').toLowerCase();
    if (/(?:mode|experience|surface|chat[-_ ]?work|work[-_ ]?chat)/i.test(meta)) return true;

    let host = el.parentElement;
    for (let depth = 0; host && depth < 4; depth++, host = host.parentElement) {
      const r = host.getBoundingClientRect?.();
      if (r && (r.width > 560 || r.height > 220)) break;
      let hasChat = false, hasWork = false, labeledControls = 0;
      for (const control of host.querySelectorAll?.(SURFACE_CONTROL_SELECTOR) || []) {
        const surface = surfaceFromControl(control);
        if (!surface) continue;
        labeledControls++;
        if (surface === 'chat') hasChat = true;
        else if (surface === 'work') hasWork = true;
        if (hasChat && hasWork && labeledControls <= 6) return true;
      }
    }
    return false;
  }

  function conversationIdFromPath(value = location.pathname) {
    const match = String(value || '').match(/\/c\/([a-zA-Z0-9_-]+)/);
    return match?.[1] || null;
  }

  function isStructuredWorkBadge(node) {
    if (!(node instanceof HTMLElement) || node.tagName !== 'SPAN') return false;
    if (normalizedSurfaceLabel(node.textContent) !== 'work' || node.childElementCount !== 0) return false;
    if (node.hasAttribute('dir')) return false;
    return node.classList.contains('shrink-0') && !!node.parentElement?.matches?.('span.flex.items-center');
  }

  function surfaceFromConversationNav() {
    const conversationId = conversationIdFromPath();
    if (!conversationId) return null;
    const links = [...document.querySelectorAll('a.__menu-item[href*="/c/"], nav a[href*="/c/"]')].filter(link => {
      try {
        const candidate = new URL(link.getAttribute('href') || '', location.origin);
        return candidate.origin === location.origin && conversationIdFromPath(candidate.pathname) === conversationId;
      } catch {
        return false;
      }
    });
    if (!links.length) return null;

    const hasWorkBadge = links.some(link =>
      [...link.querySelectorAll('span')].some(node =>
        isStructuredWorkBadge(node) ||
        (normalizedSurfaceLabel(node.textContent) === 'work' &&
          node.childElementCount === 0 &&
          !node.closest('[data-thread-title]') &&
          !!link.querySelector('[data-thread-title]'))
      )
    );
    if (hasWorkBadge) return 'work';

    const hasThreadIdentity = links.some(link =>
      !!link.querySelector('[data-thread-title]') || !!String(link.getAttribute('aria-label') || '').trim()
    );
    return hasThreadIdentity ? 'chat' : null;
  }

  function composerModeGroup() {
    return document.querySelector('[role="group"][aria-label="Composer mode"]') ||
      [...document.querySelectorAll('[role="group"][aria-label]')].find(group =>
        /composer\s*mode/i.test(group.getAttribute('aria-label') || '')
      ) || null;
  }

  function surfaceFromComposerModeGroup() {
    const group = composerModeGroup();
    if (!group) return null;
    const buttons = [...group.querySelectorAll('button,[role="button"]')].filter(visible);
    const selected = buttons.find(controlHasSelectedState);
    return selected ? surfaceFromControl(selected) : null;
  }


  function clickedComposerMode(node) {
    const group = node?.closest?.('[role="group"][aria-label="Composer mode"]');
    if (!group) return null;
    const button = node.closest('button,[role="button"]');
    return button ? surfaceFromControl(button) : null;
  }

  function activeSurfaceFromDom() {
    for (const el of document.querySelectorAll(SURFACE_CONTROL_SELECTOR)) {
      if (!visible(el) || isOwnedNode(el)) continue;
      const surface = surfaceFromControl(el);
      if (!surface || !isLikelySurfaceSwitcherControl(el)) continue;
      if (controlHasSelectedState(el)) return surface;
      if (el.tagName === 'BUTTON' && el.hasAttribute('aria-haspopup') && !el.closest('[role="menu"],[role="listbox"]')) {
        return surface;
      }
    }
    return null;
  }

  function surfaceFromRoute() {
    try {
      const url = new URL(location.href);
      if (/^\/work(?:\/|$)/i.test(url.pathname)) return 'work';
      for (const key of ['mode', 'experience', 'surface']) {
        const value = surfaceFromLabel(url.searchParams.get(key));
        if (value) return value;
      }
    } catch {}
    return null;
  }

  function surfaceFromComposerShell() {
    if (isProjectLanding()) return projectComposerContext() ? 'chat' : null;
    const plusButton = findComposerPlusButton();
    if (!plusButton || !visible(plusButton)) return null;
    const composer = plusButton.closest('form[data-chatgpt-composer],form[data-type="unified-composer"],form');
    if (!composer || !visible(composer)) return null;

    // detectSurface checks explicit mode/route/DOM and sidebar evidence first.
    // Repeating those scans here cannot provide a new synchronous observation.
    return 'chat';
  }

  function detectSurface() {
    // Live Composer-mode state is stronger evidence than route/sidebar history.
    // A visible composer shell is the narrow fallback for the blank/new-chat screen;
    // this is not a blanket "unknown means Chat" default.
    return surfaceFromComposerModeGroup() || surfaceFromRoute() || activeSurfaceFromDom() ||
      surfaceFromConversationNav() || surfaceFromComposerShell() || 'unknown';
  }

  function isChatSurface() {
    return currentSurface === 'chat';
  }

  function clickedSurfaceControl(node) {
    const exact = clickedComposerMode(node);
    if (exact) return exact;
    const el = node?.closest?.(SURFACE_CONTROL_SELECTOR);
    if (!el || !isLikelySurfaceSwitcherControl(el)) return null;
    return surfaceFromControl(el);
  }

  function dotsNavigationAllowed() {
    return /^\/dots(?:\/[^/]+)?\/?$/.test(location.pathname);
  }

  function dotsAuthoritativeHref(node) {
    const button = node?.closest?.('button[data-href], [role="button"][data-href]');
    if (!button || isOwnedNode(button) || node?.closest?.('a[href]') || button.closest('a[href]') ||
        !button.closest(NAV_SELECTOR) || button.closest('form,[contenteditable="true"]')) return null;
    const raw = button.getAttribute('data-href')?.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('?')) return null;
    try {
      const url = new URL(raw, location.href);
      return url.origin === location.origin && url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
    } catch { return null; }
  }

  function findNewChatAuto() {
    if (dotsNavigationAllowed()) return null;
    let best = null, bestScore = 0;
    for (const el of document.querySelectorAll('a, button, [role="button"]')) {
      // Reject ineligible controls before any layout or text read. Measuring
      // historical buttons can defeat content-visibility on long conversations.
      if (isOwnedNode(el) || el.closest('#thread,#thread-bottom-container,form,[data-app-action-sidebar-project-row]')) continue;
      const r = visibleRect(el);
      if (!r) continue;
      const b = semanticBlob(el);
      let s = 0;
      if (/new\s*chat|새\s*채팅|新しいチャット|新規チャット/i.test(b)) s += 120;
      if (/create.*chat|chat.*create/i.test(b)) s += 70;
      if ((el.getAttribute('href') || '') === '/') s += 45;
      if (/new-chat|create-new-chat/i.test(el.getAttribute('data-testid') || '')) s += 100;
      if (el.tagName === 'BUTTON' || el.tagName === 'A') s += 4;
      if (r.left < 520 && r.top < 220) s += 16;
      if (s > bestScore) { best = el; bestScore = s; }
    }
    return bestScore >= 60 ? best : null;
  }


  // Clipboard file/image and long-text paste are handled only by src/content.js.

  // Keyboard shortcut execution lives in src/keyboard-main.js (MAIN world).

  function composerAnchor() {
    if (isProjectLanding()) return projectComposerContext()?.editor || null;
    const candidates = selector => [...document.querySelectorAll(selector)].filter(node =>
      visible(node) && !isOwnedNode(node) && !node.closest('dialog,[role="dialog"],[aria-modal="true"],nav,aside,[inert]'));
    const primary = new Set([...candidates('[data-composer-markdown][role="textbox"]'), ...candidates('#prompt-textarea')]);
    if (primary.size) return primary.size === 1 ? [...primary][0] : null;
    for (const selector of ['textarea', '[contenteditable="true"][data-lexical-editor="true"]', '[contenteditable="true"]']) {
      const matches = candidates(selector);
      if (matches.length) return matches.length === 1 ? matches[0] : null;
    }
    return null;
  }


  // Manual-only current picker engine.
  // Selector and Simple/Advanced execution order follow the current picker
  // verified in bwhurd/chatgpt-custom-shortcuts-pro@648909087e601f06c8d4d14714261087cbb5162e.
  // This is intentionally reduced to one explicit model target and two Chat efforts and has no
  // catalog scan, route watcher, retry loop or automatic invocation.
  const MANUAL_MODEL_TRIGGER_SELECTOR =
    'button[data-composer-navigation-target="reasoning"][data-selected-reasoning-effort][aria-haspopup="menu"][id^="radix-"]';
  const MANUAL_MODEL_MENU_SELECTOR =
    '[data-radix-menu-content][data-state="open"][role="menu"]';
  const MANUAL_MODEL_PICKER_VIEW_SELECTOR = '[data-model-picker-view]';
  const MANUAL_MODEL_EFFORTS = new Set(['instant', 'high']);
  function validManualModelTarget(targetModel) {
    return targetModel === 'GPT-6.2';
  }
  function manualEffortToken(trigger) {
    const token = trigger?.getAttribute('data-selected-reasoning-effort');
    return token === 'none' ? 'instant' : token;
  }
  let manualModelSwitchBusy = false;
  let activeManualModelAttempt = null;

  function manualModelAttemptValid(attempt = activeManualModelAttempt) {
    return !!attempt && !attempt.cancelled && isChatSurface() &&
      attempt.href === location.href && attempt.surfaceSerial === surfaceSerial &&
      attempt.composer?.isConnected && composerAnchor() === attempt.composer &&
      attempt.trigger?.isConnected && findManualModelTrigger() === attempt.trigger;
  }

  function beginManualModelAttempt(trigger) {
    const composer = composerAnchor();
    const navigation = window.navigation;
    if (!trigger || !composer || !navigation?.addEventListener || !navigation?.removeEventListener) return null;
    const attempt = {trigger, composer, href:location.href, surfaceSerial, menu:null,
      opened:false, cancelled:false, restoreComposerFocus:composer.contains(document.activeElement)};
    const onNavigate = event => {
      if (event.navigationType === 'push' || event.navigationType === 'traverse' ||
          attempt.href !== location.href || (event.from?.url && event.from.url !== location.href)) {
        attempt.cancelled = true;
      }
    };
    const onPageHide = () => { attempt.cancelled = true; };
    const onUserPointer = event => {
      if (!event.isTrusted || composer.contains(event.target) ||
          trigger.contains(event.target) || attempt.menu?.contains(event.target)) return;
      attempt.restoreComposerFocus = false;
    };
    if (attempt.restoreComposerFocus) document.addEventListener('pointerdown', onUserPointer, true);
    navigation.addEventListener('currententrychange', onNavigate);
    window.addEventListener('pagehide', onPageHide);
    attempt.dispose = () => {
      navigation.removeEventListener('currententrychange', onNavigate);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('pointerdown', onUserPointer, true);
    };
    return attempt;
  }

  // Picker Helpers: DOM inspection/click/key/wait primitives only.
  // These helpers never schedule an automatic model switch.
  function pickerWaitFor(getter, {timeout = 900, interval = 25, cleanup = false} = {}) {
    return new Promise(resolve => {
      const startedAt = Date.now();
      const check = () => {
        if (!cleanup && !manualModelAttemptValid()) return resolve(null);
        let value = null;
        try { value = getter(); } catch {}
        if (value) return resolve(value);
        if (Date.now() - startedAt >= timeout) return resolve(null);
        setTimeout(check, interval);
      };
      check();
    });
  }

  function pickerControlLabel(el) {
    return [
      textOf(el),
      el?.getAttribute?.('aria-label') || '',
      el?.getAttribute?.('title') || '',
      el?.getAttribute?.('data-testid') || ''
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  }

  function pickerIsVoiceControl(el) {
    if (!el || !(el instanceof Element)) return false;
    const control = el.closest('button,[role="button"]') || el;
    return /voice|dictat|microphone|\bmic\b|record(?:ing)?|语音|語音|麦克风|麥克風|录音|錄音/i
      .test(pickerControlLabel(control));
  }

  function pickerSafeClick(el) {
    if (!manualModelAttemptValid() || !(el instanceof Element) || !el.isConnected || !visible(el)) return false;
    const attempt = activeManualModelAttempt;
    if (el !== attempt.trigger && !attempt.menu?.contains(el)) return false;
    if (el.matches?.(':disabled,[aria-disabled="true"]')) return false;
    if (pickerIsVoiceControl(el)) return false;
    try {
      el.scrollIntoView?.({block:'center', inline:'center'});
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const point = document.elementFromPoint?.(x, y);
      if (point instanceof Element) {
        const belongs = point === el || el.contains(point) ||
          (point !== document.body && point !== document.documentElement && point.contains(el));
        if (!belongs || pickerIsVoiceControl(point)) return false;
      }
      // The native click may manage focus itself. Do not add extra focus changes
      // between the trigger, picker rows and the editor (IME composition).
      if (!manualModelAttemptValid() || !el.isConnected) return false;
      el.click();
      return true;
    } catch {
      return false;
    }
  }

  function pickerPressKey(el, key, code = key) {
    if (!manualModelAttemptValid() || !(el instanceof Element) || !el.isConnected ||
        !activeManualModelAttempt.menu?.contains(el)) return false;
    for (const type of ['keydown', 'keyup']) {
      if (!manualModelAttemptValid() || !el.isConnected) return false;
      el.dispatchEvent(new KeyboardEvent(type, {
        key, code, bubbles:true, cancelable:true
      }));
    }
    return true;
  }

  function findManualModelTrigger() {
    if (isProjectLanding()) return projectComposerContext()?.trigger || null;
    const anchor = composerAnchor();
    if (!anchor) return null;
    const triggers = [...document.querySelectorAll(MANUAL_MODEL_TRIGGER_SELECTOR)]
      .filter(el => visible(el) && !isOwnedNode(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
        !el.closest('dialog,[role="dialog"],[aria-modal="true"],nav,aside,[inert]'));
    if (triggers.length !== 1) return null;
    const trigger = triggers[0];
    const form = trigger.closest('form');
    if (form && form !== anchor.closest('form')) return null;
    const shell = trigger.parentElement?.closest('[data-testid*="composer" i],[data-type*="composer" i],#thread-bottom');
    if (shell && !shell.contains(anchor)) return null;
    // A unique unscoped native trigger is retained for the known global picker.
    return trigger;
  }

  function getOpenManualModelMenus(trigger) {
    const triggerId = trigger?.id || '';
    if (!triggerId) return [];
    const controlledId = trigger.getAttribute('aria-controls');
    return [...document.querySelectorAll(MANUAL_MODEL_MENU_SELECTOR)]
      .filter(menu => visible(menu) && !isOwnedNode(menu))
      .filter(menu => (menu.getAttribute('aria-labelledby') || '').split(/\s+/).includes(triggerId) ||
        (!!controlledId && menu.id === controlledId));
  }

  function getManualModelPickerState(trigger) {
    const attempt = activeManualModelAttempt;
    if (!manualModelAttemptValid(attempt) || !attempt.opened || trigger !== attempt.trigger) return null;
    const menus = getOpenManualModelMenus(trigger);
    if (menus.length !== 1) return null;
    const menu = menus[0];
    // A newly opened native menu is not ours once the first menu disappears.
    if (attempt.menu && attempt.menu !== menu) return null;
    attempt.menu = menu;
    const view = menu.querySelector(MANUAL_MODEL_PICKER_VIEW_SELECTOR);
    return view instanceof Element ? {trigger, menu, view} : null;
  }

  // Manual Model Switch Engine: one explicit user action owns one bounded attempt.
  async function openManualModelPicker(trigger) {
    const attempt = activeManualModelAttempt;
    if (!manualModelAttemptValid(attempt) || !(trigger instanceof Element)) return null;
    // Do not take ownership of a menu the user opened independently.
    if (trigger.getAttribute('aria-expanded') === 'true' || getOpenManualModelMenus(trigger).length) return null;
    if (!pickerSafeClick(trigger)) return null;
    attempt.opened = true;
    return pickerWaitFor(() => getManualModelPickerState(trigger), {timeout:900, interval:25});
  }

  function getActiveManualModelRows(view) {
    if (!(view instanceof Element)) return [];
    return [...view.querySelectorAll('[role="menuitemradio"]')]
      .filter(row => !row.closest('[inert],[data-active="false"]'));
  }

  // Real picker rows have no model id attribute; the title is the first leaf
  // element's text. Some rows (GPT-5.6) carry an extra subtitle leaf, so only
  // the first non-empty leaf is the title.
  function getManualModelRowTitle(row) {
    if (!(row instanceof Element)) return '';
    for (const el of row.querySelectorAll('*')) {
      if (el.childElementCount) continue;
      const text = textOf(el).replace(/\s+/g, ' ').trim();
      if (text) return text;
    }
    return '';
  }

  function getSelectedManualModelTitle(view) {
    const rows = [...(view?.querySelectorAll?.('[role="menuitemradio"]') || [])]
      .filter(item => item.getAttribute('data-model-selected') === 'true');
    return rows.length === 1 ? getManualModelRowTitle(rows[0]) : '';
  }

  function parseManualModelTitle(value, allowEffortSuffix = false) {
    let text = String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!text) return '';
    if (allowEffortSuffix) text = text.replace(/\s+(?:instant|medium|high|extra high|max)$/, '').trim();
    const token = text.replace(/_/g, '-').replace(/\s+/g, '-');
    if (token === '5.6' || token === 'gpt-5.6' || token === 'gpt-5-6' || token === 'gpt-5-6-thinking') return 'GPT-5.6';
    if (token === '6.2' || token === 'gpt-6.2' || token === 'gpt-6-2' || token === 'gpt-6-2-thinking') return 'GPT-6.2';
    return '';
  }

  function getManualTriggerModelTitle(trigger) {
    if (!(trigger instanceof Element)) return '';
    const candidates = new Set();
    const add = value => {
      const title = parseManualModelTitle(value, false);
      if (title) candidates.add(title);
    };
    for (const label of trigger.querySelectorAll('[data-model-selection-label]')) {
      add(label.getAttribute('data-model-selection-label'));
      add(textOf(label));
    }
    const visibleTitle = parseManualModelTitle(textOf(trigger), true);
    if (visibleTitle) candidates.add(visibleTitle);
    return candidates.size === 1 ? [...candidates][0] : '';
  }

  function getConfirmedManualModelTitle(state) {
    const rowTitle = getSelectedManualModelTitle(state?.view);
    const triggerTitle = getManualTriggerModelTitle(state?.trigger);
    if (rowTitle && triggerTitle && rowTitle !== triggerTitle) return '';
    return rowTitle || triggerTitle;
  }

  async function selectManualModel(state, targetModel) {
    let current = state;
    let view = current?.view;
    if (!(view instanceof Element)) return null;

    if (view.getAttribute('data-model-picker-view') !== 'advanced') {
      const toggle = view.querySelector('[data-model-picker-view-toggle="true"]');
      if (!(toggle instanceof Element) || !pickerSafeClick(toggle)) return null;
      current = await pickerWaitFor(() => {
        if (!isChatSurface()) return null;
        const next = getManualModelPickerState(state.trigger);
        return next?.view?.getAttribute('data-model-picker-view') === 'advanced' ? next : null;
      }, {timeout:1000, interval:25});
      if (!current) return null;
      view = current.view;
    }

    const rows = await pickerWaitFor(() => {
      const next = getManualModelPickerState(state.trigger);
      if (next?.view?.getAttribute('data-model-picker-view') !== 'advanced') return null;
      const active = getActiveManualModelRows(next.view);
      return active.length ? active : null;
    }, {timeout:1000, interval:25});
    if (!rows) return null;

    const matches = rows.filter(row => getManualModelRowTitle(row) === targetModel)
      .filter(row => !row.matches?.(':disabled,[aria-disabled="true"]'));
    if (matches.length !== 1 || !isChatSurface()) return null;
    const clickedMenu = current.menu;
    if (!pickerSafeClick(matches[0])) return null;

    return pickerWaitFor(() => {
      if (!isChatSurface()) return null;
      const next = getManualModelPickerState(state.trigger);
      if (next?.view?.getAttribute('data-model-picker-view') === 'simple') {
        return getConfirmedManualModelTitle(next) === targetModel ? next : null;
      }
      const pickerClosed = clickedMenu instanceof Element &&
        state.trigger.getAttribute('aria-expanded') !== 'true' &&
        !getOpenManualModelMenus(state.trigger).length;
      if (!pickerClosed || getManualTriggerModelTitle(state.trigger) !== targetModel) return null;
      return {trigger:state.trigger, menu:clickedMenu, view:null, modelPickerClosed:true};
    }, {timeout:1200, interval:25});
  }

  async function reopenManualModelPickerAfterConfirmedSelection(state, targetModel) {
    const attempt = activeManualModelAttempt;
    if (!state?.modelPickerClosed || !manualModelAttemptValid(attempt) ||
        getManualTriggerModelTitle(state.trigger) !== targetModel ||
        state.trigger.getAttribute('aria-expanded') === 'true' ||
        getOpenManualModelMenus(state.trigger).length) return null;
    // The native picker may close after a model-family change. Reopen only to
    // finish the effort phase of this same explicit user action, never to retry
    // an unconfirmed model selection.
    attempt.menu = null;
    attempt.opened = false;
    const reopened = await openManualModelPicker(state.trigger);
    if (!reopened || getConfirmedManualModelTitle(reopened) !== targetModel) return null;
    return reopened;
  }

  function readManualModelEffort(state) {
    const view = state?.view;
    if (!(view instanceof Element) || view.getAttribute('data-model-picker-view') !== 'simple') return null;
    const control = view.querySelector('[data-reasoning-slider="true"]');
    if (!(control instanceof Element) || control.closest('[inert],[data-active="false"]')) return null;
    const slider = control.querySelector('[role="slider"][aria-valuemin][aria-valuemax][aria-valuenow]');
    if (!(slider instanceof Element)) return null;
    const min = Number(slider.getAttribute('aria-valuemin'));
    const max = Number(slider.getAttribute('aria-valuemax'));
    const value = Number(slider.getAttribute('aria-valuenow'));
    if (![min,max,value].every(Number.isSafeInteger)) return null;
    if (min < 0 || max < min || value < min || value > max) return null;
    return {control, slider, min, max, value};
  }

  async function setManualModelEffort(state, targetModel, targetEffort) {
    // Model selection has already returned the confirmed Simple view.
    let current = state;
    if (!manualModelAttemptValid() || current?.view?.getAttribute('data-model-picker-view') !== 'simple') return null;
    let effort = await pickerWaitFor(() => {
      const next = getManualModelPickerState(current.trigger);
      if (!next) return null;
      current = next;
      return readManualModelEffort(next);
    }, {timeout:700, interval:25});
    if (!effort || effort.max - effort.min > 4) return null;
    // Use the current trigger's named effort, not a guessed High index.
    // Only step through recognized, ordered effort states and verify each move.
    const order = ['instant','medium','high','extra-high','max'];
    const normalized = token => ['extra_high','xhigh','extra high'].includes(token) ? 'extra-high' : token;
    for (let step = 0; step <= 4; step += 1) {
      if (!isChatSurface() || getConfirmedManualModelTitle(current) !== targetModel) return null;
      const token = normalized(manualEffortToken(current.trigger));
      if (token === targetEffort) return current;
      const index = order.indexOf(token);
      const wanted = order.indexOf(targetEffort);
      if (index < 0 || wanted < 0 || step === 4) return null;
      const direction = wanted > index ? 1 : -1;
      const expected = effort.value + direction;
      if (expected < effort.min || expected > effort.max) return null;
      if (!pickerPressKey(effort.control, direction > 0 ? 'ArrowRight' : 'ArrowLeft')) return null;
      effort = await pickerWaitFor(() => {
        if (!isChatSurface()) return null;
        const nextState = getManualModelPickerState(current.trigger);
        if (!nextState || getConfirmedManualModelTitle(nextState) !== targetModel) return null;
        const next = readManualModelEffort(nextState);
        if (next?.value !== expected) return null;
        const nextToken = normalized(manualEffortToken(nextState.trigger));
        if (order.indexOf(nextToken) !== index + direction) return null;
        current = nextState;
        return next;
      }, {timeout:500, interval:25});
      if (!effort) return null;
    }
    return null;
  }

  async function closeManualModelPicker(attempt) {
    if (!attempt?.opened) return true;
    const {menu, trigger} = attempt;
    if (!menu) return false;
    const stillOwned = () => menu.isConnected && getOpenManualModelMenus(trigger).includes(menu);
    if (!stillOwned()) return !menu.isConnected || menu.getAttribute('data-state') !== 'open';
    // Dispatch only from the exact menu owned by this attempt, not the document.
    menu.dispatchEvent(new KeyboardEvent('keydown', {
      key:'Escape', code:'Escape', bubbles:true, cancelable:true
    }));
    return !!(await pickerWaitFor(() => !stillOwned() ? true : null,
      {timeout:450, interval:25, cleanup:true}));
  }

  function restoreManualModelComposerFocus(attempt, menuClosed) {
    if (!menuClosed || !attempt?.restoreComposerFocus || attempt.cancelled ||
        !document.hasFocus() || !isChatSurface() || attempt.href !== location.href ||
        attempt.surfaceSerial !== surfaceSerial || !attempt.composer.isConnected ||
        composerAnchor() !== attempt.composer) return;
    const active = document.activeElement;
    if (attempt.composer.contains(active)) return;
    // A focusable control selected independently by the user must keep focus.
    if (active && active !== document.body && active !== document.documentElement &&
        !attempt.trigger.contains(active) && !attempt.menu?.contains(active)) return;
    attempt.composer.focus({preventScroll:true});
  }

  async function runManualModelSwitch(targetModel, targetEffort) {
    if (!validManualModelTarget(targetModel) || !MANUAL_MODEL_EFFORTS.has(targetEffort)) {
      return {ok:false, code:'invalid-target', targetModel};
    }
    if (!isChatSurface()) return {ok:false, code:'not-chat', targetModel};
    if (manualModelSwitchBusy) return {ok:false, code:'busy', targetModel};

    manualModelSwitchBusy = true;
    let state = null;
    const ownedTrigger = findManualModelTrigger();
    let attempt = null;
    let outcome = null;
    let menuClosed = true;
    try {
      attempt = beginManualModelAttempt(ownedTrigger);
      activeManualModelAttempt = attempt;
      state = await openManualModelPicker(ownedTrigger);
      if (!state) {
        outcome = {ok:false, code:'picker-unavailable', targetModel};
      } else {
        state = await selectManualModel(state, targetModel);
        if (!state) {
          outcome = {ok:false, code:'model-select-failed', targetModel};
        } else {
          if (state.modelPickerClosed && manualEffortToken(state.trigger) !== targetEffort) {
            state = await reopenManualModelPickerAfterConfirmedSelection(state, targetModel);
          }
          if (!state) {
            outcome = {ok:false, code:'effort-select-failed', targetModel};
          } else {
            if (!state.modelPickerClosed) {
              state = await setManualModelEffort(state, targetModel, targetEffort);
              if (!state) outcome = {ok:false, code:'effort-select-failed', targetModel};
            }
            if (!outcome && getConfirmedManualModelTitle(state) !== targetModel) {
              outcome = {ok:false, code:'model-verify-failed', targetModel};
            } else if (!outcome && manualEffortToken(state.trigger) !== targetEffort) {
              outcome = {ok:false, code:'effort-verify-failed', targetModel};
            } else if (!outcome) {
              outcome = {ok:true, targetModel, effort:targetEffort};
            }
          }
        }
      }
    } finally {
      try {
        menuClosed = await closeManualModelPicker(attempt);
      } finally {
        try {
          restoreManualModelComposerFocus(attempt, menuClosed);
        } finally {
          attempt?.dispose();
          activeManualModelAttempt = null;
          manualModelSwitchBusy = false;
        }
      }
    }
    if (attempt?.cancelled || (attempt && (!isChatSurface() || attempt.href !== location.href ||
        attempt.surfaceSerial !== surfaceSerial || !attempt.composer.isConnected || composerAnchor() !== attempt.composer))) {
      return {ok:false, code:'target-cancelled', targetModel};
    }
    return outcome?.ok ? {...outcome, menuClosed} : outcome;
  }

  // Isolated-world manual switch API. Merely exposing this object performs
  // no model DOM read or write; only an explicit caller starts an attempt.
  globalThis.__cgpuiManualModelEngine = Object.freeze({
    switchTo: runManualModelSwitch,
    switchToEffort: targetEffort => runManualModelSwitch('GPT-6.2', targetEffort),
  });

  function zipAutoEnabled() {
    return state.settings.zipAutoMode !== false;
  }

  function isProjectLanding() {
    // Existing project links use /g/g-p-...; /project is the project landing variant.
    try { return /^\/g\/g-p-[a-z0-9_-]+(?:\/project)?\/?$/i.test(location.pathname); }
    catch { return false; }
  }

  const PROJECT_EDITOR_SELECTOR = '#prompt-textarea,[data-composer-markdown][role="textbox"],textarea,[contenteditable="true"][role="textbox"]';
  const PROJECT_PLUS_SELECTOR = 'button[data-composer-navigation-target="add-context"],button[data-testid="composer-plus-btn"],button[aria-label="Add files and more"],button[aria-label="Add files"],button[aria-label="파일 추가"],button[aria-label="파일 및 기타 추가"],button[aria-label="첨부"]';
  let markedProjectComposer = null;

  function projectComposerContext() {
    // Never choose a project title/source editor or a global/adjacent file input.
    // Prefer the explicit native composer form: its file inputs may be outside
    // the footer. Otherwise require the controls in one bounded non-form shell.
    const editors = [...document.querySelectorAll(PROJECT_EDITOR_SELECTOR)]
      .filter(editor => visible(editor) && !isOwnedNode(editor) &&
        editor.closest('main') && !editor.closest('nav,aside,dialog,[role="dialog"],[aria-modal="true"],[inert]') &&
        !editor.disabled && !editor.readOnly && editor.getAttribute('contenteditable') !== 'false');
    const contexts = [];
    for (const editor of editors) {
      const form = editor.closest('form[data-chatgpt-composer],form[data-type="unified-composer"]');
      for (let root = form || editor.parentElement, depth = 0; root && depth < 8; root = form ? null : root.parentElement, depth++) {
        if (root.matches('main,body,html,nav,aside,dialog,[role="dialog"],[aria-modal="true"],[inert]')) break;
        const plus = [...root.querySelectorAll(PROJECT_PLUS_SELECTOR)].filter(node => visible(node) && !isOwnedNode(node) && !node.disabled && node.getAttribute('aria-disabled') !== 'true');
        const triggers = [...root.querySelectorAll(MANUAL_MODEL_TRIGGER_SELECTOR)].filter(node => visible(node) && !isOwnedNode(node) && !node.disabled && node.getAttribute('aria-disabled') !== 'true');
        if (plus.length !== 1 || triggers.length !== 1) continue;
        if (editors.filter(node => root.contains(node)).length !== 1) break;
        contexts.push({root, editor, plus:plus[0], trigger:triggers[0]});
        break;
      }
    }
    return contexts.length === 1 ? contexts[0] : null;
  }

  function markProjectComposer(context) {
    if (markedProjectComposer?.root === context?.root && markedProjectComposer?.editor === context?.editor) return;
    if (markedProjectComposer) {
      markedProjectComposer.root.removeAttribute('data-cgpui-project-composer');
      markedProjectComposer.editor.removeAttribute('data-cgpui-project-editor');
    }
    markedProjectComposer = context || null;
    if (context) {
      context.root.setAttribute('data-cgpui-project-composer','1');
      context.editor.setAttribute('data-cgpui-project-editor','1');
    }
  }

  function composerControlHost() {
    if (isProjectLanding()) return projectComposerContext()?.root || null;
    const anchor = composerAnchor();
    if (!anchor) return null;
    return anchor.closest('form') || anchor.closest('[data-testid*="composer" i],[data-type*="composer" i],#thread-bottom') ||
      anchor.parentElement?.parentElement ||
      anchor.parentElement ||
      null;
  }

  function findComposerPlusButton() {
    if (isProjectLanding()) return projectComposerContext()?.plus || null;
    const host = composerControlHost();
    if (!host) return null;
    const selectors = [
      'button[data-composer-navigation-target="add-context"]',
      '[data-testid="composer-plus-btn"]',
      'button[aria-label="Add files and more"]',
      'button[aria-label*="files and more" i]',
      'button[aria-label*="add files" i]',
      'button[aria-label*="첨부" i]',
      'button[aria-label*="파일" i]'
    ];
    for (const selector of selectors) {
      for (const button of host.querySelectorAll(selector)) {
        if (visible(button) && !isOwnedNode(button)) return button;
      }
    }
    for (const button of host.querySelectorAll('button')) {
      if (!visible(button) || isOwnedNode(button)) continue;
      const label = [
        button.getAttribute('aria-label'),
        button.getAttribute('title'),
        button.textContent
      ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
      if (
        label === '+' ||
        /add files and more|add files|attach|upload|파일.*추가|파일.*첨부|첨부/.test(label)
      ) return button;
    }
    return null;
  }

  function removeComposerControls() {
    markProjectComposer(null);
    document.getElementById(`${APP}-quick-model-slot`)?.remove();
  }

  function syncZipButtonState() {
    const button = document.getElementById(`${APP}-zip-mode-button`);
    if (!button) return;
    const active = zipAutoEnabled();
    const pressed = String(active);
    const title = active ? 'ZIP 자동 분류 ON' : 'ZIP 자동 분류 OFF';
    if (button.textContent !== 'Z') button.textContent = 'Z';
    if (button.dataset.active !== pressed) button.dataset.active = pressed;
    if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
    if (button.getAttribute('aria-label') !== title) button.setAttribute('aria-label', title);
    if (button.title !== title) button.title = title;
  }

  function syncManualModelButtonBusyState(busy = manualModelSwitchBusy) {
    for (const id of [`${APP}-model-l-button`, `${APP}-model-h-button`]) {
      const button = document.getElementById(id);
      if (!button) continue;
      button.disabled = !!busy;
      button.dataset.busy = String(!!busy);
    }
  }

  function manualModelButtonErrorMessage(result, label) {
    const code = String(result?.code || '');
    if (code === 'not-chat') return 'Chat 모드에서만 모델을 전환할 수 있습니다.';
    if (code === 'target-cancelled') return '대화가 바뀌어 모델 전환을 종료했습니다.';
    if (code === 'busy') return '모델 전환이 이미 진행 중입니다.';
    if (code === 'picker-unavailable') return '현재 모델 선택기를 찾지 못했습니다.';
    if (code === 'model-select-failed' || code === 'model-verify-failed') return `${label} 모델 선택에 실패했습니다.`;
    if (code === 'effort-select-failed' || code === 'effort-verify-failed') return `${label} 추론 수준 적용에 실패했습니다.`;
    return `${label} 전환에 실패했습니다. 다시 시도하려면 버튼을 다시 누르세요.`;
  }

  async function handleManualModelButtonClick(event, targetModel, targetEffort, label) {
    event.preventDefault();
    event.stopPropagation();
    if (!isChatSurface()) return;
    if (manualModelSwitchBusy) {
      toast('모델 전환이 이미 진행 중입니다.');
      return;
    }
    const task = runManualModelSwitch(targetModel, targetEffort);
    syncManualModelButtonBusyState(true);
    try {
      const result = await task;
      if (!result?.ok) toast(manualModelButtonErrorMessage(result, label));
      else if (!result.menuClosed) toast(`${label} 적용 완료 · 메뉴 닫힘 미확인`);
    } catch (error) {
      console.error('[ChatGPT Tweaks] manual model button failed', error);
      toast(`${label} 전환 중 오류가 발생했습니다.`);
    } finally {
      syncManualModelButtonBusyState(manualModelSwitchBusy);
    }
  }

  function keepComposerFocusOnMouseDown(event) {
    if (event.button !== 0 || !isChatSurface()) return;
    const editor = composerAnchor();
    if (editor?.contains(document.activeElement)) event.preventDefault();
  }

  function ensureManualModelButton(id, label, targetModel, targetEffort, switchLabel = `${label}로 전환`) {
    let button = document.getElementById(id);
    if (!button) {
      button = document.createElement('button');
      button.id = id;
      button.type = 'button';
      button.textContent = label;
      button.setAttribute('aria-label', switchLabel);
      button.title = switchLabel;
      button.addEventListener('mousedown', keepComposerFocusOnMouseDown);
      button.addEventListener('click', event => {
        void handleManualModelButtonClick(event, targetModel, targetEffort, label);
      });
    }
    return button;
  }

  function ensureZipButton() {
    let button = document.getElementById(`${APP}-zip-mode-button`);
    if (button) return button;

    button = document.createElement('button');
    button.id = `${APP}-zip-mode-button`;
    button.type = 'button';
    button.addEventListener('mousedown', keepComposerFocusOnMouseDown);
    button.addEventListener('click', async event => {
      event.preventDefault();
      event.stopPropagation();
      if (!isChatSurface()) return;
      try {
        await updateSettings(latest => {
          latest.settings.zipAutoMode = !latest.settings.zipAutoMode;
          return latest;
        });
        // The latest snapshot may include settings from another tab.
        applyAll();
      } catch (error) {
        toast(error?.message || '설정을 저장하지 못했습니다.');
      }
      syncZipButtonState();
    });
    return button;
  }

  function placeComposerControlSlot(slot, plusButton) {
    const parent = plusButton?.parentElement;
    if (!parent) return false;
    if (slot.parentElement !== parent || plusButton.nextElementSibling !== slot) {
      plusButton.insertAdjacentElement('afterend', slot);
    }
    return slot.parentElement === parent && plusButton.nextElementSibling === slot;
  }

  function ensureComposerControls() {
    if (!isChatSurface()) {
      removeComposerControls();
      return;
    }

    const project = isProjectLanding() ? projectComposerContext() : null;
    const plusButton = isProjectLanding() ? project?.plus : findComposerPlusButton();
    if (!plusButton) {
      removeComposerControls();
      return;
    }
    markProjectComposer(project);

    let slot = document.getElementById(`${APP}-quick-model-slot`);
    if (!slot) {
      slot = document.createElement('div');
      slot.id = `${APP}-quick-model-slot`;
    }
    if (!placeComposerControlSlot(slot, plusButton)) {
      return;
    }

    const zipButton = ensureZipButton();
    const modelLButton = ensureManualModelButton(`${APP}-model-l-button`, 'L', 'GPT-6.2', 'instant', 'GPT-6.2 Instant로 전환');
    const modelHButton = ensureManualModelButton(`${APP}-model-h-button`, 'H', 'GPT-6.2', 'high', 'GPT-6.2 High로 전환');
    const controls = [zipButton, modelLButton, modelHButton];
    controls.forEach((button, index) => {
      const current = slot.children[index];
      if (current !== button) slot.insertBefore(button, current || null);
    });
    for (const child of [...slot.children]) {
      if (!controls.includes(child)) child.remove();
    }
    syncZipButtonState();
    syncManualModelButtonBusyState();
  }

  function setSurface(next) {
    if (!['chat', 'work', 'unknown'].includes(next)) return false;
    if (next === currentSurface) {
      publishSurfaceState(next, false);
      return false;
    }
    currentSurface = next;
    publishSurfaceState(next, true);

    if (next === 'chat') {
      injectStyles();
      if (document.body) applyAll();
    } else {
      deactivateChatFeatures();
    }
    refreshComposerLifecycleObserver();
    refreshScopedMutationRoots();
    return true;
  }

  function clearSurfaceTransition() {
    if (!pendingSurfaceRequest) return;
    pendingSurfaceRequest = null;
    clearTimeout(surfaceTransitionTimer);
    surfaceTransitionTimer = 0;
  }

  function refreshSurface() {
    if (pendingSurfaceRequest) {
      const exactComposer = surfaceFromComposerModeGroup();
      const requested = pendingSurfaceRequest.requested;
      const route = surfaceFromRoute();
      const active = activeSurfaceFromDom();
      // During a trusted mode switch, stale sidebar history must not promote the old surface.
      const confirmed = exactComposer === requested || active === requested || route === requested;
      if (confirmed) {
        clearSurfaceTransition();
        return setSurface(requested);
      }
      setSurface('unknown');
      return false;
    }
    return setSurface(detectSurface());
  }

  function beginSurfaceTransition(requested) {
    if (!['chat', 'work'].includes(requested)) return false;
    clearTimeout(surfaceTransitionTimer);
    pendingSurfaceRequest = {requested};
    setSurface('unknown');
    queueMicrotask(refreshSurface);
    requestAnimationFrame(refreshSurface);
    surfaceTransitionTimer = setTimeout(() => {
      if (!pendingSurfaceRequest || pendingSurfaceRequest.requested !== requested) return;
      clearSurfaceTransition();
      // Fail closed. A later real DOM/route mutation can still establish the surface.
      setSurface('unknown');
    }, 2500);
    return true;
  }

  function scheduleSurfaceSettle() {
    clearTimeout(surfaceSettleTimer);
    surfaceSettleTimer = setTimeout(() => {
      surfaceSettleTimer = 0;
      setSurface(detectSurface());
    }, 220);
  }

  function injectStyles() {
    if (document.getElementById(`${APP}-style`)) return;
    const s = document.createElement('style');
    s.id = `${APP}-style`;
    s.textContent = `
      #${APP}-newchat-overlay,.${APP}-menu-overlay{position:fixed;z-index:2147482996;display:none;background:transparent;text-decoration:none;cursor:pointer}
      #${APP}-quick-model-slot{display:inline-flex;align-items:center;gap:4px;flex:0 0 auto;margin-inline-start:2px;pointer-events:auto}
      #${APP}-quick-model-slot>button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:0 0 28px;height:28px;min-height:28px;max-height:28px;width:28px;min-width:28px;max-width:28px;padding:0;border:1px solid #d1d5db;border-radius:8px;background:#fff;color:#111;font:600 12px/1 system-ui,sans-serif;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.08);white-space:nowrap}
      #${APP}-zip-mode-button[data-active="true"]{background:#d9f99d;border-color:#a3e635;color:#1a2e05}
      #${APP}-quick-model-slot>button:disabled{opacity:.55;cursor:progress}
      #${APP}-quick-model-slot>button:not(:disabled):hover{filter:brightness(.97)}
      #${APP}-quick-model-slot>button:focus-visible{outline:2px solid currentColor;outline-offset:2px}
      #${APP}-toast{position:fixed;left:50%;bottom:92px;transform:translateX(-50%);z-index:2147483646;padding:9px 12px;border-radius:9px;background:#111;color:#fff;font:13px/1.35 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.28);display:none;max-width:min(680px,90vw)}
    `;
    (document.head || document.documentElement).appendChild(s);
  }

  function toast(msg, ms = 2200) {
    let el = document.getElementById(`${APP}-toast`);
    if (!el) { el = document.createElement('div'); el.id = `${APP}-toast`; document.body.appendChild(el); }
    el.textContent = msg; el.style.display = 'block';
    clearTimeout(el._timer); el._timer = setTimeout(() => { el.style.display = 'none'; }, ms);
  }

  function ensureNewChatOverlay() {
    if (!isChatSurface()) {
      document.getElementById(`${APP}-newchat-overlay`)?.remove();
      overlayTarget = null;
      return;
    }
    let overlay = document.getElementById(`${APP}-newchat-overlay`);
    if (!overlay) {
      overlay = document.createElement('a');
      overlay.id = `${APP}-newchat-overlay`;
      overlay.href = 'https://chatgpt.com/';
      overlay.setAttribute('aria-label', 'New chat');
      overlay.title = 'New chat';
      bindOverlayGestures(overlay, () => overlayTarget, () =>
        isChatSurface() && state.settings.newChatLink);
      document.body.appendChild(overlay);
    }
    if (!state.settings.newChatLink) { overlayTarget = null; hideOverlay(overlay); return; }

    const target = findNewChatAuto();
    overlayTarget = target;
    if (!target || usableMenuHref(target)) { hideOverlay(overlay); return; }
    syncNewChatOverlay();
  }

  const overlayRectCache = new WeakMap();

  function visibleRect(el) {
    if (!el || !el.isConnected) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) return null;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return null;
    return r;
  }

  function hideOverlay(overlay) {
    if (!overlay) return;
    overlayRectCache.delete(overlay);
    if (overlay.style.display !== 'none') overlay.style.display = 'none';
  }

  function applyOverlayRect(overlay, r) {
    if (!overlay || !r) return;
    const box = [r.left, r.top, r.width, r.height].map(value => Math.round(value * 100) / 100).join('|');
    if (overlayRectCache.get(overlay) === box && overlay.style.display === 'block') return;
    overlayRectCache.set(overlay, box);
    const next = {
      display: 'block',
      left: `${r.left}px`,
      top: `${r.top}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
    };
    for (const [key, value] of Object.entries(next)) {
      if (overlay.style[key] !== value) overlay.style[key] = value;
    }
  }

  function syncNewChatOverlay() {
    const overlay = document.getElementById(`${APP}-newchat-overlay`);
    if (!overlay || !isChatSurface() || !state.settings.newChatLink || !overlayTarget ||
        usableMenuHref(overlayTarget)) {
      hideOverlay(overlay);
      return;
    }
    const r = visibleRect(overlayTarget);
    if (!r) {
      hideOverlay(overlay);
      return;
    }
    applyOverlayRect(overlay, r);
  }

  function bindOverlayGestures(overlay, getTarget, isEnabled) {
    function currentTarget(event) {
      const target = getTarget();
      if (!isEnabled() || !target?.isConnected || usableMenuHref(target) || !visibleRect(target)) return null;
      // A fixed overlay can lag a scroll or a native menu closing. Only use it
      // while the pointer still hits the intended underlying native control.
      if (event.detail !== 0 || event.type !== 'click') {
        if (typeof document.elementsFromPoint !== 'function') return null;
        const below = document.elementsFromPoint(event.clientX, event.clientY).find(el => el !== overlay);
        if (!below || (below !== target && !target.contains(below))) return null;
      }
      return target;
    }
    function guard(event) {
      const target = currentTarget(event);
      if (!target) {
        event.preventDefault();
        event.stopImmediatePropagation();
        hideOverlay(overlay);
        return null;
      }
      return target;
    }
    overlay.addEventListener('click', event => {
      const target = guard(event);
      if (!target || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      // Keep the existing native same-tab action instead of navigating the
      // fallback href. Stop the forwarded overlay event from firing twice.
      event.preventDefault();
      event.stopImmediatePropagation();
      target.click();
    });
    for (const type of ['auxclick','contextmenu','dragstart']) {
      overlay.addEventListener(type, guard);
    }
  }

  function normalizeProjectId(value) {
    const id = String(value || '').trim();
    return /^g-p-[a-z0-9_-]+$/i.test(id) ? id : null;
  }

  function projectRowFor(node) {
    return node?.closest?.('[data-app-action-sidebar-project-row][data-app-action-sidebar-project-id]') || null;
  }

  function projectHrefFromRow(row) {
    if (!row) return null;
    const id = normalizeProjectId(row.getAttribute('data-app-action-sidebar-project-id'));
    return id ? new URL(`/g/${id}`, location.origin).href : null;
  }

  function isProjectNewChatButton(button) {
    if (!button?.matches?.('button')) return false;
    const label = String(button.getAttribute('aria-label') || '').trim();
    return /(?:에서\s*새\s*채팅|new\s*chat|start\s+(?:a\s+)?chat|新しいチャット|新規チャット)/i.test(label);
  }

  function findProjectChatTargets() {
    return [...document.querySelectorAll('[data-app-action-sidebar-project-row][data-app-action-sidebar-project-id] button[aria-label]')]
      .filter(button => visible(button) && !isOwnedNode(button) && isProjectNewChatButton(button));
  }

  function projectHrefForTarget(target) {
    if (!target) return null;
    return projectHrefFromRow(projectRowFor(target));
  }

  const PROJECT_DRAG_MARKER = 'data-cgpui-project-draggable';
  const projectDragOriginals = new Map();

  function markProjectChatButton(button) {
    if (!button || !state.settings.newChatLink || !isChatSurface()) return false;
    const href = projectHrefForTarget(button);
    if (!href) return false;
    if (!projectDragOriginals.has(button)) projectDragOriginals.set(button, button.getAttribute('draggable'));
    if (button.getAttribute(PROJECT_DRAG_MARKER) !== '1') button.setAttribute(PROJECT_DRAG_MARKER, '1');
    if (button.getAttribute('draggable') !== 'true') button.setAttribute('draggable', 'true');
    return true;
  }

  function restoreProjectChatButton(button) {
    const original = projectDragOriginals.get(button);
    projectDragOriginals.delete(button);
    button.removeAttribute(PROJECT_DRAG_MARKER);
    // Restore only our own value, not a subsequent native change.
    if (button.getAttribute('draggable') !== 'true') return;
    if (original == null) button.removeAttribute('draggable');
    else button.setAttribute('draggable', original);
  }

  function clearProjectChatButtons() {
    for (const button of projectDragOriginals.keys()) restoreProjectChatButton(button);
    lastProjectMiddleOpen = null;
  }

  function syncProjectChatButtons() {
    if (!isChatSurface() || !state.settings.newChatLink) {
      clearProjectChatButtons();
      return;
    }
    const targets = findProjectChatTargets();
    const live = new Set(targets);
    for (const button of targets) markProjectChatButton(button);
    for (const button of projectDragOriginals.keys()) {
      if (!live.has(button)) restoreProjectChatButton(button);
    }
  }

  function projectButtonForPointerTarget(node) {
    const button = node?.closest?.('button[aria-label]');
    return button && isProjectNewChatButton(button) ? button : null;
  }


  function openProjectChatInNewTab(event, gesture = 'modifier-click') {
    if (dotsNavigationAllowed()) return false;
    if (!isChatSurface() || !state.settings.newChatLink) return false;
    const button = projectButtonForPointerTarget(event.target);
    const href = button ? projectHrefFromRow(projectRowFor(button)) : null;
    if (!button || !href) return false;
    window.open(href, '_blank', 'noopener');
    if (gesture === 'middle-down') {
      lastProjectMiddleOpen = {button, href, at: performance.now()};
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }

  function suppressDuplicateProjectAuxClick(event) {
    if (event.button !== 1 || !lastProjectMiddleOpen) return false;
    const button = projectButtonForPointerTarget(event.target);
    const previous = lastProjectMiddleOpen;
    lastProjectMiddleOpen = null;
    const duplicate = isChatSurface() && state.settings.newChatLink &&
      button === previous.button && projectHrefForTarget(button) === previous.href &&
      performance.now() - previous.at < 1200;
    if (!duplicate) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }

  function populateProjectDragData(event) {
    if (!isChatSurface() || !state.settings.newChatLink || !event.dataTransfer) return false;
    const button = projectButtonForPointerTarget(event.target);
    const href = button ? projectHrefFromRow(projectRowFor(button)) : null;
    if (!button || !href) return false;
    markProjectChatButton(button);
    event.dataTransfer.effectAllowed = 'link';
    event.dataTransfer.setData('text/uri-list', href);
    event.dataTransfer.setData('text/plain', href);
    return true;
  }

 function menuText(el) {
   // Exact menu item text, not the text of an entire sidebar or popover.
   return textOf(el).replace(/\s*(?:신규|NEW)\s*$/i, '').trim();
 }

 function menuCandidates() {
   const candidateSelector = 'a,button,[role="button"],[role="link"],[role="menuitem"],[data-radix-collection-item],[data-slot="dropdown-menu-item"]';
   const popupRootSelector = '[role="menu"],[data-radix-popper-content-wrapper],[data-testid*="popover" i],[data-side]';
   const roots = [
     ...document.querySelectorAll(NAV_SELECTOR),
     ...document.querySelectorAll(popupRootSelector),
   ];
   const seenRoots = new Set();
   const seen = new Set();
   const out = [];
   for (const root of roots) {
     if (!root || seenRoots.has(root) || root.closest?.('#thread,#thread-bottom-container')) continue;
     seenRoots.add(root);
     const candidates = [];
     if (root.matches?.(candidateSelector)) candidates.push(root);
     candidates.push(...root.querySelectorAll(candidateSelector));
     for (const el of candidates) {
       if (seen.has(el) || isOwnedNode(el) || el.closest('#thread,#thread-bottom-container') || !visible(el)) continue;
       seen.add(el);
       out.push(el);
     }
   }
   return out;
 }

 function isMenuLocation(el, entry, knownRect = null) {
   const r = knownRect || el.getBoundingClientRect();
   if (r.left < 0 || r.right > innerWidth + 2 || r.top < 0 || r.bottom > innerHeight + 2 || r.left > Math.min(900, innerWidth * 0.8)) return false;
   if (el.closest(NAV_SELECTOR)) return true;
   if (el.closest('[data-explore-row="destination"]') && el.closest('[data-slot="popover-content"]')) return true;
   if (!entry.explore) return r.left < 420 && r.top < 550;
   if (el.closest('[role="menu"],[role="menuitem"],[data-radix-popper-content-wrapper],[data-testid*="popover" i],[data-side],[data-state="open"]')) return true;
   // Portalled explore flyouts may not advertise a menu role. Require other
   // named explore entries within the same small container before matching.
   let p = el.parentElement;
   for (let depth = 0; p && depth < 5; p = p.parentElement, depth++) {
     const r2 = p.getBoundingClientRect();
     if (r2.width > 680 || r2.height > 700) break;
     const labels = [...p.querySelectorAll('a,button,[role="menuitem"],[role="button"],[data-radix-collection-item]')]
       .filter(visible).map(menuText);
     if (MENU_LINKS.filter(item => item.explore && item.names.some(name => labels.includes(name))).length >= 3) return true;
   }
   return false;
 }

 function menuDestinationMatch(el, entry, labelMatches) {
   const rail = el.getAttribute('data-sidebar-destination');
   if (rail !== null) return rail === entry.destination;
   const row = el.closest('[data-explore-row]');
   if (!row) return null;
   // Only the destination button, not its sibling pin/unpin control.
   if (row.getAttribute('data-explore-row') !== 'destination' || !el.id ||
       row.getAttribute('aria-labelledby') !== el.id) return false;
   const builtin = el.id.match(/-builtin:([a-z0-9_-]+)$/);
   return builtin ? entry.destination === 'builtin:' + builtin[1] : labelMatches;
 }

 function findMenuTargets(entry, pool) {
   const explicit = [];
   let best = null, score = -1;
   for (const el of pool) {
     // A same-named section header toggles a list; it is not a destination.
     if (el.closest('[data-app-action-sidebar-section-toggle]')) continue;
     const aria = el.getAttribute('aria-label') || '';
     const title = el.getAttribute('title') || '';
     const labelMatches = [menuText(el), aria.trim(), title.trim()].some(label => entry.names.includes(label));
     const exact = menuDestinationMatch(el, entry, labelMatches);
     if (exact === false || (exact === null && !labelMatches)) continue;
     if (!isMenuLocation(el, entry)) continue;
     if (exact === true) { explicit.push(el); continue; }
     const r = el.getBoundingClientRect();
     const s = (el.closest(NAV_SELECTOR) ? 20 : 0) + (el.matches('a,button,[role="menuitem"]') ? 10 : 0) + Math.min(15, r.width / 30);
     if (s > score) { best = el; score = s; }
   }
   // Modern rail and explore entries may coexist; legacy label-only menus
   // retain their previous selection behavior.
   return explicit.length ? explicit : best ? [best] : [];
 }

 function usableMenuHref(target) {
   const a = target?.matches('a[href]') ? target : target?.closest('a[href]');
   if (!a) return null;
   const raw = a.getAttribute('href');
   if (!raw || raw === '#' || /^javascript:/i.test(raw)) return null;
   try {
     const url = new URL(raw, location.href);
     return /^https?:$/.test(url.protocol) ? url.href : null;
   } catch { return null; }
 }

 function positionMenuOverlay(item) {
   const {overlay, target, entry} = item;
   if (dotsNavigationAllowed() || !isChatSurface() || !state.settings.menuLinks || !target?.isConnected || usableMenuHref(target)) {
     hideOverlay(overlay);
     return;
   }
   const r = visibleRect(target);
   if (!r || !isMenuLocation(target, entry, r)) {
     hideOverlay(overlay);
     return;
   }
   applyOverlayRect(overlay, r);
 }

 function syncMenuOverlays() {
   for (const item of menuOverlays.values()) positionMenuOverlay(item);
 }

 function ensureMenuOverlays() {
   if (dotsNavigationAllowed() || !isChatSurface() || !state.settings.menuLinks) {
     for (const item of menuOverlays.values()) { item.target = null; hideOverlay(item.overlay); }
     return;
   }
   const pool = menuCandidates();
   const active = new Set();
   for (const entry of MENU_LINKS) {
     const targets = findMenuTargets(entry, pool);
     for (const [index, target] of targets.entries()) {
       const key = index === 0 ? entry.id : entry.id + '-' + (index + 1);
       active.add(key);
       let item = menuOverlays.get(key);
       if (!item) {
         const overlay = document.createElement('a');
         overlay.className = `${APP}-menu-overlay`;
         overlay.id = `${APP}-menu-overlay-${key}`;
         overlay.setAttribute('aria-label', `${entry.label} (새 탭 열기 지원)`);
         overlay.title = `${entry.label} (새 탭 열기 지원)`;
         bindOverlayGestures(overlay, () => menuOverlays.get(key)?.target, () =>
           isChatSurface() && state.settings.menuLinks);
         document.body.appendChild(overlay);
         item = {overlay, target: null, entry};
         menuOverlays.set(key, item);
       }
       item.target = target;
       item.overlay.href = usableMenuHref(target) || new URL(entry.path, location.origin).href;
       positionMenuOverlay(item);
     }
   }
   for (const [key, item] of menuOverlays) {
     if (active.has(key)) continue;
     item.target = null;
     hideOverlay(item.overlay);
     if (key !== item.entry.id) {
       item.overlay.remove();
       menuOverlays.delete(key);
     }
   }
 }


  const SCREEN_TURN_SELECTOR = '[data-testid^="conversation-turn-"]';
  const SCREEN_MARKER = 'data-cgpui-screen-optimized';
  const SCREEN_MEDIA_MARKER = 'data-cgpui-screen-media-active';
  const screenOptimizationTurns = new Set();
  let screenOptimizationObserver = null;
  let screenOptimizationThread = null;
  let screenOptimizationTimer = 0;
  let screenOptimizationSuspended = false;
  let screenInteractionEnabled = false;
  let screenSelectionPointerActive = false;
  let screenOptimizationLastTurn = null;
  let screenUsesNamedTurns = true;
  let screenOptimizationDirty = true;

  // Dots is not a Chat surface. Only use a uniquely recognizable main
  // history; never infer a turn from arbitrary descendants or visible text.
  const DOTS_SHELL = '.messaging-root.messaging-embedded';
  const DOTS_TURN = '[role="document"]'; // legacy, direct role group children only
  const DOTS_SCROLL = 'div.messages-scroll[data-role="messages-scroll"]';
  const DOTS_LIST = 'div.message-list[data-keyboard-replies]';
  const DOTS_ROW = 'article.message-row[data-message-id]';
  const DOTS_NATIVE = 'data-message-render-skipped';
  let dotsViewport = null;
  let dotsIdentity = null;
  let dotsSizes = null;
  const dotsMetrics = new WeakMap();
  const DOTS_SIZE = '--cgpui-dots-block-size';
  const dotsTracked = new Set();
  function dotsTurnSelector(root) {
    return root?.matches?.(DOTS_LIST) ? DOTS_ROW : DOTS_TURN;
  }
  const DOTS_UNSAFE = '.conversation-footer,.reply-chain-host,.reply-chain-panel,.composer-wrap,[role="dialog"],[role="complementary"],aside';
  const DOTS_ROOT_MARKER = 'data-cgpui-dots-history';
  function isDotsScreenRoute() {
    return typeof location !== 'undefined' && /^\/dots\/[^/]+\/?$/.test(location.pathname);
  }

  const DOTS_GROUP = '[role="group"][aria-label]';
  let dotsDiscovery = null;
  let dotsDiscoveryShells = [];

  function dotsHistoryRoot(report = null, shells = document.querySelectorAll(DOTS_SHELL)) {
    if (!shells.length) {
      if (report) report.reason = 'no-shell';
      return null;
    }
    const groups = new Set();
    for (const shell of shells) {
      for (const group of shell.querySelectorAll(DOTS_GROUP)) {
        if (/^(?:대화|conversation)$/i.test(group.getAttribute('aria-label') || '') &&
            !group.closest(DOTS_UNSAFE) && !group.closest(DOTS_ROW)) groups.add(group);
      }
    }
    const candidates = new Set();
    for (const group of groups) {
      if (group.matches?.(DOTS_SCROLL)) {
        for (const list of group.children) {
          if (list.matches(DOTS_LIST) && !list.closest(DOTS_UNSAFE)) candidates.add(list);
        }
      } else candidates.add(group);
    }
    const matches = [...candidates].filter(group => {
      // Stop once the minimum evidence is present; no per-message layout reads.
      let n = 0; const selector = dotsTurnSelector(group);
      for (const child of group.children) if (child.matches(selector) && ++n >= 3) return true;
      return false;
    });
    if (report) report.reason = matches.length > 1 ? 'multiple-histories' :
      matches.length ? 'known-history' : groups.size ? 'no-messages' : 'no-group';
    return matches.length === 1 ? matches[0] : null;
  }

  function stopDotsDiscovery() {
    dotsDiscovery?.disconnect(); dotsDiscovery = null;
    dotsDiscoveryShells = [];
  }

  function watchDotsDiscovery(shells) {
    // Do not observe the document or the site-wide controls. Reuse one observer
    // for existing Dots shell boundaries and ignore messages/composers here.
    const outer = [...shells].filter(shell => !shell.parentElement?.closest(DOTS_SHELL));
    if (outer.length === dotsDiscoveryShells.length &&
        outer.every((shell, i) => shell === dotsDiscoveryShells[i])) return;
    stopDotsDiscovery();
    if (!outer.length) return;
    dotsDiscoveryShells = outer;
    const shape = [DOTS_SCROLL,DOTS_LIST,DOTS_SHELL,DOTS_GROUP].join(',');
    dotsDiscovery = new MutationObserver(mutations => {
      if (!screenCanRun()) return;
      for (const m of mutations) {
        const host = m.target;
        if (screenOptimizationThread?.contains(host) || host.closest(DOTS_UNSAFE + ',' + DOTS_ROW)) continue;
        const structural = m.type === 'attributes'
          ? host.matches(DOTS_GROUP + ',.messages-scroll,.message-list') ||
            (m.attributeName === 'role' && m.oldValue === 'group')
          : host.matches(DOTS_LIST + ',' + DOTS_GROUP) ||
            nodesContainSelector([...m.addedNodes,...m.removedNodes],shape);
        if (structural) { ensureScreenOptimizationObserver(); break; }
      }
    });
    for (const shell of outer) dotsDiscovery.observe(shell, {childList:true, subtree:true, attributes:true,
      attributeOldValue:true,attributeFilter:['role','aria-label','data-role','data-keyboard-replies']});
  }

  // Existing popup diagnostic only: coarse reasons, never conversation text,
  // a URL, a selector dump, a message ID, persisted data, or telemetry.
  function dotsOptimizationReport() {
    if (!screenOptimizationEnabled()) return {reason:'disabled'};
    if (screenOptimizationSuspended) return {reason:'selection'};
    if (document.visibilityState !== 'visible') return {reason:'hidden'};
    const report = {reason:'no-shell'};
    const root = dotsHistoryRoot(report);
    if (root) report.reason = root !== screenOptimizationThread || !root.hasAttribute(DOTS_ROOT_MARKER)
      ? 'waiting' : screenOptimizationTurns.size ? 'marked' : 'unmarked';
    if (report.reason === 'unmarked' && root.matches?.(DOTS_LIST)) {
      const old = [...root.children].filter(n => n.matches(DOTS_ROW)).slice(0,-1);
      if (old.length && old.every(n => n.hasAttribute(DOTS_NATIVE))) report.reason='native';
    }
    return report;
  }

  function screenHistoryRoot() {
    if (isDotsScreenRoute()) return dotsHistoryRoot();
    return isChatSurface() ? document.querySelector('#thread') : null;
  }

  function screenSupportedSurface() {
    return isDotsScreenRoute() || isChatSurface();
  }

  function screenOptimizationEnabled() {
    return state.settings.screenOptimization !== false;
  }

  function screenCanRun() {
    return screenSupportedSurface() && screenOptimizationEnabled() &&
      !screenOptimizationSuspended && document.visibilityState === 'visible';
  }

  function ensureScreenOptimizationStyle() {
    if (document.getElementById(APP + '-screen-style')) return;
    const style = document.createElement('style');
    style.id = APP + '-screen-style';
    // Let the browser remember its last rendered block size, rather than
    // synchronously measuring every historical message. Keep the existing
    // 240px initial estimate, and do not force an intrinsic inline width.
    const safeTurn = '[' + SCREEN_MARKER + '="1"]:not(:focus-within):not(:has([open],[aria-expanded="true"],[data-state="open"])):not([' + SCREEN_MEDIA_MARKER + '="1"])';
    const dotsGuard = ':not([data-message-render-skipped]):not(:is(' + DOTS_UNSAFE +
      ')):not(:has(' + DOTS_UNSAFE + ',[contenteditable="true"],video,audio))';
    const liveStyle = 'content-visibility:auto;contain-intrinsic-block-size:auto var(--cgpui-dots-block-size);';
    const activeGroup = '[role="group"]:is([aria-label="대화"],[aria-label="conversation" i])';
    const safeScope = ':not(:is(' + DOTS_UNSAFE + ') *)';
    style.textContent = '@supports (content-visibility: auto) and (contain-intrinsic-block-size: auto 240px) and selector(:has(*)) {' +
      '#thread ' + safeTurn + ',' +
      DOTS_SHELL + ' ' + activeGroup + '[' + DOTS_ROOT_MARKER + '="1"] > ' + DOTS_TURN + safeTurn + safeScope + dotsGuard + '{content-visibility:auto;contain-intrinsic-block-size:auto 240px;}' +
      DOTS_SHELL + ' ' + DOTS_SCROLL + activeGroup + ' > ' + DOTS_LIST + '[' + DOTS_ROOT_MARKER + '="1"] > ' +
      DOTS_ROW + safeTurn + safeScope + dotsGuard + '{' +
      liveStyle + '}' +
      '}';
    (document.head || document.documentElement).appendChild(style);
  }

  function conversationTurns(thread = screenOptimizationThread) {
    if (!thread) return [];
    if (isDotsScreenRoute()) {
      const selector = dotsTurnSelector(thread);
      return [...thread.children].filter(turn => turn.matches(selector));
    }
    const named = [...thread.querySelectorAll(SCREEN_TURN_SELECTOR)];
    screenUsesNamedTurns = named.length > 0;
    if (screenUsesNamedTurns) return named.filter(turn => !turn.parentElement?.closest(SCREEN_TURN_SELECTOR));
    // Nested articles are content, not independent conversation turns.
    return [...thread.querySelectorAll('article')].filter(turn => !turn.parentElement?.closest('article'));
  }

  function clearOptimizedTurn(turn) {
    if (!turn) return;
    turn.removeAttribute(SCREEN_MARKER);
    turn.removeAttribute(SCREEN_MEDIA_MARKER);
    if (dotsMetrics.has(turn)) turn.style.removeProperty(DOTS_SIZE);
    screenOptimizationTurns.delete(turn);
  }

  function clearScreenOptimization() {
    clearTimeout(screenOptimizationTimer);
    screenOptimizationTimer = 0;
    screenOptimizationLastTurn = null;
    screenOptimizationDirty = true;
    dotsViewport?.disconnect();
    dotsViewport = null;
    dotsSizes?.disconnect(); dotsSizes = null;
    for (const row of dotsTracked) forgetDotsRow(row);
    for (const turn of screenOptimizationTurns) clearOptimizedTurn(turn);
    document.getElementById(APP + '-screen-style')?.remove();
  }

  function syncScreenTurnMedia(turn) {
    if (!screenOptimizationTurns.has(turn)) return;
    const playing = [...turn.querySelectorAll('video,audio')].some(media => media.paused === false && !media.ended);
    if (playing) {
      if (turn.getAttribute(SCREEN_MEDIA_MARKER) !== '1') turn.setAttribute(SCREEN_MEDIA_MARKER, '1');
    } else if (turn.hasAttribute(SCREEN_MEDIA_MARKER)) {
      turn.removeAttribute(SCREEN_MEDIA_MARKER);
    }
  }

  function optimizeConversationTurn(turn) {
    if (!turn?.isConnected || screenOptimizationTurns.has(turn)) return;
    screenOptimizationTurns.add(turn);
    turn.setAttribute(SCREEN_MARKER, '1');
    syncScreenTurnMedia(turn);
  }

  function forgetDotsRow(row) {
    if (dotsTracked.delete(row)) { dotsViewport?.unobserve(row); dotsSizes?.unobserve(row); }
    if (screenOptimizationTurns.has(row)) clearOptimizedTurn(row);
    dotsMetrics.delete(row);
  }

  function mayDeferDotsRow(row) {
    return row.parentElement === screenOptimizationThread && row.matches(DOTS_ROW) &&
      row !== screenOptimizationLastTurn && !row.hasAttribute(DOTS_NATIVE) &&
      !row.querySelector(DOTS_UNSAFE + ',[contenteditable="true"],video,audio');
  }

  function updateDotsRow(row) {
    const d = dotsMetrics.get(row);
    if (!d || !screenCanRun() || !screenOptimizationThread?.isConnected) return;
    if (!mayDeferDotsRow(row)) { forgetDotsRow(row); return; }
    // Never guess a row's block size: fixed placeholders jump the scrollbar.
    if (d.away && d.block > 0 && !row.matches(':focus-within')) {
      if (!screenOptimizationTurns.has(row)) {
        row.style.setProperty(DOTS_SIZE, d.block + 'px'); optimizeConversationTurn(row);
      }
    } else if (screenOptimizationTurns.has(row)) clearOptimizedTurn(row);
  }

  function trackDotsRow(row) {
    if (!mayDeferDotsRow(row)) { forgetDotsRow(row); return; }
    if (dotsTracked.has(row) || typeof IntersectionObserver !== 'function' ||
        typeof ResizeObserver !== 'function') return;
    if (!dotsViewport) dotsViewport = new IntersectionObserver((entries, observer) => {
      if (observer !== dotsViewport) return;
      for (const e of entries) {
        const d = dotsMetrics.get(e.target); if (!d) continue;
        d.away = !e.isIntersecting; updateDotsRow(e.target);
      }
    }, {root:screenOptimizationThread.parentElement, rootMargin:'200px 0px'});
    if (!dotsSizes) dotsSizes = new ResizeObserver((entries, observer) => {
      if (observer !== dotsSizes) return;
      for (const e of entries) {
        const row = e.target, d = dotsMetrics.get(row), size = e.contentBoxSize;
        if (!d || size?.length !== 1) continue;
        const {inlineSize,blockSize} = size[0];
        if (!Number.isFinite(blockSize) || !Number.isFinite(inlineSize) || inlineSize <= 0) continue;
        if (screenOptimizationTurns.has(row)) {
          if (d.inline === inlineSize) continue;
          // Measure again without containment after window/sidebar width changes.
          clearOptimizedTurn(row);
          d.block = 0; d.inline = inlineSize;
          dotsSizes.unobserve(row); dotsSizes.observe(row); continue;
        }
        d.block = blockSize; d.inline = inlineSize; updateDotsRow(row);
      }
    });
    dotsMetrics.set(row,{away:false,block:0,inline:0});
    dotsTracked.add(row); dotsSizes.observe(row); dotsViewport.observe(row);
  }

  function applyScreenOptimization() {
    screenOptimizationTimer = 0;
    if (!screenCanRun()) return;
    if (!screenOptimizationThread?.isConnected ||
        (isDotsScreenRoute() && screenHistoryRoot() !== screenOptimizationThread)) {
      ensureScreenOptimizationObserver();
      return;
    }
    const turns = conversationTurns();
    screenOptimizationLastTurn = turns.at(-1) || null;
    const historical = new Set(turns.slice(0, -1));
    for (const turn of screenOptimizationTurns) {
      if (!historical.has(turn)) clearOptimizedTurn(turn);
    }
    const liveList = isDotsScreenRoute() && screenOptimizationThread.matches?.(DOTS_LIST);
    if (liveList) for (const row of dotsTracked) if (!historical.has(row)) forgetDotsRow(row);
    for (const turn of historical) {
      if (liveList) { trackDotsRow(turn); continue; }
      if (isDotsScreenRoute() && (turn.matches(DOTS_UNSAFE) ||
          turn.querySelector(DOTS_UNSAFE + ',[contenteditable="true"],video,audio'))) {
        clearOptimizedTurn(turn);
        continue;
      }
      optimizeConversationTurn(turn);
    }
    screenOptimizationDirty = false;
    ensureScreenOptimizationStyle();
  }

  function scheduleScreenOptimization(delay = 60) {
    screenOptimizationDirty = true;
    if (!screenCanRun() || screenOptimizationTimer) return;
    screenOptimizationTimer = setTimeout(applyScreenOptimization, delay);
  }

  function mutationTurnHost(mutation) {
    const host = mutation.target?.nodeType === 1 ? mutation.target : mutation.target?.parentElement;
    const selector = isDotsScreenRoute() ? dotsTurnSelector(screenOptimizationThread) : screenUsesNamedTurns ? SCREEN_TURN_SELECTOR : 'article';
    const turn = host?.closest?.(selector);
    if (!turn) return null;
    // A nested content article is part of its outer conversation turn.
    for (let parent = turn; parent && screenOptimizationThread?.contains(parent);) {
      if (parent === screenOptimizationLastTurn || screenOptimizationTurns.has(parent)) return parent;
      parent = parent.parentElement?.closest(selector);
    }
    return null;
  }

  function nodesContainSelector(nodes, selector) {
    for (const node of nodes) {
      if (node.nodeType !== 1) continue;
      if (node.matches?.(selector) || node.querySelector?.(selector)) return true;
    }
    return false;
  }

  function processScreenOptimizationMutations(mutations) {
    if (!screenCanRun()) {
      screenOptimizationDirty = true;
      return;
    }
    if (!screenOptimizationThread?.isConnected) {
      ensureScreenOptimizationObserver();
      return;
    }
    if (isDotsScreenRoute() && screenOptimizationThread.matches?.(DOTS_LIST)) {
      for (const m of mutations) {
        if (m.target === screenOptimizationThread && m.type === 'childList') {
          if ([...m.addedNodes,...m.removedNodes].some(n => n.nodeType === 1 && n.matches(DOTS_ROW)))
            scheduleScreenOptimization(0);
          continue;
        }
        if (!screenOptimizationThread.contains(m.target)) {
          // Side-panel content is not a history mutation. Revalidate only a
          // new/removed candidate history, or if our known root disconnected.
          if (nodesContainSelector([...m.addedNodes,...m.removedNodes], DOTS_LIST + ',' + DOTS_SHELL))
            scheduleScreenOptimization(0);
          continue;
        }
        const row = m.target.nodeType === 1 ? m.target.closest(DOTS_ROW) : null;
        if (!row || row.parentElement !== screenOptimizationThread) continue;
        if (m.type === 'attributes' && m.target === row && m.attributeName === DOTS_NATIVE)
          trackDotsRow(row);
        else if (m.type === 'childList' && nodesContainSelector([...m.addedNodes,...m.removedNodes],
          DOTS_UNSAFE + ',[contenteditable="true"],video,audio')) trackDotsRow(row);
      }
      return;
    }
    if (isDotsScreenRoute() && mutations.some(mutation =>
        mutation.target === screenOptimizationThread || !screenOptimizationThread.contains(mutation.target))) {
      scheduleScreenOptimization(0);
      return;
    }
    for (const mutation of mutations) {
      if (isDotsScreenRoute() && mutation.type === 'childList' &&
          nodesContainSelector([...mutation.addedNodes, ...mutation.removedNodes],
            DOTS_UNSAFE + ',[contenteditable="true"],video,audio')) {
        scheduleScreenOptimization(0);
        continue;
      }
      if (mutation.type !== 'childList' || !screenOptimizationThread.contains(mutation.target)) continue;
      const turn = mutationTurnHost(mutation);
      if (turn) {
        // No turn-height reads or full scans for streaming/historical text.
        // Focus and expanded controls are handled by CSS; only a changed
        // media subtree needs a media-state update.
        if (turn !== screenOptimizationLastTurn &&
            (nodesContainSelector(mutation.addedNodes, 'video,audio') ||
             nodesContainSelector(mutation.removedNodes, 'video,audio'))) syncScreenTurnMedia(turn);
        continue;
      }
      if (nodesContainSelector(mutation.addedNodes, SCREEN_TURN_SELECTOR + ',article') ||
          nodesContainSelector(mutation.removedNodes, SCREEN_TURN_SELECTOR + ',article')) {
        scheduleScreenOptimization(0);
      }
    }
  }

  function ensureScreenOptimizationObserver() {
    const active = screenOptimizationEnabled() && !screenOptimizationSuspended &&
      document.visibilityState === 'visible';
    const dots = active && isDotsScreenRoute();
    const shells = dots ? document.querySelectorAll(DOTS_SHELL) : [];
    if (dots) watchDotsDiscovery(shells);
    else stopDotsDiscovery();
    const thread = !active ? null : dots ? dotsHistoryRoot(null, shells) : screenHistoryRoot();
    if (thread && thread === screenOptimizationThread && screenOptimizationObserver) return;
    dotsIdentity?.disconnect(); dotsIdentity = null;
    screenOptimizationObserver?.disconnect();
    screenOptimizationObserver = null;
    if (thread !== screenOptimizationThread) {
      // Hidden tabs retain existing marks to avoid layout churn; a visible
      // resume reconciles against the current thread before further work.
      if (document.visibilityState !== 'hidden' || !screenSupportedSurface() ||
          !screenOptimizationEnabled() || screenOptimizationSuspended) clearScreenOptimization();
    }
    if (isDotsScreenRoute() || screenOptimizationThread?.hasAttribute?.(DOTS_ROOT_MARKER)) {
      screenOptimizationThread?.removeAttribute(DOTS_ROOT_MARKER);
    }
    screenOptimizationThread = thread;
    if (thread && isDotsScreenRoute()) thread.setAttribute(DOTS_ROOT_MARKER, '1');
    screenOptimizationDirty = true;
    if (!thread) return;
    screenOptimizationObserver = new MutationObserver(processScreenOptimizationMutations);
    const opts = {childList:true, subtree:true};
    if (isDotsScreenRoute() && thread.matches?.(DOTS_LIST)) Object.assign(opts,
      {attributes:true,attributeFilter:[DOTS_NATIVE]});
    screenOptimizationObserver.observe(thread, opts);
    if (isDotsScreenRoute() && thread.matches?.(DOTS_LIST)) {
      // Observe identities of these few nodes, never class changes in the
      // document subtree. Re-check after a node is repurposed by the app.
      dotsIdentity = new MutationObserver(() => {
        if (!thread.matches(DOTS_LIST) || !thread.parentElement?.matches(DOTS_SCROLL + '[role="group"]') ||
          !/^(?:대화|conversation)$/i.test(thread.parentElement.getAttribute('aria-label') || '') ||
          !thread.closest(DOTS_SHELL) || thread.closest(DOTS_UNSAFE)) ensureScreenOptimizationObserver();
      });
      for (let p = thread; p && p !== document; p = p.parentElement)
        dotsIdentity.observe(p,{attributes:true,attributeFilter:['class','role','aria-label','data-role','data-keyboard-replies']});
    }
    // Detect removal of the thread or its ancestors without observing their
    // subtrees (including unrelated streaming/composer mutations).
    for (let parent = thread.parentElement; parent; parent = parent.parentElement) {
      screenOptimizationObserver.observe(parent, {childList:true});
    }
    scheduleScreenOptimization(0);
  }

  function syncScreenOptimization() {
    const enabled = screenSupportedSurface() && screenOptimizationEnabled();
    if (!enabled) {
      screenInteractionEnabled = false;
      screenSelectionPointerActive = false;
      screenOptimizationSuspended = false;
    } else if (!screenInteractionEnabled) {
      // Selection events are intentionally ignored outside enabled Chat.
      // Re-evaluate on entry instead of carrying a stale suspension forward.
      screenInteractionEnabled = true;
      screenSelectionPointerActive = false;
      screenOptimizationSuspended = selectionTouchesThread();
    }
    if (!enabled || screenOptimizationSuspended) {
      stopDotsDiscovery();
      dotsIdentity?.disconnect(); dotsIdentity = null;
      screenOptimizationObserver?.disconnect();
      screenOptimizationObserver = null;
      screenOptimizationThread?.removeAttribute(DOTS_ROOT_MARKER);
      screenOptimizationThread = null;
      clearScreenOptimization();
      return;
    }
    if (document.visibilityState !== 'visible') {
      stopDotsDiscovery();
      clearTimeout(screenOptimizationTimer);
      screenOptimizationTimer = 0;
      dotsIdentity?.disconnect(); dotsIdentity = null;
      screenOptimizationObserver?.disconnect();
      screenOptimizationObserver = null;
      screenOptimizationDirty = true;
      return;
    }
    ensureScreenOptimizationObserver();
    if (screenOptimizationThread && screenOptimizationDirty) scheduleScreenOptimization(0);
  }

  function selectionTouchesThread() {
    const selection = document.getSelection?.();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
    const thread = screenOptimizationThread || screenHistoryRoot();
    if (!thread) return false;
    const anchor = selection.anchorNode?.nodeType === 1 ? selection.anchorNode : selection.anchorNode?.parentElement;
    const focus = selection.focusNode?.nodeType === 1 ? selection.focusNode : selection.focusNode?.parentElement;
    if ((anchor && thread.contains(anchor)) || (focus && thread.contains(focus))) return true;
    // A range can enclose the entire thread while both endpoints are outside it.
    // Check the range itself without enumerating or measuring conversation turns.
    for (let i = 0; i < selection.rangeCount; i++) {
      if (selection.getRangeAt(i).intersectsNode(thread)) return true;
    }
    return false;
  }

  function setScreenOptimizationSuspended(next) {
    if (screenOptimizationSuspended === next) return;
    screenOptimizationSuspended = next;
    syncScreenOptimization();
  }

  function installScreenOptimizationInteractionHooks() {
    document.addEventListener('pointerdown', event => {
      if (!screenInteractionEnabled || event.button !== 0 || !event.target?.closest?.('#thread,[' + DOTS_ROOT_MARKER + ']')) return;
      screenSelectionPointerActive = true;
    }, true);
    const release = () => {
      screenSelectionPointerActive = false;
      if (screenInteractionEnabled && !selectionTouchesThread()) setScreenOptimizationSuspended(false);
    };
    document.addEventListener('pointerup', release, true);
    document.addEventListener('pointercancel', release, true);
    document.addEventListener('selectionchange', () => {
      if (!screenOptimizationEnabled() || !screenSupportedSurface()) return;
      if (selectionTouchesThread()) setScreenOptimizationSuspended(true);
      else if (!screenSelectionPointerActive) setScreenOptimizationSuspended(false);
    }, true);
    for (const type of ['play','playing','pause','ended','emptied']) {
      document.addEventListener(type, event => {
        if (!screenCanRun() || !event.target?.matches?.('video,audio')) return;
        const turn = mutationTurnHost({target:event.target});
        if (turn) syncScreenTurnMedia(turn);
      }, true);
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && screenSupportedSurface() && screenOptimizationEnabled()) {
        screenSelectionPointerActive = false;
        screenOptimizationSuspended = selectionTouchesThread();
        // Media may have changed while the tab was hidden.
        for (const turn of screenOptimizationTurns) syncScreenTurnMedia(turn);
      }
      syncScreenOptimization();
    }, true);
  }

  let rootMutationObserver = null;
  let scopedMutationObserver = null;
  let composerLifecycleObserver = null;
  let composerLifecycleRoot = null;

  function composerLifecycleCandidate() {
    if (isProjectLanding()) return projectComposerContext()?.root || document.querySelector('main') || document.body;
    return document.querySelector('#thread-bottom-container') ||
      document.querySelector('#thread-bottom') ||
      document.querySelector('main') ||
      document.body ||
      null;
  }

  function stopComposerLifecycleObserver() {
    composerLifecycleObserver?.disconnect();
    composerLifecycleObserver = null;
    composerLifecycleRoot = null;
  }

  function refreshComposerLifecycleObserver() {
    const allowed = currentSurface === 'unknown' || isChatSurface();
    if (!allowed) {
      stopComposerLifecycleObserver();
      return;
    }
    const root = composerLifecycleCandidate();
    if (!root) return;
    if (composerLifecycleObserver && composerLifecycleRoot === root) return;
    stopComposerLifecycleObserver();
    composerLifecycleRoot = root;
    composerLifecycleObserver = new MutationObserver(mutations => {
      if (!mutationsMayChangeComposer(mutations)) return;
      refreshSurface();
      ensureComposerControls();
      refreshScopedMutationRoots();
    });
    try {
      composerLifecycleObserver.observe(root, {
        childList: true,
        subtree: root !== document.body
      });
      // Rebinding can discard the pending mount record of the old observer,
      // in either direction of a project/ordinary Chat transition.
      const boundObserver = composerLifecycleObserver;
      queueMicrotask(() => {
        if (composerLifecycleObserver !== boundObserver || composerLifecycleRoot !== root || !root.isConnected) return;
        refreshSurface();
        ensureComposerControls();
      });
    } catch {
      stopComposerLifecycleObserver();
    }
  }

  function refreshScopedMutationRoots() {
    if (!scopedMutationObserver) return;
    scopedMutationObserver.disconnect();
    const seen = new Set();
    const observe = (root, options) => {
      if (!root || seen.has(root)) return;
      seen.add(root);
      try { scopedMutationObserver.observe(root, options); } catch {}
    };
    for (const root of document.querySelectorAll(`${NAV_SELECTOR},${SURFACE_HOST_SELECTOR},${EXPLORE_SELECTOR}`)) {
      observe(root, {
        childList:true, subtree:true, attributes:true,
        attributeFilter:['class','style','data-state','data-active','data-selected','aria-current','aria-selected','aria-pressed','aria-checked','aria-hidden','open']
      });
    }
    const plusButton = findComposerPlusButton();
    const plusParent = plusButton?.parentElement;
    const composerHost = composerControlHost();
    const lifecycleRoot = composerLifecycleCandidate();
    observe(plusParent, {childList:true, subtree:false});
    observe(composerHost?.parentElement, {childList:true, subtree:false});
    if (isProjectLanding() && composerHost) {
      // Follow structural replacement of the project shell without a full main-subtree scan.
      for (let root = composerHost.parentElement; root && root !== document.body; root = root.parentElement) {
        observe(root, {childList:true, subtree:false});
      }
    }
    if (lifecycleRoot && lifecycleRoot !== document.body) {
      observe(lifecycleRoot.parentElement, {childList:true, subtree:false});
    }
    refreshComposerLifecycleObserver();
    ensureScreenOptimizationObserver();
  }

  function startScopedMutationObservers() {
    scopedMutationObserver = new MutationObserver(processMutations);
    rootMutationObserver = new MutationObserver(mutations => {
      processMutations(mutations);
      refreshScopedMutationRoots();
    });
    if (document.body) rootMutationObserver.observe(document.body, {childList:true, subtree:false});
    refreshScopedMutationRoots();
  }

  function deactivateChatFeatures() {
    syncScreenOptimization();
    document.getElementById(`${APP}-wide-style`)?.remove();
    document.getElementById(`${APP}-style`)?.remove();
    document.getElementById(`${APP}-newchat-overlay`)?.remove();
    overlayTarget = null;
    for (const {overlay} of menuOverlays.values()) overlay.remove();
    menuOverlays.clear();
    clearProjectChatButtons();
    removeComposerControls();
  }

  function ensureLinkOverlays() {
    if (!isChatSurface()) return;
    ensureNewChatOverlay();
    syncProjectChatButtons();
    ensureMenuOverlays();
  }

  function applyAll() {
    if (!document.body) return;
    if (!isChatSurface()) {
      deactivateChatFeatures();
      return;
    }
    injectStyles();
    ensureLinkOverlays();
    ensureComposerControls();
    syncScreenOptimization();
   }

  function isOwnedNode(node) {
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    return !!el?.closest?.(`[id^="${APP}-"]`);
  }

  const NAV_SELECTOR = 'nav,aside,header,[data-testid*="sidebar" i],[data-testid*="navigation" i]';
  const EXPLORE_SELECTOR = '[role="menu"],[role="menuitem"],[data-radix-popper-content-wrapper],[data-testid*="popover" i],[data-side]';
  const SURFACE_HOST_SELECTOR = 'header,[role="group"][aria-label="Composer mode"],[role="tablist"],[role="radiogroup"],[data-testid*="mode" i],[data-testid*="experience" i],[data-testid*="surface" i]';
  const scheduleOverlay = debounce(() => { if (isChatSurface()) ensureLinkOverlays(); }, 110);

  function mutationsMayChangeSurface(mutations) {
    for (const m of mutations) {
      const host = m.target?.nodeType === 1 ? m.target : m.target?.parentElement;
      if (host?.closest?.(SURFACE_HOST_SELECTOR)) return true;
      if (m.type !== 'childList' || host?.closest?.('#thread,#thread-bottom-container')) continue;
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1 || isOwnedNode(node)) continue;
        if (node.matches?.(SURFACE_CONTROL_SELECTOR) && surfaceFromControl(node)) return true;
        for (const control of node.querySelectorAll?.(SURFACE_CONTROL_SELECTOR) || []) {
          if (surfaceFromControl(control) && isLikelySurfaceSwitcherControl(control)) return true;
        }
      }
    }
    return false;
  }

  function mutationsMayChangeComposer(mutations) {
    for (const mutation of mutations) {
      const host = mutation.target?.nodeType === 1 ? mutation.target : mutation.target?.parentElement;
      if (isOwnedNode(host)) continue;
      // Plain text child-list changes inside the editor do not mount or
      // replace composer controls. Keep structural and attribute detection.
      if (mutation.type === 'childList' &&
          ![...mutation.addedNodes, ...mutation.removedNodes].some(node => node.nodeType === 1 && !isOwnedNode(node))) continue;
      if (host?.closest?.('[data-cgpui-project-composer="1"]')) {
        if (mutation.type === 'childList') return true;
        continue;
      }
      if (host?.closest?.('form[data-chatgpt-composer],form[data-type="unified-composer"],[data-testid*="composer" i],#thread-bottom')) return true;
      if (mutation.type !== 'childList') continue;
      for (const node of [...mutation.addedNodes, ...mutation.removedNodes]) {
        if (node.nodeType !== 1 || isOwnedNode(node)) continue;
        if (
          node.matches?.('form[data-chatgpt-composer],form[data-type="unified-composer"],[data-testid="composer-plus-btn"],[data-composer-markdown][role="textbox"],#prompt-textarea,textarea,[contenteditable="true"]') ||
          node.querySelector?.('form[data-chatgpt-composer],form[data-type="unified-composer"],[data-testid="composer-plus-btn"],[data-composer-markdown][role="textbox"],#prompt-textarea,textarea,[contenteditable="true"]')
        ) return true;
      }
    }
    return false;
  }

  // Watch navigation, the Chat/Work switcher and the composer shell only.
  // Streaming message mutations are handled only by the dedicated screen observer.
  function processMutations(mutations) {
    if (mutationsMayChangeSurface(mutations)) refreshSurface();
    if (mutationsMayChangeComposer(mutations)) {
      refreshSurface();
      ensureComposerControls();
      refreshScopedMutationRoots();
      if (isDotsScreenRoute() && !screenOptimizationThread) syncScreenOptimization();
    }
    if (!isChatSurface()) return;
    for (const m of mutations) {
      if (isOwnedNode(m.target)) continue;
      const host = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (host?.closest?.(NAV_SELECTOR) || host?.matches?.(NAV_SELECTOR)) {
        refreshSurface();
      }
      if (m.type === 'attributes') {
        if (host?.closest?.(NAV_SELECTOR) || host?.closest?.(EXPLORE_SELECTOR) || host?.matches?.(EXPLORE_SELECTOR)) {
          scheduleOverlay();
          return;
        }
        continue;
      }
      const inConversation = !!host?.closest?.('#thread, #thread-bottom-container');
      if (inConversation) continue;
      if (host === document.body || host === document.documentElement || host?.closest?.(NAV_SELECTOR)) {
        scheduleOverlay();
        return;
      }
      for (const node of [...m.addedNodes, ...m.removedNodes]) {
        if (node.nodeType !== 1 || isOwnedNode(node)) continue;
        if (node.matches(NAV_SELECTOR) || node.querySelector(NAV_SELECTOR) || node.matches(EXPLORE_SELECTOR) || node.querySelector(EXPLORE_SELECTOR)) {
          scheduleOverlay();
          return;
        }
      }
    }
  }

  function startEarly() {
    settingsReady = Promise.resolve().then(setupCrossTabSync);
    void settingsReady.then(() => {
      publishAttachmentSettings();
      refreshSurface();
    }).catch(error => console.warn('[ChatGPT Tweaks] settings initialization failed', error));
  }

  async function start() {
    try { await settingsReady; } catch { return; }
    runtimeStarted = true;
    publishAttachmentSettings();
    refreshSurface();
    if (currentSurface === 'unknown') scheduleSurfaceSettle();
    applyAll();
    startScopedMutationObservers();
    installScreenOptimizationInteractionHooks();
    let overlayPositionFrame = 0;
    const syncOverlayPositions = () => {
      if (!isChatSurface() || document.visibilityState !== 'visible' || overlayPositionFrame) return;
      overlayPositionFrame = requestAnimationFrame(() => {
        overlayPositionFrame = 0;
        if (!isChatSurface() || document.visibilityState !== 'visible') return;
        syncNewChatOverlay();
        syncMenuOverlays();
      });
    };
    addEventListener('resize', syncOverlayPositions, {passive: true});
    addEventListener('scroll', syncOverlayPositions, {capture: true, passive: true});
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !isChatSurface()) return;
      syncProjectChatButtons();
      syncOverlayPositions();
    }, true);
    addEventListener('popstate', () => { refreshSurface(); ensureComposerControls(); scheduleOverlay(); refreshScopedMutationRoots(); syncScreenOptimization(); });
    // Project landing may reuse the current page shell across pushState navigation.
    window.navigation?.addEventListener('currententrychange', event => {
      if (event.navigationType !== 'push' && event.navigationType !== 'traverse' &&
          event.from?.url === location.href) return;
      refreshSurface();
      ensureComposerControls();
      refreshScopedMutationRoots();
      syncScreenOptimization();
      if (isProjectLanding()) {
        requestAnimationFrame(() => {
          if (!isProjectLanding()) return;
          refreshSurface();
          ensureComposerControls();
          refreshScopedMutationRoots();
        });
      }
    });
    addEventListener('pageshow', () => {
      refreshSurface();
      if (currentSurface === 'unknown') scheduleSurfaceSettle();
      scheduleOverlay();
      refreshScopedMutationRoots();
      syncScreenOptimization();
    });
    // Project new-chat controls are buttons, not anchors. Keep ChatGPT's original
    // hover/click behavior, but expose link semantics for middle/Ctrl-click and drag.
    document.addEventListener('pointerover', e => {
      const button = projectButtonForPointerTarget(e.target);
      if (button) markProjectChatButton(button);
    }, true);
    document.addEventListener('dragstart', e => {
      populateProjectDragData(e);
    }, true);
    document.addEventListener('mousedown', e => {
      if (e.button === 1) openProjectChatInNewTab(e, 'middle-down');
    }, true);
    document.addEventListener('auxclick', e => {
      if (e.button !== 1) return;
      if (dotsNavigationAllowed()) {
        if (e.defaultPrevented || (!state.settings.menuLinks && !state.settings.newChatLink)) return;
        const href = dotsAuthoritativeHref(e.target);
        if (!href) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        window.open(href, '_blank', 'noopener');
        return;
      }
      if (suppressDuplicateProjectAuxClick(e)) return;
      openProjectChatInNewTab(e, 'middle-aux');
    }, true);
    document.addEventListener('click', e => {
      if (e.button === 0 && (e.ctrlKey || e.metaKey)) {
        if (openProjectChatInNewTab(e, 'modifier-click')) return;
      }
      const requestedSurface = clickedSurfaceControl(e.target);
      if (requestedSurface === 'work' || requestedSurface === 'chat') {
        clearTimeout(surfaceSettleTimer);
        surfaceSettleTimer = 0;
        beginSurfaceTransition(requestedSurface);
      }
      if (!isChatSurface()) return;
      if (e.target?.closest?.(NAV_SELECTOR) || e.target?.closest?.(EXPLORE_SELECTOR)) {
        requestAnimationFrame(() => { syncProjectChatButtons(); ensureMenuOverlays(); syncOverlayPositions(); });
        setTimeout(ensureLinkOverlays, 260);
      }
    }, true);
    console.info(`[ChatGPT Tweaks] v${VERSION} started`);
  }


  function extensionSnapshot() {
    return {
      ok: true,
      version: VERSION,
      surface: currentSurface,
      settings: normalizeSlice('settings', state.settings),
    };
  }

  // Explicit popup request only. Return bounded feature checks, not HTML,
  // conversation text, identifiers, URLs, raw settings or a model catalog.
  function diagnosticSnapshot() {
    const chat = isChatSurface();
    const trigger = chat ? findManualModelTrigger() : null;
    const effort = trigger?.getAttribute('data-selected-reasoning-effort');
    const label = textOf(trigger);
    return {
      ok: true,
      version: VERSION,
      surface: currentSurface,
      ...(isDotsScreenRoute() ? {dotsOptimization:dotsOptimizationReport()} : {}),
      navigationTracking: typeof window.navigation?.addEventListener === 'function',
      composer: chat ? !!composerControlHost() : null,
      toolbar: chat ? !!document.getElementById(APP + '-quick-model-slot') : null,
      modelPicker: chat ? !!trigger : null,
      modelLabel: /^GPT-\d+(?:\.\d+)?(?: (?:Sol|Mini|Pro))?(?: (?:Instant|Medium|High|Extra High))?$/i.test(label) ? label : null,
      modelEffort: effort === 'none' ? 'instant' : ['instant','medium','high','extra-high','extra_high','xhigh'].includes(effort) ? effort : null,
      modelSwitchBusy: chat ? manualModelSwitchBusy : null,
    };
  }

  function setupExtensionBridge() {
    if (!globalThis.chrome?.runtime?.onMessage) return;
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || message.app !== 'chatgpt-tweaks') return;
      const fail = error => {
        console.error('[ChatGPT Tweaks] extension bridge failed', error);
        sendResponse({ok:false, error:String(error?.message || error)});
      };
      const mutate = update => {
        updateSettings(update).then(() => {
          applyAll();
          sendResponse(extensionSnapshot());
        }).catch(fail);
        // Keep the Chrome message channel open for the lock request.
        return true;
      };
      try {
        if (message.type === 'get-state') {
          refreshSettingsFromStorage().then(() => sendResponse(extensionSnapshot())).catch(fail);
          return true;
        }
        if (message.type === 'diagnostic-snapshot') {
          sendResponse(diagnosticSnapshot());
          return;
        }
        if (message.type === 'patch-settings') {
          const patch = message.patch && typeof message.patch === 'object' ? message.patch : {};
          return mutate(latest => {
            const next = clone(latest);
            for (const key of Object.keys(DEFAULTS.settings)) {
              if (!(key in patch)) continue;
              const base = DEFAULTS.settings[key];
              const value = patch[key];
              if (key === 'pasteTextThreshold') next.settings[key] = value;
              else if (typeof base === 'boolean' && typeof value === 'boolean') next.settings[key] = value;
              else if (typeof base === 'string') next.settings[key] = value;
              else if (typeof base === 'number' && Number.isFinite(Number(value))) next.settings[key] = Number(value);
            }
            return next;
          });
        }
        if (message.type === 'export-state') {
          refreshSettingsFromStorage().then(() => {
            sendResponse({ok:true, version:VERSION, state:normalizeState(state)});
          }).catch(fail);
          return true;
        }
        if (message.type === 'import-state') {
          const value = message.value;
          if (!value || typeof value !== 'object' || Array.isArray(value) || !value.settings || typeof value.settings !== 'object' || Array.isArray(value.settings)) {
            sendResponse({ok:false, error:'설정 백업 파일이 아닙니다.'});
            return;
          }
          return mutate(() => value);
        }
        if (message.type === 'reset-settings') {
          return mutate(() => DEFAULTS);
        }
      } catch (error) {
        fail(error);
      }
    });
  }

  setupExtensionBridge();
  startEarly();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true}); else start();
})();
