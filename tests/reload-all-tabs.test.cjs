const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {randomUUID} = require("node:crypto");
const source = fs.readFileSync(path.join(__dirname, "../popup/popup.js"), "utf8");
const popupUrl = "chrome-extension://test/popup/popup.html";
const target = (id,extra={}) => ({id,url:`https://chatgpt.com/c/${id}`,status:"complete",...extra});
const trusted={id:"test",url:popupUrl};
const copy = x => JSON.parse(JSON.stringify(x));
const tick = () => new Promise(resolve=>setImmediate(resolve));

function openWorker(tabs,{get=async id=>tabs.find(t=>t.id===id),send=async (_id,m)=>m.type==="reload-prepare"?{ok:true,status:"clear",lease:"lease"}:{ok:true,status:"requested"},query=async()=>tabs}={}) {
  let listener;
  const queries=[],messages=[],gets=[];
  const runtime={
    URL,crypto:{randomUUID},setTimeout,clearTimeout,
    chrome:{runtime:{id:"test",getURL:()=>popupUrl,onMessage:{addListener(fn){listener=fn}}},
      tabs:{query:async q=>{queries.push(copy(q));return query();},get:async id=>{gets.push(id);return get(id);},
        sendMessage:async(id,m,options)=>{messages.push([id,copy(m),copy(options)]);return send(id,m);}}}
  };
  vm.runInNewContext(source,runtime);
  function request(type,sender=trusted) {
    return new Promise(resolve=>{
      const response=listener({app:"chatgpt-tweaks",type},sender,x=>resolve(copy(x)));
      if(response!==true && sender!==trusted) resolve(null);
    });
  }
  return {queries,messages,gets,request,closeSender(type){listener({app:"chatgpt-tweaks",type},trusted,()=>{})}};
}

test("worker waits for explicit trusted popup start, searches all windows exactly and classifies each unique tab",async()=>{
  const tabs=[target(1,{windowId:12}),target(2,{windowId:32}),target(3),target(4),target(5),target(6),target(7),target(8),target(9,{discarded:true}),target(10,{status:"loading"}),target(11,{url:"https://example.com/"}),target(12,{url:"https://chatgpt.com.evil.invalid/"}),target(13,{url:undefined}),target(1,{windowId:12})];
  const count=new Map();
  const worker=openWorker(tabs,{get:async id=>{
    const n=(count.get(id)||0)+1;count.set(id,n);
    if(id===5&&n===2)return target(id,{url:"https://example.com/"});
    if(id===6)throw Error("tab closed");
    return tabs.find(t=>t.id===id);
  },send:async(id,m)=>{
    if(m.type==="reload-prepare"){
      if(id===2)return {ok:true,status:"busy"};
      if(id===3)return {ok:true,status:"unknown"};
      if(id===4)throw Error("disconnected");
      return {ok:true,status:"clear",lease:`lease-${id}`};
    }
    assert.equal(m.lease,`lease-${id}`);
    if(id===7)return {ok:true,status:"unknown"}; // same URL, new document rejects lease
    if(id===8)throw Error("commit acknowledgement lost");
    return {ok:true,status:"requested"};
  }});
  assert.deepEqual((await worker.request("reload-all-status")).job,{phase:"idle"});
  assert.equal(await worker.request("reload-all-start",{id:"test",url:"https://chatgpt.com/"}),null);
  assert.equal(worker.queries.length,0);
  const result=(await worker.request("reload-all-start")).job;
  assert.deepEqual(worker.queries,[{url:["https://chatgpt.com/*"]}]);
  assert.deepEqual(result,{phase:"complete",counts:{total:11,requested:1,protected:1,unknown:8,error:1},queryFailed:false});
  assert.deepEqual(worker.messages.filter(x=>x[1].type==="reload-commit").map(x=>x[0]).sort(),[1,7,8]);
  assert(worker.messages.every(x=>x[2].frameId===0));
  assert(worker.messages.every(x=>x[1].expectedUrl===target(x[0]).url));
  assert.equal(worker.messages.filter(x=>x[0]===1&&x[1].type==="reload-commit").length,1);
});

test("duplicate clicks and popup closure join one job; reopening reads final counts",async()=>{
  let release;
  const waiting=new Promise(r=>release=r);
  const worker=openWorker([target(1),target(2)],{send:async (_id,m)=>{
    if(m.type==="reload-prepare") {await waiting;return {ok:true,status:"clear",lease:"lease"};}
    return {ok:true,status:"requested"};
  }});
  worker.closeSender("reload-all-start");
  await tick();
  const pending=worker.request("reload-all-start");
  const running=(await worker.request("reload-all-status")).job;
  assert.equal(running.phase,"running");assert.equal(running.counts.total,2);
  assert.equal(worker.queries.length,1);
  const reopened=worker.request("reload-all-wait");
  release();
  const [a,b]=await Promise.all([pending,reopened]);
  assert.deepEqual(a,b);
  assert.equal(a.job.counts.requested,2);
  assert.deepEqual(await worker.request("reload-all-status"),a);
  assert.equal(worker.messages.filter(x=>x[1].type==="reload-commit").length,2);
});

test("worker reports query failure and never retries or claims a completed load",async()=>{
  const worker=openWorker([],{query:async()=>{throw Error("query rejected")}});
  const result=(await worker.request("reload-all-start")).job;
  assert.equal(result.queryFailed,true);
  assert.equal(result.counts.requested,0);
  assert.equal(worker.queries.length,1);
  assert.equal(worker.messages.length,0);
});

async function openPopup(worker) {
  const elements=new Map();
  const element=id=>{
    if(!elements.has(id))elements.set(id,{id,disabled:false,textContent:"",dataset:{},handlers:{},
      classList:{add(){},remove(){},toggle(){}},addEventListener(type,fn){this.handlers[type]=fn}});
    return elements.get(id);
  };
  const messages=[];
  vm.runInNewContext(source,{document:{getElementById:element,querySelectorAll:()=>[...elements.values()]},setTimeout,clearTimeout,
    chrome:{runtime:{getManifest:()=>({version:"0.11"}),sendMessage:async m=>{messages.push(m.type);return worker.request(m.type)}},
      tabs:{query:async()=>[{id:99}],sendMessage:async()=>({ok:true,settings:{}})}}});
  await tick();
  return {element,messages,click:()=>element("reloadPage").handlers.click()};
}

test("popup asks the persistent worker, surfaces bounded counts, and does not equate request with completed reload",async()=>{
  const worker=openWorker([target(1)]);
  const popup=await openPopup(worker);
  await popup.click();
  assert.deepEqual(popup.messages,["reload-all-status","reload-all-start"]);
  assert.match(popup.element("reloadResult").textContent,/대상 1 · 요청 1 · 보호 0 · 판별 불가 0 · 실패\/확인 불가 0/);
  assert.match(popup.element("reloadResult").textContent,/실제 로드 완료를 뜻하지 않습니다/);
  assert.equal(popup.element("reloadPage").disabled,false);
});
