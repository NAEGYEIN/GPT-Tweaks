const {syntheticAttachmentSource} = require("./fixtures/attachment-input.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {unzipSync} = require("../src/vendor-fflate.js");

const root = path.resolve(__dirname, "..");
const editor = "main [role=textbox]";
const result = "#pct-zip-poc-status";
const fixture = '<main><form id="owner"><div contenteditable="true" role="textbox" aria-label="메시지" style="height:40px">보존할 초안</div><button type="button" aria-label="파일 등 추가">+</button><button type="button" data-testid="send-button">보내기</button><input type="file" multiple></form></main>';

async function setup(browser) {
  const context = await browser.newContext({acceptDownloads: true});
  await context.route("**/*", route => {
    const u = new URL(route.request().url());
    if (u.hostname === "chatgpt.com" && u.pathname === "/dots/test") {
      return route.fulfill({contentType: "text/html; charset=utf-8", body: fixture});
    }
    const name = u.pathname.split("/").at(-1);
    if (u.hostname === "extension-fixture.invalid" &&
        ["zip-bridge.html", "zip-bridge.js", "zip-worker.js", "vendor-fflate.js"].includes(name)) {
      return route.fulfill({contentType: name.endsWith(".html") ? "text/html" : "application/javascript",
        body: fs.readFileSync(path.join(root, "src", name))});
    }
    return route.abort();
  });
  await context.addInitScript(() => {
    window.chrome = window.chrome || {};
    window.chrome.runtime = {getURL: p => "https://extension-fixture.invalid/" + p};
  });
  const page = await context.newPage();
  await page.goto("https://chatgpt.com/dots/test");
  await page.addScriptTag({path: path.join(root, "src", "tweaks.js")});
  await page.addScriptTag({content:syntheticAttachmentSource()});
  await page.waitForSelector("#cgpui-zip-mode-button");
  await page.evaluate(() => {
    window.output = [];
    window.fakeChip = true;
    document.querySelector("input").addEventListener("change", async event => {
      const files = Array.from(event.target.files);
      event.target.value = "";
      if (window.fakeChip) for (const file of files) {
        const chip = document.createElement("div");
        chip.dataset.testid = "file-chip";
        chip.dataset.fileName = file.name;
        event.target.parentElement.append(chip);
      }
      window.output.push(await Promise.all(files.map(async file => ({
        name: file.name, bytes: Array.from(new Uint8Array(await file.arrayBuffer()))
      }))));
    });
  });
  return {context, page};
}

async function paste(page, mode, drop = false) {
  return page.evaluate(async ({mode, drop}) => {
    const settings = JSON.parse(document.documentElement.dataset.cgpuiAttachmentSettings);
    settings.splitLongImageZip = mode === "valid" || mode === "broken" || mode === "broken-mixed";
    document.documentElement.dataset.cgpuiAttachmentSettings = JSON.stringify(settings);
    const payload = new DataTransfer();
    if (mode === "cap") {
      for (let i = 0; i < 21; i++) payload.items.add(new File([new Uint8Array([i])], i + ".webp", {type:"image/webp"}));
    } else {
      const canvas = document.createElement("canvas");
      canvas.width = 690;
      canvas.height = 2000;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ff0000";
      ctx.fillRect(0,0,690,1533);
      ctx.fillStyle = "#00ff00";
      ctx.fillRect(0,1533,690,467);
      const blob = await new Promise(resolve => canvas.toBlob(resolve,"image/png"));
      const data = new Uint8Array(await blob.arrayBuffer());
      const bytes = mode.startsWith("broken") ? data.slice(0, 33) : data;
      window.originalBytes = Array.from(bytes);
      payload.items.add(new File([bytes], "긴 원본.png", {type:"image/png"}));
      if (mode === "broken-mixed") {
        canvas.width = 40;
        canvas.height = 40;
        const native = await new Promise(resolve => canvas.toBlob(resolve,"image/png"));
        window.nativeImageBytes = Array.from(new Uint8Array(await native.arrayBuffer()));
        payload.items.add(new File([native], "다른 이미지.png", {type:"image/png"}));
        payload.items.add(new File(["누락되면 안 되는 문서"], "다른 문서.txt", {type:"text/plain"}));
      }
    }
    return !document.querySelector("[role=textbox]").dispatchEvent(drop ? new DragEvent("drop", {
      bubbles:true, cancelable:true, dataTransfer:payload
    }) : new ClipboardEvent("paste", {bubbles:true, cancelable:true, clipboardData:payload}));
  }, {mode, drop});
}

test("split ZIP preserves source and ordered no-gap PNG tiles; unsupported decode is save-only", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Dedicated Chromium fixture", timeout: 30000
}, async () => {
  const {chromium} = require("playwright");
  const browser = await chromium.launch({channel:"chromium",headless:true});
  try {
    const {page} = await setup(browser);
    assert.equal(await paste(page, "valid", true), true);
    await page.waitForFunction(() => output.length === 1);
    await page.waitForFunction(() => document.querySelector("#pct-zip-poc-status")?.textContent.includes("첨부 표시를 확인"));
    assert.equal(await page.locator(editor).textContent(), "보존할 초안");
    const {archive, original} = await page.evaluate(() => ({archive: output[0][0].bytes, original:originalBytes}));
    const entries = unzipSync(Uint8Array.from(archive));
    assert.deepEqual(Object.keys(entries), ["original/긴 원본.png", "tiles/0001/001.png", "tiles/0001/002.png", "manifest.json"]);
    assert.deepEqual(Array.from(entries["original/긴 원본.png"]), original);
    const manifest = JSON.parse(new TextDecoder().decode(entries["manifest.json"]));
    const row = manifest.files[0];
    assert.equal(row.sha256, crypto.createHash("sha256").update(Buffer.from(original)).digest("hex"));
    assert.deepEqual(row.tiles.map(({x,y,width,height})=>[x,y,width,height]), [[0,0,690,1533],[0,1533,690,467]]);
    const pixels = await page.evaluate(async tiles => {
      const seen = [];
      for (const tile of tiles) {
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(tile)], {type:"image/png"}));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap,0,0);
        seen.push([bitmap.width,bitmap.height,...ctx.getImageData(bitmap.width-1,bitmap.height-1,1,1).data]);
        bitmap.close();
      }
      return seen;
    }, row.tiles.map(tile => Array.from(entries[tile.path])));
    assert.deepEqual(pixels, [[690,1533,255,0,0,255],[690,467,0,255,0,255]]);
    assert.equal(await paste(page, "broken-mixed"), true);
    const toast = page.locator(result);
    await toast.getByRole("button", {name:"파일 저장"}).waitFor();
    assert.match(await toast.textContent(), /분할하지 못해 첨부하지 않았습니다/);
    assert.equal(await page.evaluate(() => output.length), 1);
    const event = page.waitForEvent("download");
    await toast.getByRole("button", {name:"파일 저장"}).click();
    const download = await event;
    const saved = unzipSync(new Uint8Array(fs.readFileSync(await download.path())));
    assert.deepEqual(Array.from(saved["original/긴 원본.png"]), await page.evaluate(() => originalBytes));
    assert.equal(JSON.parse(new TextDecoder().decode(saved["manifest.json"])).files[0].status, "original-only");
    const recovered = toast.getByRole("combobox", {name:"저장할 나머지 원본"});
    assert.equal(await recovered.locator("option").count(), 2);
    for (let i=0;i<2;i++) {
      await recovered.selectOption(String(i));
      const downloadEvent = page.waitForEvent("download");
      await toast.getByRole("button",{name:"선택한 원본 저장"}).click();
      const file = await downloadEvent;
      const bytes = fs.readFileSync(await file.path());
      if(i===0) {
        assert.equal(file.suggestedFilename(),"다른 이미지.png");
        assert.deepEqual(Array.from(bytes),await page.evaluate(()=>nativeImageBytes));
      } else {
        assert.equal(file.suggestedFilename(),"다른 문서.txt");
        assert.equal(bytes.toString("utf8"),"누락되면 안 되는 문서");
      }
    }
    assert.equal(await page.evaluate(() => output.length), 1);
  } finally {
    await browser.close();
  }
});

test("Dots counts existing scoped chips before routing; unmarked acknowledgement stays unconfirmed", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Dedicated Chromium fixture", timeout: 25000
}, async () => {
  const {chromium} = require("playwright");
  const browser = await chromium.launch({channel:"chromium",headless:true});
  try {
    const {page} = await setup(browser);
    await page.evaluate(() => {
      for (let i=0;i<19;i++) {
        const el=document.createElement("div");
        el.dataset.testid="file-chip";
        document.querySelector("form").append(el);
      }
    });
    assert.equal(await paste(page, "cap"), true);
    await page.waitForFunction(() => output.length === 1 && !window.__cgpuiAttachmentBusy());
    assert.equal(await page.locator('[data-testid="file-chip"]').count(),20);
    assert.equal(await paste(page, "cap"), false);
    await page.evaluate(() => {
      document.querySelector('[data-testid="file-chip"]').remove();
      window.fakeChip=false;
    });
    assert.equal(await paste(page,"cap"),true);
    await page.waitForFunction(() => output.length === 2 && !window.__cgpuiAttachmentBusy());
    assert.match(await page.locator(result).textContent(),/첨부 표시를 확인하지 못했습니다/);
    assert.equal(await page.locator(result).getByRole("button",{name:"파일 저장"}).count(),1);
    assert.equal(await page.locator(editor).textContent(),"보존할 초안");
  } finally { await browser.close(); }
});

test("observed native send cancels queued attachment even when composer and URL are reused", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Dedicated Chromium fixture", timeout: 15000
}, async () => {
  const {chromium} = require("playwright");
  const browser = await chromium.launch({channel:"chromium",headless:true});
  try {
    const {context, page} = await setup(browser);
    let entered;
    const iframeRequested = new Promise(resolve => {entered = resolve;});
    await context.route("**/zip-bridge.html", async route => {
      entered();
      await new Promise(resolve => setTimeout(resolve, 700));
      try { await route.fallback(); } catch (_) {}
    });
    assert.equal(await paste(page, "valid"), true);
    await iframeRequested;
    await page.getByRole("button", {name:"보내기"}).click();
    await page.waitForFunction(() => !window.__cgpuiAttachmentBusy());
    assert.equal(await page.evaluate(() => output.length), 0);
    assert.equal(await page.locator(editor).textContent(), "보존할 초안");
    assert.match(page.url(), /\/dots\/test$/);
    await context.unroute("**/zip-bridge.html");
    assert.equal(await paste(page, "ordinary"), true);
    await page.waitForFunction(() => output.length === 1);
  } finally { await browser.close(); }
});
