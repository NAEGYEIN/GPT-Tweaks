const {syntheticAttachmentSource} = require("./fixtures/attachment-input.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

test("browser: native screenshot, 25MiB webtoon ZIP, mixed routing and ZIP OFF", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in the dedicated Chromium extension gate",
  timeout: 90000
}, async () => {
  const { chromium } = require("playwright");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zip-bridge-browser-"));
  let server = null;
  let browserContext = null;
  try {
    const ext = path.join(temp, "extension");
    fs.mkdirSync(path.join(ext, "src"), { recursive: true });
    for (const name of ["content.js", "zip-worker.js", "zip-bridge.js", "zip-bridge.html", "vendor-fflate.js"]) {
      const filepath = path.join(ext, "src", name);
      fs.copyFileSync(path.join(root, "src", name), filepath);
      if (name === "content.js") {
        fs.writeFileSync(filepath, 'document.documentElement.dataset.contentLoaded = "yes";\n' + syntheticAttachmentSource());
      }
    }
    fs.writeFileSync(path.join(ext, "manifest.json"), JSON.stringify({
      manifest_version: 3, name: "Worker ZIP Integration Fixture", version: "0.0.1",
      content_scripts: [{ matches: ["https://chatgpt.com/*"], js: ["src/content.js"],
        run_at: "document_idle", world: "ISOLATED" }],
      web_accessible_resources: [{resources: ["src/zip-bridge.html"], matches: ["https://chatgpt.com/*"]}]
    }));

    const key = path.join(temp, "key.pem");
    const cert = path.join(temp, "cert.pem");
    const openssl = spawnSync("openssl", ["req", "-x509", "-nodes", "-newkey", "rsa:2048",
      "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=chatgpt.com"],
    { encoding: "utf8", timeout: 10000 });
    assert.equal(openssl.status, 0, openssl.stderr);

    const port = 18443;
    const fixture = fs.readFileSync(path.join(__dirname, "fixtures", "worker-bridge.html"));
    const serverJs = [
      'const https=require("node:https"),fs=require("node:fs");',
      'const srv=https.createServer({key:fs.readFileSync(process.argv[1]),',
      'cert:fs.readFileSync(process.argv[2])},(req,res)=>{',
      'res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});',
      'res.end(Buffer.from(process.argv[4],"base64"));});',
      'srv.listen(Number(process.argv[3]),"127.0.0.1",()=>process.stdout.write("READY\\n"));'
    ].join("");
    server = spawn(process.execPath, ["-e", serverJs, key, cert, String(port),
      fixture.toString("base64")], {stdio: ["ignore", "pipe", "pipe"]});
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("HTTPS fixture did not start")), 5000);
      server.stdout.once("data", data => {
        clearTimeout(timer);
        String(data).includes("READY") ? resolve() : reject(new Error(String(data)));
      });
      server.once("error", reject);
      server.once("exit", code => reject(new Error("HTTPS server exited: " + code)));
    });

    // Official Playwright extension test path: persistent Chromium context.
    // Branded Chrome no longer accepts --load-extension.
    browserContext = await chromium.launchPersistentContext(path.join(temp, "chromium-profile"), {
      channel: "chromium",
      headless: true,
      ignoreHTTPSErrors: true,
      args: [
        "--no-proxy-server",
        "--host-resolver-rules=MAP chatgpt.com 127.0.0.1",
        "--disable-extensions-except=" + ext,
        "--load-extension=" + ext
      ]
    });
    const page = await browserContext.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push("pageerror: " + error.message));
    page.on("console", message => {
      if (message.type() === "error" || message.type() === "warning") errors.push("console: " + message.text());
    });
    await page.goto("https://chatgpt.com:" + port + "/", { waitUntil: "domcontentloaded", timeout: 15000 });
    await page.waitForFunction(() => {
      const result = document.documentElement.dataset.result || "";
      return result === "pass" || result.startsWith("timeout") || result.startsWith("fail-") ||
        result.startsWith("paste-not-captured") || result.startsWith("drop-not-captured");
    }, null, {timeout: 80000});

    const attrs = await page.locator("html").evaluate(el => ({
      result: el.dataset.result,
      injected: el.dataset.contentLoaded,
      items: el.dataset.clipboardItems,
      files: el.dataset.clipboardFiles,
      markupSeen: el.dataset.markupSeen
    }));
    assert.equal(attrs.injected, "yes", "Extension content script not injected: " + JSON.stringify(attrs));
    assert.equal(attrs.markupSeen, "yes", "Native image marking surface was not simulated: " + JSON.stringify(attrs));
    assert.equal(attrs.result, "pass", "Browser verdict: " + JSON.stringify(attrs) + "\n" + errors.join("\n").slice(-2500));
  } finally {
    if (browserContext) await browserContext.close();
    if (server) server.kill();
    fs.rmSync(temp, {recursive: true, force: true, maxRetries: 3});
  }
});
