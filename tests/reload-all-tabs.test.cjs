const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../popup/popup.js"), "utf8");

async function openPopup(tabs, reload) {
  const elements = new Map();
  const messages = [];
  const queries = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, disabled: false, textContent: "", dataset: {}, handlers: {},
      classList: {add() {}, remove() {}, toggle() {}},
      addEventListener(type, handler) { this.handlers[type] = handler; }
    });
    return elements.get(id);
  };
  const runtime = {
    document: {
      getElementById: element,
      querySelectorAll: () => [...elements.values()]
    },
    chrome: {
      runtime: {getManifest: () => ({version: "0.4.7"})},
      tabs: {
        query: async query => {
          queries.push(query);
          if (query.active) return [{id: 99}];
          if (tabs instanceof Error) throw tabs;
          return tabs;
        },
        sendMessage: async (id, message) => {
          messages.push(message.type);
          throw new Error("Receiving end does not exist");
        },
        reload
      }
    }
  };
  vm.runInNewContext(source, runtime);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(element("reloadPage").disabled, false);
  return {element, messages, queries, click: () => element("reloadPage").handlers.click()};
}

test("popup requests every tab before waiting, including disconnected, drafting and generating tabs", async () => {
  // Those states are intentionally absent from the API: the popup must never
  // ask a content script to authorize the user's reload request.
  const tabs = [1, 2, 3, 4, 5, 6].map(id => ({id}));
  tabs.push({id: undefined});
  const requested = [];
  let releaseFirst;
  const first = new Promise(resolve => { releaseFirst = resolve; });
  const popup = await openPopup(tabs, id => {
    requested.push(id);
    if (id === 1) return first;
    if (id === 2) throw new Error("Tab closed");
    if (id === 3) return Promise.reject(new Error("Reload rejected"));
    return Promise.resolve();
  });
  const operation = popup.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requested, [1, 2, 3, 4, 5, 6]);
  await popup.click();
  assert.equal(requested.length, 6, "Repeated click while pending duplicates requests");
  releaseFirst();
  await operation;
  assert.equal(popup.messages.filter(type => type !== "get-state").length, 0);
  assert.equal(popup.element("notice").textContent, "새로고침 요청 4개 · 실패 2개");
  assert.equal(popup.element("reloadPage").disabled, false);
  assert.deepEqual(Array.from(popup.queries[1].url), ["https://chatgpt.com/*"]);
});

test("empty targets and query failure leave the popup reload button usable", async () => {
  for (const tabs of [[], new Error("Query failed")]) {
    const popup = await openPopup(tabs, () => assert.fail("Unexpected reload"));
    await popup.click();
    assert.equal(popup.element("reloadPage").disabled, false);
    assert.match(popup.element("notice").textContent, /열려 있는 ChatGPT 탭이 없습니다|Query failed/);
  }
});

test("successful reload requests report every ChatGPT tab", async () => {
  const requested = [];
  const popup = await openPopup([{id: 4}, {id: 8}], async id => requested.push(id));
  await popup.click();
  assert.deepEqual(requested, [4, 8]);
  assert.equal(popup.element("notice").textContent, "2개 ChatGPT 탭에 새로고침을 요청했습니다.");
});
