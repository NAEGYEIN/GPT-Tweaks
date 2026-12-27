const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(root, "src/tweaks.js"), "utf8");
const block = source.slice(source.indexOf("  // Optional, review-only new-chat default:"),
  source.indexOf("  function startEarly() {"));

function eventBus() {
  const handlers = new Map();
  return {
    addEventListener(type, fn, opts) {
      const all = handlers.get(type) || new Set();
      all.add(fn);
      handlers.set(type, all);
      opts?.signal?.addEventListener("abort", () => all.delete(fn), {once:true});
    },
    fire(type, event) { for (const fn of [...(handlers.get(type) || [])]) fn(event); },
    count(types) { return types.reduce((sum,type) => sum + (handlers.get(type)?.size || 0), 0); }
  };
}

function makeFixture(options={}) {
  const {url="/", navigationType="navigate", enabled=true, work=false,
    draft="", selectedLevel=3, model="6.2 Sol", previousMessages=false,
    ambiguousPower=false, interrupt=false, initiallyOpen=false, attachments=false,
    temporary=false, wrongMenu=false} = options;
  const location = new URL(url,"https://chatgpt.com/");
  const words = ["","Instant","보통","높음"];
  let level = selectedLevel;
  let opened = initiallyOpen;
  let clicks = 0;
  let esc = 0;
  const keys = [];
  const nav = Object.assign(eventBus(),{currentEntry:{key:"initial"}});
  const window = Object.assign(eventBus(),{navigation:nav});
  const body = {};
  const editor = {
    isConnected:true, textContent:draft, closest:() => body, contains:() => false
  };
  const trigger = {
    id:"picker", type:"button", isConnected:true, contains:() => false,
    getAttribute(key) {
      return {"aria-label":"ChatGPT 모델 선택","aria-expanded":String(opened),"aria-controls":"native-picker"}[key] || null;
    },
    get innerText() {return model + " " + words[level];},
    click() {clicks++; opened = true;}
  };
  const host = {
    contains:node => node === editor,
    querySelectorAll:() => [trigger],
    querySelector:selector => attachments && selector.includes("attachment") ? {} : null
  };
  const power = {
    isConnected:true, getAttribute:() => "파워", matches:() => false, closest:() => null,
    dispatchEvent(event) {
      keys.push(event.key);
      if (interrupt) document.fire("keydown",{isTrusted:true});
      if (event.key === "ArrowLeft" && level > 1) level--;
    }
  };
  const status = {get innerText() {return words[level] + ", 5개 중 " + level + "번째.";}};
  const menu = {
    id:wrongMenu ? "unowned" : "native-picker", isConnected:true, contains:()=>false,
    textContent:"왼쪽 및 오른쪽 화살표 키로 파워를 조정하세요",
    getAttribute:key => key === "aria-label" ? "ChatGPT 모델 선택" : null,
    querySelectorAll:selector => selector.includes("menuitem") ? ambiguousPower ? [power,power] : [power] : [status],
    dispatchEvent(event) {if (event.key === "Escape") {esc++; opened = false;}}
  };
  const tempToggle = {getAttribute:key => key === "aria-label" ? "임시 채팅" : null};
  const document = Object.assign(eventBus(),{
    body,activeElement:body, visibilityState:"visible",
    querySelector:() => previousMessages ? {} : null,
    querySelectorAll:selector => selector === '[role="menu"]' ? opened ? [menu] : [] : temporary ? [tempToggle] : []
  });
  const performance = {now:global.performance.now.bind(global.performance), getEntriesByType:() => [{type:navigationType}]};
  const state = {settings:{newChatInstant:enabled}};
  const args = {
    location, window, document, performance, state, settingsReady:Promise.resolve(),
    textOf:node => String(node?.innerText ?? node?.textContent ?? "").trim(),
    visible:node => node?.isConnected, surfaceFromComposerModeGroup:() => work ? "work" : "chat",
    activeSurfaceFromDom:() => null, surfaceFromRoute:() => null, isChatSurface:() => !work,
    composerAnchor:() => editor, composerControlHost:() => host, refreshSurface:()=>{},
    isOwnedNode:()=>false, KeyboardEvent:class { constructor(_,props) {Object.assign(this,props);} }
  };
  const install = new Function(...Object.keys(args), block + " return installNewChatInstant;")(...Object.values(args));
  const snapshot = () => ({level, clicks, esc, keys, opened});
  return {window, document, nav, location, state, install, snapshot};
}

const settle = (ms=15) => new Promise(resolve => setTimeout(resolve,ms));
const cancelEvents = ["pointerdown","keydown","beforeinput","compositionstart"];

test("new ordinary chat can lower confirmed Sol High once via its owned power control",async () => {
  const f = makeFixture();
  f.install();
  await settle();
  assert.deepEqual(f.snapshot(),{level:1,clicks:1,esc:1,keys:["ArrowLeft","ArrowLeft"],opened:false});
  assert.equal(f.document.count(cancelEvents),0);
  f.nav.fire("currententrychange",{navigationType:"replace",from:{key:"initial",url:f.location.href}});
  await settle();
  assert.equal(f.snapshot().clicks,1);
});

test("new-chat Instant skips opt-out, reload/back, drafts, Work, projects, temporary chats and other model families",async () => {
  for (const options of [{enabled:false},{navigationType:"reload"},{navigationType:"back_forward"},
       {draft:"draft"},{work:true},{url:"/g/g-p-project"},{url:"/?temporary-chat=true"},
       {model:"6.3 Astra"},{previousMessages:true},{attachments:true},{temporary:true},
       {initiallyOpen:true},{selectedLevel:1}]) {
    const f = makeFixture(options);
    f.install();
    await settle(5);
    assert.equal(f.snapshot().clicks,0,JSON.stringify(options));
    f.document.fire("keydown",{isTrusted:true});
  }
});

test("native SPA New chat requires a trusted click and a distinct push entry",async () => {
  const f = makeFixture({url:"/c/sample"});
  f.install();
  const href = f.location.href;
  const button = {
    getAttribute:() => "새 채팅", closest:() => true, matches:() => false
  };
  f.document.fire("click",{isTrusted:true,button:0,target:{closest:() => button}});
  f.location.pathname = "/";
  f.nav.currentEntry = {key:"new-entry"};
  f.nav.fire("currententrychange",{navigationType:"push",from:{key:"initial",url:href}});
  await settle();
  assert.equal(f.snapshot().level,1);
  f.nav.fire("currententrychange",{navigationType:"push",from:{key:"initial",url:href}});
  await settle();
  assert.equal(f.snapshot().clicks,1);
});

test("trusted user interaction cancels in-flight changes; ambiguous power never gets key input",async () => {
  const before = makeFixture();
  before.install();
  before.document.fire("pointerdown",{isTrusted:true});
  await settle();
  assert.equal(before.snapshot().clicks,0);
  const during = makeFixture({interrupt:true});
  during.install();
  await settle();
  assert.deepEqual(during.snapshot().keys,["ArrowLeft"]);
  assert.equal(during.snapshot().esc,0);
  const ambiguous = makeFixture({ambiguousPower:true});
  ambiguous.install();
  await settle();
  assert.deepEqual(ambiguous.snapshot().keys,[]);
  assert.equal(ambiguous.snapshot().esc,1);
  assert.doesNotMatch(block,/MutationObserver|setInterval/);
});

test("separate experimental popup toggle stays off without opt-in",() => {
  assert.match(source,/newChatInstant:\s*false/);
  const html = fs.readFileSync(path.join(root,"popup/popup.html"),"utf8");
  const js = fs.readFileSync(path.join(root,"popup/popup.js"),"utf8");
  assert.match(html,/id="newChatInstant" type="checkbox"/);
  assert.match(js,/controls\.newChatInstant\.checked = settings\.newChatInstant === true/);
});

test("isolated Chromium entrypoint: fresh home and native New chat only", {
  skip: process.env.RUN_INSTANT_BROWSER !== "1" && "Run in dedicated Chromium browser gate",
  timeout:30000
}, async () => {
  const {chromium} = require("playwright");
  const browser = await chromium.launch({executablePath:process.env.INSTANT_CHROMIUM || "/usr/bin/chromium",
    headless:true,args:["--no-sandbox"]});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror",error => errors.push(error.message));
    const fixture = '<!doctype html><html><body><nav><a id="new" href="/">새 채팅</a></nav>' +
      '<main><div id="messages"></div><form data-chatgpt-composer><textarea id="prompt-textarea"></textarea>' +
      '<button type="button" data-testid="composer-plus-btn" aria-label="Add files and more">+</button>' +
      '<button id="picker" type="button" aria-label="ChatGPT 모델 선택" aria-haspopup="menu" aria-controls="effort" aria-expanded="false"></button></form></main>' +
      '<div id="effort" role="menu" aria-label="ChatGPT 모델 선택" hidden>' +
      '<button type="button" role="menuitem" aria-label="파워">파워</button>' +
      '<span role="status"></span><p>왼쪽 및 오른쪽 화살표 키로 파워를 조정하세요.</p></div>' +
      '<script>' +
      'const trigger=document.getElementById("picker"),menu=document.getElementById("effort"),control=menu.querySelector("button"), words=["","Instant","보통","높음"];' +
      'window.fixture={level:3,clicks:0,keys:[],set(next){this.level=next;trigger.textContent= "6.2 Sol "+words[next];menu.querySelector("[role=status]").textContent=words[next]+", 5개 중 "+next+"번째.";}};' +
      'window.fixture.set(3);' +
      'trigger.addEventListener("click",()=>{fixture.clicks++;menu.hidden=false;trigger.setAttribute("aria-expanded","true");});' +
      'control.addEventListener("keydown",e=>{if(e.key==="ArrowLeft"){fixture.keys.push(e.key);fixture.set(Math.max(1,fixture.level-1));}});' +
      'menu.addEventListener("keydown",e=>{if(e.key==="Escape"){menu.hidden=true;trigger.setAttribute("aria-expanded","false");}});' +
      'if(location.pathname.startsWith("/c/"))document.getElementById("messages").innerHTML="<div data-message-author-role=user>prior</div>";' +
      'document.getElementById("new").addEventListener("click",e=>{e.preventDefault();document.getElementById("messages").replaceChildren();history.pushState({},"","/");document.getElementById("prompt-textarea").focus();});' +
      '</script></body></html>';
    await context.route("https://fixture.invalid/**",route=>route.fulfill({contentType:"text/html; charset=utf-8",body:fixture}));
    await context.addInitScript({content:'localStorage.setItem("cgpui.settings.v1",JSON.stringify({newChatInstant:true}));\n'+source});
    await page.goto("https://fixture.invalid/");
    await page.waitForFunction(()=>window.fixture?.level===1);
    assert.deepEqual(await page.evaluate(()=>[fixture.clicks,fixture.keys]),[1,["ArrowLeft","ArrowLeft"]]);
    assert.equal(await page.locator("#picker").getAttribute("aria-expanded"),"false");
    await page.evaluate(()=>fixture.set(3));
    await page.reload();
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==="chat");
    assert.deepEqual(await page.evaluate(()=>[fixture.level,fixture.clicks]),[3,0]);
    await page.goto("https://fixture.invalid/c/old");
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==="chat");
    assert.deepEqual(await page.evaluate(()=>[fixture.level,fixture.clicks]),[3,0]);
    await page.locator("#new").click();
    await page.waitForFunction(()=>window.fixture?.level===1);
    assert.deepEqual(await page.evaluate(()=>[fixture.clicks,fixture.keys]),[1,["ArrowLeft","ArrowLeft"]]);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
});
