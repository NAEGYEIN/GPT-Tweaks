const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../src/tweaks.js"), "utf8");

function openLinks() {
  let hit, chat = true, time = 0, candidates = [];
  const opened = [], nodes = [], styles = new Map();
  const settings = {newChatLink:true,menuLinks:true,wideChat:true,chatMaxWidth:1400};
  function node(tagName, attributes = {}, parent = null) {
    const a = {...attributes};
    const n = {tagName,isConnected:true,style:{},listeners:{},clicks:0,parentElement:parent,
      id:a.id||"",getAttribute(k){return a[k]??null;},setAttribute(k,v){a[k]=String(v);},removeAttribute(k){delete a[k];},
      matches(s){return (s==="button"||s==='a,button,[role="menuitem"]')?tagName==="BUTTON":s==="a[href]"?tagName==="A"&&!!a.href:false;},
      closest(s){
        if(s==="a[href]")return this.matches(s)?this:null;
        if(s==="button[aria-label]")return tagName==="BUTTON"&&a["aria-label"]?this:null;
        if(s.includes("data-app-action-sidebar-project-row"))return this.row||null;
        if(s==="nav")return this.nav||null;
        if(s==='[data-app-action-sidebar-section-toggle]')return a["data-app-action-sidebar-section-toggle"]!==undefined?this:null;
        if(s==='[data-explore-row]'||s==='[data-explore-row="destination"]')return this.exploreRow||null;
        if(s==='[data-slot="popover-content"]')return this.menu||null;
        if(s.includes('[role="menu"]'))return this.menu||null;
        return null;
      },
      contains(other){return other===this||other.parentElement===this;},
      getBoundingClientRect(){return this.rect||{width:100,height:30,left:0,top:0,right:100,bottom:30};},
      addEventListener(k,fn){this.listeners[k]=fn;},
      click(){this.clicks++;},
      remove(){this.isConnected=false;styles.delete(this.id);}
    };
    nodes.push(n);return n;
  }
  const document={
    createElement(tag){return node(tag.toUpperCase());},
    body:{appendChild(n){styles.set(n.id,n);}},
    head:{appendChild(n){styles.set(n.id,n);}},
    getElementById(id){return styles.get(id)||null;},
    querySelectorAll(s){return nodes.filter(n=>n.isConnected&&n.getAttribute("data-cgpui-project-draggable")==="1");},
    elementsFromPoint(){return hit||[];}
  };
  class URL {
    constructor(value,base){this.href=value.startsWith("https:")?value:base.replace(/\/$/,"")+value;this.protocol="https:";}
  }
  const window={open(...args){opened.push(args);}};
  const a=source.indexOf("  function applyWideLayout("), b=source.indexOf("  function injectStyles()",a);
  const c=source.indexOf("  function ensureNewChatOverlay()"),d=source.indexOf(" function menuText(",c);
  const e=source.indexOf(" function usableMenuHref("),f=source.indexOf(" function positionMenuOverlay(",e);
  assert.ok(a>=0&&b>a&&c>=0&&d>c&&e>=0&&f>e);
  const menuStart=source.indexOf("  const MENU_LINKS = ["),menuEnd=source.indexOf("  let currentSurface",menuStart);
  const menuTextStart=source.indexOf(" function menuText("),menuTextEnd=source.indexOf(" function menuCandidates(",menuTextStart);
  const menuLogicStart=source.indexOf(" function isMenuLocation("),menuLogicEnd=source.indexOf("  const SCREEN_TURN_SELECTOR",menuLogicStart);
  const textStart=source.indexOf("  function textOf("),textEnd=source.indexOf("  function debounce(",textStart);
  assert.ok(menuStart>=0&&menuEnd>menuStart&&menuTextStart>=0&&menuTextEnd>menuTextStart&&menuLogicStart>=0&&menuLogicEnd>menuLogicStart&&textStart>=0&&textEnd>textStart);
  const api=new Function("APP","state","isChatSurface","document","getComputedStyle","window","location","URL","performance","NAV_SELECTOR","innerWidth","innerHeight","menuCandidates",
    "let overlayTarget=null,lastProjectMiddleOpen=null;\n"+source.slice(a,b)+source.slice(c,d)+source.slice(menuStart,menuEnd)+source.slice(textStart,textEnd)+source.slice(menuTextStart,menuTextEnd)+source.slice(menuLogicStart,menuLogicEnd)+
    "\nreturn {ensureMenuOverlays,applyWideLayout,markProjectChatButton,clearProjectChatButtons,openProjectChatInNewTab,suppressDuplicateProjectAuxClick,bindOverlayGestures:typeof bindOverlayGestures==='function'?bindOverlayGestures:null};")(
    "cgpui",{settings},()=>chat,document,()=>({display:"block",visibility:"visible",opacity:"1"}),window,{origin:"https://chatgpt.com",href:"https://chatgpt.com/"},URL,{now:()=>time},"nav",1200,900,()=>candidates
  );
  function project(draggable){
    const attrs={"aria-label":"New chat"};
    if(draggable!==undefined)attrs.draggable=draggable;
    const button=node("BUTTON",attrs);
    button.row=node("DIV",{"data-app-action-sidebar-project-id":"g-p-demo"});
    return button;
  }
  function gesture(target,opts={}){
    return {type:"click",button:0,detail:1,clientX:20,clientY:10,target,prevented:false,stopped:false,
      preventDefault(){this.prevented=true;},stopImmediatePropagation(){this.stopped=true;},...opts};
  }
  return {api,node,project,gesture,settings,styles,opened,setChat(v){chat=v;},setHit(v){hit=v;},setCandidates(v){candidates=v;},tick(v){time+=v;}};
}

test("ordinary overlay click invokes the native control; modified clicks retain link semantics",()=>{
  const r=openLinks(),overlay=r.node("A",{href:"/"}),target=r.node("BUTTON");
  assert.ok(r.api.bindOverlayGestures);
  r.setHit([overlay,target]);
  r.api.bindOverlayGestures(overlay,()=>target,()=>true);
  const plain=r.gesture(overlay);overlay.listeners.click(plain);
  assert.equal(target.clicks,1);assert.equal(plain.prevented,true);assert.equal(plain.stopped,true);
  const ctrl=r.gesture(overlay,{ctrlKey:true});overlay.listeners.click(ctrl);
  assert.equal(ctrl.prevented,false);assert.equal(target.clicks,1);
  for(const type of ["auxclick","contextmenu","dragstart"]){
    const e=r.gesture(overlay,{type,button:type==="auxclick"?1:2});overlay.listeners[type](e);
    assert.equal(e.prevented,false);
  }
});

test("stale overlay does not activate or navigate after native target moves, is replaced, or gains href",()=>{
  const r=openLinks(),overlay=r.node("A"),target=r.node("BUTTON"),other=r.node("BUTTON");
  assert.ok(r.api.bindOverlayGestures);
  r.api.bindOverlayGestures(overlay,()=>target,()=>true);
  r.setHit([overlay,other]);
  const e=r.gesture(overlay,{ctrlKey:true});overlay.listeners.click(e);
  assert.equal(e.prevented,true);assert.equal(target.clicks,0);
  r.setHit([overlay,target]);target.isConnected=false;
  const right=r.gesture(overlay,{type:"contextmenu",button:2});overlay.listeners.contextmenu(right);
  assert.equal(right.prevented,true);
});

test("project draggable restores original absent, false and true attributes",()=>{
  const r=openLinks();
  for(const original of [undefined,"false","true"]){
    const b=r.project(original);assert.equal(r.api.markProjectChatButton(b),true);
    assert.equal(b.getAttribute("draggable"),"true");
    r.api.clearProjectChatButtons();
    assert.equal(b.getAttribute("draggable"),original??null);
  }
});

test("project cleanup does not overwrite later native draggable changes",()=>{
  const r=openLinks(),b=r.project();
  r.api.markProjectChatButton(b);b.setAttribute("draggable","false");
  r.api.clearProjectChatButtons();assert.equal(b.getAttribute("draggable"),"false");
});

test("middle down and auxclick are deduplicated only for the same project destination",()=>{
  const r=openLinks(),b=r.project();
  assert.equal(r.api.openProjectChatInNewTab(r.gesture(b,{button:1}),"middle-down"),true);
  assert.equal(r.api.suppressDuplicateProjectAuxClick(r.gesture(b,{button:1})),true);
  assert.equal(r.opened.length,1);
  r.api.openProjectChatInNewTab(r.gesture(b,{button:1}),"middle-down");
  b.row.setAttribute("data-app-action-sidebar-project-id","g-p-other");
  assert.equal(r.api.suppressDuplicateProjectAuxClick(r.gesture(b,{button:1})),false);
  r.api.openProjectChatInNewTab(r.gesture(b,{button:1}),"middle-down");
  r.settings.newChatLink=false;
  assert.equal(r.api.suppressDuplicateProjectAuxClick(r.gesture(b,{button:1})),false);
});

test("wide layout is a pure CSS application, not an implicit settings mutation",()=>{
  const r=openLinks();r.settings.chatMaxWidth=5000;r.api.applyWideLayout();
  const css=r.styles.get("cgpui-wide-style").textContent;
  assert.match(css,/max-width: 1200px/);
  assert.match(css,/@media \(min-width: 768px\)/);
  assert.match(css,/\[data-message-author-role="user"\] \.user-message-bubble-color/);
  assert.match(css,/min-inline-size: 50%/);
  assert.match(css,/max-inline-size: 70%/);
  assert.doesNotMatch(css,/5000px/);
  r.settings.wideChat=false;r.api.applyWideLayout();assert.equal(r.styles.size,0);
  r.settings.wideChat=true;r.setChat(false);r.api.applyWideLayout();assert.equal(r.styles.size,0);
});

// Same overlay contract for a pinned icon and the portalled explore-menu entry.
test("Projects menu opens /projects through the existing native-link overlay in both locations",()=>{
  const r=openLinks();
  const pinned=r.node("BUTTON",{"aria-label":"프로젝트"});pinned.nav={};
  const menu=r.node("BUTTON");menu.textContent="Projects";menu.menu={};
  for(const target of [pinned,menu]){
    r.setCandidates([target]);r.api.ensureMenuOverlays();
    const overlay=r.styles.get("cgpui-menu-overlay-projects");
    assert.ok(overlay);assert.equal(overlay.href,"https://chatgpt.com/projects");
    assert.equal(overlay.style.display,"block");
    r.setHit([overlay,target]);
    const plain=r.gesture(overlay);overlay.listeners.click(plain);
    assert.equal(target.clicks,1);assert.equal(plain.prevented,true);
    const ctrl=r.gesture(overlay,{ctrlKey:true});overlay.listeners.click(ctrl);
    assert.equal(ctrl.prevented,false);assert.equal(target.clicks,1);
    for(const type of ["auxclick","contextmenu"]){
      const e=r.gesture(overlay,{type,button:type==="auxclick"?1:2});
      overlay.listeners[type](e);assert.equal(e.prevented,false);
    }
  }
  const native=r.node("A",{href:"/projects"});native.textContent="프로젝트";native.nav={};
  r.setCandidates([native]);r.api.ensureMenuOverlays();
  assert.equal(r.styles.get("cgpui-menu-overlay-projects").style.display,"none");
  r.setCandidates([pinned]);r.settings.menuLinks=false;r.api.ensureMenuOverlays();
  assert.equal(r.styles.get("cgpui-menu-overlay-projects").style.display,"none");
});

// Reproduce the observed simultaneous rail, section toggle and explore rows.
test("real navigation identity keeps pinned and explore destinations separate from section toggles and pin controls",()=>{
  const r=openLinks();
  const box=(left,top,width)=>({left,top,width,height:36,right:left+width,bottom:top+36});
  const decoy=r.node("BUTTON",{"data-app-action-sidebar-section-toggle":""});
  decoy.textContent="프로젝트";decoy.nav={};decoy.rect=box(64,604,193);
  const pairs=[];
  for(const [id,label,top] of [["projects","프로젝트",225],["images","이미지",261]]){
    const pinned=r.node("BUTTON",{"data-sidebar-destination":"builtin:"+id});
    pinned.textContent=label;pinned.nav={};pinned.rect=box(8,top+51,36);
    const item=r.node("BUTTON",{id:"fixture-builtin:"+id});
    item.textContent=label;item.menu={};item.rect=box(60,top,184);
    item.exploreRow=r.node("DIV",{"data-explore-row":"destination","aria-labelledby":item.id});
    const pin=r.node("BUTTON",{"aria-label":label});pin.exploreRow=item.exploreRow;pin.menu={};pin.rect=box(244,top,36);
    pairs.push({id,pinned,item,pin});
  }
  r.setCandidates([decoy,...pairs.flatMap(p=>[p.pinned,p.item,p.pin])]);r.api.ensureMenuOverlays();
  for(const {id,pinned,item} of pairs){
    const links=[...r.styles.values()].filter(n=>n.id?.startsWith("cgpui-menu-overlay-"+id)&&n.style.display==="block");
    assert.equal(links.length,2);
    for(const target of [pinned,item]){
      const link=links.find(n=>n.style.left===target.rect.left+"px"&&n.style.top===target.rect.top+"px");
      assert.ok(link);assert.equal(link.href,"https://chatgpt.com/"+id);
      r.setHit([link,target]);const plain=r.gesture(link);link.listeners.click(plain);
      assert.equal(target.clicks,1);assert.equal(plain.prevented,true);
      const modified=r.gesture(link,{ctrlKey:true});link.listeners.click(modified);
      assert.equal(modified.prevented,false);
    }
  }
  assert.equal(decoy.clicks,0);
  r.setCandidates([decoy,...pairs.map(p=>p.pinned)]);r.api.ensureMenuOverlays();
  for(const {id,pinned} of pairs){
    const link=r.styles.get("cgpui-menu-overlay-"+id);
    assert.equal(link.style.left,pinned.rect.left+"px");assert.equal(link.style.display,"block");
    assert.equal(r.styles.has("cgpui-menu-overlay-"+id+"-2"),false);
  }
  r.setCandidates([decoy]);r.api.ensureMenuOverlays();
  assert.equal(r.styles.get("cgpui-menu-overlay-projects").style.display,"none");
});


test("Space destination uses the observed suggested-tab URL for every current sidebar button",()=>{
  const r=openLinks();
  const box=(left,top)=>({left,top,width:36,height:36,right:left+36,bottom:top+36});
  const collapsed=r.node("BUTTON",{"data-sidebar-destination":"builtin:space","aria-label":"스페이스"});
  collapsed.nav={};collapsed.rect=box(8,120);
  const expanded=r.node("BUTTON",{"data-sidebar-destination":"builtin:space"});
  expanded.textContent="Space";expanded.nav={};expanded.rect=box(56,120);
  r.setCandidates([collapsed,expanded]);r.api.ensureMenuOverlays();
  const links=[...r.styles.values()].filter(n=>n.id?.startsWith("cgpui-menu-overlay-space")&&n.style.display==="block");
  assert.equal(links.length,2);
  for(const target of [collapsed,expanded]){
    const link=links.find(n=>n.style.left===target.rect.left+"px"&&n.style.top===target.rect.top+"px");
    assert.ok(link);assert.equal(link.href,"https://chatgpt.com/space?tab=suggested");
    r.setHit([link,target]);
    const plain=r.gesture(link);link.listeners.click(plain);
    assert.equal(target.clicks,1);assert.equal(plain.prevented,true);
    const modified=r.gesture(link,{ctrlKey:true});link.listeners.click(modified);
    assert.equal(modified.prevented,false);
    const middle=r.gesture(link,{type:"auxclick",button:1});link.listeners.auxclick(middle);
    assert.equal(middle.prevented,false);
  }
});


test("browser layout keeps user bubble between half and seventy percent of the thread column", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in dedicated Chromium browser gate"
},async()=>{
  const {chromium}=require("playwright");
  const b=await chromium.launch({channel:"chromium",headless:true});
  try {
    const p=await b.newPage({viewport:{width:1440,height:700}});
    const f=openLinks();f.api.applyWideLayout();
    await p.setContent(`<style>body{margin:0}#thread{width:100%}.native{width:800px;max-width:100%}.row{display:flex;justify-content:flex-end}.user-message-bubble-color{width:max-content}</style>
    <style>${f.styles.get("cgpui-wide-style").textContent}</style>
    <main id="thread"><article><div><div class="thread-content-max-width native">
    <div class="row" data-message-author-role="user"><div id="short" class="user-message-bubble-color">짧은 질문</div></div>
    <div class="row" data-message-author-role="user"><div id="long" class="user-message-bubble-color">${"길게".repeat(500)}</div></div>
    <div data-message-author-role="assistant"><span id="assistant" class="user-message-bubble-color">답변</span></div>
    </div></div></article></main>`);
    const measure=()=>p.evaluate(()=>{
      const rect=s=>document.querySelector(s).getBoundingClientRect();
      return {column:rect(".native").width,short:rect("#short").width,long:rect("#long").width,
        userAligned: rect("#short").right===rect(".native").right, assistantAligned: rect("#assistant").left===rect(".native").left,
        overflow:document.documentElement.scrollWidth>innerWidth};
    });
    assert.deepEqual(await measure(),{column:1200,short:600,long:840,userAligned:true,assistantAligned:true,overflow:false});
    await p.setViewportSize({width:769,height:700});
    const narrow=await measure();
    assert.equal(narrow.column,769);
    assert.ok(Math.abs(narrow.short-769*.5)<1 && Math.abs(narrow.long-769*.7)<1);
    assert.equal(narrow.overflow,false);
    await p.setViewportSize({width:767,height:700});
    assert.ok((await measure()).short<100);
  }finally{await b.close();}
});
