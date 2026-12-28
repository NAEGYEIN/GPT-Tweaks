const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../popup/popup.js"), "utf8");

async function openPopup({activeId=99, eligible=true, status="clear", confirm=false, reload=async()=>{}}={}) {
  const elements = new Map();
  const messages = [], queries = [], requests = [], confirmations = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, disabled:false, textContent:"", dataset:{}, handlers:{},
      classList:{add(){},remove(){},toggle(){}},
      addEventListener(type, handler) { this.handlers[type] = handler; }
    });
    return elements.get(id);
  };
  const runtime = {
    document:{getElementById:element,querySelectorAll:()=>[...elements.values()]},
    confirm:question=>{confirmations.push(question);return confirm;},
    chrome:{
      runtime:{getManifest:()=>({version:"0.9.0"})},
      tabs:{
        query:async query=>{
          queries.push(query);
          return query.url ? eligible ? [{id:activeId}] : [] : [{id:99}];
        },
        sendMessage:async (id,message)=>{
          messages.push([id,message.type]);
          if (message.type === "get-state") return {ok:true,settings:{}};
          if (status instanceof Error) throw status;
          return {ok:true,status};
        },
        reload:async id=>{requests.push(id);await reload(id);}
      }
    }
  };
  vm.runInNewContext(source,runtime);
  await new Promise(resolve=>setImmediate(resolve));
  return {element,messages,queries,requests,confirmations,click:()=>element("reloadPage").handlers.click()};
}

test("explicit refresh requests only the popup's current ChatGPT tab, once", async () => {
  let release;
  const wait = new Promise(resolve=>{release=resolve;});
  const popup = await openPopup({reload:()=>wait});
  const pending = popup.click();
  await new Promise(resolve=>setImmediate(resolve));
  await popup.click();
  assert.deepEqual(popup.requests,[99]);
  assert.deepEqual(popup.messages,[[99,"get-state"],[99,"reload-safety"]]);
  assert.equal(popup.queries[1].active,true);
  assert.equal(popup.queries[1].currentWindow,true);
  assert.deepEqual(Array.from(popup.queries[1].url),["https://chatgpt.com/*"]);
  release();
  await pending;
  assert.match(popup.element("notice").textContent,/현재 ChatGPT 탭/);
  assert.equal(popup.element("reloadPage").disabled,false);
});

test("disconnected or ambiguous current tab can only be refreshed with explicit confirmation", async () => {
  for (const status of ["unknown", new Error("Receiving end does not exist")]) {
    const denied = await openPopup({status});
    await denied.click();
    assert.deepEqual(denied.requests,[]);
    assert.match(denied.confirmations[0],/초안이나 첨부/);
    const allowed = await openPopup({status,confirm:true});
    await allowed.click();
    assert.deepEqual(allowed.requests,[99]);
    assert.equal(allowed.confirmations.length,1);
  }
});

test("known draft, attachments or generation cannot be refreshed from the popup", async () => {
  const popup = await openPopup({status:"busy",confirm:true});
  await popup.click();
  assert.deepEqual(popup.requests,[]);
  assert.deepEqual(popup.confirmations,[]);
  assert.match(popup.element("notice").textContent,/새로고침하지 않았습니다/);
});

test("changed active tab or non-ChatGPT tab is not refreshed", async () => {
  for (const tabs of [{activeId:88},{eligible:false}]) {
    const popup = await openPopup(tabs);
    await popup.click();
    assert.deepEqual(popup.requests,[]);
    assert.equal(popup.element("reloadPage").disabled,false);
  }
});
