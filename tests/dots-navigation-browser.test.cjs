const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../src/tweaks.js"), "utf8");
const site = "https://chatgpt.com";
const fixture = `<!doctype html><meta charset="utf-8">
<nav aria-label="채팅 기록">
  <button id="new">새 채팅</button>
  <button id="scheduled" data-sidebar-destination="builtin:automations"><span>예약</span></button>
  <button id="section" data-app-action-sidebar-section-toggle>프로젝트</button>
  <button id="railed" data-sidebar-destination="builtin:projects">프로젝트</button>
  <button id="unknown">프로젝트</button>
  <button id="knownHref" data-href="/library">라이브러리</button>
  <button id="unsafeHref" data-href="https://example.invalid/projects">프로젝트</button>
  <button id="menuToggle" data-sidebar-destination="builtin:projects" aria-haspopup="menu">Toggle menu</button>
  <button id="disabled" data-sidebar-destination="builtin:projects" aria-disabled="true">Disabled</button>
  <a id="image" href="/images">이미지</a>
  <div data-app-action-sidebar-project-row data-app-action-sidebar-project-id="g-p-demo">
    <button id="project" aria-label="New chat in Demo">+</button><button id="pin" aria-label="Pin">Pin</button>
  </div>
</nav>
<div id="popup" role="dialog" data-slot="popover-content">
  <div data-explore-row="destination" aria-labelledby="fixture-builtin:projects">
    <button role="menuitem" id="fixture-builtin:projects">Projects</button>
    <button id="explorePin" aria-label="Projects">Pin</button>
  </div>
</div>
<main><button id="unrelated">새 채팅</button><textarea id="draft">not sent</textarea></main>
<script>
window.__ordinary = 0;
window.__opens = [];
const originalOpen = window.open;
window.open = function (...args) { window.__opens.push(args); return originalOpen.apply(this,args); };
document.querySelector('#new').onclick = () => window.__ordinary++;
</script><script src="/__tweaks-fixture.js"></script>`;

test("Dots navigation routes only supported gestures to the correct single tab", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in dedicated Chromium browser gate",
  timeout: 35000
}, async t => {
  const {chromium} = require("playwright");
  const browser = await chromium.launch({
    channel: "chromium", headless: true,
    ...(process.env.DOTS_NAV_CHROMIUM ? {executablePath: process.env.DOTS_NAV_CHROMIUM} : {})
  });
  async function openFixture(settings={}, initialPath="/dots/example") {
    const context = await browser.newContext();
    await context.addInitScript(initial => {
      localStorage.setItem("cgpui.settings.v1", JSON.stringify(initial));
    }, {newChatLink:true,menuLinks:true,screenOptimization:false,dotsAutoSummary:false,dotsCollapseCompleted:false,...settings});
    await context.route(site + "/**", route => {
      const pathname = new URL(route.request().url()).pathname;
      return route.fulfill(pathname === "/__tweaks-fixture.js"
        ? {contentType:"application/javascript",body:source}
        : {contentType:"text/html",body:fixture});
    });
    const page = await context.newPage();
    const started = page.waitForEvent("console",{predicate:m=>m.text().includes("[ChatGPT Tweaks] v0.10.0 started"),timeout:4000});
    await page.goto(site + initialPath);
    await started;
    return {context,page};
  }
  async function opensOnce(context,page,target,href,click) {
    const before = await page.evaluate(() => window.__opens.length);
    const originalUrl = page.url();
    const opened = context.waitForEvent("page",{timeout:1800});
    await page.locator(target).click(click);
    const tab = await opened;
    try {
      await tab.waitForURL(site+href,{timeout:1800});
      assert.equal(await page.evaluate(() => window.__opens.length),before+1);
      assert.deepEqual(await page.evaluate(() => window.__opens.at(-1)),[site+href,"_blank","noopener"]);
      assert.equal(page.url(),originalUrl);
      assert.equal(await page.locator("#draft").inputValue(),"not sent");
      assert.equal(context.pages().length,2);
    } finally { await tab.close(); }
  }
  try {
    await t.test("new chat, rail destination, project and portal support verified controls", async () => {
      const {context,page} = await openFixture();
      try {
        await opensOnce(context,page,"#new","/",{button:"middle"});
        await opensOnce(context,page,"#scheduled span","/scheduled",{button:"middle"});
        await opensOnce(context,page,"#railed","/projects",{modifiers:["Control"]});
        await opensOnce(context,page,"#project","/g/g-p-demo",{button:"middle"});
        await opensOnce(context,page,"#project","/g/g-p-demo",{modifiers:["Meta"]});
        await opensOnce(context,page,'[id="fixture-builtin:projects"]',"/projects",{button:"middle"});
        await opensOnce(context,page,"#knownHref","/library",{modifiers:["Control"]});
        await page.locator("#new").click();
        assert.equal(await page.evaluate(() => window.__ordinary),1,"native left click retained");
        assert.equal(context.pages().length,1);
      } finally { await context.close(); }
    });
    await t.test("settings independently own new-chat/project and menu gestures", async () => {
      for (const [settings,enabled,target] of [
        [{newChatLink:false},"#scheduled","#new"],
        [{menuLinks:false},"#new","#scheduled"]
      ]) {
        const {context,page} = await openFixture(settings);
        try {
          await page.locator(target).click({button:"middle"});
          assert.equal(await page.evaluate(() => window.__opens.length),0);
          await opensOnce(context,page,enabled,enabled==="#new"?"/":"/scheduled",{modifiers:["Control"]});
        } finally { await context.close(); }
      }
    });
    await t.test("unverified, pin, section, unsafe, and native-link semantics remain untouched", async () => {
      const {context,page} = await openFixture();
      try {
        for (const target of ["#section","#unknown","#unsafeHref","#menuToggle","#disabled","#pin","#explorePin","#unrelated"]) {
          await page.locator(target).click({button:"middle",force:true});
          await page.locator(target).click({modifiers:["Control"],force:true});
        }
        assert.equal(context.pages().length,1);
        assert.equal(await page.evaluate(() => window.__opens.length),0);
        const opened = context.waitForEvent("page",{timeout:1800});
        await page.locator("#image").click({button:"middle"});
        const tab = await opened;
        try {
          await tab.waitForURL(site+"/images",{timeout:1800});
          assert.equal(await page.evaluate(() => window.__opens.length),0,"native anchors are not opened by the extension");
        } finally { await tab.close(); }
      } finally { await context.close(); }
    });
    await t.test("entering Dots retires ordinary Chat overlays even with the native mode still Chat", async () => {
      const {context,page} = await openFixture({}, "/?mode=chat");
      try {
        await page.waitForFunction(() => document.getElementById("cgpui-newchat-overlay")?.style.display === "block");
        await page.evaluate(() => {
          document.body.insertAdjacentHTML("afterbegin", '<div role="group" aria-label="Composer mode"><button type="button" aria-pressed="true">Chat</button></div>');
          history.pushState({}, "", "/dots/example");
        });
        await opensOnce(context,page,"#new","/",{button:"middle"});
        assert.equal(await page.locator("#cgpui-newchat-overlay").count(),0);
        assert.equal(await page.locator("#project").getAttribute("draggable"),null);
      } finally { await context.close(); }
    });
    await t.test("SPA query route works and Work does not take Dots gestures", async () => {
      const {context,page} = await openFixture();
      try {
        await page.evaluate(() => history.pushState({}, "", "/dots?id=other"));
        await opensOnce(context,page,"#scheduled","/scheduled",{button:"middle"});
        await page.evaluate(() => history.pushState({}, "", "/work"));
        await page.waitForFunction(() => document.documentElement.dataset.cgpuiSurface === "work");
        await page.locator("#scheduled").click({button:"middle"});
        await page.locator("#new").click({modifiers:["Control"]});
        assert.equal(await page.evaluate(() => window.__opens.length),1);
        await page.goBack();
        await opensOnce(context,page,"#new","/",{button:"middle"});
      } finally { await context.close(); }
    });
  } finally { await browser.close(); }
});
