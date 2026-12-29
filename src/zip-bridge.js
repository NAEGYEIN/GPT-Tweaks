"use strict";

// Extension-origin transport adapter. Large File/Blob handles are never sent
// across the ChatGPT <-> extension origin boundary; only transferable buffers.
(function () {
  var active = false;

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var sender;
    try { sender = new URL(event.origin); } catch (_) { return; }
    if (sender.protocol !== "https:" || sender.hostname !== "chatgpt.com") return;

    var data = event.data || {};
    if (data.type !== "zip-connect" || !Array.isArray(data.entries) ||
        !data.entries.length || !event.ports || !event.ports[0]) return;

    var port = event.ports[0];
    if (active) {
      port.postMessage({ type: "error", stage: "bridge", message: "ZIP_BRIDGE_BUSY" });
      port.close();
      return;
    }

    active = true;
    var worker = null;
    var finished = false;

    function cleanup() {
      if (worker) {
        try { worker.terminate(); } catch (_) {}
        worker = null;
      }
      try { port.close(); } catch (_) {}
      active = false;
    }

    function finish(message, transfer) {
      if (finished) return;
      finished = true;
      try { port.postMessage(message, transfer || []); } catch (_) {}
      cleanup();
    }

    try {
      worker = new Worker(chrome.runtime.getURL("src/zip-worker.js"));
      worker.onmessage = function (response) {
        var result = response.data || {};
        if (result.type === "done") {
          var chunks = result.chunks;
          if (!Array.isArray(chunks) || !chunks.length ||
              !chunks.every(function (chunk) {
                return chunk instanceof Uint8Array && chunk.buffer instanceof ArrayBuffer && chunk.byteLength > 0;
              }) ||
              chunks.reduce(function (sum, chunk) { return sum + chunk.byteLength; }, 0) !== result.zipBytes ||
              !Array.isArray(result.entries) || result.entries.length !== data.entries.length) {
            finish({ type: "error", stage: "bridge-output", message: "ZIP_BRIDGE_INVALID_OUTPUT" });
            return;
          }
          var transfer = Array.from(new Set(chunks.map(function (chunk) { return chunk.buffer; })));
          finish(result, transfer);
          return;
        }
        if (result.type === "error") {
          finish(result);
          return;
        }
        try { port.postMessage(result); } catch (error) {
          finish({ type: "error", stage: "bridge-forward", message: String(error.message || error) });
        }
      };
      worker.onerror = function (error) {
        finish({ type: "error", stage: "worker", message: String(error.message || "EXTENSION_WORKER_FAILED") });
      };
      worker.onmessageerror = function () {
        finish({ type: "error", stage: "worker", message: "EXTENSION_WORKER_MESSAGE_ERROR" });
      };

      port.onmessage = function (messageEvent) {
        var message = messageEvent.data || {};
        if (finished) return;
        try {
          if (message.type === "file") {
            if (!(message.buffer instanceof ArrayBuffer)) throw new Error("ZIP_BRIDGE_INVALID_BUFFER");
            worker.postMessage(message, [message.buffer]);
          } else if (message.type === "finish") {
            worker.postMessage({ type: "finish" });
          } else if (message.type === "cancel") {
            try { worker.postMessage({ type: "cancel" }); } catch (_) {}
            finished = true;
            cleanup();
          }
        } catch (error) {
          finish({ type: "error", stage: "bridge-input", message: String(error.message || error) });
        }
      };
      port.onmessageerror = function () {
        finish({ type: "error", stage: "bridge-input", message: "ZIP_BRIDGE_MESSAGE_ERROR" });
      };

      port.postMessage({ type: "bridge-ready" });
      worker.postMessage({ type: "start", entries: data.entries, maxBytes: data.maxBytes, maxZipBytes: data.maxZipBytes });
    } catch (error) {
      finish({ type: "error", stage: "bridge", message: String(error.message || "EXTENSION_WORKER_UNAVAILABLE") });
    }
  });
})();
