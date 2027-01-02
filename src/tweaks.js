(() => {
  'use strict';

/*
MIT License

Copyright (c) 2026 NAEGYEIN

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

  const APP = 'cgpui';
  const VERSION = '0.12';
  const STORE_KEYS = {
    settings: 'cgpui.settings.v1',
  };
  const TEXT_PASTE_THRESHOLD_VALUES = [1000, 2500, 5000];
  const DEFAULTS = {
    settings: {
      newChatLink: true, menuLinks: true,
      pasteTextThreshold: 1000,
      screenOptimization: true,
      dotsAutoSummary: true, dotsCollapseCompleted: true,
      newChatInstant: false,
      zipAutoMode: true, splitLongImageZip: false,
      experimentalChatAttachments: false, experimentalDotsAttachments: false,
      dictationTextDefault: false,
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


  let attachmentPolicy = null;
  let attachmentPolicyEpoch = 0;
  // Use the isolated-world policy for decisions. The DOM marker below is
  // informational/diagnostic only; the page cannot grant interception.
  globalThis.__cgpuiReadAttachmentPolicy = () => attachmentPolicy;
  globalThis.__cgpuiReadAttachmentSurface = () => ({surface: currentSurface, surfaceSerial});

  function publishAttachmentSettings() {
    if (!document.documentElement) return;
    const settings = Object.freeze({
      pasteTextThreshold: state.settings.pasteTextThreshold,
      zipAutoMode: state.settings.zipAutoMode,
      splitLongImageZip: state.settings.splitLongImageZip,
      experimentalChatAttachments: state.settings.experimentalChatAttachments === true,
      experimentalDotsAttachments: state.settings.experimentalDotsAttachments === true,
    });
    const marker = JSON.stringify(settings);
    if (!attachmentPolicy || attachmentPolicy.marker !== marker) {
      attachmentPolicy = Object.freeze({...settings, epoch: ++attachmentPolicyEpoch, marker});
    }
    if (document.documentElement.dataset.cgpuiAttachmentSettings !== marker) {
      document.documentElement.dataset.cgpuiAttachmentSettings = marker;
    }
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
      if (/^\/(?:work|codex\/cloud)(?:\/|$)/i.test(url.pathname)) return 'work';
      if (/^\/dots(?:\/|$)/.test(url.pathname)) {
        if (['mode','experience','surface'].some(key => surfaceFromLabel(url.searchParams.get(key)) === 'work')) return 'work';
        return nativeOwnedComposer() ? 'dots' : 'unknown';
      }
      for (const key of ['mode', 'experience', 'surface']) {
        const value = surfaceFromLabel(url.searchParams.get(key));
        if (value) return value;
      }
    } catch {}
    return null;
  }

  function surfaceFromComposerShell() {
    if (isProjectLanding()) return projectComposerContext() ? 'chat' : null;
    if (nativeOwnedComposer()) return 'chat';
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
    const route = surfaceFromRoute();
    if (route === 'work' && /^\/dots(?:\/|$)/.test(location.pathname)) return 'work';
    if (route === 'dots' || route === 'unknown') return surfaceFromComposerModeGroup() === 'work' ? 'work' : route;
    return surfaceFromComposerModeGroup() || route || activeSurfaceFromDom() ||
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

  const DOTS_LINK_CONTROL = 'button,[role="button"],[role="link"],[role="menuitem"]';
  const DOTS_LINK_SIDEBAR = 'nav,[role="navigation"],aside,[role="complementary"],[data-testid*="sidebar" i]';
  const DOTS_LINK_PORTAL = '[role="menu"],[data-slot="popover-content"],[data-radix-popper-content-wrapper]';
  const DOTS_LINK_EXCLUDED = '[data-app-action-sidebar-section-toggle],form,[contenteditable]:not([contenteditable="false"]),dialog,[aria-modal="true"],[inert],[aria-disabled="true"],:disabled';
  const DOTS_NEW_CHAT = /^(?:New chat|새 채팅|プロジェクトに属さない新しいチャット|新しいチャット|新規チャット|프로젝트에 속하지 않은 새 채팅 시작|Start a new chat outside a project)$/i;

  function dotsNavigationHref(raw) {
    raw = raw?.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('?')) return null;
    try {
      const url = new URL(raw, location.href);
      return url.origin === location.origin && url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
    } catch { return null; }
  }

  function dotsNativeNewChat(button, sidebar) {
    if (!sidebar || button.closest('li,[role="listitem"],[data-explore-row]')) return false;
    if (/^(?:new-chat|create-new-chat)(?:-button)?$/i.test(button.getAttribute('data-testid') || '')) return true;
    const nav = button.closest('nav,[role="navigation"]');
    const labelledBy = nav?.getAttribute('aria-labelledby')?.trim();
    const navName = nav?.getAttribute('aria-label') || (labelledBy ? textOf(document.getElementById(labelledBy)) : '');
    const name = button.getAttribute('aria-label') || textOf(button);
    return /^(?:채팅 기록|Chat history)$/i.test(navName.trim()) && DOTS_NEW_CHAT.test(name.trim());
  }

  function dotsNavigationTarget(node) {
    if (!dotsNavigationAllowed() || currentSurface === 'work' || node?.closest?.('a[href]')) return null;
    const button = node?.closest?.(DOTS_LINK_CONTROL);
    if (!button || isOwnedNode(button) || button.closest(DOTS_LINK_EXCLUDED) ||
        button.querySelector('a[href]') || !visibleRect(button)) return null;
    const popup = button.getAttribute('aria-haspopup');
    if (popup && popup !== 'false') return null;

    const explore = button.closest('[data-explore-row]');
    if (button.closest('[role="dialog"]') && (!explore || !button.closest(DOTS_LINK_PORTAL))) return null;
    const sidebar = button.closest(DOTS_LINK_SIDEBAR);
    const row = projectRowFor(button);
    if (row) {
      const href = sidebar && isProjectNewChatButton(button) && projectHrefFromRow(row);
      return href ? {href, setting:'newChatLink'} : null;
    }

    const raw = button.getAttribute('data-href');
    const declaredHref = raw === null ? null : dotsNavigationHref(raw);
    if (raw !== null && !declaredHref) return null;

    if (dotsNativeNewChat(button, sidebar)) {
      return {href:declaredHref || new URL('/', location.origin).href, setting:'newChatLink'};
    }

    const rail = button.getAttribute('data-sidebar-destination');
    let destination = null;
    if (explore) {
      // A sibling pin or the row itself is not the destination control.
      if (!button.closest(DOTS_LINK_PORTAL) || explore.getAttribute('data-explore-row') !== 'destination' ||
          !button.id || explore.getAttribute('aria-labelledby') !== button.id) return null;
      destination = button.id.match(/(?:^|-)builtin:([a-z0-9_-]+)$/)?.[1];
      if (!destination) return null;
      destination = 'builtin:' + destination;
    } else if (sidebar && rail !== null) {
      destination = rail;
    } else if (sidebar && declaredHref) {
      // Preserve the established native data-href path, never guess a URL from a label.
      return {href:declaredHref, setting:'menuLinks'};
    }

    const entry = destination && MENU_LINKS.find(item => item.destination === destination);
    return entry ? {href:declaredHref || new URL(entry.path, location.origin).href, setting:'menuLinks'} : null;
  }

  function enabledDotsNavigationTarget(event) {
    if (event.defaultPrevented || event.isTrusted === false || event.altKey || event.shiftKey) return null;
    const target = dotsNavigationTarget(event.target);
    return target && state.settings[target.setting] ? target : null;
  }

  function openDotsNavigationInNewTab(event) {
    const target = enabledDotsNavigationTarget(event);
    if (!target) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    window.open(target.href, '_blank', 'noopener');
    return true;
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


  function zipAutoEnabled() {
    return state.settings.zipAutoMode !== false;
  }

  function isProjectLanding() {
    // Existing project links use /g/g-p-...; /project is the project landing variant.
    try { return /^\/g\/g-p-[a-z0-9_-]+(?:\/project)?\/?$/i.test(location.pathname); }
    catch { return false; }
  }

  const PROJECT_EDITOR_SELECTOR = '#prompt-textarea,[data-composer-markdown][role="textbox"],textarea,[contenteditable="true"][role="textbox"]';
  const PROJECT_PLUS_SELECTOR = 'button[data-composer-navigation-target="add-context"],button[data-testid="composer-plus-btn"],button[aria-label="Add files and more"],button[aria-label="Add files"],button[aria-label="파일 추가"],button[aria-label="파일 등 추가"],button[aria-label="파일 및 기타 추가"],button[aria-label="첨부"]';
  let markedProjectComposer = null;
  const ownedDialog = 'dialog,[role="dialog"],[aria-modal="true"]';
  const nativeEditor = '[contenteditable="true"][role="textbox"],textarea';
  function attachmentDotsLocation() {
    if (/^\/dots\/[^/]+\/?$/.test(location.pathname)) return true;
    if (!/^\/dots\/?$/.test(location.pathname)) return false;
    const ids = new URLSearchParams(location.search).getAll('id');
    return ids.length === 1 && /^[a-z0-9._~-]+$/i.test(ids[0]);
  }
  function nativeOwnedComposer() {
    const dots = attachmentDotsLocation();
    if (!dots && !/^\/(?:c\/[^/]+\/?)?$/.test(location.pathname)) return null;
    const dialogs = [...document.querySelectorAll(ownedDialog)].filter(visible);
    const dialog = dialogs[0];
    if (dialog) {
      if (!dots || dialogs.length !== 1) return null;
      const names = (dialog.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean)
        .map(id => document.getElementById(id));
      const label = dialog.getAttribute('aria-label') ||
        (names.length && names.every(n => n && dialog.contains(n) && visible(n)) ? names.map(n => n.textContent).join(' ') : '');
      if (!/^(메시지에 답장|reply to message)$/i.test(label.trim()) || dialog.querySelectorAll('form').length !== 1) return null;
    }
    const contexts = [];
    const selector = '[data-dot-composer][data-codex-composer-root] [data-composer-markdown][role="textbox"][contenteditable="true"],:is(textarea,[contenteditable="true"][role="textbox"]):is([aria-label="메시지"],[aria-label="Message" i],[placeholder="메시지"],[placeholder="Message" i])';
    for (const editor of (dialog || document).querySelectorAll(selector)) {
      if (!visible(editor) || editor.disabled || editor.readOnly || editor.closest('[hidden],[inert],[aria-hidden="true"],aside,nav,[aria-disabled="true"],[aria-readonly="true"]')) continue;
      if (dialog ? editor.closest(ownedDialog) !== dialog || !editor.contains(document.activeElement) :
          editor.closest(ownedDialog) || !editor.closest('main')) continue;
      const tagged = editor.closest('[data-dot-composer][data-codex-composer-root]');
      const named = /^(메시지|message)$/i.test((editor.getAttribute('aria-label') || editor.getAttribute('placeholder') || '').trim());
      if (!(dots && tagged && editor.hasAttribute('data-composer-markdown')) && !named) continue;
      const form = editor.closest('form');
      const host = tagged || form || editor.closest('footer,[data-testid="composer"],[data-type="unified-composer"]');
      if (!host || (dialog && (!form || !dialog.contains(host)))) continue;
      if (form && tagged && !tagged.contains(form) && !form.contains(tagged)) continue;
      const others = [...host.querySelectorAll('textarea,[contenteditable="true"],[role="textbox"]')]
        .filter(n => n !== editor && !editor.contains(n) && !n.contains(editor) && visible(n));
      if (others.length) continue;
      const root = form || host;
      const plus = [...root.querySelectorAll(PROJECT_PLUS_SELECTOR)].filter(n => visible(n) &&
        !n.disabled && n.getAttribute('aria-disabled') !== 'true' && n.closest('form') === form);
      if (plus.length !== 1) continue;
      contexts.push({editor, root, plus:plus[0]});
    }
    return contexts.length === 1 ? contexts[0] : null;
  }
  // Both content scripts share the extension's isolated world, not page globals.
  globalThis.__cgpuiOwnedComposer = nativeOwnedComposer;
  globalThis.__cgpuiAttachmentDotsLocation = attachmentDotsLocation;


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
        if (plus.length !== 1) continue;
        if (editors.filter(node => root.contains(node)).length !== 1) break;
        contexts.push({root, editor, plus:plus[0]});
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
    const owned = nativeOwnedComposer();
    if (owned || currentSurface === 'dots') return owned?.plus || null;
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
    const compatibilityEnabled = currentSurface === 'dots'
      ? state.settings.experimentalDotsAttachments === true
      : state.settings.experimentalChatAttachments === true;
    const preferred = zipAutoEnabled();
    const pressed = String(preferred);
    const title = (preferred ? 'ZIP 자동 분류 설정 ON' : 'ZIP 자동 분류 설정 OFF') +
      (compatibilityEnabled ? '' : ' · 자동 첨부 실험 기능을 켜야 적용');
    const active = String(compatibilityEnabled && preferred);
    if (button.textContent !== 'Z') button.textContent = 'Z';
    if (button.dataset.active !== active) button.dataset.active = active;
    if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
    if (button.getAttribute('aria-label') !== title) button.setAttribute('aria-label', title);
    if (button.title !== title) button.title = title;
  }

  function keepComposerFocusOnMouseDown(event) {
    if (event.button !== 0 || (!isChatSurface() && currentSurface !== 'dots')) return;
    const editor = nativeOwnedComposer()?.editor || composerAnchor();
    if (editor?.contains(document.activeElement)) event.preventDefault();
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
      if (!isChatSurface() && !(currentSurface === 'dots' && nativeOwnedComposer()?.plus.parentElement === button.parentElement?.parentElement)) return;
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
    if (!isChatSurface() && currentSurface !== 'dots') {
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
    if (slot.firstElementChild !== zipButton) slot.insertBefore(zipButton, slot.firstElementChild);
    // Remove stale extension-owned shortcut buttons after an extension reload.
    for (const child of [...slot.children]) {
      if (child !== zipButton) child.remove();
    }
    syncZipButtonState();
  }

  function setSurface(next) {
    if (!['chat', 'work', 'dots', 'unknown'].includes(next)) return false;
    if (next === currentSurface) {
      publishSurfaceState(next, false);
      return false;
    }
    stopDictationAttempt();
    currentSurface = next;
    publishSurfaceState(next, true);

    if (next === 'chat' || next === 'dots') {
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
    if (dotsNavigationAllowed() || !isChatSurface()) {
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
        !dotsNavigationAllowed() && isChatSurface() && state.settings.newChatLink);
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
    if (!overlay || dotsNavigationAllowed() || !isChatSurface() || !state.settings.newChatLink || !overlayTarget ||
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
    if (dotsNavigationAllowed() || !button || !state.settings.newChatLink || !isChatSurface()) return false;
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
    if (dotsNavigationAllowed() || !isChatSurface() || !state.settings.newChatLink) {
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
    if (dotsNavigationAllowed() || !isChatSurface() || !state.settings.newChatLink || !event.dataTransfer) return false;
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
           !dotsNavigationAllowed() && isChatSurface() && state.settings.menuLinks);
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
  function dotsScreenRouteKey() {
    if (typeof location === 'undefined' || currentSurface === 'work') return '';
    const path = /^\/dots\/([^/]+)\/?$/.exec(location.pathname);
    if (path) return path[1];
    if (!/^\/dots\/?$/.test(location.pathname)) return '';
    const ids = new URLSearchParams(location.search || '').getAll('id');
    return ids.length === 1 && /^[a-z0-9._~-]+$/i.test(ids[0]) ? ids[0] : '';
  }

  // A route is a candidate only. A unique native history/disclosure must
  // independently be recognized before touching its DOM.
  function isDotsScreenRoute() { return !!dotsScreenRouteKey(); }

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
  const dotsComposerAttributeHosts = new Set();
  const dotsComposerScope = 'form,[data-dot-composer][data-codex-composer-root],footer,[data-testid="composer"],[data-type="unified-composer"]';
  const dotsComposerAttributes = ['disabled','readonly','aria-disabled','aria-readonly','contenteditable',
    'role','aria-label','aria-labelledby','placeholder','hidden','inert','aria-hidden','open','style','class'];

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
    const allowed = currentSurface === 'unknown' || currentSurface === 'dots' || isChatSurface();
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
    dotsComposerAttributeHosts.clear();
    if (attachmentDotsLocation() && currentSurface !== 'work') {
      // A native composer can mount disabled and finish hydration via attributes
      // alone. Watch only its bounded candidate controls and visibility ancestry,
      // not the historical transcript or the entire document subtree.
      const direct = node => {
        if (!node || dotsComposerAttributeHosts.has(node)) return;
        dotsComposerAttributeHosts.add(node);
        observe(node,{childList:true,subtree:false,attributes:true,attributeFilter:dotsComposerAttributes});
      };
      for (const editor of document.querySelectorAll(nativeEditor + ',[role="textbox"][contenteditable],[data-dot-composer] [contenteditable]')) {
        if (isOwnedNode(editor) || editor.closest('nav,aside') ||
            !editor.closest('main,' + ownedDialog)) continue;
        const host = editor.closest(dotsComposerScope);
        if (!host || host.matches('body,html,main') ||
            host.closest('nav,aside')) continue;
        direct(editor);
        // Include a disabled native plus: ownership recognition intentionally
        // rejects it until it becomes usable.
        for (const plus of host.querySelectorAll(PROJECT_PLUS_SELECTOR)) direct(plus);
        for (let ancestor = host; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
          direct(ancestor);
        }
      }
    }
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
    if (currentSurface === 'work') cancelDotsPanelChecks();
    syncScreenOptimization();
    document.getElementById(`${APP}-wide-style`)?.remove();
    if (currentSurface !== 'dots') document.getElementById(`${APP}-style`)?.remove();
    document.getElementById(`${APP}-newchat-overlay`)?.remove();
    overlayTarget = null;
    for (const {overlay} of menuOverlays.values()) overlay.remove();
    menuOverlays.clear();
    clearProjectChatButtons();
    if (currentSurface === 'dots') { injectStyles(); ensureComposerControls(); }
    else removeComposerControls();
  }

  function ensureLinkOverlays() {
    if (!isChatSurface()) return;
    ensureNewChatOverlay();
    syncProjectChatButtons();
    ensureMenuOverlays();
  }

  // Dots panels are independent of Chat features and never reorder or hide activity rows.
  // Act only on unambiguous, visible native disclosures with an explicit current state.
  const DOTS_PANEL_CONTROLS = 'button,summary';
  const DOTS_PANEL_BOUNDARY = '[role="group"],[role="region"],section';
  const DOTS_PANEL_EXCLUDED = '.message-list,.message-row,.messages-scroll,.conversation-footer,.reply-chain-host,.reply-chain-panel,.composer-wrap,[role="dialog"],[contenteditable="true"]';
  const dotsPanelRules = {
    summary: {setting:'dotsAutoSummary', wanted:true, label:/^(요약(?: (?:보기|열기|닫기|숨기기))?|Summary(?: (?:open|close|show|hide))?|(?:Show|Hide|Open|Close) summary)$/i},
    completed: {setting:'dotsCollapseCompleted', wanted:false, label:/^(완료(?:된 활동| 활동)?|Completed(?: activities)?)(?:\s*\(?\d+\)?\s*개?)?$/i},
  };
  const dotsPanelManual = new Set();
  // A failed click must not be retried on unrelated mutations. New routes can
  // get a fresh default, without discarding this tab's explicit user choice.
  let dotsPanelRoute = '';
  let dotsPanelAttempted = new Set();
  let dotsPanelObserver = null, dotsPanelFrame = 0, dotsPanelStopTimer = 0, dotsPanelLateTimer = 0;
  let dotsPanelObservedRoots = [], dotsPanelGlobalDiscovery = false;
  let dotsPanelMountWindowUsed = false, dotsPanelResumeWindowUsed = false;
  let dotsPanelWasHidden = document.visibilityState === 'hidden';
  let dotsPanelSettingsStamp = '';
  function dotsPanelPendingKinds() {
    return Object.keys(dotsPanelRules).filter(kind => state.settings[dotsPanelRules[kind].setting] !== false &&
      !dotsPanelManual.has(kind) && !dotsPanelAttempted.has(kind));
  }
  function dotsPanelPending() { return dotsPanelPendingKinds().length > 0; }
  function stopDotsPanelObserver() {
    dotsPanelObserver?.disconnect();
    dotsPanelObserver = null;
    dotsPanelObservedRoots = [];
    dotsPanelGlobalDiscovery = false;
    clearTimeout(dotsPanelStopTimer);
    dotsPanelStopTimer = 0;
  }
  function cancelDotsPanelChecks() {
    stopDotsPanelObserver();
    clearTimeout(dotsPanelLateTimer);
    dotsPanelLateTimer = 0;
    if (dotsPanelFrame) cancelAnimationFrame(dotsPanelFrame);
    dotsPanelFrame = 0;
  }
  function resetDotsPanelRoute() {
    const key = dotsScreenRouteKey();
    if (dotsPanelRoute === key) return;
    cancelDotsPanelChecks();
    dotsPanelRoute = key;
    dotsPanelAttempted = new Set();
    dotsPanelMountWindowUsed = false;
    dotsPanelResumeWindowUsed = false;
  }
  const panelName = node => (node.getAttribute('aria-label') || node.getAttribute('title') || node.textContent || '').replace(/\s+/g,' ').trim();
  function dotsPanelRegionName(p) {
    return (p.getAttribute('aria-label') || (p.getAttribute('aria-labelledby') || '').split(/\s+/)
      .map(id => document.getElementById(id)?.textContent || '').join(' ')).trim();
  }
  function dotsPanelLandmark(node, role, label) {
    for (let p = node.parentElement; p; p = p.parentElement) {
      if (p.matches(role) && label.test(dotsPanelRegionName(p))) return p;
    }
    return null;
  }
  function dotsPanelControlState(node, kind) {
    if (node.matches('summary') && node.parentElement?.matches('details') &&
        node.parentElement.querySelector(':scope > summary') === node) return node.parentElement.open;
    const value = node.getAttribute('aria-expanded') ?? (kind === 'summary' ? node.getAttribute('aria-pressed') : null);
    if (value === 'true' || value === 'false') return value === 'true';
    const targetId = node.getAttribute('aria-controls');
    const target = targetId ? document.getElementById(targetId) : null;
    if (target && node.closest(DOTS_PANEL_BOUNDARY)?.contains(target)) {
      if (target.hidden || target.getAttribute('aria-hidden') === 'true') return false;
      if (target.matches('[role="list"],ul,ol') && target.getClientRects().length) return true;
    }
    // Actual activity AX tree contains a heading "완료" and its disclosure.
    // If native ARIA state is absent, only accept an explicitly associated
    // heading and its own, visible list. Never treat a neighbouring list as theirs.
    if (kind !== 'completed') return null;
    const heading = node.closest('h1,h2,h3,h4,h5,h6,[role="heading"]');
    if (!heading || !dotsPanelRules.completed.label.test(panelName(heading))) return null;
    const group = heading.parentElement;
    if (!group || group.matches(DOTS_PANEL_BOUNDARY) ||
        group.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]').length !== 1) return null;
    const list = [...group.children].filter(el => el.matches('[role="list"],ul,ol'));
    if (list.length !== 1 || !(heading.compareDocumentPosition(list[0]) & Node.DOCUMENT_POSITION_FOLLOWING)) return null;
    if (list[0].hidden || list[0].getAttribute('aria-hidden') === 'true') return false;
    return list[0].getClientRects().length ? true : null;
  }

  const DOTS_PANEL_GROUP = '[role="group"]';
  const DOTS_PANEL_REGION = '[role="region"],section';
  const DOTS_PANEL_LABEL = /^dot 패널$|^dot panel$/i;
  const DOTS_PANEL_CONTROL_LABEL = /^dot 제어$|^dot controls$/i;
  const DOTS_PANEL_HISTORY_LABEL = /^활동 내역$|^Activity history$/i;
  function dotsPanelRoots(kind, observation = false) {
    const role = kind === 'summary' ? DOTS_PANEL_GROUP : DOTS_PANEL_REGION;
    const label = kind === 'summary' ? DOTS_PANEL_CONTROL_LABEL :
      observation ? DOTS_PANEL_LABEL : DOTS_PANEL_HISTORY_LABEL;
    return [...document.querySelectorAll(':is(' + role + '):is([aria-label],[aria-labelledby])')].filter(root =>
      !root.closest(DOTS_PANEL_EXCLUDED) && label.test(dotsPanelRegionName(root)));
  }

  function isDotsPanelControl(node, kind) {
    if (node.closest(DOTS_PANEL_EXCLUDED) ||
        node.closest('[hidden],[inert],[aria-hidden="true"]') || node.matches(':disabled,[aria-disabled="true"]')) return false;
    const namedRegion = kind === 'summary'
      ? dotsPanelLandmark(node, DOTS_PANEL_GROUP, DOTS_PANEL_CONTROL_LABEL)
      : dotsPanelLandmark(node, DOTS_PANEL_REGION, DOTS_PANEL_HISTORY_LABEL);
    if (!namedRegion || (kind === 'completed' && !dotsPanelLandmark(namedRegion, DOTS_PANEL_REGION, DOTS_PANEL_LABEL))) return false;
    if (!dotsPanelRules[kind].label.test(panelName(node))) return false;
    const style = getComputedStyle(node);
    return style.visibility === 'visible' && style.display !== 'none' && !!node.getClientRects().length;
  }

  function findDotsPanelControl(kind, allowUnknown = false) {
    if (!isDotsScreenRoute()) return null;
    const controls = new Set(dotsPanelRoots(kind).flatMap(root => [...root.querySelectorAll(DOTS_PANEL_CONTROLS)]));
    const matches = [...controls].filter(node => isDotsPanelControl(node, kind));
    if (matches.length !== 1 || (!allowUnknown && dotsPanelControlState(matches[0], kind) === null)) return null;
    return matches[0];
  }

  function bindDotsPanelObservation() {
    if (!dotsPanelObserver || !document.body) return;
    const groups = dotsPanelPendingKinds().map(kind => dotsPanelRoots(kind, true));
    const roots = [...new Set(groups.flat())];
    const broad = groups.some(group => !group.length);
    if (broad === dotsPanelGlobalDiscovery && roots.length === dotsPanelObservedRoots.length &&
        roots.every((root, index) => root === dotsPanelObservedRoots[index])) return;
    dotsPanelObserver.disconnect();
    dotsPanelObservedRoots = roots;
    dotsPanelGlobalDiscovery = broad;
    const labelAttributes = ['role','aria-label','aria-labelledby'];
    if (broad) {
      // A landmark might mount anywhere during initial hydration. Do not watch
      // button state across body: that belongs only to recognized panel roots.
      dotsPanelObserver.observe(document.body,{subtree:true,childList:true,attributes:true,
        attributeFilter:labelAttributes});
    }
    const scopes = new Set(roots);
    for (const root of roots) {
      dotsPanelObserver.observe(root,{subtree:true,childList:true,attributes:true,
        attributeFilter:[...labelAttributes,'aria-expanded','aria-pressed','aria-controls','title',
          'open','hidden','inert','aria-hidden','disabled','aria-disabled']});
      for (let parent = root.parentElement; parent; parent = parent.parentElement) {
        if (scopes.has(parent) || (broad && parent === document.body)) continue;
        scopes.add(parent);
        // Losing an ancestor is observable without watching its descendants.
        dotsPanelObserver.observe(parent,{childList:true,attributes:true,
          attributeFilter:['hidden','inert','aria-hidden']});
      }
    }
  }

  function dotsPanelMutations(records) {
    if (dotsPanelObservedRoots.some(root => !root.isConnected)) { scheduleDotsPanels(); return; }
    for (const record of records) {
      const host = record.target.nodeType === 1 ? record.target : record.target.parentElement;
      if (!host || isOwnedNode(host) || host.closest(DOTS_PANEL_EXCLUDED)) continue;
      const inside = dotsPanelObservedRoots.some(root => root.contains(host));
      if (record.type === 'attributes') {
        if (inside || host.matches(DOTS_PANEL_BOUNDARY) ||
            dotsPanelObservedRoots.some(root => host.contains(root))) { scheduleDotsPanels(); return; }
      } else {
        const shape = inside ? DOTS_PANEL_CONTROLS + ',' + DOTS_PANEL_BOUNDARY : DOTS_PANEL_BOUNDARY;
        // Text and arbitrary buttons outside recognized landmarks are not panel work.
        if (nodesContainSelector([...record.addedNodes,...record.removedNodes],shape) ||
            (inside && host.closest(DOTS_PANEL_CONTROLS + ',[role="heading"],h1,h2,h3,h4,h5,h6'))) {
          scheduleDotsPanels(); return;
        }
      }
    }
  }

  function syncDotsPanels() {
    if (!isDotsScreenRoute() || document.visibilityState === 'hidden') return;
    resetDotsPanelRoute();
    if (!dotsPanelPending()) { cancelDotsPanelChecks(); return; }
    bindDotsPanelObservation();
    const route = dotsPanelRoute;
    // Defer while the user edits or holds a selection; never move their focus.
    if (document.activeElement?.closest?.('input,textarea,[contenteditable="true"]') ||
        document.getSelection()?.isCollapsed === false) return;
    for (const kind of dotsPanelPendingKinds()) {
      if (route !== dotsScreenRouteKey() || document.visibilityState === 'hidden') return;
      const rule = dotsPanelRules[kind];
      const node = findDotsPanelControl(kind);
      if (!node) continue;
      const current = dotsPanelControlState(node, kind);
      if (current === null) continue;
      // Remember the attempt before clicking, including when state is already
      // correct. The native control and subsequent manual changes stay intact.
      dotsPanelAttempted.add(kind);
      if (current !== rule.wanted) node.click();
    }
    if (!dotsPanelPending()) cancelDotsPanelChecks();
    else bindDotsPanelObservation();
  }

  function scheduleDotsPanels() {
    if (dotsPanelFrame || !isDotsScreenRoute() || document.visibilityState === 'hidden') return;
    resetDotsPanelRoute();
    if (!dotsPanelPending()) { cancelDotsPanelChecks(); return; }
    dotsPanelFrame = requestAnimationFrame(() => {
      dotsPanelFrame = 0;
      syncDotsPanels();
    });
  }

  function refreshDotsPanels() {
    for (const [kind,rule] of Object.entries(dotsPanelRules)) {
      if (state.settings[rule.setting] === false) dotsPanelAttempted.delete(kind);
    }
    resetDotsPanelRoute();
    if (!dotsPanelRoute || !Object.values(dotsPanelRules).some(rule => state.settings[rule.setting] !== false)) {
      cancelDotsPanelChecks();
      return;
    }
    const stamp = Object.values(dotsPanelRules).map(rule => state.settings[rule.setting] !== false).join(',');
    if (stamp !== dotsPanelSettingsStamp) {
      dotsPanelSettingsStamp = stamp;
      cancelDotsPanelChecks();
      dotsPanelMountWindowUsed = false;
    }
    if (!dotsPanelPending() || document.visibilityState === 'hidden') { cancelDotsPanelChecks(); return; }
    if (!dotsPanelObserver && !dotsPanelMountWindowUsed && document.body) {
      dotsPanelMountWindowUsed = true;
      dotsPanelObserver = new MutationObserver(dotsPanelMutations);
      bindDotsPanelObservation();
      // Only observe the short initial mount window. One trailing read catches
      // a slower native mount without observing the body between attempts.
      dotsPanelStopTimer = setTimeout(stopDotsPanelObserver, 8000);
      clearTimeout(dotsPanelLateTimer);
      dotsPanelLateTimer = setTimeout(() => {
        dotsPanelLateTimer = 0;
        scheduleDotsPanels();
      }, 12000);
    }
    scheduleDotsPanels();
  }

  function installDotsPanelHooks() {
    document.addEventListener('click', event => {
      if (!event.isTrusted || !isDotsScreenRoute()) return;
      const target = event.target instanceof Element ? event.target : event.target?.parentElement;
      if (!target) return;
      const clicked = target.closest(DOTS_PANEL_CONTROLS + ',button');
      if (!clicked || clicked.closest(DOTS_PANEL_EXCLUDED)) return;
      const name = panelName(clicked);
      if (/^(?:.+의 프로필 닫기|Close .+'s profile|Close profile)$/i.test(name) &&
          dotsPanelLandmark(clicked,'[role="region"],section',/^dot 패널$|^dot panel$/i)) {
        dotsPanelManual.add('summary');
      }
      if (/^(활동|Activity|Activities)$/i.test(name) &&
          dotsPanelLandmark(clicked,'[role="region"],section',/^dot 패널$|^dot panel$/i)) {
        // User explicitly switched to Activity; allow one bounded mount check.
        dotsPanelMountWindowUsed = false;
        setTimeout(refreshDotsPanels, 0);
      }
      for (const kind of Object.keys(dotsPanelRules)) {
        if (!dotsPanelRules[kind].label.test(name) && (kind !== 'summary' || !/^(요약 닫기|Close summary|닫기|Close)$/i.test(name))) continue;
        const control = findDotsPanelControl(kind, true);
        if (clicked.matches(DOTS_PANEL_CONTROLS) && isDotsPanelControl(clicked, kind)) {
          dotsPanelManual.add(kind);
          if (kind === 'summary' && dotsPanelPending()) {
            dotsPanelMountWindowUsed = false;
            setTimeout(refreshDotsPanels, 0);
          }
        }
        // Explicit close affordance inside the exact region linked to the
        // summary disclosure is also a manual choice. Don't conflate dialogs.
        if (kind !== 'summary' || !control) continue;
        const id = control.getAttribute('aria-controls');
        const region = id ? document.getElementById(id) : (/^(요약 닫기|Close summary)$/i.test(name) ?
          dotsPanelLandmark(target,'[role="region"],section',/^dot 패널$|^dot panel$/i) : null);
        const close = target.closest('button');
        if (region && close && region.contains(close) && !close.closest(DOTS_PANEL_EXCLUDED) &&
            /^(요약 닫기|Close summary|닫기|Close)$/i.test(panelName(close))) dotsPanelManual.add(kind);
      }
    }, true);
    document.addEventListener('focusout', scheduleDotsPanels, true);
    function resumeDotsPanels(event) {
      resetDotsPanelRoute();
      const hidden = document.visibilityState === 'hidden';
      if (!hidden && (dotsPanelWasHidden || event?.persisted) && dotsPanelRoute &&
          dotsPanelMountWindowUsed && dotsPanelPending() && !dotsPanelResumeWindowUsed) {
        dotsPanelResumeWindowUsed = true;
        dotsPanelMountWindowUsed = false;
      }
      dotsPanelWasHidden = hidden;
      refreshDotsPanels();
    }
    document.addEventListener('visibilitychange', resumeDotsPanels, true);
    addEventListener('popstate', refreshDotsPanels);
    addEventListener('pageshow', resumeDotsPanels);
    window.navigation?.addEventListener('currententrychange', refreshDotsPanels);
    refreshDotsPanels();
  }

  // Semantic adapter, not a claim about ChatGPT's current DOM. Only an
  // explicitly labelled native recording, an associated transcript region,
  // and agreement between disclosure and visibility are actionable. No
  // waveform/class guesses, transcript reads, microphone or Send actions.
  const DICTATION_BUTTON = 'button[type="button"][aria-label]';
  const DICTATION_SESSION = '[role="group"][aria-label],[role="region"][aria-label]';
  const dictationSessionName = /^(?:voice dictation|live dictation|dictation|음성 받아쓰기|실시간 받아쓰기|받아쓰기)$/i;
  const dictationStartName = /^(?:dictate|start (?:voice )?dictation|받아쓰기 시작|음성 받아쓰기 시작|음성 입력 시작)$/i;
  const dictationEndName = /^(?:stop (?:voice )?dictation|cancel (?:voice )?dictation|받아쓰기 (?:중지|정지|취소)|음성 받아쓰기 (?:중지|취소)|녹음 (?:중지|취소))$/i;
  const dictationShowName = /^(?:show transcript|show dictation transcript|받아쓰기 텍스트 표시|전사 표시)$/i;
  const dictationHideName = /^(?:hide transcript|hide dictation transcript|받아쓰기 텍스트 숨기기|전사 숨기기)$/i;
  const dictationTextName = /^(?:transcript|dictation transcript|받아쓰기 텍스트|전사)$/i;
  const dictationRecordingName = /^(?:recording|recording in progress|녹음 중)$/i;
  const dictationUnavailable = '[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"]';
  const ariaName = node => (node?.getAttribute('aria-label') || '').trim();
  const canUseDictationControl = node =>
    !isOwnedNode(node) && !node.matches(':disabled') && !node.closest(dictationUnavailable) && visible(node);
  let dictationAttempt = null;
  let dictationDiagnostic = 'not-verified';

  function dictationOwner() {
    if (currentSurface !== 'chat' && currentSurface !== 'dots') return null;
    return isProjectLanding() ? projectComposerContext() : nativeOwnedComposer();
  }

  function dictationGroups(root) {
    return [...(root.querySelectorAll?.(DICTATION_SESSION) || [])].filter(node =>
      dictationSessionName.test(ariaName(node)) && !node.closest(dictationUnavailable) && visible(node));
  }

  function dictationRecordingIndicators(group) {
    return [...group.querySelectorAll('[role="status"][aria-label]')].filter(node =>
      dictationRecordingName.test(ariaName(node)) && !node.closest(dictationUnavailable) && visible(node));
  }

  function readDictationDisclosure(root) {
    const groups = dictationGroups(root);
    if (groups.length !== 1) return null;
    const group = groups[0];
    if (dictationRecordingIndicators(group).length !== 1) return null;
    const toggles = [...group.querySelectorAll(DICTATION_BUTTON)].filter(node =>
      dictationTextName.test(ariaName(node)) || dictationShowName.test(ariaName(node)) ||
      dictationHideName.test(ariaName(node)));
    if (toggles.length !== 1) return null;
    const toggle = toggles[0], name = ariaName(toggle);
    if (!canUseDictationControl(toggle)) return null;
    const expanded = toggle.getAttribute('aria-expanded');
    if (expanded !== 'true' && expanded !== 'false') return null;
    if ((dictationShowName.test(name) && expanded !== 'false') ||
        (dictationHideName.test(name) && expanded !== 'true')) return null;
    const id = toggle.getAttribute('aria-controls');
    if (!id || /\s/.test(id)) return null;
    const targets = document.querySelectorAll('#' + CSS.escape(id));
    const transcript = targets.length === 1 ? targets[0] : null;
    if (!transcript || !group.contains(transcript) || !transcript.matches('[role="region"]') ||
        !dictationTextName.test(ariaName(transcript))) return null;
    const hidden = transcript.matches('[hidden],[aria-hidden="true"]') && !visible(transcript);
    const shown = !transcript.closest(dictationUnavailable) && visible(transcript);
    if ((expanded === 'false' && !hidden) || (expanded === 'true' && !shown)) return null;
    return {group, toggle, shown};
  }

  function stopDictationAttempt(status = 'not-verified') {
    dictationDiagnostic = status;
    if (!dictationAttempt) return;
    dictationAttempt.observer.disconnect();
    clearTimeout(dictationAttempt.timer);
    if (dictationAttempt.frame) cancelAnimationFrame(dictationAttempt.frame);
    dictationAttempt = null;
  }

  function checkDictationAttempt(attempt) {
    if (dictationAttempt !== attempt) return;
    attempt.frame = 0;
    const focus = document.activeElement;
    const focusLeft = focus && focus !== document.body && focus !== document.documentElement && !attempt.root.contains(focus);
    if (state.settings.dictationTextDefault !== true || document.visibilityState !== 'visible' ||
        !document.hasFocus() || focusLeft || attempt.href !== location.href || attempt.surface !== surfaceSerial ||
        !attempt.root.isConnected || !attempt.root.contains(attempt.editor)) {
      stopDictationAttempt();
      return;
    }
    const owner = dictationOwner();
    if (owner?.root !== attempt.root || owner.editor !== attempt.editor) return;
    const current = readDictationDisclosure(attempt.root);
    if (!current) return; // A short, event-bounded mount may still complete.
    if (attempt.group && current.group !== attempt.group) { stopDictationAttempt('unconfirmed'); return; }
    if (current.shown) { stopDictationAttempt('shown'); return; }
    if (attempt.invoked) return;
    attempt.group = current.group;
    attempt.invoked = true; // A lost acknowledgement must not send a second click.
    current.toggle.click();
  }

  function observeDictationStart(event) {
    if (!event.isTrusted || event.button !== 0 || event.ctrlKey || event.metaKey ||
        event.altKey || event.shiftKey || state.settings.dictationTextDefault !== true ||
        document.visibilityState !== 'visible' || !document.hasFocus()) return;
    const button = event.target?.closest?.(DICTATION_BUTTON);
    if (!button || !canUseDictationControl(button)) return;
    const name = ariaName(button);
    if (dictationAttempt?.root.contains(button) &&
        (dictationEndName.test(name) || dictationTextName.test(name) ||
         dictationShowName.test(name) || dictationHideName.test(name))) {
      stopDictationAttempt('manual');  // User retains control for this recording.
      return;
    }
    if (!dictationStartName.test(name)) return;
    const owner = dictationOwner();
    if (!owner || !owner.root.contains(button) || owner.editor.contains(button) ||
        dictationGroups(owner.root).some(group => dictationRecordingIndicators(group).length)) return;
    const starts = [...owner.root.querySelectorAll(DICTATION_BUTTON)].filter(node =>
      dictationStartName.test(ariaName(node)) && canUseDictationControl(node));
    if (starts.length !== 1 || starts[0] !== button) return;
    stopDictationAttempt('checking');
    const attempt = {root:owner.root, editor:owner.editor, href:location.href,
      surface:surfaceSerial, frame:0, invoked:false, group:null, timer:0, observer:null};
    const queue = () => {
      if (dictationAttempt === attempt && !attempt.frame)
        attempt.frame = requestAnimationFrame(() => checkDictationAttempt(attempt));
    };
    attempt.observer = new MutationObserver(records => {
      if (records.some(record => record.type === 'attributes' ||
          [...record.addedNodes,...record.removedNodes].some(node => node.nodeType === 1))) queue();
    });
    attempt.observer.observe(owner.root,{childList:true,subtree:true,attributes:true,
      attributeFilter:['aria-label','aria-expanded','aria-controls','role','id','hidden','aria-hidden',
        'inert','disabled','aria-disabled']});
    for (let parent = owner.root.parentElement; parent; parent = parent.parentElement)
      attempt.observer.observe(parent,{childList:true});
    attempt.timer = setTimeout(() => {
      if (dictationAttempt === attempt)
        stopDictationAttempt(attempt.invoked ? 'unconfirmed' : 'unsupported');
    }, 4500);
    dictationAttempt = attempt;
    queue();
  }

  function installDictationHooks() {
    document.addEventListener('click', observeDictationStart, true);
    const leave = () => { if (dictationAttempt) stopDictationAttempt(); };
    const reset = () => stopDictationAttempt();
    addEventListener('popstate', reset);
    addEventListener('pagehide', reset);
    addEventListener('blur', leave);
    window.navigation?.addEventListener('currententrychange', reset);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') leave();
    }, true);
  }

  function applyAll() {
    if (state.settings.dictationTextDefault !== true) stopDictationAttempt();
    if (!document.body) return;
    refreshDotsPanels();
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
      if (mutation.type === 'attributes' && typeof dotsComposerAttributeHosts !== 'undefined' &&
          dotsComposerAttributeHosts.has(host)) return true;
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
      if (typeof dotsComposerAttributeHosts !== 'undefined' &&
          (dotsComposerAttributeHosts.has(host) || dotsComposerAttributeHosts.has(host?.closest?.(dotsComposerScope)))) return true;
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

  // Optional, review-only new-chat default: no observer, recurring scan or model-family switch.
  const INSTANT_PICKER = /^(?:ChatGPT 모델 선택|ChatGPT model selection|ChatGPT model selector)$/i;
  const INSTANT_CHAT = /^\/c\/[a-z0-9_-]+\/?$/i;
  const instantName = node => node.getAttribute('aria-label') || textOf(node);
  const instantSolLevel = label => {
    const match = /^(?:GPT[- ]?)?6\.2\s+Sol\s*(Instant|Medium|High|중간|보통|높음)$/i.exec(label);
    const name = (match?.[1] || '').toLowerCase();
    return /^(medium|중간|보통)$/.test(name) ? 2 : /^(high|높음)$/.test(name) ? 3 : /^(instant)$/.test(name) ? 1 : 0;
  };
  function instantBlankUrl(url) {
    return url.origin === location.origin && url.pathname === '/' && !url.search && !url.hash;
  }
  function instantComposer() {
    if (!instantBlankUrl(new URL(location.href)) || document.visibilityState !== 'visible') return null;
    // Live Work evidence overrides the ordinary composer fallback.
    if ((surfaceFromComposerModeGroup() || activeSurfaceFromDom()) === 'work' ||
        surfaceFromRoute() === 'work' || !isChatSurface()) return null;
    if (document.querySelector('[data-message-author-role], [data-testid^="conversation-turn-"]')) return null;
    const temporary = [...document.querySelectorAll('button[aria-pressed="true"],button[data-state="on"],button[aria-checked="true"]')]
      .some(button => /^(?:Temporary chat|임시 채팅)$/i.test(instantName(button)));
    if (temporary) return null;
    const editor = composerAnchor();
    const host = composerControlHost();
    if (!editor || !host || !host.contains(editor) || !editor.closest('main,[role="main"]') ||
        String(editor.value ?? editor.textContent ?? '').replace(/[\s\u200b]/g, '') ||
        host.querySelector('input[type="file"]')?.files?.length ||
        host.querySelector('[data-testid*="attachment" i],[data-testid*="file-chip" i]')) return null;
    const triggers = [...host.querySelectorAll('button[aria-haspopup="menu"]')].filter(button =>
      INSTANT_PICKER.test(instantName(button)) && button.type === 'button' && button.id && visible(button) &&
      !button.disabled && button.getAttribute('aria-disabled') !== 'true');
    return triggers.length === 1 ? {editor, trigger:triggers[0]} : null;
  }
  function instantOwnedMenu(trigger) {
    const menus = [...document.querySelectorAll('[role="menu"]')].filter(menu => visible(menu) &&
      menu.getAttribute('data-state') !== 'closed' &&
      (menu.id && menu.id === trigger.getAttribute('aria-controls') ||
       (menu.getAttribute('aria-labelledby') || '').split(/\s+/).includes(trigger.id)) &&
      INSTANT_PICKER.test(menu.getAttribute('aria-label') || instantName(trigger)));
    return menus.length === 1 ? menus[0] : null;
  }
  function instantPower(menu) {
    const controls = [...menu.querySelectorAll('[role="menuitem"],[role="slider"]')].filter(node =>
      /^(?:Power|파워)$/i.test(instantName(node)) && visible(node) &&
      !node.matches(':disabled,[aria-disabled="true"]') && !node.closest('[inert],[hidden]'));
    if (controls.length !== 1 ||
        !/왼쪽\s*및\s*오른쪽\s*화살표\s*키로\s*파워를\s*조정하세요|(?:left and right|left or right) arrow keys.{0,30}power/i.test(menu.textContent || '')) return null;
    const matches = [...menu.querySelectorAll('[role="status"],[aria-live="polite"]')].map(textOf)
      .map(text => /^(Instant|Medium|High|중간|보통|높음),\s*(?:5개 중 ([1-3])번째|([1-3]) of 5)\.?$/i.exec(text))
      .filter(Boolean);
    if (matches.length !== 1) return null;
    const label = matches[0][1];
    const index = Number(matches[0][2] || matches[0][3]);
    if (instantSolLevel('6.2 Sol ' + label) !== index) return null;
    return {control:controls[0], index};
  }
  function installNewChatInstant() {
    const nav = window.navigation;
    let lastEntry = null, pendingClick = null, activeAttempt = null;
    const arm = (entry, oldEditor = null) => {
      if (!entry || lastEntry === entry || !instantBlankUrl(new URL(location.href))) return;
      lastEntry = entry;
      const controller = new AbortController();
      activeAttempt?.abort();
      activeAttempt = controller;
      const cancel = event => { if (event.isTrusted) controller.abort(); };
      const opts = {capture:true, signal:controller.signal};
      for (const type of ['pointerdown','keydown','beforeinput','compositionstart']) document.addEventListener(type,cancel,opts);
      window.addEventListener('pagehide',cancel,opts);
      document.addEventListener('visibilitychange',() => {
        if (document.visibilityState !== 'visible') controller.abort();
      },opts);
      const started = performance.now();
      const valid = () => !controller.signal.aborted && lastEntry === entry && state.settings.newChatInstant === true &&
        instantBlankUrl(new URL(location.href)) && document.visibilityState === 'visible';
      const wait = async (read, max) => {
        const until = Math.min(started + 1850, performance.now() + max);
        while (valid() && performance.now() <= until) {
          const value = read();
          if (value) return value;
          await new Promise(resolve => setTimeout(resolve, 35));
        }
        return null;
      };
      void (async () => {
        let context = null, owned = null, previousFocus = null;
        try {
          await settingsReady;
          if (!valid()) return;
          context = await wait(() => {
            if (!isChatSurface()) refreshSurface();
            const next = instantComposer();
            return next && next.editor !== oldEditor ? next : null;
          },850);
          if (!context || !valid()) return;
          const {editor,trigger} = context;
          const initial = instantSolLevel(textOf(trigger));
          if (initial < 2 || trigger.getAttribute('aria-expanded') !== 'false' || instantOwnedMenu(trigger)) return;
          const same = () => valid() && editor.isConnected && trigger.isConnected &&
            (() => { const current = instantComposer(); return context.editor === current?.editor && context.trigger === current?.trigger; })();
          previousFocus = document.activeElement;
          if (previousFocus && previousFocus !== document.body && previousFocus !== document.documentElement &&
              !editor.contains(previousFocus)) return;
          if (!same()) return;
          trigger.click();
          owned = await wait(() => same() && instantOwnedMenu(trigger),350);
          if (!owned) return;
          const read = () => same() && instantOwnedMenu(trigger) === owned && instantPower(owned);
          let power = read();
          if (!power || power.index !== initial) return;
          for (let index = initial; index > 1; index--) {
            if (!same() || instantOwnedMenu(trigger) !== owned || !power.control.isConnected) return;
            power.control.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',code:'ArrowLeft',bubbles:true,cancelable:true}));
            power = await wait(() => {
              const next = read();
              const displayed = textOf(trigger);
              return next?.index === index - 1 && (instantSolLevel(displayed) === index - 1 || index === 2 && /^Instant$/i.test(displayed)) ? next : null;
            },250);
            if (!power) return;
          }
        } catch {
          // Unsupported or changed native controls are left alone.
        } finally {
          // No Escape/focus on user takeover or after leaving this entry.
          if (valid() && context && owned && instantOwnedMenu(context.trigger) === owned) {
            const active = document.activeElement;
            owned.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));
            if (context.editor.contains(previousFocus) && !instantOwnedMenu(context.trigger) &&
                (!active || active === document.body || owned.contains(active) || context.trigger.contains(active)) &&
                context.editor.isConnected) previousFocus.focus?.({preventScroll:true});
          }
          controller.abort();
          if (activeAttempt === controller) activeAttempt = null;
        }
      })();
    };
    document.addEventListener('click',event => {
      pendingClick = null;
      if (!event.isTrusted || state.settings.newChatInstant !== true || event.button || event.ctrlKey ||
          event.shiftKey || event.altKey || event.metaKey || !isChatSurface()) return;
      if (location.pathname !== '/' && !INSTANT_CHAT.test(location.pathname)) return;
      const button = event.target?.closest?.('button,a[href]');
      if (!button || isOwnedNode(button) || !button.closest('nav,[role="navigation"]') ||
          !/^(?:New chat|새 채팅|프로젝트에 속하지 않은 새 채팅 시작)$/i.test(instantName(button))) return;
      if (button.matches('a') && !instantBlankUrl(new URL(button.href,location.href))) return;
      pendingClick = {href:location.href, at:performance.now(), editor:location.pathname === '/' ? composerAnchor() : null};
    },true);
    nav?.addEventListener('currententrychange',event => {
      activeAttempt?.abort();
      const click = pendingClick;
      pendingClick = null;
      const entry = nav.currentEntry?.key;
      if (!entry || event.navigationType !== 'push' || event.from?.key === entry ||
          state.settings.newChatInstant !== true || !click || click.href !== event.from?.url ||
          performance.now() - click.at > 850) return;
      arm(entry,click.editor);
    });
    if (performance.getEntriesByType('navigation')[0]?.type === 'navigate') {
      arm(nav?.currentEntry?.key || 'initial-document');
    }
  }

  function startEarly() {
    settingsReady = Promise.resolve().then(setupCrossTabSync);
    installNewChatInstant();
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
    document.addEventListener('focusin', event => {
      if (attachmentDotsLocation() && event.target.matches?.(nativeEditor)) {
        refreshSurface(); ensureComposerControls(); refreshScopedMutationRoots();
      }
    }, true);
    installScreenOptimizationInteractionHooks();
    installDotsPanelHooks();
    installDictationHooks();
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
    addEventListener('popstate', revokeReloadLease);
    addEventListener('pagehide', revokeReloadLease);
    window.navigation?.addEventListener('currententrychange', revokeReloadLease);
    addEventListener('popstate', () => { refreshSurface(); ensureComposerControls(); scheduleOverlay(); refreshScopedMutationRoots(); syncScreenOptimization(); });
    // Project landing may reuse the current page shell across pushState navigation.
    window.navigation?.addEventListener('currententrychange', event => {
      if (event.navigationType !== 'push' && event.navigationType !== 'traverse' &&
          event.from?.url === location.href) return;
      refreshSurface();
      // Retire stale Chat overlays before the first gesture on a reused Dots shell.
      if (dotsNavigationAllowed() && isChatSurface()) ensureLinkOverlays();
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
      if (e.button !== 1) return;
      if (dotsNavigationAllowed()) {
        // Suppress Windows autoscroll for supported controls; only auxclick opens.
        if (enabledDotsNavigationTarget(e)) e.preventDefault();
      } else {
        openProjectChatInNewTab(e, 'middle-down');
      }
    }, true);
    document.addEventListener('auxclick', e => {
      if (e.button !== 1) return;
      if (dotsNavigationAllowed()) {
        openDotsNavigationInNewTab(e);
        return;
      }
      if (suppressDuplicateProjectAuxClick(e)) return;
      openProjectChatInNewTab(e, 'middle-aux');
    }, true);
    document.addEventListener('click', e => {
      if (e.button === 0 && (e.ctrlKey || e.metaKey)) {
        const opened = dotsNavigationAllowed()
          ? openDotsNavigationInNewTab(e)
          : openProjectChatInNewTab(e, 'modifier-click');
        if (opened) return;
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


  function popupSurface() {
    if (currentSurface === 'dots' || (currentSurface !== 'work' && isDotsScreenRoute() &&
        (findDotsPanelControl('summary', true) || dotsHistoryRoot()))) return 'dots';
    return currentSurface;
  }

  function extensionSnapshot() {
    return {
      ok: true,
      version: VERSION,
      surface: popupSurface(),
      settings: normalizeSlice('settings', state.settings),
    };
  }

  function panelDiagnostic(kind) {
    if (state.settings[dotsPanelRules[kind].setting] === false) return 'disabled';
    const node = findDotsPanelControl(kind);
    const current = node ? dotsPanelControlState(node, kind) : null;
    return current === null ? 'unknown' : current ? 'open' : 'closed';
  }

  // Explicit popup requests only. Return bounded status flags, not HTML,
  // conversation text, identifiers, URLs or raw settings.
  function diagnosticSnapshot() {
    const surface = popupSurface();
    const dots = surface === 'dots';
    const candidate = isDotsScreenRoute();
    const chat = surface === 'chat';
    return {
      ok: true,
      version: VERSION,
      surface,
      ...(candidate ? {dotsOptimization:dotsOptimizationReport()} : {}),
      ...(dots ? {dotsPanels:{summary:panelDiagnostic('summary'),completed:panelDiagnostic('completed')},
        dotsLinks:{newChat:!!state.settings.newChatLink,menu:!!state.settings.menuLinks}} : {}),
      dictationText: state.settings.dictationTextDefault !== true ? 'disabled' :
        chat || dots ? dictationDiagnostic : 'unsupported',
      navigationTracking: typeof window.navigation?.addEventListener === 'function',
      composer: chat ? !!composerControlHost() :
        dots && typeof globalThis.__cgpuiOwnedComposer === 'function' ? !!globalThis.__cgpuiOwnedComposer() : null,
      toolbar: chat || dots ? !!document.getElementById(APP + '-zip-mode-button') : null,
    };
  }

  // The worker receives statuses only. A clear snapshot is never a permission
  // to reload another document: prepare/commit below binds this exact owner.
  function inspectReloadSafety() {
    const status = (value, context = null) => ({status:value, context});
    if (globalThis.__cgpuiAttachmentBusy?.() || dictationAttempt) return status('busy');
    const editors = [...document.querySelectorAll('textarea,[contenteditable="true"],[contenteditable="plaintext-only"]')];
    // Historical attachments and status controls must not block a refresh.
    // Inspect only bounded native composer containers, including main/reply.
    const roots = new Set(editors.map(editor => editor.closest?.('form') || editor.closest?.(
      '.composer-wrap,.conversation-footer,[data-testid*="composer" i],[data-type*="composer" i],#thread-bottom-container,#thread-bottom'
    )).filter(Boolean));
    const dictation = [...new Set([...roots].flatMap(root => dictationGroups(root)))];
    if (dictation.some(group => dictationRecordingIndicators(group).length > 0)) return status('busy');
    // An unresolved recorder cannot attest that reload is safe. Never read
    // transcription text, even when the app renders it as an editor.
    const transcriptRegion = '[role="region"][aria-label]';
    const transcriptRegions = [...document.querySelectorAll(transcriptRegion)].filter(node =>
      dictationTextName.test(ariaName(node)));
    const ambiguousDictation = dictation.length > 0 || transcriptRegions.length > 0 || [...roots].some(root =>
      [...(root.querySelectorAll?.(DICTATION_BUTTON) || [])].some(node =>
        dictationEndName.test(ariaName(node)) && canUseDictationControl(node)));
    const hasDraft = editors.some(node => !dictation.some(group => group.contains(node)) &&
      !transcriptRegions.some(region => region.contains(node)) &&
      !node.disabled && !node.readOnly && String(node.value ?? node.textContent ?? '').replace(/[\s\u200b]/g, ''));
    const fileSelected = [...document.querySelectorAll('input[type="file"]')].some(input => input.files?.length);
    const generating = !!document.querySelector('[data-testid="stop-button"],[data-is-streaming="true"]');
    if (hasDraft || fileSelected || generating) return status('busy');
    const surface = popupSurface();
    const context = surface === 'chat' ? {editor:composerAnchor(),root:composerControlHost()} :
      surface === 'dots' && typeof globalThis.__cgpuiOwnedComposer === 'function' ? globalThis.__cgpuiOwnedComposer() : null;
    if (context?.root) roots.add(context.root);
    // Existing legacy veto is intentionally broader than the classifier. A
    // actual native card or upload indicator vetoes even when the shared
    // classifier cannot establish exact ownership/count. The empty native
    // attachment container itself is normal; only the shared classifier
    // may attest its structure and empty inventory.
    const protection = '[data-testid*="attachment" i],[data-testid*="file-chip" i],'+
      '[class~="group/composer-attachment"],'+
      '[data-uploading="true"],[role="progressbar"],progress,[aria-busy="true"],'+
      'button[aria-label="Stop generating" i],button[aria-label="Stop response" i],'+
      'button[aria-label="응답 중지"],button[aria-label="생성 중지"],button[aria-label="응답 생성 중지"]';
    if ([...roots].some(root => root.querySelector?.(protection))) return status('busy');
    if (ambiguousDictation || !context?.root || !editors.includes(context.editor) || roots.size !== 1 ||
        typeof globalThis.__cgpuiAttachmentSnapshot !== 'function') return status('unknown');
    const attachments = globalThis.__cgpuiAttachmentSnapshot(context.root);
    if (Number.isInteger(attachments?.count) && attachments.count > 0) return status('busy');
    if (attachments?.known !== true || attachments.count !== 0) return status('unknown');
    // Work surfaces and an unsettled transition are never maintenance targets.
    if (surface !== 'chat' && surface !== 'dots') return status('unknown');
    return status('clear',context);
  }
  function reloadSafetySnapshot() { return {ok:true,status:inspectReloadSafety().status}; }

  let reloadLease = null;
  let reloadNavigationGeneration = 0;
  const RELOAD_LEASE_MS = 3000;
  const validOperation = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
  const revokeReloadLease = () => { reloadNavigationGeneration += 1; reloadLease = null; };
  function reloadRouteMatches(message) {
    return runtimeStarted && !pendingSurfaceRequest && document.readyState !== 'loading' &&
      typeof message.expectedUrl === 'string' && message.expectedUrl === location.href &&
      location.origin === 'https://chatgpt.com' && typeof window.navigation?.currentEntry?.key === 'string' &&
      currentSurface === detectSurface();
  }
  function prepareReload(message) {
    reloadLease = null;
    if (!validOperation(message.operation) || !reloadRouteMatches(message)) return {ok:true,status:'unknown'};
    const result = inspectReloadSafety();
    if (result.status !== 'clear') return {ok:true,status:result.status};
    const lease = crypto.randomUUID();
    reloadLease = {lease, operation:message.operation, href:location.href, root:result.context.root,
      editor:result.context.editor, surface:surfaceSerial, navigation:reloadNavigationGeneration,
      entry:window.navigation.currentEntry.key, created:Date.now()};
    return {ok:true,status:'clear',lease};
  }
  function commitReload(message) {
    const lease = reloadLease;
    if (!lease || lease.lease !== message.lease || lease.operation !== message.operation) return {ok:true,status:'unknown'};
    // Consume once before validating; a failed or lost response cannot retry.
    reloadLease = null;
    if (!reloadRouteMatches(message) || lease.href !== location.href || lease.surface !== surfaceSerial ||
        lease.navigation !== reloadNavigationGeneration || lease.entry !== window.navigation.currentEntry.key ||
        Date.now() - lease.created > RELOAD_LEASE_MS) return {ok:true,status:'unknown'};
    const result = inspectReloadSafety();
    if (result.status !== 'clear') return {ok:true,status:result.status};
    if (result.context.root !== lease.root || result.context.editor !== lease.editor) return {ok:true,status:'unknown'};
    // Request the reload of this very document while still in the same task.
    // The response records only the request, not network or load completion.
    try { location.reload(); return {ok:true,status:'requested'}; }
    catch { return {ok:false,status:'error'}; }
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
        if (message.type === 'reload-safety') {
          sendResponse(reloadSafetySnapshot());
          return;
        }
        if (message.type === 'reload-prepare') {
          sendResponse(prepareReload(message));
          return;
        }
        if (message.type === 'reload-commit') {
          sendResponse(commitReload(message));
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
