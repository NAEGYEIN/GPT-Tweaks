const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../src/content.js"), "utf8");

function openAttachmentRuntime({navigation = true, threshold = 1000, zipAutoMode = false, optIn = true} = {}) {
  const inputs = [];
  const globalInputs = [];
  const received = [];
  const messages = [];
  const navListeners = {};
  const listeners = {};
  const timers = new Map();
  let now = 0, sequence = 0;
  const location = {href: "https://chatgpt.com/c/a"};
  const root = {
    tagName: "FORM", isConnected: true, elements: [],
    querySelectorAll(selector) {return matching(inputs, selector);}
  };
  function matching(list, selector) {
    if (selector === "#upload-files") return list.filter(x => x.id === "upload-files");
    return list;
  }
  const document = {
    documentElement: {dataset: {cgpuiSurface: "chat", cgpuiSurfaceSerial: "1",
      cgpuiAttachmentSettings: JSON.stringify(threshold === null ? {} : {zipAutoMode, pasteTextThreshold: threshold})}},
    querySelectorAll(selector) {return matching(globalInputs.concat(inputs), selector);}
  };
  const window = {
    addEventListener(type, fn) {listeners[type] = fn;}
  };
  if (navigation) window.navigation = {addEventListener(type, fn) {navListeners[type] = fn;}};
  const composer = {
    tagName: "DIV", nodeType: 1, isConnected: true, parentElement: root,
    matches(selector) {return selector.includes("#prompt-textarea");},
    closest(selector) {return selector.startsWith("form") ? root : null;},
    getBoundingClientRect() {return {width: 200, height: 40};}
  };
  const setTimer = (fn, delay = 0) => {
    timers.set(++sequence, {fn, at: now + delay});
    return sequence;
  };
  const clearTimer = id => timers.delete(id);
  class File {
    constructor(parts, name, options = {}) {
      this.name = name; this.type = options.type || ""; this.size = 1; this.parts = parts;
    }
    arrayBuffer() {return Promise.resolve(new ArrayBuffer(this.size));}
  }
  class DataTransfer {
    constructor() {
      this.files = [];
      this.items = {add: f => this.files.push(f)};
    }
  }
  class Event {constructor(type) {this.type = type;}}
  const startup = '  window.addEventListener("paste", handlePaste, true);\n  window.addEventListener("drop", handleDrop, true);\n  console.info("[ChatGPT Tweaks] clipboard listeners installed");';
  assert.ok(source.includes(startup));
  const isolated = source.replace(startup,
    "  return {findUploadInput, findImageUploadInput, captureTaskTarget, validateTaskTarget, deliverFileGroup, processLongTextTask, handleLongTextPaste, handlePaste, handleDrop, textAttachmentThreshold, clipboardFiles};");
  const fn = new Function("window", "document", "location", "globalThis", "getComputedStyle", "DataTransfer", "File", "Event", "setTimeout", "clearTimeout", "queueMicrotask", "console", "URL",
    "return " + isolated);
  const isolatedWorld = {
    __cgpuiReadAttachmentSurface: () => ({surface: "chat", surfaceSerial: 1}),
    __cgpuiReadAttachmentPolicy: () => {
      const raw = document.documentElement.dataset.cgpuiAttachmentSettings;
      return raw ? {...JSON.parse(raw), experimentalChatAttachments: optIn, epoch: raw} : null;
    }
  };
  const api = fn(window, document, location, isolatedWorld, () => ({display: "block", visibility: "visible"}), DataTransfer, File, Event, setTimer, clearTimer, fn => Promise.resolve().then(fn),
    {info(...args) {messages.push(args);}, warn(...args) {messages.push(args);}, error(...args) {messages.push(args);}}, URL);
  function addInput({id = "", accept = "", multiple = true, outside = false, owned = !outside, disabled = false} = {}) {
    const input = {
      id, name: id, accept, multiple, disabled, isConnected: true, type: "file",
      form: owned ? root : null, files: [],
      getAttribute() {return "";}, matches() {return disabled;},
      dispatchEvent() {
        // A deliberately delayed consumer reads the live selection.
        setTimer(() => { received.push(Array.from(this.files, f => f.name)); this.files = []; }, 10);
      }
    };
    (outside ? globalInputs : inputs).push(input);
    if (owned) root.elements.push(input);
    return input;
  }
  function go(href, type = "push") {
    const from = {url: location.href};
    location.href = "https://chatgpt.com" + href;
    navListeners.currententrychange?.({from, navigationType: type});
  }
  async function flush() {for (let i = 0; i < 40; i++) await Promise.resolve();}
  async function drain() {
    for (let step = 0; step < 30; step++) {
      await flush();
      if (!timers.size) return;
      const [id, next] = [...timers].sort((a,b) => a[1].at - b[1].at || a[0] - b[0])[0];
      timers.delete(id); now = next.at; next.fn();
    }
    throw Error("timer queue did not settle");
  }
  function task() {return {target: api.captureTaskTarget(composer), source: "clipboard"};}
  function textTask() {return {...task(), text: "한글\n원문", count: 5, threshold: 1000, fileName: "note.txt", createdAt: 1};}
  return {api, root, composer, document, addInput, go, drain, flush, received, messages, task, textTask, File};
}

const txt = {name: "note.txt", type: "text/plain;charset=utf-8"};
const png = {name: "screen.png", type: "image/png"};
const zip = {name: "bundle.zip", type: "application/zip"};

test("owned compatible general input outranks a global upload-files input", () => {
  const r = openAttachmentRuntime();
  const local = r.addInput({accept: "text/plain"});
  r.addInput({outside: true, id: "upload-files", accept: "*/*"});
  assert.equal(r.api.findUploadInput(r.root, [txt]), local);
});

test("PDF-only input is not used for TXT or ZIP", () => {
  const r = openAttachmentRuntime();
  r.addInput({id: "upload-files", accept: "application/pdf"});
  assert.equal(r.api.findUploadInput(r.root, [txt]), null);
  assert.equal(r.api.findUploadInput(r.root, [zip]), null);
});

test("unrestricted owned input accepts an image and no global image input is used", () => {
  const r = openAttachmentRuntime();
  const local = r.addInput();
  r.addInput({outside: true, id: "upload-files", accept: "image/*"});
  assert.equal(r.api.findImageUploadInput(r.root, [png]), local);
});

test("a pure native image uses one exact owned dedicated image control", () => {
  const r = openAttachmentRuntime();
  const dedicated = r.addInput({accept: "image/png,image/jpeg"});
  const general = r.addInput();
  assert.equal(r.api.findImageUploadInput(r.root, [png]), dedicated);
  assert.equal(r.api.findUploadInput(r.root, [png, zip]), general);
});

test("only explicit form-associated external inputs can be used", () => {
  const r = openAttachmentRuntime();
  const associated = r.addInput({outside: true, owned: true, accept: ".TXT"});
  r.addInput({outside: true, id: "upload-files", accept: "*/*"});
  assert.equal(r.api.findUploadInput(r.root, [txt]), associated);
});

test("extension/MIME acceptance and multiple-file capability are checked", () => {
  const r = openAttachmentRuntime();
  r.addInput({id: "upload-files", accept: ".txt", multiple: false});
  const mixed = r.addInput({accept: ".txt, application/zip"});
  assert.equal(r.api.findUploadInput(r.root, [txt, zip]), mixed);
  assert.equal(r.api.findUploadInput(r.root, [png]), null);
});

test("image and TXT deliveries share one selection queue for delayed consumers", async () => {
  const r = openAttachmentRuntime();
  r.addInput({id: "upload-files", accept: "image/*,text/plain,application/zip"});
  const image = r.api.deliverFileGroup(r.task(), "native-image", "image", [png]);
  const text = r.api.processLongTextTask(r.textTask());
  await r.drain();
  await Promise.all([image, text]);
  assert.deepEqual(r.received, [["screen.png"], ["note.txt"]]);
});

test("A to B to A invalidates old work despite unchanged composer", () => {
  const r = openAttachmentRuntime();
  const old = r.task();
  r.go("/c/b"); r.go("/c/a");
  assert.equal(r.api.validateTaskTarget(old).ok, false);
  assert.equal(r.api.validateTaskTarget(r.task()).ok, true);
});

test("same-URL state-only replace does not invalidate a task", () => {
  const r = openAttachmentRuntime();
  const task = r.task();
  r.go("/c/a", "replace");
  assert.equal(r.api.validateTaskTarget(task).ok, true);
});

test("missing navigation tracking preserves native text paste", () => {
  const r = openAttachmentRuntime({navigation: false});
  r.addInput();
  const event = {preventDefault() {throw Error("native event intercepted");}, stopImmediatePropagation() {}};
  assert.equal(r.api.handleLongTextPaste(event, r.composer, "a".repeat(3000), 3000), false);
});

test("mixed native file and text paste is not replaced with TXT when ZIP is off", () => {
  const r = openAttachmentRuntime();
  r.addInput();
  const file = new r.File(["image"], "screen.png", {type: "image/png"});
  const event = {
    target: r.composer, defaultPrevented: false, isTrusted: true, cancelable: true,
    clipboardData: {items: [], files: [file], getData() {return "a".repeat(3000);}},
    preventDefault() {this.defaultPrevented = true;}, stopImmediatePropagation() {}
  };
  r.api.handlePaste(event);
  assert.equal(event.defaultPrevented, false);
});

test("queued stale text cancels normally and fresh text still delivers", async () => {
  const r = openAttachmentRuntime();
  r.addInput({id: "upload-files", accept: "image/*,text/plain,application/zip"});
  const first = r.api.deliverFileGroup(r.task(), "native-image", "image", [png]);
  await r.flush();
  const stale = r.api.processLongTextTask(r.textTask());
  r.go("/c/b"); r.go("/c/a");
  const fresh = r.api.processLongTextTask(r.textTask());
  await r.drain();
  await Promise.all([first, stale, fresh]);
  assert.deepEqual(r.received, [["screen.png"], ["note.txt"]]);
  assert.ok(r.messages.some(args => String(args[0]).includes("text task canceled")));
});


function pasteCount(r, n) {
  const event = {
    target: r.composer, defaultPrevented: false, isTrusted: true, cancelable: true,
    clipboardData: {items: [], files: [], getData() {return "가".repeat(n);}},
    preventDefault() {this.defaultPrevented = true;}, stopImmediatePropagation() {}
  };
  r.api.handlePaste(event);
  return event.defaultPrevented;
}

test("paste uses the exact selected TXT threshold of 1000, 2500 or 5000", async () => {
  for (const threshold of [1000, 2500, 5000]) {
    const r = openAttachmentRuntime({threshold});
    r.addInput();
    assert.equal(r.api.textAttachmentThreshold(), threshold);
    assert.equal(pasteCount(r, threshold - 1), false);
    assert.equal(pasteCount(r, threshold), true);
    assert.equal(pasteCount(r, threshold + 1), true);
    await r.drain();
    assert.equal(r.received.length, 2);
  }
});

test("removed OFF/2000/3000 TXT values behave as the 1000 default", async () => {
  for (const threshold of [0, 2000, 3000, "0", "2000", "3000"]) {
    const r = openAttachmentRuntime({threshold});
    r.addInput();
    assert.equal(r.api.textAttachmentThreshold(), 1000);
    assert.equal(pasteCount(r, 999), false);
    assert.equal(pasteCount(r, 1000), true);
    await r.drain();
    assert.equal(r.received.length, 1);
  }
});

test("missing or invalid TXT setting uses 1000 without coercing to OFF", () => {
  for (const threshold of [null, 0, 2000, 3000, "0", "2000", "3000", 1234, "", " ", false, true, [], [0], [2000], {}, {toString: null, valueOf: null}]) {
    assert.equal(openAttachmentRuntime({threshold}).api.textAttachmentThreshold(), 1000);
  }
  for (const threshold of ["1000", "2500", "5000"]) {
    assert.equal(openAttachmentRuntime({threshold}).api.textAttachmentThreshold(), Number(threshold));
  }
});

test("readonly composer preserves native paste and cancels queued attachment delivery",async()=>{
  const r=openAttachmentRuntime();
  r.addInput({accept:"image/*,text/plain"});
  const first=r.api.deliverFileGroup(r.task(),"native-image","image",[png]);
  await r.flush();
  const stale=r.api.processLongTextTask(r.textTask());
  r.composer.readOnly=true;
  const event={
    target:r.composer,defaultPrevented:false,isTrusted:true,cancelable:true,
    clipboardData:{items:[],files:[],getData(){return "가".repeat(3000);}},
    preventDefault(){this.defaultPrevented=true;},stopImmediatePropagation(){}
  };
  r.api.handlePaste(event);
  await r.drain();
  await Promise.all([first,stale]);
  assert.equal(event.defaultPrevented,false);
  assert.deepEqual(r.received,[["screen.png"]]);
  assert.ok(r.messages.some(args=>String(args[0]).includes("text task canceled")));
  r.composer.readOnly=false;
  const fresh=r.api.processLongTextTask(r.textTask());
  await r.drain();
  await fresh;
  assert.deepEqual(r.received,[["screen.png"],["note.txt"]]);
});

test("TXT threshold counts Unicode code points, not UTF-16 code units",async()=>{
  const r=openAttachmentRuntime({threshold:1000});
  r.addInput();
  function paste(text){
    const event={target:r.composer,defaultPrevented:false,isTrusted:true,cancelable:true,clipboardData:{items:[],files:[],getData(){return text;}},
      preventDefault(){this.defaultPrevented=true;},stopImmediatePropagation(){}};
    r.api.handlePaste(event);
    return event.defaultPrevented;
  }
  assert.equal(paste("😀".repeat(999)),false);
  assert.equal(paste("😀".repeat(999)+"가"),true);
  await r.drain();
  assert.equal(r.received.length,1);
});

test("foreign paste remains native even with the previous composer focused",async()=>{
  const r=openAttachmentRuntime();
  r.addInput();
  r.document.activeElement=r.composer;
  const foreign={nodeType:1,tagName:"DIV",matches:()=>false,closest:()=>null};
  const event={target:foreign,defaultPrevented:false,isTrusted:true,cancelable:true,composedPath:()=>[foreign],
    clipboardData:{items:[],files:[],getData:()=> "가".repeat(3000)},
    preventDefault(){this.defaultPrevented=true;},stopImmediatePropagation(){}};
  r.api.handlePaste(event);
  await r.drain();
  assert.equal(event.defaultPrevented,false);
  assert.equal(r.received.length,0);
});

test("nested paste path retains the actual receiving composer",async()=>{
  const r=openAttachmentRuntime();
  r.addInput();
  const child={nodeType:1,tagName:"SPAN",matches:()=>false,parentElement:r.composer};
  const event={target:child,defaultPrevented:false,isTrusted:true,cancelable:true,
    clipboardData:{items:[],files:[],getData:()=> "가".repeat(3000)},
    preventDefault(){this.defaultPrevented=true;},stopImmediatePropagation(){}};
  r.api.handlePaste(event);
  await r.drain();
  assert.equal(event.defaultPrevented,true);
  assert.equal(r.received.length,1);
});

test("foreign and ambiguous page drops do not route to the first or focused composer",async()=>{
  const r=openAttachmentRuntime({zipAutoMode:true});
  r.addInput();
  const foreign={nodeType:1,tagName:"DIV",matches:()=>false,closest:()=>null};
  const body={nodeType:1,tagName:"BODY",matches:()=>false,closest:()=>null};
  r.document.body=body;
  const second={...r.composer};
  const originalQuery=r.document.querySelectorAll;
  r.document.querySelectorAll=selector=>selector.includes("prompt-textarea")?[r.composer,second]:originalQuery(selector);
  r.document.activeElement=r.composer;
  for(const target of [foreign,body]){
    const event={target,defaultPrevented:false,isTrusted:true,cancelable:true,dataTransfer:{files:[new r.File(["image"],"page.png",{type:"image/png"})]},
      preventDefault(){this.defaultPrevented=true;},stopImmediatePropagation(){}};
    const task=r.api.handleDrop(event);
    await r.drain();
    await task;
    assert.equal(event.defaultPrevented,false);
  }
  assert.equal(r.received.length,0);
});

test("marked project textarea paste remains owned and foreign project textarea stays native",async()=>{
  const r=openAttachmentRuntime();
  r.go("/g/g-p-demo/project");
  r.composer.tagName="TEXTAREA";
  r.composer.matches=selector=>selector==='[data-cgpui-project-editor="1"]';
  r.composer.closest=selector=>selector.startsWith("form") || selector==='[data-cgpui-project-composer="1"]' ? r.root : null;
  r.root.querySelectorAll=selector=>selector==='[data-cgpui-project-editor="1"]'?[r.composer]:r.root.elements;
  r.root.contains=node=>node===r.root;
  r.addInput();
  const foreign={tagName:"TEXTAREA",nodeType:1,isConnected:true,matches:()=>false,closest:()=>r.root,parentElement:r.root};
  const paste=target=>{
    const event={target,defaultPrevented:false,isTrusted:true,cancelable:true,clipboardData:{items:[],files:[],getData:()=> "가".repeat(3000)},
      preventDefault(){this.defaultPrevented=true;},stopImmediatePropagation(){}};
    r.api.handlePaste(event);
    return event.defaultPrevented;
  };
  assert.equal(paste(foreign),false);
  assert.equal(paste(r.composer),true);
  await r.drain();
  assert.equal(r.received.length,1);
});

test("without a committed settings snapshot paste remains native; a later snapshot takes effect", async()=>{
  const r=openAttachmentRuntime({threshold:1000,zipAutoMode:true});
  r.addInput();
  delete r.document.documentElement.dataset.cgpuiAttachmentSettings;
  const paste=()=>{
    const event={target:r.composer,defaultPrevented:false,isTrusted:true,cancelable:true,clipboardData:{items:[],files:[],getData:()=> "가".repeat(1000)},
      preventDefault(){this.defaultPrevented=true;},stopImmediatePropagation(){}};
    r.api.handlePaste(event);
    return event.defaultPrevented;
  };
  assert.equal(r.api.textAttachmentThreshold(),0);
  assert.equal(paste(),false);
  r.document.documentElement.dataset.cgpuiAttachmentSettings=JSON.stringify({pasteTextThreshold:1000,zipAutoMode:true});
  assert.equal(paste(),true);
  await r.drain();
  assert.equal(r.received.length,1);
});


test("a retained existing selection is never cleared or overwritten", async () => {
  const r = openAttachmentRuntime();
  const input = r.addInput({id:"upload-files",accept:"text/plain"});
  const previous = {name:"original.txt"};
  input.files = [previous];
  const event = {preventDefault() {throw Error("occupied input intercepted");},stopImmediatePropagation() {}};
  assert.equal(r.api.handleLongTextPaste(event,r.composer,"가".repeat(1000),1000),false);
  await assert.rejects(r.api.deliverFileGroup(r.task(),"txt-upload","file",[txt]),/UPLOAD_INPUT_MISSING/);
  assert.deepEqual(input.files,[previous]);
  assert.deepEqual(r.received,[]);
});

test("untrusted and noncancelable events, and default-off profiles, leave app gestures alone",async()=>{
  for (const {optIn,isTrusted,cancelable} of [
    {optIn:false,isTrusted:true,cancelable:true},{optIn:true,isTrusted:false,cancelable:true},
    {optIn:true,isTrusted:true,cancelable:false},
  ]) {
    const r=openAttachmentRuntime({optIn,zipAutoMode:true});
    r.addInput();
    const never=()=>{throw Error("unqualified event changed");};
    r.api.handlePaste({target:r.composer,isTrusted,cancelable,
      clipboardData:{getData:()=>"가".repeat(1000)},preventDefault:never,stopImmediatePropagation:never});
    r.api.handleDrop({target:r.composer,isTrusted,cancelable,
      dataTransfer:{files:[new r.File(["img"],"page.png",{type:"image/png"})]},preventDefault:never,stopImmediatePropagation:never});
    await r.drain();assert.deepEqual(r.received,[]);
  }
});

test("rich text and mixed file+plain text stay native even with the experimental mode enabled",async()=>{
  const r=openAttachmentRuntime({zipAutoMode:true});
  r.addInput();
  for (const clipboardData of [
    {types:["text/plain","text/html"],getData:()=>"가".repeat(1000)},
    {types:["Files","text/plain"],files:[new r.File(["img"],"page.png",{type:"image/png"})],getData:()=>"pasted note"},
  ]) {
    const event={target:r.composer,isTrusted:true,cancelable:true,clipboardData,
      preventDefault(){throw Error("rich or mixed data swallowed");}, stopImmediatePropagation(){}};
    r.api.handlePaste(event);
  }
  await r.drain();assert.deepEqual(r.received,[]);
});

test("file items are extracted once, without coalescing distinct files with the same name",()=>{
  const r=openAttachmentRuntime();
  const first=new r.File(["first"],"same.png",{type:"image/png"});
  const second=new r.File(["second"],"same.png",{type:"image/png"});
  const duplicate=new r.File(["first"],"same.png",{type:"image/png"});
  const asItem=file=>({kind:"file",getAsFile:()=>file});
  assert.deepEqual(r.api.clipboardFiles({items:[asItem(first),asItem(second)],files:[duplicate,second]}),[first,second]);
  assert.deepEqual(r.api.clipboardFiles({items:[asItem(first),asItem(null)],files:[duplicate,second]}),[duplicate,second]);
});

test("two compatible owned inputs cancel interception even if one resembles a known upload control",()=>{
  const r=openAttachmentRuntime();
  r.addInput({id:"upload-files"});
  r.addInput({id:"other-file"});
  assert.equal(r.api.findUploadInput(r.root,[txt]),null);
  assert.equal(pasteCount(r,1000),false);
});

test("prepared TXT does not dispatch if attachment opt-in changes before the task starts",async()=>{
  const r=openAttachmentRuntime();
  r.addInput();
  assert.equal(pasteCount(r,1000),true);
  r.document.documentElement.dataset.cgpuiAttachmentSettings=JSON.stringify({pasteTextThreshold:2500});
  await r.drain();assert.deepEqual(r.received,[]);
});

test("one selection cannot be dispatched twice for the same prepared task",async()=>{
  const r=openAttachmentRuntime();
  r.addInput();
  const task=r.task();
  const outcome=Promise.allSettled([r.api.deliverFileGroup(task,"upload","file",[txt]),r.api.deliverFileGroup(task,"upload","file",[txt])]);
  await r.drain();
  const results=await outcome;
  assert.equal(results[0].status,"fulfilled");
  assert.match(results[1].reason.message,/ALREADY_DISPATCHED/);
  assert.deepEqual(r.received,[["note.txt"]]);
});
