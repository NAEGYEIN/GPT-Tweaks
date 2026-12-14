"use strict";

importScripts("vendor-fflate.js");

var IMAGE_FALLBACK_PREFIX = "image";
var job = null;

function uniqueEntryName(name, index, used, nextSuffix) {
  var base = String(name || "") || (IMAGE_FALLBACK_PREFIX + "-" + String(index + 1));
  var key = base.toLowerCase();
  if (!used.has(key)) {
    used.add(key);
    return base;
  }
  var dot = base.lastIndexOf(".");
  var stem = dot > 0 ? base.slice(0, dot) : base;
  var ext = dot > 0 ? base.slice(dot) : "";
  // Key the cursor by the generated candidate family, not the original
  // folded base: Unicode contextual lowercasing may change at the suffix.
  var family = (stem + "-2" + ext).toLowerCase();
  var suffix = nextSuffix.get(family) || 2;
  var candidate = "";
  var candidateKey = "";
  do {
    candidate = stem + "-" + String(suffix) + ext;
    candidateKey = candidate.toLowerCase();
    suffix += 1;
  } while (used.has(candidateKey));
  // Names are never removed within a job; skipped suffixes remain occupied.
  nextSuffix.set(family, suffix);
  used.add(candidateKey);
  return candidate;
}

// The pinned fflate writer accepts local DOS years 1980 through 2099.
// Clamp only the archive metadata, never the original file contents.
function zipEntryDate(value) {
  var date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  if (date.getFullYear() < 1980) return new Date(1980, 0, 1);
  if (date.getFullYear() > 2099) return new Date(2099, 11, 31, 23, 59, 58);
  return date;
}

function fail(error) {
  var message = String(error && error.stack || error && error.message || error || "WORKER_FAILED");
  self.postMessage({ type: "error", stage: job && job.stage || "worker", message: message });
  job = null;
}

function startJob(data) {
  if (job) throw new Error("WORKER_BUSY");
  var entriesMeta = Array.isArray(data.entries) ? data.entries : [];
  if (!entriesMeta.length) throw new Error("NO_IMAGE_FILES");
  var sourceBytes = entriesMeta.reduce(function (sum, item) {
    return sum + (Number(item && item.size) || 0);
  }, 0);
  var maxBytes = Number(data.maxBytes) || (500 * 1024 * 1024);
  if (sourceBytes > maxBytes) throw new Error("SOURCE_TOO_LARGE");

  var chunks = [];
  var resolveFinal;
  var rejectFinal;
  var finished = new Promise(function (resolve, reject) {
    resolveFinal = resolve;
    rejectFinal = reject;
  });
  var archive = new fflate.Zip(function (error, chunk, final) {
    if (error) {
      rejectFinal(error);
      return;
    }
    if (chunk && chunk.length) chunks.push(chunk);
    if (final) resolveFinal();
  });

  job = {
    started: performance.now(),
    stage: "accepted",
    entriesMeta: entriesMeta,
    sourceBytes: sourceBytes,
    maxBytes: maxBytes,
    chunks: chunks,
    archive: archive,
    finished: finished,
    used: new Set(),
    nextSuffix: new Map(),
    entries: [],
    received: 0
  };
  self.postMessage({ type: "accepted", total: entriesMeta.length, sourceBytes: sourceBytes });
}

function acceptFile(data) {
  if (!job) throw new Error("WORKER_NOT_STARTED");
  var index = Number(data.index);
  if (index !== job.received || index < 0 || index >= job.entriesMeta.length) {
    throw new Error("WORKER_FILE_ORDER");
  }
  if (!(data.buffer instanceof ArrayBuffer)) throw new Error("WORKER_INVALID_BUFFER");
  var meta = job.entriesMeta[index] || {};
  if (data.buffer.byteLength !== Number(meta.size || 0)) throw new Error("WORKER_SIZE_MISMATCH");

  job.stage = "file";
  var name = uniqueEntryName(meta.name, index, job.used, job.nextSuffix);
  var entry = new fflate.ZipPassThrough(name);
  if (meta.lastModified != null) entry.mtime = zipEntryDate(meta.lastModified);
  job.archive.add(entry);
  entry.push(new Uint8Array(data.buffer), true);
  job.entries.push(name);
  job.received += 1;

  self.postMessage({
    type: "progress",
    stage: "file",
    done: job.received,
    total: job.entriesMeta.length,
    name: name
  });
}

async function finishJob() {
  if (!job) throw new Error("WORKER_NOT_STARTED");
  if (job.received !== job.entriesMeta.length) throw new Error("WORKER_FILES_INCOMPLETE");
  var current = job;
  current.stage = "finalize";
  self.postMessage({ type: "progress", stage: "finalize", done: current.received, total: current.entriesMeta.length });
  current.archive.end();
  await current.finished;
  if (job !== current) return;

  // Preserve fflate's existing STORE chunks. Transferring each backing
  // buffer once avoids allocating a second full ZIP in the Worker.
  var chunks = current.chunks;
  var total = chunks.reduce(function (sum, chunk) { return sum + chunk.byteLength; }, 0);
  var transfer = Array.from(new Set(chunks.map(function (chunk) { return chunk.buffer; })));
  var result = {
    type: "done",
    stage: "done",
    chunks: chunks,
    entries: current.entries,
    sourceBytes: current.sourceBytes,
    zipBytes: total,
    durationMs: performance.now() - current.started
  };
  job = null;
  self.postMessage(result, transfer);
}

self.onmessage = function (event) {
  var data = event.data || {};
  try {
    if (data.type === "start") {
      startJob(data);
      return;
    }
    if (data.type === "file") {
      acceptFile(data);
      return;
    }
    if (data.type === "finish") {
      finishJob().catch(fail);
      return;
    }
    if (data.type === "cancel") {
      job = null;
      self.close();
    }
  } catch (error) {
    fail(error);
  }
};
