const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const fflate = require("../src/vendor-fflate.js");

const root = path.resolve(__dirname, "..");
const vendorPath = path.join(root, "src/vendor-fflate.js");
const workerSource = fs.readFileSync(path.join(root, "src/zip-worker.js"), "utf8");

test("vendored fflate is the exact PoC-verified 0.8.3 UMD build", () => {
  const digest = crypto.createHash("sha256").update(fs.readFileSync(vendorPath)).digest("hex");
  assert.equal(digest, "462ef8041fc970e3615a20a9dd2b2e3047a073b2da729ef4f02b634bba8b7b83");
});

test("fflate ZipPassThrough stores source bytes without recompression", async () => {
  const source = new TextEncoder().encode("worker-zip-byte-identity");
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    const archive = new fflate.Zip((error, chunk, final) => {
      if (error) return reject(error);
      if (chunk && chunk.length) chunks.push(chunk);
      if (final) resolve();
    });
    const entry = new fflate.ZipPassThrough("image.png");
    archive.add(entry);
    entry.push(source, true);
    archive.end();
  });
  await done;

  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const zipBytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    zipBytes.set(chunk, offset);
    offset += chunk.length;
  }

  assert.equal(zipBytes[8] | (zipBytes[9] << 8), 0);
  const restored = fflate.unzipSync(zipBytes)["image.png"];
  assert.deepEqual(restored, source);
});

test("worker runtime uses the PoC-proven store pipeline", () => {
  assert.match(workerSource, /importScripts\("vendor-fflate\.js"\)/);
  assert.match(workerSource, /new fflate\.Zip\(/);
  assert.match(workerSource, /new fflate\.ZipPassThrough\(/);
  assert.match(workerSource, /data\.buffer instanceof ArrayBuffer/);
  assert.match(workerSource, /new Uint8Array\(data\.buffer\)/);
  assert.match(workerSource, /self\.postMessage\(result, transfer\)/);
  assert.match(workerSource, /WORKER_FILES_INCOMPLETE/);
  assert.doesNotMatch(workerSource, /CompressionStream|crc32|file\.stream\(\)/);
  assert.match(workerSource, /meta\.split !== true/);
});

const bridgeSource = fs.readFileSync(path.join(root, "src/zip-bridge.js"), "utf8");

function openWorker() {
  const messages = [];
  const allocations = [];
  const self = {
    postMessage(message, transfer = []) {messages.push({message, transfer});},
    close() {}
  };
  function TrackingUint8Array(value) {
    if (typeof value === "number") allocations.push(value);
    return new Uint8Array(value);
  }
  TrackingUint8Array.prototype = Uint8Array.prototype;
  new Function("self", "importScripts", "fflate", "Uint8Array", "performance", workerSource)(
    self, () => {}, fflate, TrackingUint8Array, {now: () => 1}
  );
  return {
    messages, allocations,
    send(data) {self.onmessage({data});}
  };
}

test("Worker transfers STORE chunks without a second full-archive allocation", async () => {
  const w = openWorker();
  const original = [
    new Uint8Array([0,1,2,3,255]),
    new Uint8Array(1024*1024).fill(0x67),
    new Uint8Array([9,8,7,6])
  ];
  const names = ["page.png", "page.png", "한글.gif"];
  w.send({type: "start", entries: original.map((b,i) => ({name: names[i], size: b.length, lastModified: 1700000000000}))});
  original.forEach((b,index) => w.send({type: "file", index, buffer: b.buffer}));
  w.send({type: "finish"});
  for(let i=0;i<20;i++) await Promise.resolve();
  const done = w.messages.find(m => m.message.type === "done");
  assert.ok(done);
  const result = done.message;
  assert.ok(Array.isArray(result.chunks) && result.chunks.length > 1);
  assert.equal(result.buffer, undefined);
  assert.deepEqual(w.allocations, []);
  assert.equal(new Set(done.transfer).size, done.transfer.length);
  assert.deepEqual(done.transfer, Array.from(new Set(result.chunks.map(c => c.buffer))));
  const bytes = new Uint8Array(result.zipBytes);
  let offset = 0;
  for (const chunk of result.chunks) {bytes.set(chunk, offset); offset += chunk.length;}
  assert.equal(offset, result.zipBytes);
  assert.equal(result.sourceBytes, original.reduce((n,b)=>n+b.length,0));
  assert.equal(bytes[8] | (bytes[9] << 8), 0);
  const restored = fflate.unzipSync(bytes);
  assert.deepEqual(result.entries, ["page.png", "page-2.png", "한글.gif"]);
  for(let i=0;i<original.length;i++) assert.deepEqual(restored[result.entries[i]], original[i]);
});

function openBridge() {
  const sent = [];
  let listener, worker;
  const port = {
    closed: false,
    postMessage(message, transfer = []) {sent.push({message, transfer});},
    close() {this.closed = true;}
  };
  const parent = {};
  const window = {parent, addEventListener(type, fn) {if (type === "message") listener = fn;}};
  class Worker {
    constructor() {worker = this; this.terminated = false;}
    postMessage() {}
    terminate() {this.terminated = true;}
  }
  const chrome = {runtime: {getURL(path) {return path;}}};
  new Function("window", "Worker", "chrome", "URL", bridgeSource)(window, Worker, chrome, URL);
  listener({source: parent, origin: "https://chatgpt.com", data: {type: "zip-connect", entries: [{name: "a.png"}]}, ports: [port]});
  return {sent, port, worker};
}

test("Bridge forwards chunks with unique backing buffers and terminates the Worker", () => {
  const b = openBridge();
  const buffer = new ArrayBuffer(12);
  const chunks = [new Uint8Array(buffer,0,4), new Uint8Array(buffer,4,8)];
  b.worker.onmessage({data: {type: "done", chunks, zipBytes: 12, entries: ["a.png"]}});
  const done = b.sent.find(x => x.message.type === "done");
  assert.ok(done);
  assert.deepEqual(done.transfer, [buffer]);
  assert.equal(b.worker.terminated, true);
  assert.equal(b.port.closed, true);
});

test("Bridge rejects inconsistent ZIP chunk sizes and releases the Worker", () => {
  const b = openBridge();
  b.worker.onmessage({data: {type: "done", chunks: [new Uint8Array(12)], zipBytes: 13, entries: ["a.png"]}});
  assert.equal(b.sent.at(-1).message.type, "error");
  assert.equal(b.sent.at(-1).message.stage, "bridge-output");
  assert.equal(b.worker.terminated, true);
  assert.equal(b.port.closed, true);
});

async function zipSingleFile(name, lastModified) {
  const w = openWorker();
  const source = new Uint8Array([0, 17, 255, 8]);
  w.send({type: "start", entries: [{name, size: source.length, lastModified}]});
  w.send({type: "file", index: 0, buffer: source.buffer});
  w.send({type: "finish"});
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const done = w.messages.find(m => m.message.type === "done");
  assert.ok(done, JSON.stringify(w.messages.map(m => m.message.type === "error" ? m.message : m.message.type)));
  const bytes = new Uint8Array(done.message.zipBytes);
  let offset = 0;
  for (const chunk of done.message.chunks) {bytes.set(chunk, offset); offset += chunk.length;}
  const view = new DataView(bytes.buffer);
  return {entries: done.message.entries, restored: fflate.unzipSync(bytes), source,
    dosTime: view.getUint16(10, true), dosDate: view.getUint16(12, true)};
}

test("Worker preserves nonempty original filenames including surrounding spaces", async () => {
  for (const name of [" page.png ", "한글 .gif ", " "]) {
    const zip = await zipSingleFile(name, 1700000000000);
    assert.deepEqual(zip.entries, [name]);
    assert.deepEqual(Object.keys(zip.restored), [name]);
    assert.deepEqual(zip.restored[name], zip.source);
  }
});

test("Worker preserves valid ZIP dates and clamps out-of-range file dates without losing bytes", async () => {
  const cases = [
    [new Date(1970, 0, 1).getTime(), new Date(1980, 0, 1)],
    [new Date(1979, 11, 31).getTime(), new Date(1980, 0, 1)],
    [new Date(2025, 6, 9, 14, 25, 16).getTime(), new Date(2025, 6, 9, 14, 25, 16)],
    [new Date(2100, 0, 1).getTime(), new Date(2099, 11, 31, 23, 59, 58)]
  ];
  for (const [mtime, expected] of cases) {
    const zip = await zipSingleFile("date.png", mtime);
    assert.deepEqual(zip.restored["date.png"], zip.source);
    assert.equal(zip.dosDate, ((expected.getFullYear() - 1980) << 9) | ((expected.getMonth() + 1) << 5) | expected.getDate());
    assert.equal(zip.dosTime, (expected.getHours() << 11) | (expected.getMinutes() << 5) | (expected.getSeconds() >> 1));
  }
});

function legacyEntryName(name, index, used) {
  const base = String(name || "") || "image-" + String(index + 1);
  if (!used.has(base.toLowerCase())) {
    used.add(base.toLowerCase());
    return base;
  }
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  let suffix = 2, candidate;
  do {
    candidate = stem + "-" + suffix++ + ext;
  } while (used.has(candidate.toLowerCase()));
  used.add(candidate.toLowerCase());
  return candidate;
}

test("duplicate ZIP names preserve legacy suffix selection with linear collision probes", () => {
  // Call the actual worker helper with an instrumented Set instead of asserting
  // a flaky time limit. Include preoccupied suffixes, mixed case, contextual
  // Unicode casing, empty names, leading dots and surrounding spaces.
  const nameEntry = new Function("importScripts", "self", workerSource + "\nreturn uniqueEntryName;")(() => {}, {});
  const inputs = ["page-2.png","page-4.png","PAGE.PNG","page.png","ΟΣ.png","Οσ.png","ΟΣ.png","Οσ.png",
    "ΟΣ-2.png","Οσ-3.png",".hidden",".hidden"," page.png "," page.png ","","image-15"];
  for (let i = 0; i < 4000; i++) {
    inputs.push(i % 23 === 0 ? "page-" + (i + 5) + ".png" : i % 2 ? "PAGE.PNG" : "page.png");
  }
  class CountingSet extends Set {
    constructor() {super(); this.probes = 0;}
    has(value) {this.probes++; return super.has(value);}
  }
  const oldUsed = new CountingSet();
  const expected = inputs.map((name,index) => legacyEntryName(name,index,oldUsed));
  const used = new CountingSet();
  const nextSuffix = new Map();
  const actual = inputs.map((name,index) => nameEntry(name,index,used,nextSuffix));
  assert.deepEqual(actual, expected);
  assert.equal(new Set(actual.map(name => name.toLowerCase())).size, inputs.length);
  assert.ok(used.probes <= inputs.length * 4, "collision probes: " + used.probes);
  assert.ok(oldUsed.probes > used.probes * 100);
});

test("ZIP name suffix cursors are reset for each Worker job", async () => {
  const worker = openWorker();
  for (let job = 0; job < 2; job++) {
    const names = ["page-2.png", "page.png", "PAGE.PNG", "page.png"];
    worker.send({type: "start", entries: names.map(name => ({name, size:1, lastModified:1700000000000}))});
    names.forEach((_,index)=>worker.send({type:"file",index,buffer:new Uint8Array([index]).buffer}));
    worker.send({type:"finish"});
    for(let i=0;i<20;i++)await Promise.resolve();
    const result = worker.messages.filter(m=>m.message.type==="done").at(job)?.message;
    assert.ok(result);
    assert.deepEqual(result.entries, ["page-2.png","page.png","PAGE-3.PNG","page-4.png"]);
    const zip = new Uint8Array(result.zipBytes);
    let offset=0;
    for(const chunk of result.chunks){zip.set(chunk,offset);offset+=chunk.length;}
    const restored=fflate.unzipSync(zip);
    result.entries.forEach((name,index)=>assert.deepEqual(restored[name],new Uint8Array([index])));
  }
});
