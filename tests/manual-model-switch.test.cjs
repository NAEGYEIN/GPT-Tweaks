const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.resolve(__dirname, "../src/tweaks.js"), "utf8");

test("removed model shortcuts leave only ZIP and no native picker control", () => {
  assert.match(source, /const zipButton = ensureZipButton\(\)/);
  assert.match(source, /if \(child !== zipButton\) child\.remove\(\)/);
  assert.doesNotMatch(source, /model-[lih]-button|model-56h-button|__cgpuiManualModelEngine|ManualModel|MANUAL_MODEL|modelPickerView|data-model-picker-view|data-selected-reasoning-effort|data-composer-navigation-target="reasoning"/);
});
