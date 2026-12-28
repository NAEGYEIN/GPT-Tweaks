(function () {
  "use strict";

  var APP = "pct-zip-poc";
  var DEFAULT_TEXT_ATTACHMENT_THRESHOLD = 1000;
  var TEXT_ATTACHMENT_THRESHOLD_VALUES = [1000, 2500, 5000];
  var MAX_SOURCE_BYTES = 500 * 1024 * 1024;
  var CHATGPT_NATIVE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
  // Product heuristic for long-form webtoon originals. This is NOT claimed to be
  // ChatGPT's undocumented resize threshold.
  var LONG_IMAGE_MIN_WIDTH = 690;
  var LONG_IMAGE_ASPECT_WIDTH = 9;
  var LONG_IMAGE_ASPECT_HEIGHT = 20;
  var IMAGE_EXTENSION_RE = /\.(?:png|jpe?g|webp|bmp|gif|avif|heic|heif|tiff?|svg|ico)$/i;
  var COMPOSER_SELECTORS = [
    '#prompt-textarea.ProseMirror[contenteditable="true"]',
    '#prompt-textarea[contenteditable="true"]',
    'form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"]',
    'form[data-chatgpt-composer] [data-composer-markdown][role="textbox"]',
    'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"]',
    'form[data-type="unified-composer"] [data-composer-markdown][contenteditable="true"]',
    'form[data-type="unified-composer"] [contenteditable="true"]',
    'form[data-type="unified-composer"] [role="textbox"]'
  ];
  var statusTimer = 0;
  var statusRevision = 0;
  var generatedFileSequence = 0;
  var imageTaskQueue = Promise.resolve();
  var textTaskQueue = Promise.resolve();
  var deliveryQueue = Promise.resolve();
  var pendingAttachmentTasks = 0;
  // The popup must not refresh the tab while an intercepted paste/drop is queued.
  globalThis.__cgpuiAttachmentBusy = function () { return pendingAttachmentTasks > 0; };
  var navigationGeneration = 0;
  var activeZipTargetCheck = null;
  var observedHref = String(location.href || "");
  var navigationTrackingAvailable = !!window.navigation &&
    typeof window.navigation.addEventListener === "function";

  if (navigationTrackingAvailable) {
    // The browser reports same-document History API navigations even if the
    // composer survives. Compare generations, not just the current URL.
    window.navigation.addEventListener("currententrychange", function (event) {
      var href = String(location.href || "");
      if (href !== observedHref || event.navigationType === "push" ||
          event.navigationType === "traverse") navigationGeneration += 1;
      observedHref = href;
      if (activeZipTargetCheck) activeZipTargetCheck();
    });
  }
  window.addEventListener("pagehide", function () {
    navigationGeneration += 1;
    if (activeZipTargetCheck) activeZipTargetCheck();
  });

  function visible(el) {
    if (!el || !el.isConnected) return false;
    var rect = el.getBoundingClientRect();
    var style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
  }

  function projectLandingRoute() {
    try { return /^\/g\/g-p-[a-z0-9_-]+(?:\/project)?\/?$/i.test(new URL(location.href).pathname); }
    catch (_) { return false; }
  }

  function usableComposer(editor) {
    return !!editor?.isConnected && !editor.disabled && !editor.readOnly &&
      editor.getAttribute?.("contenteditable") !== "false" &&
      editor.getAttribute?.("aria-disabled") !== "true" &&
      editor.getAttribute?.("aria-readonly") !== "true";
  }

  function projectComposerRoot(editor) {
    if (!usableComposer(editor) || !editor.matches?.('[data-cgpui-project-editor="1"]')) return null;
    var root = editor.closest('[data-cgpui-project-composer="1"]');
    if (!root || !root.isConnected || !visible(editor)) return null;
    var editors = root.querySelectorAll('[data-cgpui-project-editor="1"]');
    return editors.length === 1 && editors[0] === editor ? root : null;
  }

  function dotsAttachmentRoute() {
    return globalThis.__cgpuiAttachmentDotsLocation?.() === true || /^\/dots\/[^/]+\/?$/.test(location.pathname);
  }
  function attachmentSurfaceAllowed(surface) {
    return surface === "dots" ? dotsAttachmentRoute() : surface === "chat" && !/^\/dots(?:\/|$)/.test(location.pathname);
  }
  function ownedContext(editor) {
    var context = globalThis.__cgpuiOwnedComposer?.();
    return context && context.editor === editor ? context : null;
  }
  function matchComposer(node) {
    if (!usableComposer(node) || node.nodeType !== 1 || typeof node.matches !== "function") return null;
    if (dotsAttachmentRoute()) return ownedContext(node) ? node : null;
    if (projectLandingRoute()) return projectComposerRoot(node) ? node : null;
    if (ownedContext(node)) return node;
    for (var i = 0; i < COMPOSER_SELECTORS.length; i += 1) {
      try {
        if (node.matches(COMPOSER_SELECTORS[i])) return node;
      } catch (_) {}
    }
    return null;
  }

  function findComposer(event) {
    var path = [];
    try {
      path = typeof event.composedPath === "function" ? event.composedPath() : [];
    } catch (_) {}
    if (!path.length) {
      for (var node = event.target; node; node = node.parentElement) path.push(node);
    }
    // Paste/drop belongs to the receiving path, not a previously focused editor.
    var project = projectLandingRoute();
    for (var i = 0; i < path.length; i += 1) {
      var node = path[i];
      if (!node || node.nodeType !== 1) continue;
      if (node.tagName === "BODY" || node.tagName === "HTML") break;
      // A marked project editor may itself be a textarea.
      if (!project && node.tagName === "INPUT") return null;
      var direct = matchComposer(node);
      if (direct) return direct;
      if (node.tagName === "TEXTAREA" || node.tagName === "INPUT") return null;
      if (node.matches?.('[contenteditable="true"],[contenteditable="plaintext-only"],[role="textbox"]')) return null;
    }
    return null;
  }

  function clipboardFiles(data) {
    if (!data) return [];

    // Chromium/Windows can expose the same clipboard image through both
    // DataTransfer.items and DataTransfer.files as distinct File objects.
    // Prefer the item list and only use files as a fallback; never merge both.
    var itemFiles = [];
    try {
      var items = Array.from(data.items || []);
      for (var i = 0; i < items.length; i += 1) {
        if (items[i].kind !== "file") continue;
        var itemFile = items[i].getAsFile();
        if (itemFile && typeof itemFile.arrayBuffer === "function") itemFiles.push(itemFile);
      }
    } catch (_) {}
    if (itemFiles.length) {
      console.info("[ChatGPT Tweaks] clipboard files selected from items", { count: itemFiles.length });
      return itemFiles;
    }

    var fallbackFiles = [];
    try {
      var files = Array.from(data.files || []);
      for (var j = 0; j < files.length; j += 1) {
        var file = files[j];
        if (file && typeof file.arrayBuffer === "function") fallbackFiles.push(file);
      }
    } catch (_) {}
    if (fallbackFiles.length) {
      console.info("[ChatGPT Tweaks] clipboard files selected from files fallback", { count: fallbackFiles.length });
    }
    return fallbackFiles;
  }

  function clipboardPlainText(data) {
    if (!data || typeof data.getData !== "function") return "";
    try { return String(data.getData("text/plain") || ""); }
    catch (_) { return ""; }
  }

  function textCharacterCount(value) {
    var count = 0;
    for (var character of String(value || "")) count += 1;
    return count;
  }

  function readAttachmentSettings() {
    try {
      var shared = document.documentElement && document.documentElement.dataset.cgpuiAttachmentSettings;
      var settings = shared && JSON.parse(shared);
      return settings && typeof settings === "object" && !Array.isArray(settings) ? settings : null;
    } catch (_) {
      return null;
    }
  }

  function textAttachmentThreshold() {
    var settings = readAttachmentSettings();
    // Until the committed settings are available, leave native paste alone.
    if (!settings) return 0;
    var configured = settings.pasteTextThreshold;
    if (typeof configured !== "number" && (typeof configured !== "string" || !configured.trim())) {
      return DEFAULT_TEXT_ATTACHMENT_THRESHOLD;
    }
    var value = Number(configured);
    return TEXT_ATTACHMENT_THRESHOLD_VALUES.indexOf(value) >= 0 ? value : DEFAULT_TEXT_ATTACHMENT_THRESHOLD;
  }

  function zipAutoEnabled() {
    var settings = readAttachmentSettings();
    return !!settings && settings.zipAutoMode !== false;
  }

  function composerRoot(composer) {
    var owned = ownedContext(composer);
    if (owned || dotsAttachmentRoute()) return owned?.root || null;
    if (projectLandingRoute()) {
      var projectRoot = projectComposerRoot(composer);
      if (!projectRoot) return null;
      // Use actual form ownership when present; otherwise only the marked shell.
      var form = composer.closest("form");
      return form && projectRoot.contains(form) ? form : projectRoot;
    }
    return composer.closest('form[data-chatgpt-composer]') ||
      composer.closest('form[data-type="unified-composer"]') ||
      composer.closest("form") || composer.parentElement || null;
  }

  function inputLooksImageOnly(input) {
    var accept = String(input && input.accept || "").trim().toLowerCase();
    if (!accept) return false;
    var parts = accept.split(",").map(function (v) { return v.trim(); }).filter(Boolean);
    return parts.length > 0 && parts.every(function (part) {
      return part === "image/*" || /^image\//.test(part) || /^\.(?:png|jpe?g|gif|webp|heic|heif|avif|bmp)$/i.test(part);
    });
  }

  function acceptAllowsFile(input, file) {
    var accept = String(input.accept || "").toLowerCase().split(",")
      .map(function (part) { return part.trim(); }).filter(Boolean);
    if (!accept.length || accept.indexOf("*/*") >= 0) return true;
    var name = String(file && file.name || "").toLowerCase();
    var mime = String(file && file.type || "").toLowerCase().split(";", 1)[0].trim();
    if (!mime && isImageFile(file)) mime = normalizedImageType(file);
    return accept.some(function (part) {
      if (part.charAt(0) === ".") return name.endsWith(part);
      if (part.endsWith("/*")) return !!mime && mime.startsWith(part.slice(0, -1));
      return !!mime && part === mime;
    });
  }

  function selectUploadInput(root, files, imageGroup) {
    if (!root || root === document || !root.isConnected || !files || !files.length) return null;
    var formRoot = String(root.tagName || "").toUpperCase() === "FORM";
    var nodes = Array.from(root.querySelectorAll('input[type="file"]'));
    // Form-associated controls may live outside the form, but only explicit
    // HTML form ownership can authorize that input. Never score global inputs.
    if (formRoot && root.elements) nodes.push.apply(nodes, Array.from(root.elements));
    var candidates = [];
    var seen = new Set();
    for (var i = 0; i < nodes.length; i += 1) {
      var input = nodes[i];
      if (seen.has(input)) continue;
      seen.add(input);
      if (!input.isConnected || input.type !== "file" || input.disabled ||
          (typeof input.matches === "function" && input.matches(":disabled"))) continue;
      if (formRoot ? input.form !== root : !!input.form) continue;
      if (dotsAttachmentRoute() && input.files?.length) continue;
      if (files.length > 1 && !input.multiple) continue;
      if (!files.every(function (file) { return acceptAllowsFile(input, file); })) continue;
      var imageOnly = inputLooksImageOnly(input);
      if (!imageGroup && imageOnly) continue;
      var score = imageGroup && imageOnly ? 200 : 0;
      if (input.id === "upload-files") score += 40;
      if (/upload|file/i.test([input.name, input.id, input.getAttribute("data-testid")].filter(Boolean).join(" "))) score += 10;
      if (input.multiple) score += 5;
      candidates.push({input: input, score: score});
    }
    candidates.sort(function (a, b) { return b.score - a.score; });
    if (dotsAttachmentRoute() && candidates.length > 1 && candidates[0].score === candidates[1].score) return null;
    return candidates.length ? candidates[0].input : null;
  }

  function findUploadInput(root, files) {
    return selectUploadInput(root, files, false);
  }

  function findImageUploadInput(root, files) {
    return selectUploadInput(root, files, true);
  }

  function injectFiles(input, files) {
    var transfer = new DataTransfer();
    files.forEach(function (file) { transfer.items.add(file); });
    try { input.value = ""; } catch (_) {}
    input.files = transfer.files;
    // One canonical change event. Never redispatch delivered files.
    input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  }

  function yieldAfterFileSelection() {
    // Keep the existing dispatch gap inside the shared delivery queue.
    // This is not an acknowledgment of ChatGPT consumption or server success.
    return new Promise(function (resolve) { setTimeout(resolve, 40); });
  }

  function isImageFile(file) {
    var type = String(file && file.type || "").toLowerCase();
    if (/^image\//.test(type)) return true;
    if (type) return false;
    return IMAGE_EXTENSION_RE.test(String(file && file.name || ""));
  }

  function normalizedImageType(file) {
    var type = String(file && file.type || "").toLowerCase().split(";", 1)[0].trim();
    if (type) return type;
    var name = String(file && file.name || "").toLowerCase();
    if (/\.png$/.test(name)) return "image/png";
    if (/\.jpe?g$/.test(name)) return "image/jpeg";
    if (/\.gif$/.test(name)) return "image/gif";
    if (/\.webp$/.test(name)) return "image/webp";
    if (/\.bmp$/.test(name)) return "image/bmp";
    if (/\.avif$/.test(name)) return "image/avif";
    if (/\.hei[cf]$/.test(name)) return "image/heic";
    if (/\.tiff?$/.test(name)) return "image/tiff";
    if (/\.svg$/.test(name)) return "image/svg+xml";
    if (/\.ico$/.test(name)) return "image/x-icon";
    return "";
  }

  function pngDimensions(bytes) {
    if (!bytes || bytes.length < 33) return null;
    if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47 ||
        bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a) return null;
    // PNG must begin with a 13-byte IHDR, not just the signature.
    if (bytes[8] !== 0 || bytes[9] !== 0 || bytes[10] !== 0 || bytes[11] !== 13 ||
        bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null;
    var width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    var height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    return width && height && width <= 0x7fffffff && height <= 0x7fffffff
      ? { width: width, height: height } : null;
  }

  function jpegDimensions(bytes) {
    if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    var offset = 2;
    while (offset + 3 < bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      var marker = bytes[offset];
      offset += 1;
      // Before the first SOF, entropy-coded scan data, EOI, a second SOI
      // or restart markers are not valid evidence of image dimensions.
      if (marker === 0x00 || marker === 0xd8 || marker === 0xd9 || marker === 0xda ||
          (marker >= 0xd0 && marker <= 0xd7)) return null;
      if (marker === 0x01) continue;
      if (offset + 1 >= bytes.length) break;
      var length = (bytes[offset] << 8) | bytes[offset + 1];
      if (length < 2 || offset + length > bytes.length) break;
      var isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (length < 11 || !bytes[offset + 2]) return null;
        var components = bytes[offset + 7];
        if (!components || length !== 8 + 3 * components) return null;
        var height = (bytes[offset + 3] << 8) | bytes[offset + 4];
        var width = (bytes[offset + 5] << 8) | bytes[offset + 6];
        return width && height ? { width: width, height: height } : null;
      }
      offset += length;
    }
    return null;
  }

  async function imageDimensions(file, type) {
    var probeLimit = type === "image/png" ? 33 : 1024 * 1024;
    var probeBytes = Math.min(Number(file && file.size) || 0, probeLimit);
    if (!probeBytes || !file || typeof file.slice !== "function") return null;
    try {
      var bytes = new Uint8Array(await file.slice(0, probeBytes).arrayBuffer());
      if (type === "image/png") return pngDimensions(bytes);
      if (type === "image/jpeg") return jpegDimensions(bytes);
      return null;
    } catch (_) {
      return null;
    }
  }

  function isLongVerticalImage(width, height) {
    width = Number(width) || 0;
    height = Number(height) || 0;
    return width >= LONG_IMAGE_MIN_WIDTH &&
      height * LONG_IMAGE_ASPECT_WIDTH >= width * LONG_IMAGE_ASPECT_HEIGHT;
  }

  async function classifyInputFile(file) {
    if (!isImageFile(file)) return { mode: "native", file: file, reason: "non-image" };

    var type = normalizedImageType(file);
    if (type !== "image/png" && type !== "image/jpeg") {
      return { mode: "zip", file: file, reason: "unsupported-or-uncertain-native-format", type: type || "unknown" };
    }
    if ((Number(file.size) || 0) > CHATGPT_NATIVE_IMAGE_MAX_BYTES) {
      return { mode: "zip", file: file, reason: "native-20mb-limit", type: type };
    }

    var dimensions = await imageDimensions(file, type);
    if (!dimensions) {
      return { mode: "zip", file: file, reason: "dimensions-unreadable", type: type };
    }
    if (isLongVerticalImage(dimensions.width, dimensions.height)) {
      return {
        mode: "zip", file: file, reason: "webtoon-long-vertical",
        type: type, width: dimensions.width, height: dimensions.height
      };
    }
    return {
      mode: "native", file: file, reason: "ordinary-native-image",
      type: type, width: dimensions.width, height: dimensions.height
    };
  }

  async function planInputFiles(files, checkTarget) {
    var classified = [];
    // Header-only probes are intentionally sequential to keep paste/drop latency and
    // memory spikes predictable on batches of long originals.
    for (var i = 0; i < files.length; i += 1) {
      if (checkTarget) checkTarget();
      classified.push(await classifyInputFile(files[i]));
      if (checkTarget) checkTarget();
    }
    return {
      fileCount: files.length,
      nativeFiles: classified.filter(function (item) { return item.mode === "native"; }).map(function (item) { return item.file; }),
      nativeImages: classified.filter(function (item) { return item.mode === "native" && isImageFile(item.file); }).map(function (item) { return item.file; }),
      nativeOtherFiles: classified.filter(function (item) { return item.mode === "native" && !isImageFile(item.file); }).map(function (item) { return item.file; }),
      zipFiles: classified.filter(function (item) { return item.mode === "zip"; }).map(function (item) { return item.file; }),
      classified: classified
    };
  }

  function imageSourceBytes(files) {
    return files.reduce(function (sum, file) {
      return sum + (Number(file && file.size) || 0);
    }, 0);
  }

  function stageError(stage, message) {
    var error = new Error(String(message || "UNKNOWN"));
    error.stage = stage;
    return error;
  }

  function readFileBuffer(file, registerCancel) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      var timer = 0;
      var settled = false;

      function finish(error, buffer, abortRead) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reader.onload = reader.onerror = reader.onabort = null;
        registerCancel(null);
        if (abortRead && reader.readyState === 1) {
          try { reader.abort(); } catch (_) {}
        }
        if (error) reject(error);
        else resolve(buffer);
      }

      reader.onload = function () {
        var buffer = reader.result;
        if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== Number(file.size || 0)) {
          finish(stageError("read", "FILE_READ_SIZE_MISMATCH"));
          return;
        }
        finish(null, buffer);
      };
      reader.onerror = function () {
        finish(stageError("read", "FILE_READ_FAILED:" + String(reader.error && reader.error.message || "UNKNOWN")));
      };
      reader.onabort = function () { finish(stageError("read", "FILE_READ_ABORTED")); };
      registerCancel(function (error) { finish(error, null, true); });
      timer = setTimeout(function () { finish(stageError("read", "FILE_READ_TIMEOUT"), null, true); }, 30000);
      try { reader.readAsArrayBuffer(file); }
      catch (error) { finish(stageError("read", "FILE_READ_FAILED:" + String(error.message || error))); }
    });
  }

  function watchZipTarget(task, onCancel) {
    var path = new Set();
    var composer = task.target.composer;
    for (var node = composer; node; node = node.parentElement) path.add(node);
    function check() {
      try { taskComposer(task, "target"); }
      catch (error) { onCancel(error); }
    }
    var observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i += 1) {
        var record = records[i];
        if (record.type === "attributes") { check(); continue; }
        for (var j = 0; j < record.removedNodes.length; j += 1) {
          if (path.has(record.removedNodes[j])) {
            onCancel(stageError("target", "COMPOSER_REPLACED_OR_MISSING"));
            return;
          }
        }
      }
    });
    try {
      path.forEach(function (node) {
        // Observe direct children of ancestors, never the streaming subtree.
        if (node !== composer && node !== document.documentElement) observer.observe(node, {childList: true});
      });
      observer.observe(composer, {
        attributes: true, attributeFilter: ["contenteditable", "readonly", "disabled", "aria-disabled", "aria-readonly", "data-cgpui-project-editor"]
      });
      observer.observe(document.documentElement, {
        childList: true, attributes: true, attributeFilter: ["data-cgpui-surface", "data-cgpui-surface-serial"]
      });
      activeZipTargetCheck = check;
    } catch (error) {
      observer.disconnect();
      throw error;
    }
    return function () {
      observer.disconnect();
      if (activeZipTargetCheck === check) activeZipTargetCheck = null;
    };
  }

  function buildImageZipInWorker(files, onProgress, task) {
    return new Promise(function (resolve, reject) {
      files = Array.isArray(files) ? files : [];
      if (!files.length) return reject(stageError("connect", "NO_IMAGE_FILES"));
      var sourceBytes = imageSourceBytes(files);
      if (sourceBytes > MAX_SOURCE_BYTES) return reject(stageError("read", "SOURCE_TOO_LARGE"));
      if (!globalThis.chrome || !chrome.runtime || typeof chrome.runtime.getURL !== "function" ||
          typeof MessageChannel !== "function" || !document.body) {
        return reject(stageError("connect", "ZIP_BRIDGE_UNAVAILABLE"));
      }

      var frame = document.createElement("iframe");
      var port = null;
      var settled = false;
      var bridgeTimer = 0;
      var stallTimer = 0;
      var totalTimer = 0;
      var lastStage = "connect";
      var nextFile = 0;
      var readingIndex = -1;
      var cancelRead = null;
      var stopWatchingTarget = null;
      var targetOrigin = chrome.runtime.getURL("");
      if (targetOrigin.endsWith("/")) targetOrigin = targetOrigin.slice(0, -1);

      var entries = files.map(function (file) {
        return {
          name: String(file.name || ""),
          type: String(file.type || ""),
          size: Number(file.size || 0),
          lastModified: Number(file.lastModified) || 0
        };
      });

      frame.setAttribute("aria-hidden", "true");
      frame.setAttribute("tabindex", "-1");
      frame.style.cssText = "position:fixed!important;width:0!important;height:0!important;opacity:0!important;pointer-events:none!important;border:0!important;";

      function report(stage, detail) {
        lastStage = stage;
        if (onProgress) onProgress(Object.assign({ stage: stage }, detail || {}));
      }

      function armStall(stage) {
        lastStage = stage || lastStage;
        clearTimeout(stallTimer);
        stallTimer = setTimeout(function () {
          finish(stageError(lastStage, "ZIP_STAGE_STALL"));
        }, 15000);
      }

      function finish(error, result) {
        if (settled) return;
        settled = true;
        clearTimeout(bridgeTimer);
        clearTimeout(stallTimer);
        clearTimeout(totalTimer);
        if (stopWatchingTarget) stopWatchingTarget();
        stopWatchingTarget = null;
        if (cancelRead) cancelRead(error || stageError("read", "ZIP_FINISHED"));
        cancelRead = null;
        frame.onload = frame.onerror = null;
        if (port) {
          if (error) {
            try { port.postMessage({ type: "cancel" }); } catch (_) {}
          }
          port.onmessage = port.onmessageerror = null;
          try { port.close(); } catch (_) {}
          port = null;
        }
        try { frame.remove(); } catch (_) {}
        if (error) reject(error);
        else resolve(result);
      }

      function targetStillValid() {
        if (settled) return false;
        try { taskComposer(task, "target"); return true; }
        catch (error) { finish(error); return false; }
      }

      async function sendFile(index) {
        if (!port || !targetStillValid()) return;
        if (index >= files.length) {
          report("finalize", { done: files.length, total: files.length });
          armStall("finalize");
          try { port.postMessage({ type: "finish" }); }
          catch (error) { finish(stageError("transfer", String(error.message || error))); }
          return;
        }
        if (readingIndex === index) return;
        readingIndex = index;
        var item = files[index];
        report("read", { done: index, total: files.length, name: item.name || "" });
        clearTimeout(stallTimer);

        var buffer;
        try {
          buffer = await readFileBuffer(item, function (cancel) { cancelRead = cancel; });
        } catch (error) {
          readingIndex = -1;
          finish(error && error.stage ? error : stageError("read", String(error && error.message || error)));
          return;
        }
        if (!port || !targetStillValid()) return;

        report("transfer", { done: index, total: files.length, name: item.name || "" });
        armStall("transfer");
        try {
          port.postMessage({ type: "file", index: index, buffer: buffer }, [buffer]);
          readingIndex = -1;
        } catch (error) {
          readingIndex = -1;
          finish(stageError("transfer", "BUFFER_TRANSFER_FAILED:" + String(error.message || error)));
        }
      }

      frame.onload = function () {
        if (!targetStillValid()) return;
        clearTimeout(bridgeTimer);
        report("connect", { status: "frame-loaded" });
        try {
          var channel = new MessageChannel();
          port = channel.port1;
          port.onmessage = function (event) {
            if (!targetStillValid()) return;
            var data = event.data || {};
            clearTimeout(stallTimer);

            if (data.type === "bridge-ready") {
              report("connect", { status: "bridge-ready" });
              armStall("accept");
              return;
            }
            if (data.type === "accepted") {
              report("accept", { total: data.total, sourceBytes: data.sourceBytes });
              nextFile = 0;
              void sendFile(nextFile);
              return;
            }
            if (data.type === "progress") {
              if (data.stage === "file") {
                report("zip", { done: data.done, total: data.total, name: data.name || "" });
                nextFile = Number(data.done) || (nextFile + 1);
                void sendFile(nextFile);
              } else {
                report(data.stage || "zip", data);
                armStall(data.stage || "zip");
              }
              return;
            }
            if (data.type === "done") {
              var chunks = data.chunks;
              if (!Array.isArray(chunks) || !chunks.length ||
                  !chunks.every(function (chunk) {
                    return chunk instanceof Uint8Array && chunk.buffer instanceof ArrayBuffer && chunk.byteLength > 0;
                  }) ||
                  chunks.reduce(function (sum, chunk) { return sum + chunk.byteLength; }, 0) !== data.zipBytes ||
                  !Array.isArray(data.entries) || data.entries.length !== files.length) {
                finish(stageError("output", "INVALID_WORKER_ZIP_RESULT"));
                return;
              }
              var blob;
              try { blob = new Blob(chunks, { type: "application/zip" }); }
              catch (error) { finish(stageError("output", String(error.message || error))); return; }
              if (blob.size !== data.zipBytes) {
                finish(stageError("output", "INVALID_WORKER_ZIP_SIZE"));
                return;
              }
              report("done", { zipBytes: blob.size, total: files.length });
              finish(null, {
                blob: blob,
                entries: data.entries,
                sourceBytes: Number(data.sourceBytes) || sourceBytes,
                zipBytes: blob.size,
                durationMs: Number(data.durationMs) || 0
              });
              return;
            }
            if (data.type === "error") {
              finish(stageError(data.stage || lastStage || "worker", String(data.message || "WORKER_ZIP_FAILED")));
            }
          };
          port.onmessageerror = function () {
            finish(stageError(lastStage || "bridge", "ZIP_BRIDGE_MESSAGE_ERROR"));
          };
          report("connect", { status: "channel-created" });
          armStall("connect");
          frame.contentWindow.postMessage({
            type: "zip-connect",
            entries: entries,
            maxBytes: MAX_SOURCE_BYTES
          }, targetOrigin, [channel.port2]);
        } catch (error) {
          finish(stageError("connect", String(error.message || error)));
        }
      };

      frame.onerror = function () { finish(stageError("connect", "ZIP_BRIDGE_LOAD_FAILED")); };
      bridgeTimer = setTimeout(function () { finish(stageError("connect", "ZIP_BRIDGE_LOAD_TIMEOUT")); }, 6000);
      totalTimer = setTimeout(function () { finish(stageError(lastStage, "ZIP_TOTAL_TIMEOUT")); }, 90000);
      try {
        stopWatchingTarget = watchZipTarget(task, finish);
        if (!targetStillValid()) return;
        frame.src = chrome.runtime.getURL("src/zip-bridge.html");
        document.body.appendChild(frame);
      } catch (error) {
        finish(stageError("connect", String(error.message || error)));
      }
    });
  }

  function uniqueGeneratedName(extension) {
    var d = new Date();
    function pad(n) { return String(n).padStart(2, "0"); }
    function pad3(n) { return String(n).padStart(3, "0"); }
    generatedFileSequence = (generatedFileSequence + 1) % 1000000;
    var entropy = "";
    try {
      var bytes = new Uint8Array(4);
      crypto.getRandomValues(bytes);
      entropy = Array.from(bytes, function (value) {
        return value.toString(16).padStart(2, "0");
      }).join("");
    } catch (_) {
      entropy = Math.random().toString(16).slice(2, 10).padEnd(8, "0");
    }
    return "clipboard-" + String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate()) + "-" +
      pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + pad3(d.getMilliseconds()) + "-" +
      String(generatedFileSequence).padStart(6, "0") + "-" + entropy + "." +
      String(extension || "zip").replace(/^\./, "");
  }

  function showStatus(message, kind, persist) {
    var existing = document.getElementById(APP + "-status");
    if (!existing) {
      existing = document.createElement("div");
      existing.id = APP + "-status";
      existing.style.position = "fixed";
      existing.style.right = "18px";
      existing.style.bottom = "18px";
      existing.style.zIndex = "2147483647";
      existing.style.maxWidth = "420px";
      existing.style.padding = "10px 12px";
      existing.style.borderRadius = "10px";
      existing.style.font = "13px/1.45 system-ui, sans-serif";
      existing.style.boxShadow = "0 6px 24px rgba(0,0,0,.22)";
      existing.style.color = "#fff";
      (document.body || document.documentElement).appendChild(existing);
    }
    existing.style.background = kind === "error" ? "#a22" : kind === "ok" ? "#176b3a" : "#333";
    existing.textContent = message;
    clearTimeout(statusTimer);
    if (!persist) {
      statusTimer = setTimeout(function () { existing.remove(); }, 3500);
    }
    return ++statusRevision;
  }

  function clearOwnedStatus(revision) {
    if (!revision || revision !== statusRevision) return;
    clearTimeout(statusTimer);
    statusTimer = 0;
    document.getElementById(APP + "-status")?.remove();
  }

  function currentSurfaceState() {
    var html = document.documentElement;
    return {
      surface: String(html && html.dataset.cgpuiSurface || "unknown"),
      surfaceSerial: String(html && html.dataset.cgpuiSurfaceSerial || "0"),
      href: String(location.href || "")
    };
  }

  function captureTaskTarget(composer) {
    var state = currentSurfaceState();
    return {
      surface: state.surface,
      surfaceSerial: state.surfaceSerial,
      href: state.href,
      navigationGeneration: navigationGeneration,
      composer: composer,
      root: composerRoot(composer)
    };
  }

  function validateTaskTarget(task) {
    var current = currentSurfaceState();
    if (!attachmentSurfaceAllowed(current.surface)) return { ok: false, reason: "SURFACE_NOT_CHAT" };
    if (current.href !== task.target.href) return { ok: false, reason: "ROUTE_CHANGED" };
    if (!navigationTrackingAvailable || navigationGeneration !== task.target.navigationGeneration) {
      return { ok: false, reason: "NAVIGATION_GENERATION_CHANGED" };
    }
    if (current.surfaceSerial !== task.target.surfaceSerial) {
      return { ok: false, reason: "SURFACE_GENERATION_CHANGED" };
    }
    return { ok: true, reason: "MATCH" };
  }

  function clearNativeDropUi(target) {
    queueMicrotask(function () {
      ["dragleave", "dragend"].forEach(function (type) {
        try {
          var event = new DragEvent(type, { bubbles: true, cancelable: false, composed: true });
          (target && target.isConnected ? target : document).dispatchEvent(event);
        } catch (_) {}
      });
    });
  }

  function imageProgressMessage(progress) {
    var done = Number(progress && progress.done) || 0;
    var total = Number(progress && progress.total) || 0;
    switch (progress && progress.stage) {
      case "read": return "이미지 원본 읽는 중 " + done + "/" + total;
      case "connect": return "ZIP Worker 연결 준비 중";
      case "accept": return "ZIP Worker 작업 접수 완료";
      case "transfer": return "ZIP Worker로 전달 중 " + Math.min(done + 1, total) + "/" + total;
      case "zip": return "ZIP 생성 중 " + done + "/" + total;
      case "finalize": return "ZIP 마무리 중";
      case "done": return "ZIP 생성 완료";
      default: return "이미지 ZIP 처리 중";
    }
  }

  function taskComposer(task, stage) {
    var target = validateTaskTarget(task);
    if (!target.ok) throw stageError("target", target.reason);
    var composer = task.target.composer;
    if (!composer || !composer.isConnected || matchComposer(composer) !== composer || !visible(composer) ||
        !task.target.root || !task.target.root.isConnected ||
        composerRoot(composer) !== task.target.root) {
      throw stageError("target", "COMPOSER_REPLACED_OR_MISSING");
    }
    return composer;
  }

  async function deliverFileGroup(task, stage, kind, files) {
    if (!files.length) return;
    var operation = deliveryQueue.catch(function () {}).then(async function () {
      // Recheck ownership after waiting, not before entering the queue.
      var composer = taskComposer(task, stage);
      var root = composerRoot(composer);
      var input = kind === "image" ? findImageUploadInput(root, files) : findUploadInput(root, files);
      if (!input || !input.isConnected) {
        throw stageError(stage, kind === "image" ? "IMAGE_UPLOAD_INPUT_MISSING" : "UPLOAD_INPUT_MISSING");
      }
      injectFiles(input, files);
      await yieldAfterFileSelection();
    });
    deliveryQueue = operation;
    return operation;
  }

  async function processImageTask(task, files) {
    var stage = "classify";
    var zipStatus = 0;
    try {
      var target = validateTaskTarget(task);
      if (!target.ok) throw stageError("target", target.reason);

      var plan = await planInputFiles(files, function () { taskComposer(task, "target"); });
      target = validateTaskTarget(task);
      if (!target.ok) throw stageError("target", target.reason);

      console.info("[ChatGPT Tweaks] file routing plan", plan.classified.map(function (item) {
        return {
          name: item.file && item.file.name || "",
          mode: item.mode,
          reason: item.reason,
          width: item.width || null,
          height: item.height || null,
          type: item.type || String(item.file && item.file.type || "")
        };
      }));

      // A Dots native control may keep its FileList after change. Deliver a
      // mixed batch as a single selection only after all ZIP bytes are ready.
      var combined = task.target.surface === "dots" && files.length > 1
        ? plan.nativeImages.concat(plan.nativeOtherFiles) : null;
      if (!combined) {
        stage = "native-image";
        await deliverFileGroup(task, stage, "image", plan.nativeImages);
        stage = "native-file";
        await deliverFileGroup(task, stage, "file", plan.nativeOtherFiles);
      }

      if (plan.zipFiles.length) {
        stage = "read";
        taskComposer(task, stage);
        zipStatus = showStatus("ZIP 생성 중", "info", false);
        var result = await buildImageZipInWorker(plan.zipFiles, function (progress) {
          zipStatus = showStatus(imageProgressMessage(progress), "info", false);
        }, task);
        if (!result.blob || !result.blob.size) throw stageError("output", "EMPTY_WORKER_ZIP");

        target = validateTaskTarget(task);
        if (!target.ok) throw stageError("target", target.reason);

        var zipFile = new File([result.blob], uniqueGeneratedName("zip"), {
          type: "application/zip", lastModified: Date.now()
        });
        stage = "upload";
        if (combined) combined.push(zipFile);
        else await deliverFileGroup(task, stage, "file", [zipFile]);
        console.info("[ChatGPT Tweaks] Worker ZIP ready", {
          source: task.source,
          zipImageCount: plan.zipFiles.length,
          nativeImageCount: plan.nativeImages.length,
          entries: result.entries,
          zipBytes: zipFile.size,
          sourceBytes: result.sourceBytes,
          durationMs: result.durationMs
        });
      }
      if (combined) await deliverFileGroup(task, "combined-upload", "file", combined);
    } catch (error) {
      var reason = String(error && error.message || "UNKNOWN");
      var failureStage = String(error && error.stage || stage || "unknown");
      if (failureStage === "target") {
        clearOwnedStatus(zipStatus);
        console.info("[ChatGPT Tweaks] file task canceled", reason);
        return;
      }
      console.error("[ChatGPT Tweaks] file processing failed", {
        source: task.source, stage: failureStage, reason: reason
      }, error);
      showStatus("파일 처리에 실패했습니다. 원본을 다시 넣어 주세요.", "error", false);
    }
  }

  function handleInputFiles(event, composer, files, source) {
    source = source === "drop" ? "drop" : "clipboard";
    if (typeof DataTransfer !== "function" || typeof File !== "function" || !navigationTrackingAvailable) return false;

    var hasImage = files.some(isImageFile);
    if (!hasImage) return false;

    // ZIP OFF means zero interception: ChatGPT receives the original paste/drop.
    if (!zipAutoEnabled()) return false;

    var root = composerRoot(composer);
    var possibleNativeImages = files.filter(function (file) {
      var type = normalizedImageType(file);
      return isImageFile(file) && (type === "image/png" || type === "image/jpeg") &&
        Number(file.size || 0) <= CHATGPT_NATIVE_IMAGE_MAX_BYTES;
    });
    var nativeOtherFiles = files.filter(function (file) { return !isImageFile(file); });
    // Classification is asynchronous. Only intercept when every potential
    // delivery path has a compatible owned input; otherwise preserve native paste/drop.
    var zipProbe = [{name: "clipboard.zip", type: "application/zip"}];
    if (dotsAttachmentRoute() && files.length > 1) {
      // Before suppressing native paste, require a single owned, empty,
      // multi-file input supporting every possible output type.
      // Limit attachments presented to ChatGPT, not original images grouped
      // into one archive. A native-capable image can either stay native or
      // make a ZIP entry, so it never increases the output beyond source count.
      var possibleAttachmentCount = Math.min(files.length, possibleNativeImages.length + nativeOtherFiles.length + 1);
      if (possibleAttachmentCount > 20 || !findUploadInput(root, zipProbe.concat(possibleNativeImages, nativeOtherFiles))) return false;
    }
    if (!findUploadInput(root, zipProbe) ||
        (possibleNativeImages.length && !findImageUploadInput(root, possibleNativeImages)) ||
        (nativeOtherFiles.length && !findUploadInput(root, nativeOtherFiles))) {
      console.warn("[ChatGPT Tweaks] no compatible owned upload input: native " + source + " preserved.");
      return false;
    }

    var task = { source: source, target: captureTaskTarget(composer) };
    if (!attachmentSurfaceAllowed(task.target.surface)) return false;

    event.preventDefault();
    event.stopImmediatePropagation();
    if (source === "drop") clearNativeDropUi(event.target);

    pendingAttachmentTasks += 1;
    imageTaskQueue = imageTaskQueue.catch(function () {}).then(function () {
      return processImageTask(task, files);
    }).finally(function () { pendingAttachmentTasks -= 1; });
    return true;
  }

  function processLongTextTask(task) {
    return Promise.resolve().then(async function () {
      var stage = "txt-target";
      try {
        var target = validateTaskTarget(task);
        if (!target.ok) throw stageError("target", target.reason);
        taskComposer(task, stage);
        var textFile = new File([task.text], task.fileName, {
          type: "text/plain;charset=utf-8",
          lastModified: task.createdAt
        });
        await deliverFileGroup(task, "txt-upload", "file", [textFile]);
        console.info("[ChatGPT Tweaks] long text delivered to file input", {
          characters: task.count,
          threshold: task.threshold,
          fileName: task.fileName
        });
      } catch (error) {
        if (error && error.stage === "target") {
          console.info("[ChatGPT Tweaks] text task canceled", error.message);
          return;
        }
        console.error("[ChatGPT Tweaks] long text delivery failed", {
          stage: String(error && error.stage || stage),
          reason: String(error && error.message || error),
          fileName: task.fileName
        }, error);
        showStatus("긴 글 TXT 전달에 실패했습니다. 원문을 다시 붙여넣어 주세요.", "error", false);
      }
    });
  }

  function handleLongTextPaste(event, composer, text, threshold) {
    if (typeof DataTransfer !== "function" || typeof File !== "function" || !navigationTrackingAvailable) return false;
    var count = textCharacterCount(text);
    if (!threshold || count < threshold) return false;

    var root = composerRoot(composer);
    if (!findUploadInput(root, [{name: "clipboard.txt", type: "text/plain"}])) return false;

    var target = captureTaskTarget(composer);
    if (!attachmentSurfaceAllowed(target.surface)) return false;

    var createdAt = Date.now();
    var task = {
      target: target,
      text: String(text),
      count: count,
      threshold: threshold,
      createdAt: createdAt,
      fileName: uniqueGeneratedName("txt")
    };

    event.preventDefault();
    event.stopImmediatePropagation();
    pendingAttachmentTasks += 1;
    textTaskQueue = textTaskQueue.catch(function () {}).then(function () {
      return processLongTextTask(task);
    }).finally(function () { pendingAttachmentTasks -= 1; });
    return true;
  }

  function handlePaste(event) {
    if (event.defaultPrevented || !attachmentSurfaceAllowed(currentSurfaceState().surface)) return;
    var composer = findComposer(event);
    if (!composer) return;

    var files = clipboardFiles(event.clipboardData);
    if (files.length) {
      handleInputFiles(event, composer, files, "clipboard");
      // A native file paste may also carry plain text. Do not replace it with TXT.
      return;
    }

    var threshold = textAttachmentThreshold();
    if (!threshold) return;
    var text = clipboardPlainText(event.clipboardData);
    if (!text) return;
    handleLongTextPaste(event, composer, text, threshold);
  }

  function droppedFiles(data) {
    if (!data) return [];
    try {
      return Array.from(data.files || []).filter(function (file) {
        return file && typeof file.arrayBuffer === "function";
      });
    } catch (_) {
      return [];
    }
  }

  function composerFromDropTarget(target) {
    if (!target || target.nodeType !== 1 || typeof target.closest !== "function") return null;
    // Foreign editors must not become shell-level drops, including in projects.
    if (target.closest('textarea,input,[contenteditable="true"],[contenteditable="plaintext-only"],[role="textbox"],dialog,[role="dialog"],[aria-modal="true"],nav,aside,[inert]')) return null;
    if (dotsAttachmentRoute()) {
      var owned = globalThis.__cgpuiOwnedComposer?.();
      return owned?.root.contains(target) ? owned.editor : null;
    }
    if (projectLandingRoute()) {
      var shell = target.closest('[data-cgpui-project-composer="1"]');
      var editor = shell?.querySelector('[data-cgpui-project-editor="1"]');
      return shell && projectComposerRoot(editor) === shell ? editor : null;
    }
    var root = target.closest('form[data-chatgpt-composer],form[data-type="unified-composer"],form');
    return root ? uniqueVisibleComposer(root) : null;
  }

  function uniqueVisibleComposer(root) {
    if (!root || typeof root.querySelectorAll !== "function") return null;
    var candidates = new Set();
    for (var selector of COMPOSER_SELECTORS) {
      for (var editor of root.querySelectorAll(selector)) {
        if (matchComposer(editor) && visible(editor)) candidates.add(editor);
      }
    }
    return candidates.size === 1 ? [...candidates][0] : null;
  }

  async function handleDrop(event) {
    if (event.defaultPrevented || !attachmentSurfaceAllowed(currentSurfaceState().surface)) return;
    var files = droppedFiles(event.dataTransfer);
    if (!files.length || !files.some(isImageFile)) return;

    var composer = findComposer(event) || composerFromDropTarget(event.target);
    // Full-page drop overlays may receive the event instead of the editor.
    // Project source uploads are distinct from a conversation attachment.
    // An unowned drop on the landing remains native.
    if (!composer && (dotsAttachmentRoute() || projectLandingRoute())) return;
    if (!composer && (event.target === document.body || event.target === document.documentElement)) {
      composer = uniqueVisibleComposer(document);
    }
    if (!composer) return;
    await handleInputFiles(event, composer, files, "drop");
  }

  window.addEventListener("paste", handlePaste, true);
  window.addEventListener("drop", handleDrop, true);
  console.info("[ChatGPT Tweaks] clipboard listeners installed");
})();
