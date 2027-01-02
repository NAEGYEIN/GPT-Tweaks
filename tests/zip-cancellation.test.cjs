const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../src/content.js"), "utf8");

function openZipRuntime({appendFails = false} = {}) {
  const location = {href: "https://chatgpt.com/c/a"};
  const nav = {}, events = {};
  const timers = new Map(), observers = [], readers = [], frames = [], messages = [], progress = [];
  let sequence = 0;
  const html = {dataset: {cgpuiSurface: "chat", cgpuiSurfaceSerial: "1"}};
  const body = {parentElement: html, appendChild(frame) {if (appendFails) throw Error("append failed"); frames.push(frame);}};
  const root = {isConnected: true, parentElement: body};
  const composer = {
    nodeType: 1, isConnected: true, parentElement: root, closest(selector) {return selector.startsWith("form") ? root : null;},
    matches(selector) {return selector.includes("#prompt-textarea");},
    getBoundingClientRect() {return {width: 100, height: 20};}
  };
  const window = {
    navigation: {addEventListener(type, fn) {nav[type] = fn;}},
    addEventListener(type, fn) {events[type] = fn;}
  };
  const document = {
    documentElement: html, body,
    createElement() {
      return {style: {}, setAttribute() {}, removed: false,
        remove() {this.removed = true;},
        contentWindow: {postMessage() {}}};
    }
  };
  const setTimer = (fn, ms) => {timers.set(++sequence, {fn, ms}); return sequence;};
  const clearTimer = id => timers.delete(id);
  class MutationObserver {
    constructor(fn) {this.fn = fn; this.targets = []; this.disconnected = false; observers.push(this);}
    observe(node, options) {this.targets.push({node, options});}
    disconnect() {this.disconnected = true;}
  }
  class FileReader {
    constructor() {this.readyState = 0; this.aborted = false; readers.push(this);}
    readAsArrayBuffer(file) {this.readyState = 1; this.file = file;}
    complete(buffer) {this.readyState = 2; this.result = buffer; this.onload?.();}
    abort() {this.aborted = true; this.readyState = 2; this.onabort?.();}
  }
  class MessageChannel {
    constructor() {
      this.port1 = {
        closed: false,
        postMessage(message) {messages.push(message);},
        close() {this.closed = true;}
      };
      this.port2 = {};
      channel = this;
    }
  }
  class Blob {
    constructor(parts) {this.size = parts.reduce((n,b) => n+b.byteLength,0);}
  }
  let channel;
  const chrome = {runtime: {getURL(path) {return "chrome-extension://fixture/" + path;}}};
  const file = {name: "long.png", size: 8, type: "image/png", lastModified: 1,
    arrayBuffer() {return new Promise(() => {});}};
  const startup = '  window.addEventListener("paste", handlePaste, true);\n  window.addEventListener("drop", handleDrop, true);\n  console.info("[ChatGPT Tweaks] clipboard listeners installed");';
  assert.ok(source.includes(startup));
  const isolated = source.replace(startup, "  return {captureTaskTarget, buildImageZipInWorker};");
  const api = new Function("window", "document", "location", "getComputedStyle", "chrome", "globalThis", "MutationObserver", "FileReader", "MessageChannel", "Blob", "setTimeout", "clearTimeout",
    "return " + isolated)(window, document, location, () => ({display: "block", visibility: "visible"}), chrome, {chrome, __cgpuiReadAttachmentSurface: () => ({surface:html.dataset.cgpuiSurface,surfaceSerial:html.dataset.cgpuiSurfaceSerial})}, MutationObserver, FileReader, MessageChannel, Blob, setTimer, clearTimer);
  const task = {target: api.captureTaskTarget(composer)};
  const outcome = {settled: false};
  api.buildImageZipInWorker([file], p => progress.push(p), task).then(
    result => Object.assign(outcome, {settled: true, result}),
    error => Object.assign(outcome, {settled: true, error})
  );
  function go(path) {
    location.href = "https://chatgpt.com" + path;
    nav.currententrychange({navigationType: "push"});
  }
  function send(data) {channel.port1.onmessage?.({data});}
  function startRead() {
    frames[0].onload();
    send({type: "bridge-ready"});
    send({type: "accepted", total: 1, sourceBytes: 8});
  }
  function fire(ms) {
    const found = [...timers].find(([,t]) => t.ms === ms);
    assert.ok(found);
    timers.delete(found[0]); found[1].fn();
  }
  async function flush() {for(let i=0;i<30;i++) await Promise.resolve();}
  return {outcome, frames, observers, readers, messages, progress, timers, html, composer, root,
    go, send, startRead, fire, flush, events, port: () => channel?.port1};
}

function assertReleased(r, stage) {
  assert.equal(r.outcome.settled, true);
  if (stage) assert.equal(r.outcome.error?.stage, stage);
  assert.equal(r.timers.size, 0);
  assert.equal(r.observers.length, 1);
  assert.equal(r.observers[0].disconnected, true);
  for (const frame of r.frames) assert.equal(frame.removed, true);
  if (r.port()) {
    assert.equal(r.port().closed, true);
    assert.equal(r.port().onmessage, null);
  }
}

test("route change while reading aborts FileReader and releases ZIP resources", async () => {
  const r = openZipRuntime();
  r.startRead();
  r.go("/c/b"); r.go("/c/a");
  await r.flush();
  assertReleased(r, "target");
  assert.equal(r.readers.length, 1);
  assert.equal(r.readers[0].aborted, true);
  assert.equal(r.messages.filter(m => m.type === "cancel").length, 1);
  assert.equal(r.messages.filter(m => m.type === "file").length, 0);
});

test("surface change cancels while connecting, with no later progress", async () => {
  const r = openZipRuntime();
  const oldLoad = r.frames[0].onload;
  r.html.dataset.cgpuiSurface = "work";
  r.html.dataset.cgpuiSurfaceSerial = "2";
  if(r.observers.length) r.observers[0].fn([{type: "attributes"}]);
  oldLoad();
  await r.flush();
  assertReleased(r, "target");
  assert.equal(r.progress.length, 0);
});

test("composer ancestor removal cancels even if reinserted before observer delivery", async () => {
  const r = openZipRuntime();
  if(r.observers.length) r.observers[0].fn([{type: "childList", removedNodes: [r.root]}]);
  await r.flush();
  assertReleased(r, "target");
  assert.ok(r.observers[0].targets.every(({options}) => !options.subtree));
});

test("read timeout aborts the underlying read and releases bridge resources", async () => {
  const r = openZipRuntime();
  r.startRead();
  r.fire(30000);
  await r.flush();
  assertReleased(r, "read");
  assert.equal(r.readers[0].aborted, true);
});

test("successful transfer and final result release observer, timers, iframe and port", async () => {
  const r = openZipRuntime();
  r.startRead();
  assert.equal(r.readers.length, 1);
  r.readers[0].complete(new ArrayBuffer(8));
  await r.flush();
  assert.equal(r.messages.filter(m => m.type === "file").length, 1);
  r.send({type: "progress", stage: "file", done: 1, total: 1});
  assert.equal(r.messages.filter(m => m.type === "finish").length, 1);
  r.send({type: "done", chunks: [new Uint8Array(10), new Uint8Array(14)], zipBytes: 24, entries: ["long.png"], sourceBytes: 8});
  await r.flush();
  assertReleased(r);
  assert.equal(r.outcome.result.blob.size, 24);
  assert.equal(r.messages.filter(m => m.type === "cancel").length, 0);
});

test("iframe insertion failure releases timers and observer", async () => {
  const r = openZipRuntime({appendFails: true});
  await r.flush();
  assertReleased(r, "connect");
});

test("invalid chunk length is rejected and all ZIP resources are released", async () => {
  const r = openZipRuntime();
  r.startRead();
  r.readers[0].complete(new ArrayBuffer(8));
  await r.flush();
  r.send({type: "done", chunks: [new Uint8Array(24)], zipBytes: 25, entries: ["long.png"], sourceBytes: 8});
  await r.flush();
  assertReleased(r, "output");
});

test("making the original composer readonly during ZIP read aborts the read and releases resources",async()=>{
  const r=openZipRuntime();
  r.startRead();
  r.composer.readOnly=true;
  const watcher=r.observers[0];
  assert.ok(watcher.targets.some(({node,options})=>node===r.composer&&options.attributeFilter?.includes("readonly")));
  watcher.fn([{type:"attributes",target:r.composer,attributeName:"readonly"}]);
  await r.flush();
  assertReleased(r,"target");
  assert.equal(r.readers[0].aborted,true);
  assert.equal(r.messages.filter(m=>m.type==="file").length,0);
});
