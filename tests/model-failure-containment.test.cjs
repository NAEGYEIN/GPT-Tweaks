const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawn, spawnSync} = require("node:child_process");

const root = path.resolve(__dirname, "..");

test("ZIP-only extension never alters native model selection or reasoning", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in dedicated Chromium browser gate",
  timeout: 90000
}, async () => {
  const {chromium} = require("playwright");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "manual-model-buttons-"));
  let server = null;
  let browser = null;
  try {
    const key = path.join(temp, "key.pem");
    const cert = path.join(temp, "cert.pem");
    const openssl = spawnSync("openssl", [
      "req","-x509","-nodes","-newkey","rsa:2048",
      "-keyout",key,"-out",cert,"-days","1","-subj","/CN=chatgpt.com"
    ], {encoding:"utf8", timeout:10000});
    assert.equal(openssl.status, 0, openssl.stderr);

    const fixturePath = path.join(__dirname, "fixtures", "manual-model-picker.html");
    const tweaksPath = path.join(root, "src", "tweaks.js");
    const port = 18531;
    const serverJs = [
      'const https=require("node:https"),fs=require("node:fs");',
      'const html=fs.readFileSync(process.argv[4]),js=fs.readFileSync(process.argv[5]);',
      'const srv=https.createServer({key:fs.readFileSync(process.argv[1]),cert:fs.readFileSync(process.argv[2])},(req,res)=>{',
      'if(req.url.split("?")[0]==="/tweaks.js"){res.writeHead(200,{"Content-Type":"application/javascript"});return res.end(js);}',
      'res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end(html);});',
      'srv.listen(Number(process.argv[3]),"127.0.0.1",()=>process.stdout.write("READY\\n"));'
    ].join("");
    server = spawn(process.execPath, ["-e",serverJs,key,cert,String(port),fixturePath,tweaksPath], {
      stdio:["ignore","pipe","pipe"]
    });
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("HTTPS fixture start timeout")),5000);
      server.stdout.once("data",d=>{
        clearTimeout(timer);
        String(d).includes("READY") ? resolve() : reject(new Error(String(d)));
      });
      server.once("error",reject);
    });

    browser = await chromium.launch({
      channel:"chromium",
      headless:true,
      args:["--no-proxy-server","--host-resolver-rules=MAP chatgpt.com 127.0.0.1"]
    });
    const context = await browser.newContext({ignoreHTTPSErrors:true});
    await context.route("https://chatgpt.com:"+port+"/**", route => {
      const pathname=new URL(route.request().url()).pathname;
      return route.fulfill(pathname==="/tweaks.js"
        ? {contentType:"application/javascript",body:fs.readFileSync(tweaksPath,"utf8")}
        : {contentType:"text/html; charset=utf-8",body:fs.readFileSync(fixturePath,"utf8")});
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push("pageerror: "+error.message));
    page.on("console", message => {
      if (message.type() === "error") errors.push("console: "+message.text());
    });

    await page.goto("https://chatgpt.com:"+port+"/c/manual-model", {waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==="chat");
    await page.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button"));
    const assertZipOnly=async()=>{
      assert.deepEqual(await page.locator("#cgpui-quick-model-slot > button").evaluateAll(nodes=>nodes.map(n=>n.textContent)), ["Z"]);
      assert.equal(await page.locator("#cgpui-model-l-button,#cgpui-model-i-button,#cgpui-model-h-button").count(),0);
      assert.equal(await page.evaluate(()=>typeof window.__cgpuiManualModelEngine),"undefined");
    };
    const readState=()=>page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    const initial=await readState();
    await assertZipOnly();
    await page.waitForTimeout(700);
    assert.deepEqual(await readState(), initial);
    const editor=page.locator("#prompt-textarea");
    await editor.fill("한글 입력");
    await editor.evaluate(node=>{node.focus();node.setSelectionRange(2,2);});
    const zip=page.locator("#cgpui-zip-mode-button");
    await zip.click();
    await page.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button").getAttribute("aria-pressed")==="false");
    await zip.click();
    await page.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button").getAttribute("aria-pressed")==="true");
    assert.deepEqual(await editor.evaluate(node=>[node.value,node.selectionStart,node.selectionEnd]),["한글 입력",2,2]);
    assert.deepEqual(await readState(),initial);
    // Real user actions still operate the ordinary native picker.
    await page.locator("#radix-model-trigger").click();
    await page.locator('[data-model-picker-view-toggle="true"]').click();
    await page.getByRole("menuitemradio",{name:"GPT-6.2",exact:true}).click();
    await page.locator('[data-reasoning-slider="true"]').press("ArrowRight");
    await page.locator('[data-reasoning-slider="true"]').press("Escape");
    const native=await readState();
    assert.equal(native.triggerClicks,initial.triggerClicks+1);
    assert.equal(native.selectedModel,"GPT-6.2");
    assert.equal(native.effortToken,"high");
    assert.deepEqual(native.effortKeys,["ArrowRight"]);
    await page.evaluate(()=>history.pushState({},"","/c/native-model-kept"));
    await assertZipOnly();
    await page.locator("#work-mode").click();
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==="work");
    await page.waitForFunction(()=>!document.getElementById("cgpui-quick-model-slot"));
    await page.locator("#chat-mode").click();
    await page.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button"));
    await assertZipOnly();
    assert.deepEqual(await readState(),native);
    assert.deepEqual(errors,[]);
  } finally {
    if (browser) await browser.close();
    if (server) server.kill();
    fs.rmSync(temp, {recursive:true,force:true,maxRetries:3});
  }
});
