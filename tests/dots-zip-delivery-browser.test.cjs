const {syntheticAttachmentSource} = require("./fixtures/attachment-input.cjs");
 const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
const test=require('node:test');
test('synthetic Dots: actual ZIP worker bytes, mixed batch and retained native file input', {
 skip:process.env.RUN_BROWSER_TEST !== '1' && 'Dedicated Chromium fixture',timeout:30000
},async()=>{
 const {chromium}=require('playwright');
 const b=await chromium.launch({channel:'chromium',headless:true});
 try{
 const c=await b.newContext(); const p=await c.newPage();const errs=[];
 p.on('pageerror',e=>errs.push(e.message));p.on('console',e=>{if(e.type()==='error')errs.push(e.text())});
 const content='<main><form id="original"><div contenteditable="true" role="textbox" aria-label="메시지" style="height:40px"></div><button type="button" aria-label="파일 등 추가">+</button><input type="file" multiple></form></main>';
 await c.route('**/*',r=>{const u=new URL(r.request().url()); if(u.hostname==='chatgpt.com' && u.pathname==='/dots/test')return r.fulfill({contentType:'text/html; charset=utf-8',body:content});
 const name=u.pathname.split('/').at(-1);
 if(u.hostname==='extension-fixture.invalid'&&['zip-bridge.html','zip-bridge.js','zip-worker.js','vendor-fflate.js'].includes(name))
 return r.fulfill({contentType:name.endsWith('.html')?'text/html':'application/javascript',body:fs.readFileSync(path.join(__dirname,'..','src',name))});
 return r.abort()});
 await c.addInitScript(()=>{window.chrome=window.chrome||{};window.chrome.runtime={getURL:path=>'https://extension-fixture.invalid/'+path,onMessage:{addListener(fn){window.reloadSafety=()=>new Promise(resolve=>fn({app:'chatgpt-tweaks',type:'reload-safety'},{},resolve))}}}});
 await p.goto('https://chatgpt.com/dots/test');
 await p.addScriptTag({path:path.join(__dirname,'../src/tweaks.js')});
 await p.addScriptTag({content:syntheticAttachmentSource()});
 await p.waitForSelector('#cgpui-zip-mode-button');
 await p.evaluate(()=>{window.results=[];window.retain=false;document.querySelector('input[type=file]').addEventListener('change',async e=>{
   const owner=e.target.form.id, files=[...e.target.files];
   const rows=await Promise.all(files.map(async f=>({owner,name:f.name,bytes:[...new Uint8Array(await f.arrayBuffer())]})));
   window.results.push(rows);if(!window.retain)e.target.value='';
 })});
 async function paste(data,checkBusy=false){return p.evaluate(async ({data,checkBusy})=>{
   const dt=new DataTransfer();
   if(data==='txt') dt.setData('text/plain','가'.repeat(1001));
   else if(data==='cap-zip'||data==='cap-drop'||data==='cap-native'){
     for(let i=0;i<21;i++){
       if(data==='cap-native'){
         const png=new Uint8Array(64);
         png.set([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,12,0,0,0,12]);
         dt.items.add(new File([png],'screen-'+i+'.png',{type:'image/png'}));
       }else dt.items.add(new File([new Uint8Array([i,2,3,4])],'file-'+i+'.webp',{type:'image/webp'}));
     }
   }else {
     if(data==='mix'){
       const png=new Uint8Array(64);png.set([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,12,0,0,0,12]);
       dt.items.add(new File([png],'screen.png',{type:'image/png'}));
       dt.items.add(new File(['note'],'note.txt',{type:'text/plain'}));
     }
     dt.items.add(new File([new Uint8Array([1,2,3,4])],'sample.webp',{type:'image/webp'}));
   }
   const event=data==='cap-drop'
     ? new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt})
     : new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt});
   const intercepted=!document.querySelector('[role=textbox]').dispatchEvent(event);
   if (checkBusy && intercepted && (await window.reloadSafety()).status !== 'busy') throw Error('pending attachment was not protected');
   return intercepted;
 },{data,checkBusy})}
 assert.ok(await paste('txt'));await p.waitForFunction(()=>results.length===1);let result=await p.evaluate(()=>results[0][0]);assert.equal(result.owner,'original');assert.equal(Buffer.from(result.bytes).toString('utf8').replace(/^\uFEFF/,''),'가'.repeat(1001));
 assert.ok(await paste('zip',true));await p.waitForFunction(()=>results.length===2,null,{timeout:12000}).catch(e=>{throw Error(e.message+' '+errs.join('; '))});result=await p.evaluate(()=>results[1][0]);assert.match(result.name,/\.zip$/);assert.equal(result.owner,'original');
 await p.waitForFunction(()=>!window.__cgpuiAttachmentBusy()); assert.equal(await p.evaluate(async()=> (await window.reloadSafety()).status),'clear');
 const unzip=require('../src/vendor-fflate.js').unzipSync;const entries=unzip(Uint8Array.from(result.bytes));assert.deepEqual([...entries['sample.webp']],[1,2,3,4]);assert.deepEqual(errs,[]);
 await p.evaluate(()=>{window.retain=true});
 assert.ok(await paste('mix'));await p.waitForFunction(()=>results.length===3);
 const batch=await p.evaluate(()=>results[2]);assert.equal(batch.length,3);assert.ok(batch.every(f=>f.owner==='original'));
 assert.equal(batch[0].name,'screen.png');assert.equal(batch[1].name,'note.txt');
 assert.deepEqual([...unzip(Uint8Array.from(batch[2].bytes))['sample.webp']],[1,2,3,4]);
 assert.equal(await paste('txt'),false);assert.equal(await paste('mix'),false);
 assert.equal(await p.evaluate(()=>document.querySelector('input[type=file]').files.length),3);
 await p.evaluate(()=>{document.querySelector('input[type=file]').value='';window.retain=false});
 assert.ok(await paste('txt'));await p.waitForFunction(()=>results.length===4);assert.deepEqual(errs,[]);
 // Source count and final attachments differ: one ZIP counts as one.
 assert.equal(await paste('cap-native'),false);
 for (const [i,kind] of ['cap-zip','cap-drop'].entries()){
   assert.ok(await paste(kind));
   await p.waitForFunction(n=>results.length===n,5+i);
   const archived=await p.evaluate(n=>results[n],4+i);
   assert.equal(archived.length,1);
   assert.equal(archived[0].owner,'original');
   const files=unzip(Uint8Array.from(archived[0].bytes));
   assert.equal(Object.keys(files).length,21);
   for(let j=0;j<21;j++)assert.deepEqual([...files['file-'+j+'.webp']],[j,2,3,4]);
 }
 assert.deepEqual(errs,[]);
 } finally {await b.close()}
});
