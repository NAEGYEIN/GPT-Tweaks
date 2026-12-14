(() => {
  'use strict';

  // Keyboard remapping must run in ChatGPT's MAIN world. The rest of the
  // extension stays isolated. This follows the proven architecture used by
  // Smart Enter for AI Chats and keeps synthetic Shift+Enter on ChatGPT's
  // own page event path.
  if (window.__cgpuiKeyboardMainActive) return;
  window.__cgpuiKeyboardMainActive = true;

  const DEFAULT_SEND = 'Ctrl+Enter';
  const DEFAULT_NEWLINE = 'Enter';
  const EDITABLE_SELECTOR = [
    '#prompt-textarea',
    'textarea',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
    '[role="textbox"]',
  ].join(',');

  let replayingNewline = false;
  let composition = null;
  let activeComposer = null;
  let cachedSettings = {sendShortcut: '', newlineShortcut: ''};

  // The popup's capture rules must also hold for imported, stored and shared
  // values. Invalid explicit bindings fail closed; missing values use defaults.
  function safeShortcut(value) {
    if (typeof value !== 'string' || !value) return '';
    const match = /^(Ctrl\+)?(Alt\+)?(Shift\+)?(Meta\+)?(.+)$/.exec(value);
    if (!match) return '';
    const key = match[5];
    if (['Control','Shift','Alt','Meta','OS','AltGraph','Dead','Process','Unidentified'].includes(key)) return '';
    const character = [...key].length === 1 || key === 'Space';
    if (!character && !/^[A-Za-z][A-Za-z0-9]*$/.test(key)) return '';
    if (character && !match[1] && !match[2] && !match[4]) return '';
    if (/\s/.test(key)) return '';
    return value;
  }

  function normalizeShortcutPair(settings) {
    settings.sendShortcut = safeShortcut(settings.sendShortcut);
    settings.newlineShortcut = safeShortcut(settings.newlineShortcut);
    if (settings.sendShortcut && settings.sendShortcut === settings.newlineShortcut) {
      settings.sendShortcut = settings.newlineShortcut = '';
    }
    return settings;
  }

  function normalizeSettings(parsed) {
    return normalizeShortcutPair({
      sendShortcut: parsed && Object.hasOwn(parsed, 'sendShortcut') ? parsed.sendShortcut : DEFAULT_SEND,
      newlineShortcut: parsed && Object.hasOwn(parsed, 'newlineShortcut') ? parsed.newlineShortcut : DEFAULT_NEWLINE,
    });
  }

  function refreshCachedSettings() {
    try {
      const shared = document.documentElement?.dataset?.cgpuiKeyboardSettings;
      cachedSettings = shared ? normalizeSettings(JSON.parse(shared)) : {sendShortcut: '', newlineShortcut: ''};
    } catch {
      cachedSettings = {sendShortcut: '', newlineShortcut: ''};
    }
  }

  refreshCachedSettings();

  function shortcutKeyName(event) {
    const key = String(event?.key || '');
    if (!key || ['Control','Shift','Alt','Meta','OS','AltGraph'].includes(key)) return '';
    if (key === ' ') return 'Space';
    if (key === 'Esc') return 'Escape';
    if (key.length === 1) return key.toUpperCase();
    return key;
  }

  function shortcutFromEvent(event) {
    const key = shortcutKeyName(event);
    if (!key) return '';
    if (!event.ctrlKey && !event.altKey && !event.metaKey &&
        ([...String(event.key || '')].length === 1 || key === 'Space' || !/^[A-Za-z][A-Za-z0-9]*$/.test(key))) return '';
    const parts = [];
    if (event.ctrlKey) parts.push('Ctrl');
    if (event.altKey) parts.push('Alt');
    if (event.shiftKey) parts.push('Shift');
    if (event.metaKey) parts.push('Meta');
    parts.push(key);
    return safeShortcut(parts.join('+'));
  }

  function isChatSurface() {
    return document.documentElement?.dataset?.cgpuiSurface === 'chat';
  }

  function isDotsRoute() {
    return /^\/dots\/[^/]+\/?$/.test(window.location?.pathname || '');
  }

  const DOTS_ROOT = '[data-dot-composer][data-codex-composer-root]';
  const DOTS_EDITOR = '[contenteditable="true"][role="textbox"][data-composer-markdown]';
  const DOTS_EXCLUDED = '[hidden],[inert],[aria-hidden="true"],dialog,[role="dialog"],[aria-modal="true"],aside,nav';

  function dotsComposerRoot(editable) {
    if (!isDotsRoute() || document.documentElement?.dataset?.cgpuiSurface === 'work' ||
        !usableEditable(editable) || !editable.matches(DOTS_EDITOR) || editable.closest(DOTS_EXCLUDED)) return null;
    const root = editable.closest(DOTS_ROOT);
    if (!root?.isConnected || !root.closest('main') || !editable.getClientRects().length) return null;
    const editors = [...root.querySelectorAll(EDITABLE_SELECTOR)].filter(node =>
      node === editable || (!editable.contains(node) && !node.contains(editable)));
    return editors.length === 1 && editors[0] === editable ? root : null;
  }

  function findDotsSendButton(editable) {
    const root = dotsComposerRoot(editable);
    if (!root) return null;
    const candidates = [...root.querySelectorAll(
      '[data-composer-trailing-controls="true"] button[type="button"][aria-label]'
    )].filter(button => button.closest(DOTS_ROOT) === root && !button.closest(DOTS_EXCLUDED) &&
      ['보내기', 'Send'].includes(button.getAttribute('aria-label')));
    return candidates.length === 1 && usableButton(candidates[0]) ? candidates[0] : null;
  }

  function usableEditable(editable) {
    if (!(editable instanceof HTMLElement) || !editable.isConnected) return false;
    if (editable instanceof HTMLInputElement && !['text','search'].includes(editable.type)) return false;
    if (editable.getAttribute('contenteditable') === 'false' ||
        editable.getAttribute('aria-readonly') === 'true' ||
        editable.getAttribute('aria-disabled') === 'true') return false;
    if ((editable instanceof HTMLTextAreaElement || editable instanceof HTMLInputElement) && (editable.readOnly || editable.disabled)) return false;
    return true;
  }

  function projectLandingRoute() {
    return /^\/g\/g-p-[a-z0-9_-]+(?:\/project)?\/?$/i.test(window.location?.pathname || '');
  }

  function projectComposerRoot(editable) {
    if (!editable?.matches?.('[data-cgpui-project-editor="1"]')) return null;
    const root = editable.closest('[data-cgpui-project-composer="1"]');
    if (!root?.isConnected) return null;
    const editors = root.querySelectorAll('[data-cgpui-project-editor="1"]');
    return editors.length === 1 && editors[0] === editable ? root : null;
  }

  function isProjectKeyboardEditable(editable) {
    if (!editable.closest('main') ||
        editable.closest('dialog,[role="dialog"],[aria-modal="true"],aside,nav,[inert]')) return false;
    return editable.matches('#prompt-textarea,[data-composer-markdown]') ||
      !!editable.closest('form[data-chatgpt-composer],form[data-type="unified-composer"]') ||
      !!projectComposerRoot(editable);
  }

  function projectKeyboardRoot(editable) {
    // The native send control identifies the keyboard scope independently of
    // the attachment and model picker. Never climb into the project main.
    for (let root = editable.parentElement, depth = 0; root && depth < 8; root = root.parentElement, depth++) {
      if (root.matches('main,body,html,nav,aside,dialog,[role="dialog"],[aria-modal="true"],[inert]')) break;
      const buttons = [...root.querySelectorAll('#composer-submit-button,button[data-testid="send-button"],button[data-testid="composer-send-button"],button[aria-label="Send prompt"]')]
        .filter(button => button instanceof HTMLButtonElement && !button.form);
      if (!buttons.length) continue;
      const editors = [...root.querySelectorAll(EDITABLE_SELECTOR)].filter(node =>
        node === editable || (!editable.contains(node) && !node.contains(editable)));
      return buttons.length === 1 && editors.length === 1 && editors[0] === editable ? root : null;
    }
    return projectComposerRoot(editable);
  }

  function getComposerEditable(target) {
    const element = target instanceof Element
      ? target
      : target?.parentElement instanceof Element ? target.parentElement : null;
    if (!element) return null;

    const editable = element.closest(EDITABLE_SELECTOR);
    if (!usableEditable(editable)) return null;
    if (isDotsRoute()) return dotsComposerRoot(editable) ? editable : null;
    if (projectLandingRoute()) return isProjectKeyboardEditable(editable) ? editable : null;
    if (editable.closest('dialog,[role="dialog"],[aria-modal="true"],aside,nav,[inert]')) return null;
    if (editable.matches('#prompt-textarea,[data-composer-markdown]')) return editable;
    if (editable.closest('form[data-chatgpt-composer],form[data-type="unified-composer"]')) return editable;
    return null;
  }

  function resolveComposer(target) {
    // Dots ownership is rechecked against the focused field after navigation or replacement.
    if (isDotsRoute()) return getComposerEditable(target);
    if (activeComposer?.isConnected && usableEditable(activeComposer) &&
        (!projectLandingRoute() || isProjectKeyboardEditable(activeComposer))) {
      const node = target instanceof Node ? target : null;
      if (node && (node === activeComposer || activeComposer.contains(node))) return activeComposer;
    }
    activeComposer = getComposerEditable(target);
    return activeComposer;
  }

  function usableButton(button) {
    return button instanceof HTMLButtonElement
      && button.getClientRects().length > 0
      && !button.disabled
      && button.getAttribute('aria-disabled') !== 'true';
  }

  function findSendButton(editable) {
    const selectors = [
      '#composer-submit-button',
      'button[data-testid="send-button"]',
      'button[data-testid="composer-send-button"]',
      'button[data-testid*="send" i]',
      'button[aria-label="Send prompt"]',
      'button[aria-label*="send" i]',
      'button[aria-label*="전송" i]',
      'button[aria-label*="보내기" i]',
      'button[type="submit"]',
    ];
    const form = editable.closest('form');
    const projectRoot = projectLandingRoute() && !form ? projectKeyboardRoot(editable) : null;
    if (projectLandingRoute() && (!isProjectKeyboardEditable(editable) || (!form && !projectRoot))) return null;
    const shell = !form && !projectRoot ? editable.parentElement?.closest?.(
      '[data-testid*="composer" i],[data-type*="composer" i],#thread-bottom') : null;
    const nonFormRoot = projectRoot || shell;
    if (!form) {
      if (!nonFormRoot?.isConnected || !nonFormRoot.contains(editable)) return null;
      const editors = [...nonFormRoot.querySelectorAll(EDITABLE_SELECTOR)].filter(node =>
        node === editable || (!editable.contains(node) && !node.contains(editable)));
      if (editors.length !== 1 || editors[0] !== editable) return null;
    }
    const roots = projectRoot ? [projectRoot] : form ? [form, editable.closest('main')].filter(Boolean) : [shell];
    // A disabled or ambiguous stronger send control is not a reason to click
    // an unrelated weaker candidate. Form association permits external buttons.
    for (const selector of selectors) {
      const candidates = new Set();
      for (const root of roots) {
        for (const candidate of root.querySelectorAll(selector)) {
          if (form ? candidate.form !== form : !!candidate.form) continue;
          candidates.add(candidate);
        }
      }
      if (candidates.size) {
        const candidate = [...candidates][0];
        return candidates.size === 1 && usableButton(candidate) ? candidate : null;
      }
    }
    return null;
  }

  function dispatchEditableInput(editable, inputType, data) {
    try {
      editable.dispatchEvent(new InputEvent('input', {
        bubbles:true,
        cancelable:false,
        composed:true,
        inputType,
        data,
      }));
    } catch {
      editable.dispatchEvent(new Event('input', {bubbles:true}));
    }
  }

  function placeCaretAtEnd(editable) {
    const selection = editable.ownerDocument.getSelection();
    if (!selection) return;
    const range = editable.ownerDocument.createRange();
    range.selectNodeContents(editable);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function directEditableNewline(editable) {
    if (!usableEditable(editable)) return false;
    const selection = editable.ownerDocument.getSelection();
    try {
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      // Never delete or insert into a range outside the receiving editor.
      // Reuse the existing end-of-editor path when the selection is absent or foreign.
      if (!range || !editable.contains(range.startContainer) || !editable.contains(range.endContainer)) {
        editable.appendChild(document.createElement('br'));
        placeCaretAtEnd(editable);
        dispatchEditableInput(editable, 'insertLineBreak', '\n');
        return true;
      }
      range.deleteContents();
      const lineBreak = document.createElement('br');
      range.insertNode(lineBreak);
      range.setStartAfter(lineBreak);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      dispatchEditableInput(editable, 'insertLineBreak', '\n');
      return true;
    } catch {
      return false;
    }
  }

  function insertNewline(editable) {
    editable.focus();
    if (!usableEditable(editable)) return false;

    if (editable instanceof HTMLTextAreaElement || editable instanceof HTMLInputElement) {
      const start = editable.selectionStart == null ? editable.value.length : editable.selectionStart;
      const end = editable.selectionEnd == null ? editable.value.length : editable.selectionEnd;
      editable.setRangeText('\n', start, end, 'end');
      dispatchEditableInput(editable, 'insertLineBreak', '\n');
      return true;
    }

    const before = String(editable.innerHTML || '');
    const shiftEnter = new KeyboardEvent('keydown', {
      key:'Enter',
      code:'Enter',
      keyCode:13,
      which:13,
      shiftKey:true,
      bubbles:true,
      cancelable:true,
      composed:true,
    });

    replayingNewline = true;
    try {
      editable.dispatchEvent(shiftEnter);
    } finally {
      replayingNewline = false;
    }

    // ProseMirror handles key commands synchronously. DOM change is the strongest
    // available signal that ChatGPT accepted the native newline path.
    if (String(editable.innerHTML || '') !== before || shiftEnter.defaultPrevented) return true;
    return directEditableNewline(editable);
  }

  function intercept(event) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function handleKeydown(event) {
    const dots = isDotsRoute();
    if (replayingNewline || event.defaultPrevented || (!dots && !isChatSurface())) return;
    if (event.isComposing || event.keyCode === 229 || event.getModifierState?.('AltGraph')) return;

    const editable = resolveComposer(event.target);
    if (!editable) return;
    // An IME session belongs to the editor that began it. A detached or
    // replaced editor must not permanently suppress a fresh composer's keys.
    if (composition?.editable === editable) return;
    if (composition) composition = null;

    const pressed = shortcutFromEvent(event);
    if (!pressed) return;
    const settings = cachedSettings;

    if (settings.sendShortcut && pressed === settings.sendShortcut) {
      const sendButton = dots ? findDotsSendButton(editable) : findSendButton(editable);
      if (!sendButton) return;
      intercept(event);
      if (!dots || !event.repeat) sendButton.click();
      return;
    }

    if (settings.newlineShortcut && pressed === settings.newlineShortcut) {
      intercept(event);
      if (!insertNewline(editable)) {
        console.warn('[ChatGPT Tweaks] MAIN newline handling failed');
      }
    }
  }

  document.addEventListener('cgpui-keyboard-settings', refreshCachedSettings, true);

  document.addEventListener('focusin', event => {
    activeComposer = getComposerEditable(event.target);
  }, true);
  document.addEventListener('focusout', event => {
    if (!activeComposer) return;
    const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
    if (next && activeComposer.contains(next)) return;
    queueMicrotask(() => {
      if (document.activeElement instanceof Node && activeComposer?.contains(document.activeElement)) return;
      if (composition?.editable === activeComposer) composition = null;
      activeComposer = null;
    });
  }, true);
  document.addEventListener('compositionstart', event => {
    const editable = resolveComposer(event.target);
    if (editable) composition = {editable};
  }, true);
  document.addEventListener('compositionend', event => {
    const ended = composition;
    if (!ended || !ended.editable.contains(event.target)) return;
    // Keep protection for the composition-end key in the same task, but
    // never clear a newer composition that has since started.
    queueMicrotask(() => { if (composition === ended) composition = null; });
  }, true);

  // MAIN + document_start + window capture gives this listener priority before
  // ChatGPT registers its own Enter-to-send handlers.
  window.addEventListener('keydown', handleKeydown, true);
})();
