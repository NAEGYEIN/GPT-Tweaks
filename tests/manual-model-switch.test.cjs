const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.resolve(__dirname, "../src/tweaks.js"), "utf8");

test("manual model switch is explicit, bounded and target-scoped for GPT-6.2 only", () => {
  for (const needle of [
    "const MANUAL_MODEL_TRIGGER_SELECTOR",
    'data-composer-navigation-target="reasoning"',
    "const MANUAL_MODEL_EFFORTS = new Set(['instant', 'high'])",
    "function validManualModelTarget(targetModel)",
    "async function selectManualModel(state, targetModel)",
    "getManualModelRowTitle(row) === targetModel",
    "function parseManualModelTitle(value, allowEffortSuffix = false)",
    "function getManualTriggerModelTitle(trigger)",
    "function getConfirmedManualModelTitle(state)",
    "getConfirmedManualModelTitle(next) === targetModel",
    "async function setManualModelEffort(state, targetModel, targetEffort)",
    "getConfirmedManualModelTitle(current) !== targetModel",
    "getConfirmedManualModelTitle(nextState) !== targetModel",
    "async function runManualModelSwitch(targetModel, targetEffort)",
    "getConfirmedManualModelTitle(state) !== targetModel",
    "async function closeManualModelPicker(",
    "const ownedTrigger = findManualModelTrigger();",
    "function manualModelAttemptValid(",
    "function beginManualModelAttempt(",
    "menuClosed = await closeManualModelPicker(attempt);",
    "attempt?.dispose();",
    "globalThis.__cgpuiManualModelEngine",
    "const controls = [zipButton, modelLButton, modelHButton]",
    "ensureManualModelButton(`${APP}-model-l-button`, 'L', 'GPT-6.2', 'instant', 'GPT-6.2 Instant로 전환')",
    "ensureManualModelButton(`${APP}-model-h-button`, 'H', 'GPT-6.2', 'high', 'GPT-6.2 High로 전환')",
  ]) assert.ok(source.includes(needle), "missing manual model contract: " + needle);

  assert.doesNotMatch(source, /MANUAL_MODEL_TARGETS/);
  assert.doesNotMatch(source, /model-56h-button|model56HighButton/);
  assert.doesNotMatch(source, /scheduleManualModelRetry|manualModelRetry|setInterval\(runManualModel/);
});
