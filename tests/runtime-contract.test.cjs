const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

const tweaks = read("src/tweaks.js");
const content = read("src/content.js");
const keyboard = read("src/keyboard-main.js");
const popupHtml = read("popup/popup.html");
const popupJs = read("popup/popup.js");
const build = read("scripts/build-extension.cjs");
const manifest = JSON.parse(read("manifest.json"));
const pkg = JSON.parse(read("package.json"));

test("runtime and build metadata stay aligned", () => {
  assert.equal(manifest.version, "0.8.0");
  assert.equal(pkg.version, manifest.version);
  assert.match(tweaks, /const VERSION = '0\.8\.0'/);
  assert.match(build, /dist", "extension"/);
  assert.match(build, /path\.join\(root, "store", "assets"\)/);
  assert.doesNotMatch(build, /cws|release/i);
});

test("runtime contains only extension-native settings and maintenance paths", () => {
  for (const removed of [
    "GM_getValue", "GM_setValue", "GM_addValueChangeListener",
    "cgpui.state.v1", "cgpui.state.v2", "cgpui.bindings.v1",
    "start-picker", "clear-binding", "copy-dom-report",
    "buildDomReport", "publishRouteState", "cgpuiRouteSerial",
    "ModelLockController", "modelLockController"
  ]) {
    assert.equal(tweaks.includes(removed), false, "legacy runtime remains: " + removed);
  }
  assert.doesNotMatch(popupHtml, /재검사|직접 지정|진단 보고서/);
  assert.doesNotMatch(popupJs, /start-picker|clear-binding|copy-dom-report|rescan/);
  assert.match(popupHtml, /id="exportSettings"/);
  assert.match(popupHtml, /id="importSettings"/);
});

test("attachment delivery is one-shot and bound to the receiving composer", () => {
  for (const needle of [
    "function validateTaskTarget(task)",
    'if (current.surface !== "chat")',
    'if (current.href !== task.target.href)',
    "current.surfaceSerial !== task.target.surfaceSerial",
    "var composer = task.target.composer",
    "!composer.isConnected",
    "function deliverFileGroup(",
    'await deliverFileGroup(task, stage, "image", plan.nativeImages)',
    'await deliverFileGroup(task, stage, "file", plan.nativeOtherFiles)',
    'await deliverFileGroup(task, stage, "file", [zipFile])'
  ]) assert.ok(content.includes(needle), "missing attachment boundary: " + needle);
  for (const removed of [
    "findLiveComposer", "routeKey", "routeSerial", "allowReenter",
    "waitForAttachment", "retainedTasks", "renderRecoveryPanel"
  ]) assert.equal(content.includes(removed), false, "attachment fallback remains: " + removed);
});

test("keyboard interception runs only on explicitly detected Chat", () => {
  assert.match(keyboard, /function isChatSurface\(\)/);
  assert.match(keyboard, /dataset\?\.cgpuiSurface === 'chat'/);
  assert.match(keyboard, /!isChatSurface\(\)/);
  assert.doesNotMatch(keyboard, /explicitWorkSurface|Composer mode|\/work/);
});

test("current toolbar, manual model switch and incremental rendering remain", () => {
  for (const needle of [
    "const MANUAL_MODEL_TRIGGER_SELECTOR",
    "function validManualModelTarget(targetModel)",
    "async function runManualModelSwitch(targetModel, targetEffort)",
    "const controls = [zipButton, modelLButton, modelHButton]",
    "ensureManualModelButton(`${APP}-model-l-button`, 'L', 'GPT-6.2', 'instant'",
    "ensureManualModelButton(`${APP}-model-h-button`, 'H', 'GPT-6.2', 'high'",
    "const screenOptimizationTurns = new Set()",
    "contain-intrinsic-block-size:auto 240px",
    "function processScreenOptimizationMutations(",
    "overlayPositionFrame = requestAnimationFrame"
  ]) assert.ok(tweaks.includes(needle), "missing current contract: " + needle);
  assert.doesNotMatch(tweaks, /MANUAL_MODEL_TARGETS|scheduleManualModelRetry|setInterval\(runManualModel|modelLock/);
});

test("settings have one transactional authority and consumers do not fall back to legacy storage",()=>{
  assert.match(tweaks,/indexedDB\.open\(SETTINGS_DB, 1\)/);
  assert.match(tweaks,/store\.get\(STORE_KEYS\.settings\)/);
  assert.match(tweaks,/store\.put\(record, STORE_KEYS\.settings\)/);
  assert.match(tweaks,/store\.add\(record, STORE_KEYS\.settings\)/);
  assert.match(tweaks,/record\.revision <= settingsRevision/);
  assert.doesNotMatch(tweaks,/localStorage\.(?:setItem|removeItem|clear)\(/);
  assert.doesNotMatch(content,/localStorage/);
  assert.doesNotMatch(keyboard,/localStorage/);
  assert.match(content,/cgpuiAttachmentSettings/);
  assert.match(keyboard,/cgpuiKeyboardSettings/);
});

test("surface detection has no default-Chat escape hatch or unused transition metadata",()=>{
  assert.doesNotMatch(tweaks,/allowDefault|reconcileSurface|pendingSurfaceRequest = \{requested, reason/);
  assert.match(tweaks,/surfaceFromComposerShell\(\) \|\| 'unknown'/);
});
