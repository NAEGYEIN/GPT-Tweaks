const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { versionsAgree } = require("../scripts/version.cjs");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));

test("ChatGPT Tweaks manifest remains narrowly scoped", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "ChatGPT Tweaks");
  assert.equal(manifest.version, "0.12");
  assert.equal(manifest.permissions, undefined);
  assert.deepEqual(manifest.host_permissions, ["https://chatgpt.com/*"]);
  assert.equal(manifest.action.default_popup, "popup/popup.html");
  assert.deepEqual(manifest.background, {service_worker:"popup/popup.js"});
  assert.equal(manifest.content_scripts.length, 2);

  const main = manifest.content_scripts.find((script) => script.world === "MAIN");
  const tweaksScript = manifest.content_scripts.find((script) => script.world === "ISOLATED" && script.js.includes("src/tweaks.js"));
  const contentScript = manifest.content_scripts.find((script) => script.world === "ISOLATED" && script.js.includes("src/content.js"));

  assert.equal(main, undefined);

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

test("two-part visible version and internal SemVer normalize to the same number", () => {
  assert.ok(versionsAgree("0.11", "0.11.0"));
  assert.ok(versionsAgree("0.12", "0.12.0"));
  assert.ok(versionsAgree("12.65535", "12.65535.0"));
  for (const [visible, internal] of [
    ["0.11", "0.11.1"], ["0.11", "0.12.0"], ["0.11.0", "0.11.0"],
    ["0.011", "0.11.0"], ["0.11", "0.011.0"], ["0.11", "0.11.00"],
    ["00.11", "0.11.0"], ["0.65536", "0.65536.0"],
    ["0.11", "0.11.0-beta"], ["0.11", "0.11.0+build"],
    ["0.11\n", "0.11.0"], ["0.11", "0.11.0\r"], ["0.0", "0.0.0"]
  ]) assert.equal(versionsAgree(visible, internal), false, JSON.stringify([visible, internal]));
});
