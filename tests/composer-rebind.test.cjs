const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../src/tweaks.js"), "utf8");

function lifecycleHarness(source) {
  const start = source.indexOf("  function stopComposerLifecycleObserver(");
  const end = source.indexOf("  function refreshScopedMutationRoots(",start);
  assert.ok(start >= 0 && end > start);
  const microtasks=[], calls=[];
  const document={body:{}};
  let currentRoot={isConnected:true};
  let surface="unknown", project=true;
  class Observer {
    constructor(callback){this.callback=callback;this.disconnected=false;}
    observe(root){this.root=root;}
    disconnect(){this.disconnected=true;}
  }
  const api=new Function("document","MutationObserver","queueMicrotask","composerLifecycleCandidate","isChatSurface","isProjectLanding","refreshSurface","ensureComposerControls","refreshScopedMutationRoots","mutationsMayChangeComposer",
    `let composerLifecycleObserver=null, composerLifecycleRoot=null, currentSurface='unknown';\n`+source.slice(start,end)+
    `\nreturn {refreshComposerLifecycleObserver, stopComposerLifecycleObserver, setSurface(s){currentSurface=s;}, getObserver(){return composerLifecycleObserver;}};`)(
      document,Observer,fn=>microtasks.push(fn),()=>currentRoot,()=>surface==="chat",()=>project,
      reason=>calls.push(reason),()=>calls.push("controls"),()=>{},()=>true);
  return {api,calls,microtasks,
    mount(nextProject, nextSurface="unknown") {
      currentRoot={isConnected:true};project=nextProject;surface=nextSurface;api.setSurface(nextSurface);
      api.refreshComposerLifecycleObserver();return currentRoot;
    },
    drain(){while(microtasks.length)microtasks.shift()();}
  };
}

test("rebinding a composer observer reconciles both project and ordinary Chat without waiting for another mutation",()=>{
  const h=lifecycleHarness(source);
  h.mount(true);h.drain();
  assert.equal(h.calls.filter(x=>x==="controls").length,1);
  h.mount(false);h.drain();
  assert.equal(h.calls.filter(x=>x==="controls").length,2);
  h.api.refreshComposerLifecycleObserver();h.drain();
  assert.equal(h.calls.filter(x=>x==="controls").length,2);
});

test("a superseded or disconnected composer observer cannot reconcile stale controls",()=>{
  const h=lifecycleHarness(source);
  h.mount(true);
  const old=h.api.getObserver();
  h.mount(false);
  assert.equal(old.disconnected,true);
  h.drain();
  assert.equal(h.calls.filter(x=>x==="controls").length,1);
  h.mount(true);h.api.stopComposerLifecycleObserver();h.drain();
  assert.equal(h.calls.filter(x=>x==="controls").length,1);
  h.mount(false,"work");h.drain();
  assert.equal(h.calls.filter(x=>x==="controls").length,1);
});

test("composer text-only mutations do not trigger structural rediscovery",()=>{
  const start=source.indexOf("  function mutationsMayChangeComposer(");
  const end=source.indexOf("  // Watch navigation",start);
  assert.ok(start>=0&&end>start);
  const predicate=new Function("isOwnedNode",source.slice(start,end)+"\nreturn mutationsMayChangeComposer;")(()=>false);
  const host={nodeType:1,closest(selector){return selector.includes("form[data-chatgpt-composer]")?this:null;}};
  const text={nodeType:3,parentElement:host},element={nodeType:1};
  assert.equal(predicate([{type:"childList",target:host,addedNodes:[text],removedNodes:[]}]),false);
  assert.equal(predicate([{type:"childList",target:host,addedNodes:[],removedNodes:[text]}]),false);
  assert.equal(predicate([{type:"childList",target:host,addedNodes:[element],removedNodes:[]}]),true);
  assert.equal(predicate([{type:"attributes",target:host}]),true);
});

function surfaceHarness(source) {
  const extract=(name,next)=>{
    const a=source.indexOf("  function "+name+"("),b=source.indexOf("  function "+next+"(",a);
    assert.ok(a>=0&&b>a);
    return source.slice(a,b);
  };
  const queue=[],frames=[],timers=new Map(),published=[];
  const evidence={mode:null,route:null,active:null,nav:null,shell:null}, location={pathname:"/c/fixture"};
  let serial=0, dictationResets=0;
  const h=new Function("evidence","location","document","publishSurfaceState","injectStyles","applyAll","deactivateChatFeatures","refreshComposerLifecycleObserver","refreshScopedMutationRoots","queueMicrotask","requestAnimationFrame","setTimeout","clearTimeout","performance","stopDictationAttempt",
    "let currentSurface='unknown', pendingSurfaceRequest=null, surfaceTransitionTimer=0, surfaceSettleTimer=0;\n"+
    "const surfaceFromComposerModeGroup=()=>evidence.mode,surfaceFromRoute=()=>evidence.route,activeSurfaceFromDom=()=>evidence.active,surfaceFromConversationNav=()=>evidence.nav,surfaceFromComposerShell=()=>evidence.shell;\n"+
    extract("detectSurface","isChatSurface")+extract("setSurface","injectStyles")+
    "\nreturn {detectSurface,refreshSurface,beginSurfaceTransition,scheduleSurfaceSettle,current:()=>currentSurface};")(
    evidence,location,{body:{}},(surface,bump)=>published.push([surface,bump]),()=>{},()=>{},()=>{},()=>{},()=>{},
    fn=>queue.push(fn),fn=>frames.push(fn),(fn,delay)=>{const id=++serial;timers.set(id,{fn,delay});return id;},id=>timers.delete(id),{now:()=>0},()=>{dictationResets++;});
  return {h,evidence,location,published,dictationResets:()=>dictationResets,drain(){while(queue.length)queue.shift()();while(frames.length)frames.shift()();},
    tick(delay){for(const [id,t] of [...timers])if(t.delay===delay){timers.delete(id);t.fn();}}};
}

test("surface detection preserves precedence and never guesses Chat without evidence",()=>{
  const {h,evidence,location}=surfaceHarness(source);
  assert.equal(h.detectSurface(),"unknown");
  evidence.shell="chat";assert.equal(h.detectSurface(),"chat");
  evidence.nav="work";assert.equal(h.detectSurface(),"work");
  evidence.active="chat";assert.equal(h.detectSurface(),"chat");
  evidence.route="work";assert.equal(h.detectSurface(),"work");
  evidence.mode="chat";assert.equal(h.detectSurface(),"chat");
  location.pathname="/dots";assert.equal(h.detectSurface(),"work");
});

test("trusted mode switch ignores stale navigation and fails closed on timeout",()=>{
  const {h,evidence,drain,tick,dictationResets}=surfaceHarness(source);
  evidence.nav="chat";h.refreshSurface();assert.equal(h.current(),"chat");
  h.beginSurfaceTransition("work");drain();assert.equal(h.current(),"unknown");
  evidence.mode="work";h.refreshSurface();assert.equal(h.current(),"work");
  tick(2500);assert.equal(h.current(),"work");
  assert.equal(dictationResets(),3,"each actual surface change retires the recording attempt");
  evidence.mode=null;h.beginSurfaceTransition("chat");drain();tick(2500);
  assert.equal(h.current(),"unknown");
  h.refreshSurface();assert.equal(h.current(),"chat");
});

test("delayed surface settle rechecks evidence after 220 ms without Chat fallback",()=>{
  const {h,evidence,tick}=surfaceHarness(source);
  evidence.shell="chat";h.scheduleSurfaceSettle();tick(219);assert.equal(h.current(),"unknown");
  tick(220);assert.equal(h.current(),"chat");
  evidence.shell=null;h.scheduleSurfaceSettle();tick(220);assert.equal(h.current(),"unknown");
});
