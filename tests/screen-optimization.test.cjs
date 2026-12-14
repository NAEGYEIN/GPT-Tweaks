const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../src/tweaks.js"), "utf8");

function openScreen(count = 1000) {
  const first = source.indexOf("  const optimizedTurnHeights = new WeakMap();");
  const start = first >= 0 ? first : source.indexOf("  const SCREEN_TURN_SELECTOR =");
  const end = source.indexOf("  let rootMutationObserver = null;", start);
  assert.ok(start >= 0 && end > start);
  const metrics = {heightReads:0, inlineWrites:0, inlineRemoves:0, fullScans:0, markerWrites:0};
  const timers = new Map(), events = {}, observers = [], styles = new Map();
  let sequence = 0, selection = null;
  const settings = {screenOptimization:true};
  let chat = true;
  function makeNode(tag, parent, named = false) {
    const attrs = new Map();
    const node = {
      nodeType:1, tagName:tag, parentElement:parent, isConnected:true, named, children:[],
      style: {
        get contentVisibility(){return this.cv || "";},
        set contentVisibility(value){metrics.inlineWrites++;this.cv=value;},
        get containIntrinsicSize(){return this.cis || "";},
        set containIntrinsicSize(value){metrics.inlineWrites++;this.cis=value;},
        removeProperty(name){metrics.inlineRemoves++;if(name==="content-visibility")this.cv="";if(name==="contain-intrinsic-size")this.cis="";}
      },
      getBoundingClientRect(){metrics.heightReads++;return {height:260};},
      contains(other){for(let p=other;p;p=p.parentElement)if(p===this)return true;return false;},
      matches(selector){
        if(selector.includes("conversation-turn-")&&this.named)return true;
        if(selector.includes("article")&&tag==="ARTICLE")return true;
        if(selector==="video,audio"&&(tag==="VIDEO"||tag==="AUDIO"))return true;
        if(selector==="#thread"&&tag==="THREAD")return true;
        return false;
      },
      closest(selector){for(let p=this;p;p=p.parentElement)if(p.matches(selector))return p;return null;},
      querySelectorAll(selector){
        const results=[];
        function walk(n){for(const c of n.children){if(c.matches(selector))results.push(c);walk(c);}}
        walk(this);
        if(tag==="THREAD"&&(selector.includes("conversation-turn-")||selector==="article"))metrics.fullScans++;
        return results;
      },
      querySelector(selector){return this.querySelectorAll(selector)[0]||null;},
      getAttribute(name){return attrs.get(name)||null;},
      hasAttribute(name){return attrs.has(name);},
      setAttribute(name,value){metrics.markerWrites++;attrs.set(name,String(value));},
      removeAttribute(name){attrs.delete(name);},
      remove(){this.isConnected=false;if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(x=>x!==this);}
    };
    if(parent)parent.children.push(node);
    return node;
  }
  const html=makeNode("HTML",null),body=makeNode("BODY",html);
  let thread=makeNode("THREAD",body);
  let turns=Array.from({length:count},()=>makeNode("ARTICLE",thread,true));
  const document={
    documentElement:html,body,activeElement:body,visibilityState:"visible",
    head:{appendChild(style){styles.set(style.id,style);}},
    createElement(){return {id:"",textContent:"",remove(){styles.delete(this.id);}};},
    getElementById(id){return styles.get(id)||null;},
    querySelector(selector){return selector==="#thread"?thread:null;},
    querySelectorAll(selector){return selector.includes("screen-optimized")?turns.filter(t=>t.getAttribute("data-cgpui-screen-optimized")==="1"):[];},
    getSelection(){return selection;},
    addEventListener(type,fn){events[type]=fn;}
  };
  class MutationObserver {
    constructor(fn){this.fn=fn;this.observed=[];this.disconnected=false;observers.push(this);}
    observe(target,options){this.observed.push({target,options});}
    disconnect(){this.disconnected=true;}
  }
  const setTimeout=(fn,delay)=>{timers.set(++sequence,{fn,delay});return sequence;};
  const clearTimeout=id=>timers.delete(id);
  const api=new Function("APP","state","isChatSurface","document","MutationObserver","setTimeout","clearTimeout",
    source.slice(start,end)+"\nreturn {syncScreenOptimization,processScreenOptimizationMutations,installScreenOptimizationInteractionHooks};")(
    "cgpui",{settings},()=>chat,document,MutationObserver,setTimeout,clearTimeout);
  api.installScreenOptimizationInteractionHooks();
  function drain(){for(let n=0;timers.size&&n<20;n++){const [id,t]=timers.entries().next().value;timers.delete(id);t.fn();}assert.equal(timers.size,0);}
  function emit(target,addedNodes=[],removedNodes=[]){api.processScreenOptimizationMutations([{type:"childList",target,addedNodes,removedNodes}]);}
  function addTurn(){const t=makeNode("ARTICLE",thread,true);turns.push(t);emit(thread,[t]);return t;}
  function setSelection(active){selection=active?{isCollapsed:false,rangeCount:1,anchorNode:turns[0],focusNode:turns[0]}:null;events.selectionchange?.();}
  function setOuterSelection(intersects){
    const before=makeNode("DIV",body),after=makeNode("DIV",body);
    selection={isCollapsed:false,rangeCount:1,anchorNode:before,focusNode:after,
      getRangeAt:()=>({intersectsNode:node=>node===thread&&intersects})};
    events.selectionchange?.();
  }
  function switchThread(){
    const previous=thread;previous.isConnected=false;previous.remove();
    thread=makeNode("THREAD",body);turns=Array.from({length:3},()=>makeNode("ARTICLE",thread,true));
    emit(body,[thread],[previous]);
    return previous;
  }
  return {api,metrics,document,settings,events,observers,styles,timers,drain,emit,addTurn,setSelection,setOuterSelection,switchThread,makeNode,
    setChat(v){chat=v;api.syncScreenOptimization();},turns:()=>turns,thread:()=>thread};
}
const marked = t => t.getAttribute("data-cgpui-screen-optimized")==="1";
function mount(r){r.api.syncScreenOptimization();r.drain();}

test("1000 turns: no synchronous turn-height reads or inline style writes",()=>{
  const r=openScreen();
  mount(r);
  assert.equal(r.turns().filter(marked).length,999);
  assert.equal(r.metrics.heightReads,0);
  assert.equal(r.metrics.inlineWrites,0);
  assert.equal(r.metrics.inlineRemoves,0);
  assert.ok(r.styles.get("cgpui-screen-style").textContent.includes("contain-intrinsic-block-size:auto 240px"));
});

test("historical text changes and latest streaming do not rescan or remeasure turns",()=>{
  const r=openScreen(10);mount(r);
  const before={...r.metrics};
  for(let i=0;i<100;i++){
    r.emit(r.turns()[1],[{nodeType:3}]);
    r.emit(r.turns().at(-1),[{nodeType:3}]);
  }
  r.drain();
  assert.equal(r.metrics.fullScans,before.fullScans);
  assert.equal(r.metrics.heightReads,before.heightReads);
  assert.equal(r.metrics.markerWrites,before.markerWrites);
});

test("appending a turn promotes only the former last turn",()=>{
  const r=openScreen(10);mount(r);
  const before={...r.metrics},last=r.turns().at(-1),fresh=r.addTurn();
  r.drain();
  assert.equal(marked(last),true);
  assert.equal(marked(fresh),false);
  assert.equal(r.turns().filter(marked).length,10);
  assert.equal(r.metrics.fullScans-before.fullScans,1);
  assert.equal(r.metrics.markerWrites-before.markerWrites,1);
});

test("OFF and Work remove owned marks and stylesheet, preserving native inline styles",()=>{
  const r=openScreen(5);const turn=r.turns()[0];turn.style.cv="visible";turn.style.cis="auto 77px";mount(r);
  r.settings.screenOptimization=false;r.api.syncScreenOptimization();
  assert.equal(r.turns().filter(marked).length,0);
  assert.equal(r.styles.size,0);
  assert.equal(turn.style.cv,"visible");assert.equal(turn.style.cis,"auto 77px");
  r.settings.screenOptimization=true;mount(r);r.setChat(false);
  assert.equal(r.turns().filter(marked).length,0);
  assert.equal(r.styles.size,0);
});

test("selection suspends and restores optimization with latest turn exempt",()=>{
  const r=openScreen(5);mount(r);r.setSelection(true);
  assert.equal(r.turns().filter(marked).length,0);
  assert.equal(r.styles.size,0);
  r.setSelection(false);r.drain();
  assert.equal(r.turns().filter(marked).length,4);
  assert.equal(marked(r.turns().at(-1)),false);
});

test("playing media in a historical turn opts out and pause restores CSS eligibility",()=>{
  const r=openScreen(5);mount(r);
  const turn=r.turns()[1],media=r.makeNode("VIDEO",turn);
  media.paused=false;media.ended=false;r.emit(turn,[media]);
  assert.equal(turn.getAttribute("data-cgpui-screen-media-active"),"1");
  media.paused=true;r.events.pause?.({target:media});
  assert.equal(turn.getAttribute("data-cgpui-screen-media-active"),null);
  media.paused=false;r.events.play?.({target:media});
  assert.equal(turn.getAttribute("data-cgpui-screen-media-active"),"1");
  media.remove();r.emit(turn,[],[media]);
  assert.equal(turn.getAttribute("data-cgpui-screen-media-active"),null);
});

test("hidden tab pauses scans and resumes with newly appended turns",()=>{
  const r=openScreen(5);mount(r);
  r.document.visibilityState="hidden";r.events.visibilitychange?.();
  const before=r.metrics.fullScans;
  r.addTurn();r.drain();assert.equal(r.metrics.fullScans,before);
  assert.ok(r.observers.at(-1).disconnected);
  r.document.visibilityState="visible";r.events.visibilitychange?.();r.drain();
  assert.equal(r.turns().filter(marked).length,5);
  assert.equal(marked(r.turns().at(-1)),false);
});

test("replaced thread releases old owned marks and observes the replacement",()=>{
  const r=openScreen(5);mount(r);const old=r.turns().slice();
  r.switchThread();r.drain();
  assert.equal(old.filter(marked).length,0);
  assert.equal(r.turns().filter(marked).length,2);
  assert.equal(r.observers.at(-1).observed[0].target,r.thread());
});

test("selection crossing the whole thread suspends optimization even with both endpoints outside",()=>{
  const r=openScreen(5);mount(r);
  r.setOuterSelection(false);
  assert.equal(r.turns().filter(marked).length,4);
  r.setOuterSelection(true);
  assert.equal(r.turns().filter(marked).length,0);
  assert.equal(r.styles.size,0);
  r.setSelection(false);r.drain();
  assert.equal(r.turns().filter(marked).length,4);
  assert.equal(marked(r.turns().at(-1)),false);
});


test("OFF and Work resume from cleared selection without visibility events",()=>{
  for(const leave of ["off","work"]){
    const r=openScreen(5);mount(r);r.setSelection(true);
    r.events.pointerdown({button:0,target:r.turns()[0]});
    if(leave==="off"){r.settings.screenOptimization=false;mount(r);}
    else r.setChat(false);
    r.setSelection(false);
    if(leave==="off"){r.settings.screenOptimization=true;mount(r);}
    else {r.setChat(true);r.drain();}
    assert.equal(r.turns().filter(marked).length,4);
    assert.equal(marked(r.turns().at(-1)),false);
  }
});

test("selection begun outside enabled Chat prevents optimization on re-entry",()=>{
  for(const leave of ["off","work"]){
    const r=openScreen(5);mount(r);
    if(leave==="off"){r.settings.screenOptimization=false;mount(r);}
    else r.setChat(false);
    r.setSelection(true);
    if(leave==="off"){r.settings.screenOptimization=true;mount(r);}
    else {r.setChat(true);r.drain();}
    assert.equal(r.turns().filter(marked).length,0);
    r.setSelection(false);r.drain();
    assert.equal(r.turns().filter(marked).length,4);
    assert.equal(marked(r.turns().at(-1)),false);
  }
});
