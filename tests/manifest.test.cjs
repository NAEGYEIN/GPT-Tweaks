const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));

test("ChatGPT Tweaks manifest remains narrowly scoped", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "ChatGPT Tweaks");
  assert.equal(manifest.version, "0.8.0");
  assert.equal(manifest.permissions, undefined);
  assert.deepEqual(manifest.host_permissions, ["https://chatgpt.com/*"]);
  assert.equal(manifest.action.default_popup, "popup/popup.html");
  assert.equal(manifest.content_scripts.length, 3);

  const main = manifest.content_scripts.find((script) => script.world === "MAIN");
  const tweaksScript = manifest.content_scripts.find((script) => script.world === "ISOLATED" && script.js.includes("src/tweaks.js"));
  const contentScript = manifest.content_scripts.find((script) => script.world === "ISOLATED" && script.js.includes("src/content.js"));

  assert.ok(main);
  assert.deepEqual(main.matches, ["https://chatgpt.com/*"]);
  assert.equal(main.run_at, "document_start");
  assert.equal(main.all_frames, false);
  assert.deepEqual(main.js, ["src/keyboard-main.js"]);

  assert.ok(tweaksScript);
  assert.deepEqual(tweaksScript.matches, ["https://chatgpt.com/*"]);
  assert.equal(tweaksScript.run_at, "document_start");
  assert.equal(tweaksScript.all_frames, false);
  assert.deepEqual(tweaksScript.js, ["src/tweaks.js"]);

  assert.ok(contentScript);
  assert.deepEqual(contentScript.matches, ["https://chatgpt.com/*"]);
  assert.equal(contentScript.run_at, "document_idle");
  assert.equal(contentScript.all_frames, false);
  assert.deepEqual(contentScript.js, ["src/content.js"]);
  assert.deepEqual(manifest.web_accessible_resources, [{
    resources: ["src/zip-bridge.html"],
    matches: ["https://chatgpt.com/*"]
  }]);
});
