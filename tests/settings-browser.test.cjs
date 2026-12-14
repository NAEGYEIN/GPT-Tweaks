const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawn, spawnSync} = require("node:child_process");

const root = path.resolve(__dirname, "..");

// Test-only storage comparison, running without the product script.
function storageProbe(){
  const initial={screenOptimization:true,chatMaxWidth:1400,zipAutoMode:true};
  const trace=[];
  const now=()=>performance.timeOrigin+performance.now();
  window.addEventListener("storage",e=>{
    if(e.key?.startsWith("fixture.probe."))trace.push({event:"storage",key:e.key,value:e.newValue,at:now()});
  });
  const dbReady=new Promise((resolve,reject)=>{
    const request=indexedDB.open("fixture-settings-probe",1);
    request.onupgradeneeded=()=>request.result.createObjectStore("state");
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
  function localRead(key){return JSON.parse(localStorage.getItem(key))||{...initial};}
  function idbOperation(db,m){
    return new Promise((resolve,reject)=>{
      const tx=db.transaction("state",m.op==="read"?"readonly":"readwrite");
      const store=tx.objectStore("state");
      let before,next,at;
      tx.oncomplete=()=>resolve({ok:true,before,next,at,completed:now()});
      tx.onabort=()=>m.abort?resolve({ok:false,before,next,at,aborted:now()}):reject(tx.error||new Error("Unexpected transaction abort"));
      const read=store.get(m.key);
      read.onsuccess=()=>{
        at=now();
        before=read.result||{...initial};
        next=m.op==="read"?before:{...before,...m.patch};
        if(m.op!=="read"){
          const put=store.put(next,m.key);
          if(m.abort)put.onsuccess=()=>tx.abort();
        }
      };
    });
  }
  chrome.runtime.onMessage.addListener((m,_s,reply)=>{
    if(m.type!=="fixture-probe")return;
    const run=async()=>{
      if(m.op==="trace")return trace;
      if(m.backend==="idb")return idbOperation(await dbReady,m);
      if(m.op==="read")return localRead(m.key);
      return navigator.locks.request("cgpui.settings.v1",()=>{
        const at=now(),before=localRead(m.key),next={...before,...m.patch};
        localStorage.setItem(m.key,JSON.stringify(next));
        const result={ok:true,before,next,at,written:now()};
        trace.push({event:"write",key:m.key,...result});
        return result;
      });
    };
    run().then(reply,error=>reply({ok:false,error:String(error)}));
    return true;
  });
}

async function withSettingsTabs(run,{probeOnly=false}={}) {
  const {chromium} = require("playwright");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "settings-browser-"));
  let server=null, context=null;
  try {
    const ext=path.join(temp,"extension");
    fs.mkdirSync(ext);
    fs.copyFileSync(path.join(root,"src","tweaks.js"),path.join(ext,"tweaks.js"));
    fs.writeFileSync(path.join(ext,"manifest.json"),JSON.stringify({
      manifest_version:3,name:"Settings serialization fixture",version:"0.0.1",
      permissions:["tabs"],
      background:{service_worker:"background.js"},
      content_scripts:[{matches:["https://chatgpt.com/c/*"],js:probeOnly?["lock-fixture.js","storage-probe.js"]:["tweaks.js","lock-fixture.js"],run_at:"document_start",world:"ISOLATED"}]
    }));
    fs.writeFileSync(path.join(ext,"background.js"),"chrome.runtime.onInstalled.addListener(()=>{});");
    // Test-only probe executes in the same isolated world as the actual writer.
    // Holding the same lock makes overlap and the absence of early writes observable.
    fs.writeFileSync(path.join(ext,"lock-fixture.js"),[
      'let releaseFixtureLock;',
      'chrome.runtime.onMessage.addListener((m,_s,reply)=>{',
      ' if(m.type==="fixture-hold"){navigator.locks.request("cgpui.settings.v1",()=>new Promise(resolve=>{releaseFixtureLock=resolve;reply(true);}));return true;}',
      ' if(m.type==="fixture-release"){releaseFixtureLock();releaseFixtureLock=null;reply(true);return;}',
      ' if(m.type==="fixture-pending"){navigator.locks.query().then(s=>reply(s.pending.filter(x=>x.name==="cgpui.settings.v1").length));return true;}',
      '});'
    ].join("\n"));
    if(probeOnly)fs.writeFileSync(path.join(ext,"storage-probe.js"),"("+storageProbe.toString()+")();");
    const fixture=path.join(temp,"fixture.html");
    const html=fs.readFileSync(path.join(__dirname,"fixtures","runtime-current.html"),"utf8");
    assert.ok(html.includes('<script src="/tweaks.js"></script>'));
    fs.writeFileSync(fixture,probeOnly?"<!doctype html><title>Storage probe</title>":html.replace('<script src="/tweaks.js"></script>',""));
    const key=path.join(temp,"key.pem"),cert=path.join(temp,"cert.pem");
    const openssl=spawnSync("openssl",["req","-x509","-nodes","-newkey","rsa:2048","-keyout",key,"-out",cert,"-days","1","-subj","/CN=chatgpt.com"],{encoding:"utf8",timeout:10000});
    assert.equal(openssl.status,0,openssl.stderr);
    const serverJs=[
      'const https=require("node:https"),fs=require("node:fs");',
      'const html=fs.readFileSync(process.argv[3]);',
      'const srv=https.createServer({key:fs.readFileSync(process.argv[1]),cert:fs.readFileSync(process.argv[2])},(_req,res)=>{',
      'res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end(html);});',
      'srv.listen(0,"127.0.0.1",()=>process.stdout.write(String(srv.address().port)+"\\n"));'
    ].join("");
    server=spawn(process.execPath,["-e",serverJs,key,cert,fixture],{stdio:["ignore","pipe","pipe"]});
    const port=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("settings fixture start timeout")),5000);
      server.stdout.once("data",d=>{clearTimeout(timer);const value=Number(String(d).trim());value?resolve(value):reject(new Error(String(d)));});
      server.once("error",reject);
    });
    context=await chromium.launchPersistentContext(path.join(temp,"profile"),{
      channel:"chromium",headless:true,ignoreHTTPSErrors:true,
      args:["--no-proxy-server","--host-resolver-rules=MAP chatgpt.com 127.0.0.1","--disable-extensions-except="+ext,"--load-extension="+ext]
    });
    const worker=context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
    const origin="https://chatgpt.com:"+port;
    const legacy=JSON.stringify({
      screenOptimization:true,chatMaxWidth:1400,zipAutoMode:true,
      pasteTextThreshold:3000,sendShortcut:"Alt+Enter",newlineShortcut:"Enter"
    });
    // Seed the old value on a path excluded from the fixture content script.
    // Both product tabs must initialize from the same existing value.
    if(!probeOnly){
      const seed=await context.newPage();
      await seed.goto(origin+"/seed",{waitUntil:"domcontentloaded"});
      await seed.evaluate(raw=>localStorage.setItem("cgpui.settings.v1",raw),legacy);
      await seed.close();
    }
    const a=await context.newPage(),b=await context.newPage();
    await a.goto(origin+"/c/settings-a",{waitUntil:"domcontentloaded"});
    await b.goto(origin+"/c/settings-b",{waitUntil:"domcontentloaded"});
    if(!probeOnly)for(const page of [a,b])await page.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button"),null,{timeout:8000,polling:50});
    const ids=await worker.evaluate(async origin=>{
      const tabs=await chrome.tabs.query({});
      return ["a","b"].map(s=>tabs.find(t=>t.url===origin+"/c/settings-"+s)?.id);
    },origin);
    assert.ok(ids.every(Number.isInteger));
    const send=(id,message)=>worker.evaluate(({id,message})=>chrome.tabs.sendMessage(id,message),{id,message});
    const request=(id,type,extra={})=>send(id,{app:"chatgpt-tweaks",type,...extra});
    await run({a,b,ids,send,request,worker,legacy});
  } finally {
    if(context)await context.close();
    if(server)server.kill();
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  }
}

test("isolated extension tabs migrate once and serialize popup patches and Z toggles transactionally", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in dedicated Chromium browser gate",
  timeout: 45000
}, async () => {
  await withSettingsTabs(async ({a,b,ids,send,request,worker,legacy})=>{
    const readRecord=page=>page.evaluate(()=>new Promise((resolve,reject)=>{
      const request=indexedDB.open("cgpui.settings",1);
      request.onupgradeneeded=()=>request.transaction.abort();
      request.onerror=()=>reject(request.error);
      request.onsuccess=()=>{
        const db=request.result,tx=db.transaction("settings","readonly");
        const read=tx.objectStore("settings").get("cgpui.settings.v1");
        tx.oncomplete=()=>{db.close();resolve(read.result);};
        tx.onabort=()=>{db.close();reject(tx.error);};
      };
    }));
    const raw=async page=>(await readRecord(page)).settings;
    for(const page of [a,b]){
      const record=await readRecord(page);
      assert.equal(record.revision,0);
      // The removed legacy 3000 value migrates as the 1000 default; the original is kept.
      assert.equal(record.settings.pasteTextThreshold,1000);
      assert.equal(record.settings.sendShortcut,"Alt+Enter");
      assert.equal(await page.evaluate(()=>localStorage.getItem("cgpui.settings.v1")),legacy);
      assert.equal(await page.evaluate(()=>JSON.parse(document.documentElement.dataset.cgpuiAttachmentSettings).pasteTextThreshold),1000);
    }
    assert.equal((await request(ids[0],"reset-settings")).ok,true);
    const before=await raw(a);
    assert.equal(before.zipAutoMode,true);
    assert.equal(before.screenOptimization,true);
    assert.equal(await send(ids[0],{type:"fixture-hold"}),true);
    const patches=worker.evaluate(ids=>Promise.all([
      chrome.tabs.sendMessage(ids[0],{app:"chatgpt-tweaks",type:"patch-settings",patch:{screenOptimization:false}}),
      chrome.tabs.sendMessage(ids[1],{app:"chatgpt-tweaks",type:"patch-settings",patch:{wideChat:false}})
    ]),ids);
    await b.locator("#cgpui-zip-mode-button").evaluate(button=>button.click());
    let pending=0;
    for(let i=0;i<80 && pending<3;i++){
      pending=await send(ids[0],{type:"fixture-pending"});
      if(pending<3)await new Promise(resolve=>setTimeout(resolve,50));
    }
    // The release must happen before asserting, so failed tests also settle.
    const heldState=await raw(a);
    assert.equal(await send(ids[0],{type:"fixture-release"}),true);
    const responses=await patches;
    assert.equal(pending,3);
    assert.deepEqual(heldState,before);
    assert.ok(responses.every(r=>r.ok));
    // Poll the background tab with a timer, not animation frames. A hidden
    // tab can suspend requestAnimationFrame before the other writer commits.
    try {
      await a.waitForFunction(()=>{
        const snapshot=JSON.parse(document.documentElement.dataset.cgpuiAttachmentSettings||"null");
        return snapshot?.zipAutoMode===false &&
          document.querySelectorAll('[data-cgpui-screen-optimized="1"]').length===0 &&
          !document.getElementById("cgpui-wide-style");
      },null,{timeout:8000,polling:50});
      const final=await raw(a);
      assert.equal(final.zipAutoMode,false);
      assert.equal(final.screenOptimization,false);
      assert.equal(final.wideChat,false);
    } catch (error) {
      throw new Error("Cross-tab final storage mismatch: "+JSON.stringify({
        responses,a:await raw(a),b:await raw(b),
        locks:await send(ids[0],{type:"fixture-pending"}),
        aVisibility:await a.evaluate(()=>document.visibilityState),
        bVisibility:await b.evaluate(()=>document.visibilityState)
      }),{cause:error});
    }
    for(const page of [a,b]){
      await page.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button")?.getAttribute("aria-pressed")==="false",null,{timeout:8000,polling:50});
      await page.waitForFunction(()=>document.querySelectorAll('[data-cgpui-screen-optimized="1"]').length===0,null,{timeout:8000,polling:50});
      const settings=await raw(page);
      assert.equal(settings.zipAutoMode,false);
      assert.equal(settings.screenOptimization,false);
      assert.equal(settings.wideChat,false);
    }
    // Deliver intentionally stale legacy and broadcast payloads after all
    // three writes. Only the committed database record is authoritative.
    await a.evaluate(before=>{
      window.dispatchEvent(new StorageEvent("storage",{key:"cgpui.settings.v1",newValue:JSON.stringify(before)}));
      const channel=new BroadcastChannel("cgpui.settings.v1");
      channel.postMessage(before);
      channel.close();
    },before);
    const exported=await request(ids[0],"export-state");
    assert.equal(exported.state.settings.zipAutoMode,false);
    assert.equal(exported.state.settings.screenOptimization,false);
    assert.equal(exported.state.settings.wideChat,false);
    const changed=await request(ids[1],"patch-settings",{patch:{pasteTextThreshold:5000,sendShortcut:"Alt+Enter"}});
    assert.equal(changed.ok,true);
    // Verify actual published consumer snapshots without reloading either tab.
    for(const page of [a,b]){
      await page.waitForFunction(()=>{
        const root=document.documentElement.dataset;
        return JSON.parse(root.cgpuiAttachmentSettings||"null")?.pasteTextThreshold===5000 &&
          JSON.parse(root.cgpuiKeyboardSettings||"null")?.sendShortcut==="Alt+Enter";
      },null,{timeout:8000,polling:50});
      assert.equal(await page.evaluate(()=>localStorage.getItem("cgpui.settings.v1")),legacy);
    }
    // A new document must use the current record, not the retained old source.
    await b.reload({waitUntil:"domcontentloaded"});
    await b.waitForFunction(()=>JSON.parse(document.documentElement.dataset.cgpuiAttachmentSettings||"null")?.pasteTextThreshold===5000,
      null,{timeout:8000,polling:50});
    assert.equal((await raw(b)).wideChat,false);
    assert.equal((await raw(b)).screenOptimization,false);
    assert.equal((await raw(b)).zipAutoMode,false);
    assert.equal(await b.evaluate(()=>localStorage.getItem("cgpui.settings.v1")),legacy);
  });
});

// LocalStorage observations are diagnostic, not a requirement that Chromium
// fail in every run. The original product test above still requires all writes.
test("isolated tabs compare locked localStorage with transactional IndexedDB", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in dedicated Chromium browser gate",
  timeout: 45000
}, async () => {
  await withSettingsTabs(async ({ids,send,worker})=>{
    const initial={screenOptimization:true,chatMaxWidth:1400,zipAutoMode:true};
    const expected={screenOptimization:false,chatMaxWidth:1800,zipAutoMode:false};
    const patches=[{screenOptimization:false},{chatMaxWidth:1800},{zipAutoMode:false}];
    const message=(backend,key,op,patch,abort=false)=>({type:"fixture-probe",backend,key,op,patch,abort});
    const read=(id,backend,key)=>send(id,message(backend,key,"read"));
    const queuedWrites=async(key,targets)=>{
      for(const id of ids)assert.deepEqual(await read(id,"local",key),initial);
      assert.equal(await send(ids[0],{type:"fixture-hold"}),true);
      let responses,pending=0;
      try {
        responses=worker.evaluate(({targets,key,patches})=>Promise.all(targets.map((id,i)=>
          chrome.tabs.sendMessage(id,{type:"fixture-probe",backend:"local",key,op:"write",patch:patches[i]})
        )),{targets,key,patches});
        for(let i=0;i<80&&pending<3;i++){
          pending=await send(ids[0],{type:"fixture-pending"});
          if(pending<3)await new Promise(resolve=>setTimeout(resolve,50));
        }
      } finally {
        assert.equal(await send(ids[0],{type:"fixture-release"}),true);
      }
      const writes=await responses;
      assert.equal(pending,3);
      assert.ok(writes.every(r=>r.ok),JSON.stringify(writes));
      return {writes,reads:await Promise.all(ids.map(id=>read(id,"local",key)))};
    };
    const control=await queuedWrites("fixture.probe.single",[ids[0],ids[0],ids[0]]);
    assert.deepEqual(control.reads[0],expected);
    const cross=await queuedWrites("fixture.probe.cross",[ids[0],ids[1],ids[1]]);
    const traces=await Promise.all(ids.map(id=>send(id,message("local",null,"trace"))));
    console.log("Storage probe localStorage "+JSON.stringify({control,cross,traces}));

    // Each tab has its own connection. The read and write must be part of the
    // same readwrite transaction; no Web Lock or storage event is needed.
    const key="fixture.probe.idb";
    for(const id of ids){
      const result=await read(id,"idb",key);
      assert.equal(result.ok,true);
      assert.deepEqual(result.next,initial);
    }
    const transactions=await worker.evaluate(({ids,key,patches})=>Promise.all([ids[0],ids[1],ids[1]].map((id,i)=>
      chrome.tabs.sendMessage(id,{type:"fixture-probe",backend:"idb",key,op:"write",patch:patches[i]})
    )),{ids,key,patches});
    assert.ok(transactions.every(r=>r.ok),JSON.stringify(transactions));
    const changedCount=value=>Object.keys(initial).filter(k=>value[k]!==initial[k]).length;
    assert.deepEqual(transactions.map(r=>changedCount(r.before)).sort((a,b)=>a-b),[0,1,2]);
    const abort=await send(ids[0],message("idb",key,"write",{chatMaxWidth:960},true));
    assert.equal(abort.ok,false);
    assert.ok(abort.aborted,"the write must reach transaction abort, not a setup error");
    const reads=await Promise.all(ids.map(id=>read(id,"idb",key)));
    console.log("Storage probe IndexedDB "+JSON.stringify({transactions,abort,reads}));
    for(const result of reads){
      assert.equal(result.ok,true);
      assert.deepEqual(result.next,expected);
    }
  },{probeOnly:true});
});
