const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

test("local Chromium: default native, untrusted rejected, browser-generated paste exactly once", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Dedicated Chromium fixture",
  timeout: 30000
}, async () => {
  const {chromium} = require("playwright");
  const browser = await chromium.launch({channel: "chromium", headless: true,
    ...(process.env.DOTS_NAV_CHROMIUM ? {executablePath: process.env.DOTS_NAV_CHROMIUM} : {})});
  try {
    const context = await browser.newContext({permissions: ["clipboard-read", "clipboard-write"]});
    const page = await context.newPage();
    const unexpected = [];
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.hostname !== "fixture.invalid") {
        unexpected.push(url.origin);
        return route.abort();
      }
      return route.fulfill({contentType: "text/html; charset=utf-8", body: `
        <form data-chatgpt-composer>
          <div contenteditable="true" style="min-height:24px" role="textbox" id="prompt-textarea"></div>
          <input type="file" multiple accept=".txt">
          <button type="submit" data-testid="send-button">Send</button>
          <div data-testid="file-chip" data-file-name="already.txt">already.txt</div>
        </form>
      `});
    });
    await page.goto("https://fixture.invalid/c/a");
    // Fixture supplies only the already-loaded companion script interface.
    // content.js is byte-for-byte the shipped script, with its real trust check.
    await page.evaluate(() => {
      window.optIn = false;
      window.__cgpuiReadAttachmentSurface = () => ({surface: "chat", surfaceSerial: 1});
      window.__cgpuiReadAttachmentPolicy = () => ({pasteTextThreshold: 1000, epoch: Number(optIn),
        experimentalChatAttachments: optIn, experimentalDotsAttachments: false});
      window.observed = {changes: [], submits: 0, pastes: [], drops: []};
      const root = document.querySelector("form");
      const editor = document.getElementById("prompt-textarea");
      editor.addEventListener("paste", event => observed.pastes.push(event.isTrusted));
      editor.addEventListener("drop", event => observed.drops.push(event.isTrusted));
      root.addEventListener("submit", event => {event.preventDefault(); observed.submits++;});
      root.querySelector("input").addEventListener("change", async event => {
        const selected = [...event.target.files];
        const entry = {trusted: event.isTrusted, exact: selected.length, files: []};
        observed.changes.push(entry);
        for (const file of selected) {
          const chip = document.createElement("div");
          chip.setAttribute("data-testid", "file-chip");
          chip.dataset.fileName = file.name;
          chip.textContent = file.name;
          root.append(chip);
          entry.files.push({name: file.name, bytes: [...new Uint8Array(await file.arrayBuffer())]});
        }
        event.target.value = "";
      });
    });
    await page.addScriptTag({path: path.join(__dirname, "../src/content.js")});
    const original = "한글🙂\n".repeat(300);
    await page.locator("#prompt-textarea").focus();
    await page.evaluate(text => navigator.clipboard.writeText(text), original);
    await page.keyboard.press("Control+V");
    await page.waitForFunction(() => observed.pastes.length === 1);
    assert.deepEqual(await page.evaluate(() => observed.pastes), [true]);
    assert.equal(await page.evaluate(() => observed.changes.length), 0);
    await page.evaluate(() => {
      optIn = true;
      document.getElementById("prompt-textarea").textContent = "draft";
    });
    const synthetic = await page.evaluate(text => {
      const node = document.getElementById("prompt-textarea");
      const data = new DataTransfer();
      data.setData("text/plain", text);
      const paste = node.dispatchEvent(new ClipboardEvent("paste", {bubbles: true, cancelable: true, clipboardData: data}));
      const files = new DataTransfer();
      files.items.add(new File([text], "synthetic.png", {type: "image/png"}));
      const drop = node.dispatchEvent(new DragEvent("drop", {bubbles: true, cancelable: true, dataTransfer: files}));
      return {paste, drop};
    }, original);
    assert.deepEqual(synthetic, {paste: true, drop: true});
    await page.keyboard.press("Control+V");
    await page.waitForFunction(() => observed.changes[0]?.files.length === 1);
    await page.waitForFunction(() => !window.__cgpuiAttachmentBusy());
    const got = await page.evaluate(() => observed);
    assert.equal(got.changes.length, 1);
    assert.equal(got.changes[0].trusted, false);
    assert.equal(got.changes[0].exact, 1);
    assert.deepEqual(got.pastes, [true, false]);
    assert.deepEqual(got.drops, [false]);
    assert.equal(got.submits, 0);
    assert.match(got.changes[0].files[0].name, /\.txt$/);
    assert.equal(Buffer.from(got.changes[0].files[0].bytes).toString("utf8").replace(/^\uFEFF/, ""), original);
    assert.equal(await page.locator("#prompt-textarea").textContent(), "draft");
    assert.equal(await page.locator('[data-file-name="already.txt"]').count(), 1);
    await page.waitForFunction(() => document.querySelector("#pct-zip-poc-status")?.textContent.includes("서버 처리 완료는 확인할 수 없습니다"));
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
  } finally {
    await browser.close();
  }
});
