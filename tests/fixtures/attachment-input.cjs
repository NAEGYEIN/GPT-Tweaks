const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const file = path.join(__dirname, "../../src/content.js");

// Browser fixtures, not extension/runtime configuration. The older local
// fixtures generate synthetic drags/pastes; adapt only the fixture's loaded
// copy so they can exercise ownership, conversion, and delivery. These are
// not tests of real user trust or site acceptance. The separate unmodified
// browser smoke and Node policy tests check actual production rejection.
function syntheticAttachmentSource() {
  const source = fs.readFileSync(file, "utf8");
  const gate = "return event.isTrusted === true && event.cancelable === true && !event.defaultPrevented;";
  assert.equal(source.split(gate).length, 2, "review intentional fixture trust override after guard changes");
  return `
(function () {
  let last = "", epoch = 0;
  globalThis.__cgpuiReadAttachmentPolicy = function () {
    const raw = document.documentElement.dataset.cgpuiAttachmentSettings || "";
    if (raw !== last) { last = raw; epoch++; }
    if (!raw) return null;
    return {...JSON.parse(raw), epoch, experimentalChatAttachments: true, experimentalDotsAttachments: true};
  };
  globalThis.__cgpuiReadAttachmentSurface = function () {
    const ds = document.documentElement.dataset;
    return {surface: ds.cgpuiSurface, surfaceSerial: ds.cgpuiSurfaceSerial};
  };
})();
` + source.replace(gate, "return event.cancelable === true && !event.defaultPrevented;");
}

module.exports = {syntheticAttachmentSource};
