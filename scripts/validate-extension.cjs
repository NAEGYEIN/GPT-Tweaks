const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const pkg = require(path.join(root, "package.json"));
const errors = [];

if (manifest.manifest_version !== 3) errors.push("manifest_version must be 3");
if (manifest.name !== "ChatGPT Tweaks") errors.push("manifest name must be ChatGPT Tweaks");
if (manifest.version !== pkg.version) errors.push("manifest/package version mismatch");

const scripts = manifest.content_scripts || [];
if (scripts.length !== 3) errors.push("expected MAIN keyboard + ISOLATED tweaks + deferred content declarations");

const main = scripts.find((script) => script.world === "MAIN") || {};
const tweaksScript = scripts.find((script) => script.world === "ISOLATED" && (script.js || []).includes("src/tweaks.js")) || {};
const contentScript = scripts.find((script) => script.world === "ISOLATED" && (script.js || []).includes("src/content.js")) || {};

for (const [label, script] of [["MAIN", main], ["TWEAKS", tweaksScript], ["CONTENT", contentScript]]) {
  if (JSON.stringify(script.matches) !== JSON.stringify(["https://chatgpt.com/*"])) {
    errors.push(label + " content script scope must be chatgpt.com only");
  }
  if (script.all_frames !== false) errors.push(label + " content script must not run in all frames");
}
if (main.run_at !== "document_start") errors.push("MAIN content script must run at document_start");
if (tweaksScript.run_at !== "document_start") errors.push("Tweaks content script must run at document_start");
if (contentScript.run_at !== "document_idle") errors.push("Image content script must run at document_idle");

if (manifest.permissions && manifest.permissions.length) errors.push("extension must not request optional Chrome permissions");
if (JSON.stringify(manifest.host_permissions) !== JSON.stringify(["https://chatgpt.com/*"])) errors.push("host_permissions must be limited to chatgpt.com");

const expectedMain = ["src/keyboard-main.js"];
if (JSON.stringify(main.js) !== JSON.stringify(expectedMain)) errors.push("unexpected MAIN content script order");
if (JSON.stringify(tweaksScript.js) !== JSON.stringify(["src/tweaks.js"])) errors.push("unexpected Tweaks script declaration");
if (JSON.stringify(contentScript.js) !== JSON.stringify(["src/content.js"])) errors.push("unexpected deferred content script declaration");

for (const file of [...(main.js || []), ...(tweaksScript.js || []), ...(contentScript.js || [])]) {
  if (!fs.existsSync(path.join(root, file))) errors.push("missing content script file: " + file);
}

const workerResources = ["src/zip-bridge.html"];
const webResources = manifest.web_accessible_resources || [];
if (webResources.length !== 1) {
  errors.push("expected one Worker ZIP web_accessible_resources declaration");
} else {
  if (JSON.stringify(webResources[0].resources) !== JSON.stringify(workerResources)) {
    errors.push("unexpected Worker ZIP resources");
  }
  if (JSON.stringify(webResources[0].matches) !== JSON.stringify(["https://chatgpt.com/*"])) {
    errors.push("Worker ZIP resources must be limited to chatgpt.com");
  }
}
for (const file of [...workerResources, "src/zip-bridge.js", "src/zip-worker.js", "src/vendor-fflate.js", "src/vendor-fflate-LICENSE.txt"]) {
  if (!fs.existsSync(path.join(root, file))) errors.push("missing Worker ZIP runtime file: " + file);
}
if (fs.existsSync(path.join(root, "src/zip.js"))) errors.push("legacy custom ZIP runtime must be removed");

const popup = manifest.action?.default_popup;
if (popup !== "popup/popup.html") errors.push("unexpected popup path");
for (const file of ["popup/popup.html", "popup/popup.css", "popup/popup.js"]) {
  if (!fs.existsSync(path.join(root, file))) errors.push("missing popup file: " + file);
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("extension manifest validation PASS");
