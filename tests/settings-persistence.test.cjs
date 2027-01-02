const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const popupSource = fs.readFileSync(path.join(__dirname, "../popup/popup.js"), "utf8");
const runtimeSource = fs.readFileSync(path.join(__dirname, "../src/tweaks.js"), "utf8");

const snapshot = (settings = {}) => ({ok: true, version: "0.7.6", surface: "chat", settings: {menuLinks: true, screenOptimization: true, pasteTextThreshold: 1000, ...settings}});

async function openPopup(respond) {
  const elements = new Map();
  const messages = [];
  const timers = new Map();
  let timerId = 0;
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, disabled: false, textContent: "", dataset: {}, handlers: {},
      classList: {add() {}, remove() {}, toggle() {}},
      addEventListener(type, handler) { this.handlers[type] = handler; }
    });
    return elements.get(id);
  };
  const document = {getElementById: element, querySelectorAll: () => [...elements.values()]};
  const chrome = {
    runtime: {getManifest: () => ({version: "0.7.6"})},
    tabs: {query: async () => [{id: 99}], sendMessage: async (_id, message) => {
      messages.push(message.type);
      return respond(message);
    }}
  };
  const setTimer = fn => {timers.set(++timerId, fn); return timerId;};
  const clearTimer = id => timers.delete(id);
  const api = new Function("document", "chrome", "confirm", "setTimeout", "clearTimeout",
    popupSource + "\nreturn {load, patch};")(document, chrome, () => true, setTimer, clearTimer);
  // The script starts load() itself; drain its asynchronous query/message chain.
  for (let i = 0; i < 12; i++) await Promise.resolve();
  return {element, messages, timers, ...api};
}

test("popup offers only 1000/2500/5000 TXT choices with 1000 as default", async () => {
  const html=fs.readFileSync(path.join(__dirname,"../popup/popup.html"),"utf8");
  const select=html.match(/<select id="pasteTextThreshold">([\s\S]*?)<\/select>/);
  assert.ok(select);
  assert.deepEqual([...select[1].matchAll(/<option value="(\d+)"/g)].map(m=>m[1]),["1000","2500","5000"]);
  assert.equal((select[1].match(/<option\b/g)||[]).length,3);
  assert.match(select[1],/<option value="1000">[^<]*기본값<\/option>/);
  assert.doesNotMatch(html,/legacyThreshold|value="0"|value="2000"|value="3000"|\bhidden\b[^>]*>[^<]*기존 설정/);
  assert.doesNotMatch(popupSource,/legacyThreshold/);
  let value=1000;
  const popup=await openPopup(message=>{
    if(message.type==="patch-settings")value=message.patch.pasteTextThreshold;
    return snapshot({pasteTextThreshold:value});
  });
  assert.equal(popup.element("pasteTextThreshold").value,"1000");
  assert.equal(await popup.patch({pasteTextThreshold:5000}),true);
  assert.equal(popup.element("pasteTextThreshold").value,"5000");
});

test("popup enables reset after a successful load", async () => {
  const popup = await openPopup(() => snapshot());
  assert.equal(popup.element("reset").disabled, false);
  assert.equal(popup.element("reloadPage").disabled, false);
});

test("popup treats a negative initial response as unavailable", async () => {
  const popup = await openPopup(() => ({ok: false, error: "unavailable"}));
  assert.equal(popup.element("reset").disabled, true);
  assert.equal(popup.element("surface").textContent, "비활성");
  assert.ok(popup.element("notice").textContent);
});

test("reset reports negative responses and restores the last acknowledged setting", async () => {
  const popup = await openPopup(message => message.type === "get-state" ? snapshot({menuLinks: false}) : {ok: false, error: "저장 실패"});
  await popup.element("reset").handlers.click();
  assert.equal(popup.element("notice").dataset.kind, "warn");
  assert.equal(popup.element("notice").textContent, "저장 실패");
  assert.equal(popup.element("menuLinks").checked, false);
});

test("successful reset renders menu link toggle default without a menu link write", async () => {
  const popup = await openPopup(message => message.type === "get-state" ? snapshot({menuLinks:false}) : snapshot());
  await popup.element("reset").handlers.click();
  assert.equal(popup.element("menuLinks").checked,true);
  assert.equal(popup.element("notice").dataset.kind,"ok");
  assert.deepEqual(popup.messages,["get-state","reset-settings"]);
});

test("rejected patch restores last acknowledged setting", async () => {
  const popup = await openPopup(message => message.type === "get-state" ? snapshot() : {ok: false, error: "저장 실패"});
  popup.element("menuLinks").checked = false;
  assert.equal(await popup.patch({menuLinks: false}), false);
  assert.equal(popup.element("menuLinks").checked, true);
  assert.equal(popup.element("notice").dataset.kind, "warn");
});

function openRuntime(storage, fixture = {}) {
  let listener, channel;
  const document = {documentElement: {dataset: {}}, body: null, dispatchEvent() {}, addEventListener() {}, ...fixture.document};
  const chrome = {runtime: {onMessage: {addListener(fn) {listener = fn;}}}};
  const window = {addEventListener() {}};
  const env = {
    chrome, indexedDB: storage.indexedDB,
    navigator: {locks: fixture.noLocks ? undefined : storage.locks},
    BroadcastChannel: class {
      constructor(name) {
        assert.equal(name, "cgpui.settings.v1");
        channel = this;
        storage.channels.push(this);
      }
      postMessage(value) {
        for (const target of storage.channels) if (target !== this) {
          storage.notifications.push(Promise.resolve().then(() => target.onmessage?.({data:value})));
        }
      }
    }
  };
  const startup = "  setupExtensionBridge();\n  startEarly();\n  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true}); else start();";
  assert.ok(runtimeSource.includes(startup));
  // Exercise actual initialization, IndexedDB operations, notifications and
  // message handlers. Only unrelated DOM startup is replaced by the fixture.
  const isolated = runtimeSource.replace(startup,
    (fixture.chat ? "  currentSurface = 'chat';\n" : "") +
    "  setupExtensionBridge();\n  settingsReady = Promise.resolve().then(setupCrossTabSync);\n  return {ensureZipButton, ready:settingsReady, settings:()=>state.settings};");
  const api = new Function("globalThis", "chrome", "document", "window", "localStorage", "console", "Event", "getComputedStyle", "return " + isolated)(
    env, chrome, document, window, storage, {warn() {}, error() {}, info() {}}, function Event() {},
    () => ({display: "block", visibility: "visible", opacity: "1"})
  );
  // The caller can explicitly observe a failed initialization.
  api.ready.catch(() => {});
  return {
    request(type, extra = {}) {
      return new Promise(resolve => listener({app: "chatgpt-tweaks", type, ...extra}, null, resolve));
    },
    async sync(value, {stale = false} = {}) {
      await api.ready;
      if (!stale) storage.external(value);
      await channel.onmessage({data:value});
    },
    keyboard() {return document.documentElement.dataset.cgpuiKeyboardSettings;},
    attachment() {return JSON.parse(document.documentElement.dataset.cgpuiAttachmentSettings);},
    ...api
  };
}

// Deterministic transactional storage model. Actual Chromium transaction,
// abort and cross-tab notification behavior remains a separate browser gate.
function makeStorage(initial = {menuLinks: false, chatMaxWidth: 1800, sendShortcut: "Alt+Enter"}) {
  let lockTail = Promise.resolve(), txTail = Promise.resolve(), record;
  const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const storage = {
    legacyValue: JSON.stringify(initial), fail: false, failRead: false, failLegacyRead: false,
    writes: 0, migrations: 0, legacyWrites: 0, channels: [], notifications: [],
    get value() {return record === undefined ? this.legacyValue : JSON.stringify(record.settings);},
    get record() {return copy(record);},
    external(value) {
      record = {revision:record.revision + 1, settings:JSON.parse(value)};
    },
    async flushNotifications() {
      while (this.notifications.length) await Promise.all(this.notifications.splice(0));
    },
    locks: {request(name, callback) {
      assert.equal(name, "cgpui.settings.v1");
      const next = lockTail.then(callback);
      lockTail = next.catch(() => {});
      return next;
    }},
    getItem(key) {
      assert.equal(key,"cgpui.settings.v1");
      if (this.failLegacyRead) throw Error("legacy read failed");
      return this.legacyValue;
    },
    setItem() {this.legacyWrites++; throw Error("legacy storage must not be rewritten");}
  };
  const db = {
    close() {},
    transaction(name, mode) {
      assert.equal(name,"settings");
      let getRequest, staged, operation, aborted=false;
      const tx = {
        error:null,
        abort() {aborted=true;},
        objectStore(name) {
          assert.equal(name,"settings");
          const write = (value,key,kind) => {
            assert.equal(mode,"readwrite");
            assert.equal(key,"cgpui.settings.v1");
            if (kind==="add") assert.equal(record,undefined);
            if (storage.fail) {tx.error=Error("QuotaExceededError");aborted=true;return {};}
            staged=copy(value);operation=kind;return {};
          };
          return {
            get(key) {assert.equal(key,"cgpui.settings.v1");getRequest={};return getRequest;},
            add(value,key) {return write(value,key,"add");},
            put(value,key) {return write(value,key,"put");}
          };
        }
      };
      const run = () => {
        if (storage.failRead) {tx.error=Error("database read failed");aborted=true;}
        if (!aborted) {
          getRequest.result=copy(record);
          getRequest.onsuccess();
        }
        if (aborted) {tx.onabort();return;}
        if (operation) {
          record=copy(staged);
          if (operation==="add") storage.migrations++; else storage.writes++;
        }
        tx.oncomplete();
      };
      const scheduled=txTail.then(run);
      txTail=scheduled.catch(() => {});
      return tx;
    }
  };
  storage.indexedDB = {open(name,version) {
    assert.equal(name,"cgpui.settings");assert.equal(version,1);
    const request={result:db};
    Promise.resolve().then(()=>request.onsuccess());
    return request;
  }};
  return storage;
}

for (const [type, extra] of [
  ["patch-settings", {patch: {menuLinks: true, sendShortcut: "Ctrl+Enter"}}],
  ["import-state", {value: {settings: {menuLinks: true, sendShortcut: "Ctrl+Enter"}}}],
  ["reset-settings", {}]
]) {
  test(type + " storage failure leaves live state and persisted settings unchanged", async () => {
    const storage = makeStorage();
    const runtime = openRuntime(storage);
    const before = (await runtime.request("get-state")).settings;
    const raw = storage.value;
    const keyboard = runtime.keyboard();
    storage.fail = true;
    const result = (await runtime.request(type, extra));
    assert.equal(result.ok, false);
    assert.deepEqual((await runtime.request("get-state")).settings, before);
    assert.equal(storage.value, raw);
    assert.equal(runtime.keyboard(), keyboard);
    storage.fail = false;
    assert.equal((await runtime.request(type, extra)).ok, true);
    const after = (await runtime.request("get-state")).settings;
    assert.equal(after.menuLinks, true);

    assert.equal(after.sendShortcut, undefined);
    assert.deepEqual((await openRuntime(storage).request("get-state")).settings, after);
  });
}

test("successful settings storage update is readable by another tab", async () => {
  const storage = makeStorage();
  const first = openRuntime(storage);
  const second = openRuntime(storage);
  assert.equal((await first.request("patch-settings", {patch: {menuLinks: true, sendShortcut: "Ctrl+Enter"}})).ok, true);
  await storage.flushNotifications();
  assert.equal(second.settings().menuLinks, true);
  assert.equal((await second.request("get-state")).settings.menuLinks, true);

  assert.equal(second.keyboard(),undefined);
  assert.equal(storage.migrations,1);
  assert.equal(storage.legacyWrites,0);
});


test("current TXT choices persist; removed OFF/2000/3000 values normalize to 1000", async () => {
  for (const threshold of [1000, 2500, 5000]) {
    const storage = makeStorage({pasteTextThreshold: threshold});
    const runtime = openRuntime(storage);
    assert.equal((await runtime.request("get-state")).settings.pasteTextThreshold, threshold);
    assert.equal(storage.writes, 0);
    assert.equal((await runtime.request("patch-settings", {patch: {screenOptimization: false}})).ok, true);
    assert.equal(JSON.parse(storage.value).pasteTextThreshold, threshold);
    assert.equal((await openRuntime(storage).request("get-state")).settings.pasteTextThreshold, threshold);
    const exported = (await runtime.request("export-state")).state;
    assert.equal((await runtime.request("import-state", {value: exported})).settings.pasteTextThreshold, threshold);
  }
  for (const threshold of [0, 2000, 3000]) {
    // Legacy localStorage source: migrated record is normalized, original kept.
    const storage = makeStorage({pasteTextThreshold: threshold});
    const original = storage.legacyValue;
    const runtime = openRuntime(storage);
    assert.equal((await runtime.request("get-state")).settings.pasteTextThreshold, 1000);
    assert.equal(runtime.attachment().pasteTextThreshold, 1000);
    assert.equal(storage.legacyValue, original);
    assert.equal(storage.legacyWrites, 0);
    // Existing transactional record holding a removed value.
    await runtime.sync(JSON.stringify({pasteTextThreshold: threshold}));
    assert.equal((await runtime.request("get-state")).settings.pasteTextThreshold, 1000);
    assert.equal(runtime.attachment().pasteTextThreshold, 1000);
    assert.equal((await openRuntime(storage).request("get-state")).settings.pasteTextThreshold, 1000);
    assert.equal((await runtime.request("export-state")).state.settings.pasteTextThreshold, 1000);
    assert.equal((await runtime.request("patch-settings", {patch: {pasteTextThreshold: threshold}})).settings.pasteTextThreshold, 1000);
    // The next real write persists the normalized value instead of the removed one.
    assert.equal((await runtime.request("patch-settings", {patch: {screenOptimization: false}})).ok, true);
    assert.equal(JSON.parse(storage.value).pasteTextThreshold, 1000);
    assert.equal((await runtime.request("import-state", {value: {settings: {pasteTextThreshold: threshold}}})).settings.pasteTextThreshold, 1000);
  }
  const runtime = openRuntime(makeStorage({pasteTextThreshold: 5000}));
  assert.equal((await runtime.request("reset-settings")).settings.pasteTextThreshold, 1000);
});

test("diagnostics run only on explicit popup action and recover from a disconnected tab", async () => {
  let fail = false;
  const popup = await openPopup(message => {
    if (message.type === "get-state") return snapshot();
    if (fail) return {ok: false};
    return {ok: true, version: "0.7.6", surface: "chat", navigationTracking: true,
      composer: true, toolbar: true, dotsOptimization:{reason:"no-messages"}};
  });
  assert.deepEqual(popup.messages, ["get-state"]);
  await popup.element("runDiagnostic").handlers.click();
  assert.deepEqual(popup.messages, ["get-state", "diagnostic-snapshot"]);
  assert.match(popup.element("diagnosticResult").textContent, /ZIP 버튼: 확인/);
  assert.doesNotMatch(popup.element("diagnosticResult").textContent, /모델 선택기|모델 전환|추론 수준/);
  assert.match(popup.element("diagnosticResult").textContent, /과거 메시지를 안전하게 식별하지 못함/);
  assert.equal(popup.element("runDiagnostic").disabled, false);
  fail = true;
  await popup.element("runDiagnostic").handlers.click();
  assert.match(popup.element("diagnosticResult").textContent, /연결을 확인하지 못했습니다/);
  assert.equal(popup.element("runDiagnostic").disabled, false);
});

test("diagnostic snapshot outside Chat performs no model/composer inspection or setting writes", async () => {
  const storage = makeStorage();
  const runtime = openRuntime(storage);
  await runtime.ready;
  // No querySelectorAll/getElementById on this document mock: inspection here would fail.
  const report = (await runtime.request("diagnostic-snapshot"));
  assert.equal(report.ok, true);
  assert.equal(report.surface, "unknown");
  assert.equal(report.composer, null);
  assert.equal(report.modelPicker, undefined);
  assert.equal(report.modelLabel, undefined);
  assert.equal(report.modelEffort, undefined);
  assert.equal(storage.writes, 0);
  assert.deepEqual(Object.keys(report).sort(), [
    "ok","version","surface","navigationTracking","composer","toolbar","dictationText"
  ].sort());
});


test("Chat diagnostics inspect only the composer and ZIP, never the native model picker", async () => {
  let reads = 0;
  const trigger = {
    id: "radix-test", isConnected: true, disabled: false,
    textContent: "GPT-6.2 High",
    getBoundingClientRect() {return {width: 100, height: 20};},
    getAttribute(name) {
      return name === "data-selected-reasoning-effort" ? "high" : null;
    },
    closest() {return null;},
    click() {throw Error("diagnostic clicked the picker");}
  };
  const form = {};
  const composer = {
    isConnected: true, getBoundingClientRect() {return {width: 200, height: 40};},
    closest(selector) {return selector.startsWith("form") ? form : null;}
  };
  const document = {
    querySelectorAll(selector) {
      reads++;
      if (selector.includes("reasoning")) throw Error("diagnostic inspected the native picker");
      if (selector === '[data-composer-markdown][role="textbox"]') return [composer];
      return [];
    },
    getElementById(id) {reads++; return id === "cgpui-zip-mode-button" ? {} : null;}
  };
  const storage = makeStorage();
  const runtime = openRuntime(storage, {chat: true, document});
  assert.equal((await runtime.request("get-state")).ok, true);
  assert.equal(reads, 0);
  const report = (await runtime.request("diagnostic-snapshot"));
  assert.equal(report.ok, true);
  assert.equal(report.surface, "chat");
  assert.equal(report.composer, true);
  assert.equal(report.toolbar, true);
  assert.equal(report.modelPicker, undefined);
  assert.equal(report.modelLabel, undefined);
  assert.equal(report.modelEffort, undefined);
  assert.ok(reads > 0);
  trigger.textContent = "unexpected personal text";
  assert.equal((await runtime.request("diagnostic-snapshot")).modelLabel, undefined);
  assert.equal(storage.writes, 0);
});


test("legacy width and send settings are ignored on read and import", async () => {
  const old = {wideChat:true, chatMaxWidth:5000, sendShortcut:"Ctrl+Enter", newlineShortcut:"Enter"};
  const runtime = openRuntime(makeStorage({...old, pasteTextThreshold:2500}));
  const [initial, imported] = [(await runtime.request("get-state")).settings,
    (await runtime.request("import-state", {value:{settings:{...old, pasteTextThreshold:2500}}})).settings];
  for (const value of [initial,imported]) {
    for (const name of Object.keys(old)) assert.equal(value[name],undefined);
    assert.equal(value.pasteTextThreshold,2500);
  }
  assert.equal(runtime.keyboard(),undefined);
});

test("explicit menu link toggle sends only its boolean setting", async () => {
  const patches=[];
  const popup=await openPopup(message=>{
    if(message.type==="patch-settings")patches.push({...message.patch});
    return snapshot(patches.at(-1)||{});
  });
  popup.element("menuLinks").checked=false;
  await popup.element("menuLinks").handlers.change();
  assert.deepEqual(patches,[{menuLinks:false}]);
  assert.equal(popup.element("menuLinks").checked,false);
});

test("an in-flight patch completes before a subsequent reset is sent", async () => {
  let release;
  const popup = await openPopup(message => {
    if(message.type==="patch-settings") return new Promise(resolve=>{release=()=>resolve(snapshot({menuLinks:false}));});
    return snapshot();
  });
  const patch = popup.patch({menuLinks:false});
  for(let i=0;i<12;i++)await Promise.resolve();
  assert.ok(release);
  const reset = popup.element("reset").handlers.click();
  for(let i=0;i<12;i++)await Promise.resolve();
  const sequenceBefore = popup.messages.slice();
  release();
  await Promise.all([patch,reset]);
  assert.deepEqual(sequenceBefore,["get-state","patch-settings"]);
  assert.deepEqual(popup.messages,["get-state","patch-settings","reset-settings"]);
  assert.equal(popup.element("menuLinks").checked,true);
});

test("an older setting acknowledgement does not discard a later queued toggle", async () => {
  let release;
  const patches=[];
  let current={menuLinks:true,screenOptimization:true};
  const popup=await openPopup(message=>{
    if(message.type==="patch-settings"){
      patches.push({...message.patch});
      current={...current,...message.patch};
      if(patches.length===1)return new Promise(resolve=>{release=()=>resolve(snapshot(current));});
    }
    return snapshot(current);
  });
  const before=popup.patch({screenOptimization:false});
  for(let i=0;i<12;i++)await Promise.resolve();
  const after=popup.patch({menuLinks:false});
  release();await Promise.all([before,after]);
  assert.deepEqual(patches,[{screenOptimization:false},{menuLinks:false}]);
  assert.equal(popup.element("menuLinks").checked,false);
  assert.equal(popup.element("screenOptimization").checked,false);
});

test("TXT defaults to 1000 for missing, removed or invalid settings and preserves allowed values", async () => {
  assert.equal((await openRuntime(makeStorage({})).request("get-state")).settings.pasteTextThreshold, 1000);
  const invalid = [0, 2000, 3000, "0", "2000", "3000", 1234, null, "", " ", false, true, [], [0], [2000], {}, {toString: null, valueOf: null}];
  for (const threshold of invalid) {
    const value = {pasteTextThreshold: threshold};
    assert.equal((await openRuntime(makeStorage(value)).request("get-state")).settings.pasteTextThreshold, 1000);
    const runtime = openRuntime(makeStorage({pasteTextThreshold: 5000}));
    assert.equal((await runtime.request("patch-settings", {patch: value})).settings.pasteTextThreshold, 1000);
    assert.equal((await runtime.request("patch-settings", {patch: {pasteTextThreshold: 5000}})).settings.pasteTextThreshold, 5000);
    assert.equal((await runtime.request("import-state", {value: {settings: value}})).settings.pasteTextThreshold, 1000);
    await runtime.sync(JSON.stringify({pasteTextThreshold: 5000}));
    await runtime.sync(JSON.stringify(value));
    assert.equal((await runtime.request("get-state")).settings.pasteTextThreshold, 1000);
  }
  for (const threshold of [1000, 2500, 5000, "1000", "2500", "5000"]) {
    const runtime = openRuntime(makeStorage({pasteTextThreshold: threshold}));
    assert.equal((await runtime.request("get-state")).settings.pasteTextThreshold, Number(threshold));
    assert.equal((await runtime.request("reset-settings")).settings.pasteTextThreshold, 1000);
  }
});


test("failed import preserves acknowledged menu link toggle and does not write settings", async () => {
  const popup=await openPopup(message=>message.type==="import-state"?{ok:false,error:"invalid backup"}:snapshot({menuLinks:false}));
  await popup.element("importSettingsFile").handlers.change({target:{files:[{text:async()=>JSON.stringify({invalid:true})}]}});
  assert.deepEqual(popup.messages,["get-state","import-state"]);
  assert.equal(popup.element("menuLinks").checked,false);
  assert.equal(popup.element("notice").textContent,"invalid backup");
});

test("slow import is ordered before a later settings patch", async () => {
  let release;
  let current={menuLinks:true,screenOptimization:true};
  const popup=await openPopup(message=>{
    if(message.type==="import-state") current={...message.value.settings};
    if(message.type==="patch-settings") current={...current,...message.patch};
    return snapshot(current);
  });
  const imported=popup.element("importSettingsFile").handlers.change({target:{files:[{text:()=>new Promise(resolve=>{release=()=>resolve(JSON.stringify({settings:{menuLinks:false,screenOptimization:true}}));})}]}});
  for(let i=0;i<12;i++)await Promise.resolve();
  const patch=popup.patch({screenOptimization:false});
  assert.deepEqual(popup.messages,["get-state"]);
  release();await Promise.all([imported,patch]);
  assert.deepEqual(popup.messages,["get-state","import-state","patch-settings"]);
  assert.equal(popup.element("menuLinks").checked,false);
  assert.equal(current.screenOptimization,false);
});

test("file read failure and failed reset keep previous settings",async()=>{
  for(const type of ["import","reset"]){
    const popup=await openPopup(message=>message.type==="reset-settings"?{ok:false,error:"reset failed"}:snapshot({menuLinks:false}));
    if(type==="import")await popup.element("importSettingsFile").handlers.change({target:{files:[{text:async()=>{throw Error("read failed");}}]}});
    else await popup.element("reset").handlers.click();
    assert.equal(popup.element("menuLinks").checked,false);
    assert.equal(popup.messages.includes("patch-settings"),false);
    assert.match(popup.element("notice").textContent,/failed/);
  }
});

test("concurrent tabs serialize disjoint patches and delayed events cannot undo newer values",async()=>{
  const storage=makeStorage({screenOptimization:true,zipAutoMode:true});
  const first=openRuntime(storage),second=openRuntime(storage);
  await Promise.all([first.ready,second.ready]);
  const initial=storage.value;
  let release, acquired;
  const held=new Promise(resolve=>{acquired=resolve;});
  const gate=storage.locks.request("cgpui.settings.v1",()=>new Promise(resolve=>{release=resolve;acquired();}));
  await held;
  const a=first.request("patch-settings",{patch:{screenOptimization:false}});
  const b=second.request("patch-settings",{patch:{zipAutoMode:false}});
  for(let i=0;i<12;i++)await Promise.resolve();
  const before=storage.value;
  release();await gate;
  const results=await Promise.all([a,b]);
  assert.equal(before,initial);
  assert.ok(results.every(result=>result.ok));
  assert.equal(JSON.parse(storage.value).screenOptimization,false);
  assert.equal(JSON.parse(storage.value).zipAutoMode,false);
  await first.sync(initial,{stale:true});
  assert.equal((await first.request("get-state")).settings.screenOptimization,false);
  assert.equal((await first.request("get-state")).settings.zipAutoMode,false);
  assert.equal((await first.request("export-state")).state.settings.zipAutoMode,false);
});

test("failed or unavailable lock and storage read failure cannot overwrite newer settings",async()=>{
  const storage=makeStorage({screenOptimization:true,zipAutoMode:true});
  const first=openRuntime(storage),second=openRuntime(storage),unavailable=openRuntime(storage,{noLocks:true});
  assert.equal((await first.request("patch-settings",{patch:{screenOptimization:false}})).ok,true);
  const raw=storage.value;
  assert.equal((await unavailable.request("patch-settings",{patch:{zipAutoMode:false}})).ok,false);
  storage.failRead=true;
  assert.equal((await second.request("patch-settings",{patch:{zipAutoMode:false}})).ok,false);
  storage.failRead=false;
  assert.equal(storage.value,raw);
  storage.fail=true;
  assert.equal((await second.request("patch-settings",{patch:{zipAutoMode:false}})).ok,false);
  assert.equal(storage.value,raw);
  storage.fail=false;
  assert.equal((await second.request("patch-settings",{patch:{zipAutoMode:false}})).ok,true);
  assert.equal(JSON.parse(storage.value).screenOptimization,false);
  assert.equal(JSON.parse(storage.value).zipAutoMode,false);
});

test("reset and import replace at their lock position; later patches merge with that replacement",async()=>{
  const storage=makeStorage({screenOptimization:false,zipAutoMode:false});
  const a=openRuntime(storage),b=openRuntime(storage);
  await Promise.all([a.ready,b.ready]);
  const operations=[
    a.request("patch-settings",{patch:{menuLinks:false}}),
    b.request("reset-settings"),
    a.request("patch-settings",{patch:{zipAutoMode:false}}),
    b.request("import-state",{value:{settings:{chatMaxWidth:1800,screenOptimization:false}}}),
    a.request("patch-settings",{patch:{menuLinks:false}})
  ];
  assert.ok((await Promise.all(operations)).every(r=>r.ok));
  const result=JSON.parse(storage.value);
  assert.equal(result.chatMaxWidth,undefined);
  assert.equal(result.screenOptimization,false);
  assert.equal(result.zipAutoMode,true);
  assert.equal(result.menuLinks,false);
});

test("Z toggle persists its draft and preserves other tabs' changes",async()=>{
  const storage=makeStorage({zipAutoMode:true,screenOptimization:true});
  const attrs=new Map(),handlers={};
  const button={dataset:{},getAttribute:k=>attrs.get(k),setAttribute:(k,v)=>attrs.set(k,v),addEventListener:(k,fn)=>{handlers[k]=fn;}};
  const runtime=openRuntime(storage,{chat:true,document:{
    createElement:()=>button,getElementById:()=>button.id?button:null
  }});
  runtime.ensureZipButton();
  const other=openRuntime(storage);
  await Promise.all([runtime.ready,other.ready]);
  await other.request("patch-settings",{patch:{screenOptimization:false}});
  const click=()=>handlers.click({preventDefault(){},stopPropagation(){}});
  await click();
  assert.equal(JSON.parse(storage.value).zipAutoMode,false);
  assert.equal(JSON.parse(storage.value).screenOptimization,false);
  assert.equal(button.getAttribute("aria-pressed"),"false");
  await click();
  assert.equal(JSON.parse(storage.value).zipAutoMode,true);
  assert.equal(button.getAttribute("aria-pressed"),"true");
  assert.equal(JSON.parse(storage.value).screenOptimization,false);
});

test("simultaneous startup migrates once, keeps the original and observes the committed revision",async()=>{
  const storage=makeStorage({sendShortcut:"Alt+Enter",newlineShortcut:"Enter",pasteTextThreshold:2500,zipAutoMode:false});
  const original=storage.legacyValue;
  const first=openRuntime(storage),second=openRuntime(storage);
  await Promise.all([first.ready,second.ready]);
  assert.equal(storage.migrations,1);

  assert.equal(first.keyboard(),undefined);
  assert.deepEqual(second.attachment(),{pasteTextThreshold:2500,zipAutoMode:false,splitLongImageZip:false,experimentalChatAttachments:false,experimentalDotsAttachments:false});
  assert.equal((await first.request("patch-settings",{patch:{sendShortcut:"Ctrl+Enter",newlineShortcut:"Shift+Enter",pasteTextThreshold:5000}})).ok,true);
  await storage.flushNotifications();

  assert.equal(second.keyboard(),undefined);
  assert.deepEqual(second.attachment(),{pasteTextThreshold:5000,zipAutoMode:false,splitLongImageZip:false,experimentalChatAttachments:false,experimentalDotsAttachments:false});
  const third=openRuntime(storage);
  await third.ready;
  assert.equal(third.attachment().pasteTextThreshold,5000);
  assert.equal(storage.migrations,1);
  assert.equal(storage.legacyValue,original);
  assert.equal(storage.legacyWrites,0);
});

test("failed migration cannot overwrite the original; a later initialization can succeed",async()=>{
  const storage=makeStorage({pasteTextThreshold:5000,zipAutoMode:false,splitLongImageZip:false});
  const original=storage.legacyValue;
  storage.fail=true;
  const first=openRuntime(storage);
  await assert.rejects(first.ready);
  assert.equal((await first.request("get-state")).ok,false);
  assert.equal(storage.record,undefined);
  assert.equal(storage.legacyValue,original);
  storage.fail=false;
  const second=openRuntime(storage);
  await second.ready;
  assert.equal(second.attachment().pasteTextThreshold,5000);
  assert.equal(storage.migrations,1);
  assert.equal(storage.legacyValue,original);
  assert.equal(storage.writes,0);
});


test("Dots panel toggles default on and persist independently without altering existing settings", async () => {
  const storage = makeStorage({menuLinks:false, pasteTextThreshold:2500, zipAutoMode:false});
  const runtime = openRuntime(storage);
  const first = (await runtime.request("get-state")).settings;
  assert.equal(first.dotsAutoSummary,true);
  assert.equal(first.dotsCollapseCompleted,true);
  assert.equal((await runtime.request("patch-settings",{patch:{dotsAutoSummary:false}})).ok,true);
  const afterSummary = (await openRuntime(storage).request("get-state")).settings;
  assert.equal(afterSummary.dotsAutoSummary,false);
  assert.equal(afterSummary.dotsCollapseCompleted,true);
  assert.equal((await runtime.request("patch-settings",{patch:{dotsCollapseCompleted:false}})).ok,true);
  const afterCompleted = (await openRuntime(storage).request("get-state")).settings;
  assert.equal(afterCompleted.dotsAutoSummary,false);
  assert.equal(afterCompleted.dotsCollapseCompleted,false);
  assert.equal(afterCompleted.menuLinks,false);
  assert.equal(afterCompleted.pasteTextThreshold,2500);
  assert.equal(afterCompleted.zipAutoMode,false);
  const popup = await openPopup(()=>snapshot(afterCompleted));
  assert.equal(popup.element("dotsAutoSummary").checked,false);
  assert.equal(popup.element("dotsCollapseCompleted").checked,false);
});

test("reload safety protects pending text, files and generating responses without returning contents", async () => {
  const storage = makeStorage(), files = [{files:[]}];
  let processing = false, draftChip = false;
  const root = {querySelector:() => draftChip ? {} : null};
  const editors = [{value:"",closest:selector => selector === "form" ? root : null}];
  const document = {
    querySelectorAll(selector) {
      if (selector.startsWith("textarea")) return editors;
      if (selector === 'input[type="file"]') return files;
      return [];
    },
    querySelector(selector) {return processing || selector.includes("attachment") ? {} : null;}
  };
  const runtime = openRuntime(storage,{document});
  const status = async expected => {
    const result = await runtime.request("reload-safety");
    assert.equal(result.ok,true);
    assert.equal(result.status,expected);
    assert.deepEqual(Object.keys(result),["ok","status"]);
  };
  await status("unknown");
  editors[0].value = "private draft";
  await status("busy");
  editors[0].value = "";
  files[0].files = [{name:"private attachment"}];
  await status("busy");
  files[0].files = [];
  draftChip = true;
  await status("busy");
  draftChip = false;
  processing = true;
  await status("busy");
  assert.equal(storage.writes,0);
});

test("new optional features are off on legacy settings and preserve transactional preference semantics", async () => {
  const storage=makeStorage({screenOptimization:true,zipAutoMode:true});
  const runtime=openRuntime(storage);
  await runtime.ready;
  const request=(type, values)=>runtime.request(type,values);
  assert.equal((await request("get-state")).settings.dictationTextDefault,false);
  assert.equal((await request("get-state")).settings.splitLongImageZip,false);
  assert.equal(runtime.attachment().splitLongImageZip,false);
  assert.equal((await request("diagnostic-snapshot")).dictationText,"disabled");
  assert.equal((await request("patch-settings",{patch:{splitLongImageZip:true,dictationTextDefault:true}})).ok,true);
  assert.equal(runtime.attachment().splitLongImageZip,true);
  assert.equal((await request("export-state")).state.settings.dictationTextDefault,true);
  assert.equal((await request("patch-settings",{patch:{splitLongImageZip:"false"}})).settings.splitLongImageZip,true);
  assert.equal((await request("reset-settings")).settings.dictationTextDefault,false);
  assert.equal(runtime.attachment().splitLongImageZip,false);
});
