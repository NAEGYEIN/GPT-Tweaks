const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const out = path.join(root, "dist", "extension");
const assets = path.join(root, "store", "assets");

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, "src"), { recursive: true });
fs.mkdirSync(path.join(out, "popup"), { recursive: true });
fs.mkdirSync(path.join(out, "icons"), { recursive: true });

fs.copyFileSync(path.join(root, "manifest.json"), path.join(out, "manifest.json"));

for (const file of [
  "content.js",
  "tweaks.js",
  "keyboard-main.js",
  "zip-worker.js",
  "zip-bridge.js",
  "zip-bridge.html",
  "vendor-fflate.js",
  "vendor-fflate-LICENSE.txt"
]) {
  fs.copyFileSync(path.join(root, "src", file), path.join(out, "src", file));
}

for (const file of ["popup.html", "popup.css", "popup.js"]) {
  fs.copyFileSync(path.join(root, "popup", file), path.join(out, "popup", file));
}

for (const size of [16, 32, 48, 128]) {
  const encoded = fs.readFileSync(path.join(assets, `icon-${size}.png.b64`), "utf8").trim();
  fs.writeFileSync(path.join(out, "icons", `icon-${size}.png`), Buffer.from(encoded, "base64"));
}

const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));

for (const [size, rel] of Object.entries(manifest.icons || {})) {
  const file = path.join(out, rel);
  if (!fs.existsSync(file)) throw new Error(`Missing icon ${size}: ${rel}`);
}

for (const script of manifest.content_scripts?.flatMap((x) => x.js || []) || []) {
  const file = path.join(out, script);
  if (!fs.existsSync(file)) throw new Error(`Missing content script: ${script}`);
}

const popup = manifest.action?.default_popup;
if (!popup || !fs.existsSync(path.join(out, popup))) {
  throw new Error("Missing action.default_popup target");
}

console.log(`extension package directory ready: ${out}`);
console.log(`version: ${manifest.version}`);
