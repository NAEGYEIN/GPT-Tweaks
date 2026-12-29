"use strict";

importScripts("vendor-fflate.js");

var IMAGE_FALLBACK_PREFIX = "image";
var job = null;
var MAX_SOURCE_BYTES = 500 * 1024 * 1024;
var MAX_ZIP_BYTES = 512 * 1024 * 1024;
// Decoders may allocate the full source even if the output is cropped.
var MAX_SPLIT_PIXELS = 16 * 1024 * 1024;
var MAX_SPLIT_DIMENSION = 32768;
var MAX_TILE_DIMENSION = 8192;
var MAX_SPLIT_TILES = 24;
var MAX_BATCH_TILES = 256;
var MAX_SPLIT_BYTES = 64 * 1024 * 1024;
var MAX_ENTRY_COUNT = 4096;
var PNG_TYPE = "image/png";

function safeName(value, index) {
  var name = String(value || "").replace(/[\/\\:\x00-\x1f\x7f]/g, "_").slice(0, 240);
  return !name || name === "." || name === ".." ? IMAGE_FALLBACK_PREFIX + "-" + String(index + 1) : name;
}

function splitDimensions(bytes, type) {
  // Verify dimensions again in the Worker before decoding. The bridge can
  // receive untrusted metadata from the parent page.
  if (type === PNG_TYPE) {
    if (bytes.length < 33 ||
        ![137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82].every(function (n, i) { return bytes[i] === n; })) return null;
    var header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {width: header.getUint32(16), height: header.getUint32(20)};
  }
  if (type !== "image/jpeg" || bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216) return null;
  var end = Math.min(bytes.length, 1024 * 1024);
  var offset = 2;
  while (offset + 3 < end && bytes[offset] === 255) {
    while (offset < end && bytes[offset] === 255) offset++;
    if (offset >= end) break;
    var marker = bytes[offset++];
    if (marker === 0 || marker === 216 || marker >= 208 && marker <= 218) return null;
    if (marker === 1) continue;
    var length = bytes[offset] * 256 + bytes[offset + 1];
    if (length < 2 || offset + length > end) return null;
    if (marker >= 192 && marker <= 207 && [196, 200, 204].indexOf(marker) < 0) {
      if (length < 11 || !bytes[offset + 2] || !bytes[offset + 7] || length !== 8 + 3 * bytes[offset + 7]) return null;
      return {width: bytes[offset + 5] * 256 + bytes[offset + 6], height: bytes[offset + 3] * 256 + bytes[offset + 4]};
    }
    offset += length;
  }
  return null;
}

function splitGeometry(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 690 ||
      width > MAX_TILE_DIMENSION || height > MAX_SPLIT_DIMENSION ||
      height * 9 < width * 20 || width * height > MAX_SPLIT_PIXELS) return null;
  var step = Math.min(2048, Math.round(width * 20 / 9));
  var count = Math.ceil(height / step);
  return count <= MAX_SPLIT_TILES ? {step: step, count: count} : null;
}

async function produceSplitParts(source, meta, index, current) {
  var bitmap, canvas, context, parts = [], outputBytes = 0;
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function" ||
      !globalThis.crypto || !crypto.subtle) throw new Error("SPLIT_UNAVAILABLE");
  var dimension = splitDimensions(source, meta.type);
  if (!dimension || !splitGeometry(dimension.width, dimension.height)) throw new Error("SPLIT_DECODE_BOUNDS");
  try {
    bitmap = await createImageBitmap(new Blob([source], {type: meta.type}), {imageOrientation: "from-image"});
    if (job !== current) throw new Error("SPLIT_CANCELED");
    var geometry = splitGeometry(bitmap.width, bitmap.height);
    if (!geometry || geometry.count + current.derivedCount > MAX_BATCH_TILES ||
        !(bitmap.width === dimension.width && bitmap.height === dimension.height)) throw new Error("SPLIT_ORIENTATION_BOUNDS");
    canvas = new OffscreenCanvas(bitmap.width, geometry.step);
    context = canvas.getContext("2d", {alpha: true});
    if (!context) throw new Error("SPLIT_CANVAS_UNAVAILABLE");
    var paths = [];
    for (var y = 0; y < bitmap.height; y += geometry.step) {
      if (job !== current) throw new Error("SPLIT_CANCELED");
      var h = Math.min(geometry.step, bitmap.height - y);
      canvas.height = h;
      context.imageSmoothingEnabled = false;
      context.drawImage(bitmap, 0, y, bitmap.width, h, 0, 0, bitmap.width, h);
      var tile = await canvas.convertToBlob({type: PNG_TYPE});
      if (!tile || tile.type !== PNG_TYPE || !tile.size) throw new Error("SPLIT_INVALID_OUTPUT");
      outputBytes += tile.size;
      if (outputBytes > MAX_SPLIT_BYTES ||
          current.sourceBytes + current.derivedBytes + outputBytes > current.maxZipBytes - 256 * 1024) throw new Error("SPLIT_OUTPUT_LIMIT");
      var path = "tiles/" + String(index + 1).padStart(4, "0") + "/" + String(paths.length + 1).padStart(3, "0") + ".png";
      var bytes = new Uint8Array(await tile.arrayBuffer());
      paths.push({path: path, x: 0, y: y, width: bitmap.width, height: h});
      parts.push({path: path, bytes: bytes});
    }
    var hash = new Uint8Array(await crypto.subtle.digest("SHA-256", source));
    return {parts: parts, outputBytes: outputBytes, width: bitmap.width, height: bitmap.height,
      sha256: Array.from(hash, function (byte) { return byte.toString(16).padStart(2, "0"); }).join(""), tiles: paths};
  } finally {
    if (bitmap) bitmap.close();
    if (canvas) canvas.width = canvas.height = 0;
  }
}

function uniqueEntryName(name, index, used, nextSuffix) {
  var base = safeName(name, index);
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
  if (!entriesMeta.length || entriesMeta.length > MAX_ENTRY_COUNT) throw new Error("INVALID_IMAGE_FILE_COUNT");
  var sourceBytes = entriesMeta.reduce(function (sum, item) {
    if (!item || !Number.isSafeInteger(item.size) || item.size < 0) throw new Error("WORKER_INVALID_SIZE");
    return sum + item.size;
  }, 0);
  var maxBytes = Math.min(MAX_SOURCE_BYTES, Number(data.maxBytes) || MAX_SOURCE_BYTES);
  var maxZipBytes = Math.min(MAX_ZIP_BYTES, Number(data.maxZipBytes) || MAX_ZIP_BYTES);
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
    maxZipBytes: maxZipBytes,
    derivedBytes: 0,
    derivedCount: 0,
    splitFiles: [],
    splitSkipped: 0,
    processing: false,
    chunks: chunks,
    archive: archive,
    finished: finished,
    used: new Set(entriesMeta.some(function (entry) { return entry.split === true; }) ? ["manifest.json"] : []),
    nextSuffix: new Map(),
    entries: [],
    received: 0
  };
  self.postMessage({ type: "accepted", total: entriesMeta.length, sourceBytes: sourceBytes });
}

function appendEntry(current, name, bytes, lastModified) {
  var entry = new fflate.ZipPassThrough(name);
  if (lastModified != null) entry.mtime = zipEntryDate(lastModified);
  current.archive.add(entry);
  entry.push(bytes, true);
}

function acceptFile(data) {
  if (!job) throw new Error("WORKER_NOT_STARTED");
  var index = Number(data.index);
  if (job.processing || index !== job.received || index < 0 || index >= job.entriesMeta.length) {
    throw new Error("WORKER_FILE_ORDER");
  }
  if (!(data.buffer instanceof ArrayBuffer)) throw new Error("WORKER_INVALID_BUFFER");
  var current = job;
  var meta = current.entriesMeta[index];
  if (data.buffer.byteLength !== meta.size) throw new Error("WORKER_SIZE_MISMATCH");

  current.stage = "file";
  var name = uniqueEntryName(meta.name, index, current.used, current.nextSuffix);
  var source = new Uint8Array(data.buffer);
  var archivePath = meta.split === true ? "original/" + name : name;

  function complete() {
    current.entries.push(archivePath);
    current.received += 1;
    current.processing = false;
    self.postMessage({type: "progress", stage: "file", done: current.received,
      total: current.entriesMeta.length});
  }

  appendEntry(current, archivePath, source, meta.lastModified);
  if (meta.split !== true) {
    complete();
    return;
  }

  current.processing = true;
  current.stage = "split";
  self.postMessage({type: "progress", stage: "split", done: current.received, total: current.entriesMeta.length});
  return produceSplitParts(source, meta, index, current).then(function (split) {
    if (job !== current) return;
    split.parts.forEach(function (tile) { appendEntry(current, tile.path, tile.bytes, meta.lastModified); });
    current.derivedBytes += split.outputBytes;
    current.derivedCount += split.parts.length;
    current.splitFiles.push({original: archivePath, width: split.width, height: split.height,
      sha256: split.sha256, tiles: split.tiles});
    complete();
  }, function () {
    if (job !== current) return;
    current.splitSkipped += 1;
    current.splitFiles.push({original: archivePath, status: "original-only"});
    complete();
  });
}

async function finishJob() {
  if (!job) throw new Error("WORKER_NOT_STARTED");
  if (job.received !== job.entriesMeta.length) throw new Error("WORKER_FILES_INCOMPLETE");
  var current = job;
  current.stage = "finalize";
  self.postMessage({ type: "progress", stage: "finalize", done: current.received, total: current.entriesMeta.length });
  if (current.splitFiles.length) {
    var manifest = new TextEncoder().encode(JSON.stringify({mode: "split", version: 1, files: current.splitFiles}));
    appendEntry(current, "manifest.json", manifest, null);
  }
  current.archive.end();
  await current.finished;
  if (job !== current) return;

  // Preserve fflate's existing STORE chunks. Transferring each backing
  // buffer once avoids allocating a second full ZIP in the Worker.
  var chunks = current.chunks;
  var total = chunks.reduce(function (sum, chunk) { return sum + chunk.byteLength; }, 0);
  if (total > current.maxZipBytes) throw new Error("ZIP_OUTPUT_TOO_LARGE");
  var transfer = Array.from(new Set(chunks.map(function (chunk) { return chunk.buffer; })));
  var result = {
    type: "done",
    stage: "done",
    chunks: chunks,
    entries: current.entries,
    sourceBytes: current.sourceBytes,
    splitSkipped: current.splitSkipped,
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
      var pending = acceptFile(data);
      if (pending) pending.catch(fail);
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
