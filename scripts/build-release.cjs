"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { zipSync } = require("../src/vendor-fflate.js");
const { versionsAgree } = require("./version.cjs");

const root = path.resolve(__dirname, "..");
const extension = path.join(root, "dist", "extension");
const webPaths = [
  "manifest.json",
  ...[16, 32, 48, 128].map(size => `icons/icon-${size}.png`),
  ...["html", "css", "js"].map(ext => `popup/popup.${ext}`),
  ...["content.js", "tweaks.js", "zip-worker.js", "zip-bridge.html", "zip-bridge.js",
      "vendor-fflate.js", "vendor-fflate-LICENSE.txt"].map(name => `src/${name}`)
];
const updaterPaths = [
  "Check-Latest-Public.cmd", "Recover-Public-Update.cmd", "Update-Latest-Public.cmd",
  "Update-ChatGPT-Tweaks.ps1", "README.md"
];
const limit = 20 * 1024 * 1024;
const zipOptions = { level: 6, mtime: new Date(2020, 0, 1) };

function readFile(base, relative) {
  const parts = relative.split("/");
  let current = fs.realpathSync(base);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const stat = fs.lstatSync(current);
    if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`Expected a regular package ${i === parts.length - 1 ? "file" : "directory"}: ${relative}`);
    }
  }
  return fs.readFileSync(current);
}

function verifyDesktopVersion(exe, version) {
  const fail = () => { throw new Error(`Expected an exact Windows x64 PE executable with product version ${version}.`); };
  const u16 = off => exe.readUInt16LE(off);
  const u32 = off => exe.readUInt32LE(off);
  if (exe.length < 1024 * 1024 || exe.subarray(0, 2).toString() !== "MZ") fail();
  const pe = u32(60);
  if (pe > exe.length - 152 || u32(pe) !== 0x00004550 || u16(pe + 4) !== 0x8664 ||
      u16(pe + 24) !== 0x20b || u16(pe + 20) < 136) fail();
  const count = u16(pe + 6);
  const sectionTable = pe + 24 + u16(pe + 20);
  if (!count || count > 96 || sectionTable + count * 40 > exe.length) fail();
  function rvaToOffset(rva) {
    for (let i = 0; i < count; i++) {
      const section = sectionTable + i * 40;
      const va = u32(section + 12);
      const delta = rva - va;
      if (delta >= 0 && delta < u32(section + 16)) {
        const off = u32(section + 20) + delta;
        if (off >= exe.length) fail();
        return off;
      }
    }
    fail();
  }
  const resource = rvaToOffset(u32(pe + 24 + 112 + 2 * 8));
  const resourceEnd = resource + u32(pe + 24 + 112 + 2 * 8 + 4);
  if (resourceEnd > exe.length || resourceEnd - resource < 16) fail();
  function entries(offset) {
    if (offset < resource || offset > resourceEnd - 16) fail();
    const length = u16(offset + 12) + u16(offset + 14);
    if (offset + 16 + length * 8 > resourceEnd) fail();
    return Array.from({ length }, (_, i) => [u32(offset + 16 + i * 8), u32(offset + 20 + i * 8)]);
  }
  const versionTypes = entries(resource).filter(([type]) => type === 16);
  if (versionTypes.length !== 1 || versionTypes[0][1] < 0x80000000) fail();
  const names = entries(resource + (versionTypes[0][1] & 0x7fffffff));
  if (names.length !== 1 || names[0][1] < 0x80000000) fail();
  const languages = entries(resource + (names[0][1] & 0x7fffffff));
  if (languages.length !== 1 || languages[0][1] >= 0x80000000) fail();
  const data = resource + languages[0][1];
  if (data > resourceEnd - 16) fail();
  const start = rvaToOffset(u32(data));
  const end = start + u32(data + 4);
  if (end > resourceEnd || u32(data + 4) > 65535) fail();

  const values = new Map();
  const align = off => Math.ceil(off / 4) * 4;
  function readFields(off, stop, depth) {
    for (; off + 6 <= stop;) {
      const recordLength = u16(off);
      if (!recordLength) break;
      if (depth > 6 || recordLength < 8 || off + recordLength > stop) fail();
      const length = u16(off + 2);
      const type = u16(off + 4);
      let keyEnd = off + 6;
      while (keyEnd + 2 <= off + recordLength && u16(keyEnd) !== 0) keyEnd += 2;
      if (keyEnd + 2 > off + recordLength) fail();
      const key = exe.toString("utf16le", off + 6, keyEnd);
      const valueStart = align(keyEnd + 2);
      const valueEnd = valueStart + length * (type === 1 ? 2 : 1);
      if (length && valueEnd > off + recordLength) fail();
      if (length && type === 1 && ["ProductVersion", "FileVersion"].includes(key)) {
        if (values.has(key)) fail();
        values.set(key, exe.toString("utf16le", valueStart, valueEnd).replace(/\0+$/, ""));
      }
      readFields(align(valueEnd), off + recordLength, depth + 1);
      off = align(off + recordLength);
    }
  }
  readFields(start, end, 0);
  if (values.get("ProductVersion") !== version || values.get("FileVersion") !== version + ".0.0") fail();
}

function collectDesktop(dir, version) {
  const exeName = "GPT-Tweaks-Desktop.exe";
  const exe = readFile(dir, exeName);
  verifyDesktopVersion(exe, version);
  const noticesDir = path.join(dir, "licenses");
  if (!fs.lstatSync(noticesDir).isDirectory()) throw new Error("Desktop notices directory must be real.");
  const notices = fs.readdirSync(noticesDir).sort();
  if (!notices.length || notices.some(name => !/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:txt|md)$/.test(name)) ||
      new Set(notices.map(name => name.toLowerCase())).size !== notices.length) {
    throw new Error("Desktop license notices are missing or invalid.");
  }
  return Object.fromEntries([
    [exeName, exe],
    ["README.md", readFile(path.join(root, "desktop"), "README.md")],
    ...notices.map(name => [`licenses/${name}`, readFile(dir, `licenses/${name}`)])
  ]);
}

function build(desktop, out) {
  const web = Object.fromEntries(webPaths.map(name => [name, readFile(extension, name)]));
  const sourceManifest = readFile(root, "manifest.json");
  if (!web["manifest.json"].equals(sourceManifest)) throw new Error("Build the current extension before packaging.");
  const version = JSON.parse(sourceManifest).version;
  const pkg = JSON.parse(readFile(root, "package.json"));
  if (!versionsAgree(version, pkg.version)) throw new Error("Release versions do not agree.");
  if (Object.values(web).reduce((total, data) => total + data.length, 0) > limit) {
    throw new Error("Web payload exceeds updater expanded size limit.");
  }
  const zipWeb = zipSync(web, zipOptions);
  if (zipWeb.length > limit) throw new Error("Web archive exceeds updater download size limit.");
  const windows = collectDesktop(desktop, version);
  const updater = Object.fromEntries(updaterPaths.map(name =>
    [name, readFile(path.join(root, "scripts", "windows-updater"), name)]));
  const prefix = "GPT-Tweaks/";
  const contents = Object.fromEntries([
    ...Object.entries(web).map(([name, bytes]) => [prefix + "chatgpt-tweaks/" + name, bytes]),
    ...Object.entries(windows).map(([name, bytes]) => [prefix + "Desktop/" + name, bytes]),
    ...Object.entries(updater).map(([name, bytes]) => [prefix + "Updater/" + name, bytes]),
    [prefix + "README.md", readFile(root, "README.md")],
    [prefix + "LICENSE", readFile(root, "LICENSE")],
    [prefix + "VERSION.md", Buffer.from(`# GPT-Tweaks ${version}\n\n공식 태그: v${version}\n`, "utf8")]
  ]);
  const zipAll = zipSync(contents, zipOptions);
  fs.mkdirSync(out); // Refuse a previous output directory; never overwrite release bytes.
  for (const [name, bytes] of [["GPT-Tweaks-Web.zip", zipWeb], ["GPT-Tweaks.zip", zipAll]]) {
    fs.writeFileSync(path.join(out, name), bytes, { flag: "wx" });
    console.log(JSON.stringify({ name, bytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") }));
  }
}

if (process.argv.length !== 4) {
  console.error("Usage: node scripts/build-release.cjs <desktop-publish-with-licenses> <new-output-dir>");
  process.exit(2);
}
build(path.resolve(process.argv[2]), path.resolve(process.argv[3]));
