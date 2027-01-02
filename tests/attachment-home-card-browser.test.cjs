const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const options = {skip: process.env.RUN_BROWSER_TEST !== "1" && "Dedicated Chromium fixture", timeout: 45000};

async function fixture(run) {
  const {chromium} = require("playwright");
  const browser = await chromium.launch({channel:"chromium",headless:true,
    ...(process.env.DOTS_NAV_CHROMIUM ? {executablePath:process.env.DOTS_NAV_CHROMIUM} : {})});
  try {
    const context = await browser.newContext({permissions:["clipboard-read","clipboard-write"]});
    const page = await context.newPage();
    const errors = [];
    const requests = [];
    page.on("pageerror", error => errors.push(error.message));
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.hostname !== "fixture.invalid") { requests.push(url.origin); return route.abort(); }
      return route.fulfill({contentType:"text/html; charset=utf-8", body:`
        <form data-chatgpt-composer data-composer-placement="home">
          <div data-composer-body>
            <div data-composer-attachments data-visible-attachments></div>
            <div contenteditable="true" style="min-height:24px" role="textbox" id="prompt-textarea"></div>
            <input type="file" multiple accept=".txt">
            <button type="submit" data-testid="send-button">Send</button>
          </div>
        </form>
      `});
    });
    await page.goto("https://fixture.invalid/");
    await page.evaluate(() => {
      window.optIn = true;
      window.__cgpuiReadAttachmentSurface = () => ({surface:"chat",surfaceSerial:1});
      window.__cgpuiReadAttachmentPolicy = () => ({pasteTextThreshold:1000,epoch:Number(optIn),
        experimentalChatAttachments:optIn,experimentalDotsAttachments:false});
      window.records = {pastes:[],deliveries:[],submits:0,mode:"normal"};
      window.root = document.querySelector("form");
      window.editor = document.querySelector("#prompt-textarea");
      window.container = root.querySelector("[data-composer-attachments]");
      window.card = function (name,{overlap=false,hidden=false,removeName=name,parent=container}={}) {
        const wrap = document.createElement("span");
        wrap.className = "group/composer-attachment";
        if (hidden) wrap.hidden = true;
        const surface = document.createElement("span");
        surface.className = "composer-attachment-surface";
        const file = document.createElement("button");
        file.type = "button";
        file.className = "composer-attachment-surface";
        file.setAttribute("aria-label",name);
        if (overlap) file.dataset.testid = "file-chip";
        file.textContent = name;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.setAttribute("aria-label",removeName + " 제거");
        remove.textContent = "Remove";
        surface.append(file);
        wrap.append(surface,remove);
        parent.append(wrap);
        return wrap;
      };
      root.addEventListener("submit",event=>{event.preventDefault();records.submits++;});
      editor.addEventListener("paste",event=>records.pastes.push(event.isTrusted));
      root.querySelector("input").addEventListener("change", async event => {
        const files = [...event.target.files];
        event.target.value = "";
        for (const file of files) {
          records.deliveries.push({name:file.name, text:await file.text()});
          if (records.mode === "normal") card(file.name);
          else if (records.mode === "wrong-name") {
            card(file.name + ".old");
            card(file.name,{parent:document.body}); // historical/unowned exact label
          } else if (records.mode === "reused") {
            // Simulate app replacing content on a pre-existing native card.
            const wrapper = container.firstElementChild;
            wrapper.querySelector("button.composer-attachment-surface").setAttribute("aria-label",file.name);
            wrapper.querySelector(":scope > button").setAttribute("aria-label",file.name+" 제거");
          } else if (records.mode === "pending") {
            const wrapper = card(file.name);
            wrapper.setAttribute("aria-busy","true");
          }
        }
      });
    });
    await page.addScriptTag({path:path.join(__dirname,"../src/content.js")});
    async function paste(text) {
      await page.locator("#prompt-textarea").focus();
      await page.evaluate(value=>navigator.clipboard.writeText(value),text);
      await page.keyboard.press("Control+V");
    }
    async function settled(count) {
      await page.waitForFunction(n=>records.deliveries.length===n,count);
      await page.waitForFunction(()=>!window.__cgpuiAttachmentBusy());
    }
    await run(page,paste,settled);
    assert.deepEqual(errors,[]);
    assert.deepEqual(requests,[]);
  } finally { await browser.close(); }
}

test("actual home card shape confirms two trusted pastes, preserves draft and prior card", options, async () => {
  await fixture(async(page,paste,settled)=>{
    await page.evaluate(()=>{card("old.txt",{overlap:true}); editor.textContent="existing draft";});
    const a = "a".repeat(1260), b = "한".repeat(1260);
    await paste(a); await settled(1);
    // This is the actual reported regression: 0.11 misses the new native card.
    assert.match(await page.locator("#pct-zip-poc-status").textContent(),/서버 처리 완료는 확인할 수 없습니다/);
    await paste(b); await settled(2);
    assert.match(await page.locator("#pct-zip-poc-status").textContent(),/서버 처리 완료는 확인할 수 없습니다/);
    const got = await page.evaluate(()=>({records, count:container.children.length,
      snapshot:window.__cgpuiAttachmentSnapshot(root), draft:editor.textContent,
      old:container.firstElementChild.querySelector("button").getAttribute("aria-label")}));
    assert.equal(got.count,3);
    assert.deepEqual(got.snapshot,{known:true,count:3});
    assert.equal(got.draft,"existing draft");
    assert.equal(got.old,"old.txt");
    assert.deepEqual(got.records.deliveries.map(x=>x.text),[a,b]);
    assert.notEqual(got.records.deliveries[0].name,got.records.deliveries[1].name);
    assert.equal(got.records.submits,0);
  });
});

test("native card count deduplicates overlapping legacy marker and refuses a 21st attachment", options, async () => {
  await fixture(async(page,paste,settled)=>{
    await page.evaluate(()=>{for(let i=0;i<19;i++) card("old-"+i+".txt",{overlap:true});});
    assert.deepEqual(await page.evaluate(()=>__cgpuiAttachmentSnapshot(root)),{known:true,count:19});
    await paste("a".repeat(1260)); await settled(1);
    assert.deepEqual(await page.evaluate(()=>__cgpuiAttachmentSnapshot(root)),{known:true,count:20});
    await paste("b".repeat(1260));
    await page.waitForFunction(()=>records.pastes.length===1 && editor.textContent.includes("bbbb"));
    assert.equal(await page.evaluate(()=>records.deliveries.length),1);
    assert.equal(await page.evaluate(()=>container.children.length),20);
  });
});

test("ambiguous, hidden, unrelated, and unsupported attachment shapes preserve native paste", options, async () => {
  await fixture(async(page,paste)=>{
    const modes = ["wrong-remove","hidden","multiple","unrecognized","outside","other-form"];
    for (let i=0;i<modes.length;i++) {
      await page.evaluate(mode=>{
        document.querySelectorAll("[data-fixture-extra]").forEach(node=>node.remove());
        container.replaceChildren(); editor.textContent="";
        root.setAttribute("data-composer-placement","home");
        if(mode==="wrong-remove") card("old.txt",{removeName:"other.txt"});
        if(mode==="hidden") card("old.txt",{hidden:true});
        if(mode==="multiple") {
          const other = container.cloneNode();
          other.setAttribute("data-fixture-extra","1");
          container.after(other);
        }
        if(mode==="unrecognized") container.append(document.createElement("img"));
        if(mode==="outside") {
          const other = card("old.txt",{parent:root}); other.dataset.fixtureExtra="1";
        }
        if(mode==="other-form") {
          root.setAttribute("data-composer-placement","unverified");
          card("old.txt");
        }
      },modes[i]);
      assert.equal(await page.evaluate(()=>__cgpuiAttachmentSnapshot(root).known),false,modes[i]);
      await paste("a".repeat(1260));
      await page.waitForFunction(()=>editor.textContent.length===1260);
      assert.equal(await page.evaluate(()=>records.deliveries.length),0,modes[i]);
    }
  });
});

test("near-name and unowned exact-name cards are not receipts; pending isn't completed", options, async () => {
  await fixture(async(page,paste,settled)=>{
    await page.evaluate(()=>records.mode="wrong-name");
    await paste("a".repeat(1260)); await settled(1);
    const status = page.locator("#pct-zip-poc-status");
    assert.match(await status.textContent(),/첨부 표시를 확인하지 못했습니다/);
    assert.equal(await status.evaluate(node=>node.style.background),"rgb(51, 51, 51)");
    await page.evaluate(()=>{container.replaceChildren(); records.mode="pending";});
    await paste("b".repeat(1260)); await settled(2);
    assert.match(await status.textContent(),/첨부가 대기 중/);
    assert.equal(await page.evaluate(()=>records.submits),0);
  });
});

test("reuse of a pre-existing card is not proof of a newly displayed attachment", options, async () => {
  await fixture(async(page,paste,settled)=>{
    await page.evaluate(()=>{card("existing.txt"); records.mode="reused";});
    await paste("a".repeat(1260)); await settled(1);
    assert.match(await page.locator("#pct-zip-poc-status").textContent(),/첨부 표시를 확인하지 못했습니다/);
    assert.equal(await page.evaluate(()=>container.children.length),1);
    assert.equal(await page.evaluate(()=>records.submits),0);
  });
});
