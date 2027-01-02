const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const source=fs.readFileSync(path.join(__dirname,'../src/tweaks.js'),'utf8');
const fixture=`<!doctype html><meta charset="utf-8"><main>
<form data-chatgpt-composer data-composer-placement="home"><div data-composer-body>
<textarea aria-label="Message" style="width:480px;height:50px"></textarea>
<button type="button" data-testid="composer-plus-btn" aria-label="Add files and more">+</button>
<input type="file" multiple hidden></div></form></main>`;

test('real synthetic DOM: attachment/draft/upload/streaming/unknown state and stale document leases protect reload',{
 skip:process.env.RUN_BROWSER_TEST!=='1'&&'Dedicated synthetic Chromium gate',timeout:30000
},async()=>{
 const {chromium}=require('playwright');
 const browser=await chromium.launch({headless:true,...(process.env.DOTS_CHROMIUM?{executablePath:process.env.DOTS_CHROMIUM}:{})});
 try {
  const context=await browser.newContext();
  let loads=0;
  await context.route('**/*',r=>{
   if(r.request().isNavigationRequest()&&r.request().url()==='https://chatgpt.com/') {loads++;return r.fulfill({contentType:'text/html; charset=utf-8',body:fixture});}
   return r.abort();
  });
  await context.addInitScript({content:`
    window.chrome={runtime:{onMessage:{addListener(fn){window.facility=(m)=>new Promise(resolve=>fn(m,{},resolve));}}}};
    ${source}
  `});
  const page=await context.newPage();await page.goto('https://chatgpt.com/');
  await page.waitForFunction(()=>!!document.querySelector('#cgpui-zip-mode-button'));
  const operation=randomUUID();
  const status=()=>page.evaluate(()=>facility({app:'chatgpt-tweaks',type:'reload-safety'}));
  const prepare=()=>page.evaluate(operation=>facility({app:'chatgpt-tweaks',type:'reload-prepare',operation,expectedUrl:location.href}),operation);
  const commit=lease=>page.evaluate(({operation,lease})=>facility({app:'chatgpt-tweaks',type:'reload-commit',operation,lease,expectedUrl:location.href}),{operation,lease});
  // The independently verified attachment classifier is not loaded here.
  // Absent and ambiguous must be unknown, never "clear"; the fixture then
  // supplies bounded statuses to isolate this reload guard from that suite.
  assert.equal((await status()).status,'unknown');
  await page.evaluate(()=>{window.__cgpuiAttachmentSnapshot=()=>({known:false,count:0})});
  assert.equal((await status()).status,'unknown');
  await page.evaluate(()=>{window.__cgpuiAttachmentSnapshot=()=>({known:true,count:1})});
  assert.equal((await status()).status,'busy');
  await page.evaluate(()=>{window.__cgpuiAttachmentSnapshot=()=>({known:true,count:0})});
  assert.equal((await status()).status,'clear');
  const mount=markup=>page.locator('[data-composer-body]').evaluate((n,html)=>n.insertAdjacentHTML('afterbegin',html),markup);
  await mount('<div id="test-owned" data-composer-attachments data-visible-attachments><span class="group/composer-attachment"><button class="composer-attachment-surface" aria-label="synthetic.txt"></button><button aria-label="synthetic.txt 제거"></button></span></div>');
  assert.equal((await prepare()).status,'busy');
  await page.locator('#test-owned').evaluate(n=>n.remove());
  await page.locator('input[type=file]').setInputFiles({name:'synthetic.txt',mimeType:'text/plain',buffer:Buffer.from('synthetic')});
  assert.equal((await prepare()).status,'busy');
  await page.locator('input[type=file]').setInputFiles([]);
  await mount('<progress id="test-progress" max="100" value="5"></progress>');
  assert.equal((await prepare()).status,'busy');
  await page.locator('#test-progress').evaluate(n=>n.remove());
  await mount('<button id="test-stream" data-testid="stop-button">Stop</button>');
  assert.equal((await prepare()).status,'busy');
  await page.locator('#test-stream').evaluate(n=>n.remove());
  await mount('<div id="test-transcript" role="region" aria-label="받아쓰기 텍스트"><div role="textbox" contenteditable="true">synthetic transcript</div></div>');
  assert.equal((await prepare()).status,'unknown');
  await page.locator('#test-transcript').evaluate(n=>n.remove());
  await mount('<button id="test-idle" type="button" aria-label="Start dictation">Dictate</button>');
  let p=await prepare();assert.equal(p.status,'clear');
  await page.locator('#test-idle').evaluate(n=>n.remove());
  await page.locator('textarea').fill('synthetic new draft');
  assert.equal((await commit(p.lease)).status,'busy');
  assert.equal((await commit(p.lease)).status,'unknown');
  await page.locator('textarea').fill('');
  p=await prepare();assert.equal(p.status,'clear');
  await page.locator('textarea').evaluate(n=>n.replaceWith(n.cloneNode(true)));
  assert.equal((await commit(p.lease)).status,'unknown');
  p=await prepare();assert.equal(p.status,'clear');
  await page.evaluate(()=>history.pushState({},'',location.href));
  assert.equal((await commit(p.lease)).status,'unknown');
  assert.equal(loads,1);
  p=await prepare();assert.equal(p.status,'clear');
  const navigation=page.waitForNavigation({waitUntil:'domcontentloaded'});
  // The old content world can disappear before its response reaches the caller.
  await commit(p.lease).catch(()=>null);await navigation;
  assert.equal(loads,2);
  assert.equal((await commit(p.lease)).status,'unknown');
  assert.equal(loads,2);
 } finally {await browser.close();}
});


test('integrated classifiers: real empty home attachment container is eligible, populated or malformed is protected',{
 skip:process.env.RUN_BROWSER_TEST!=='1'&&'Dedicated synthetic Chromium gate',timeout:30000
},async()=>{
 const {chromium}=require('playwright');
 const browser=await chromium.launch({headless:true,...(process.env.DOTS_CHROMIUM?{executablePath:process.env.DOTS_CHROMIUM}:{})});
 const attachmentSource=fs.readFileSync(path.join(__dirname,'../src/content.js'),'utf8');
 const html=`<!doctype html><meta charset="utf-8"><main><form data-chatgpt-composer data-composer-placement="home"><div data-composer-body>
 <div data-composer-attachments data-visible-attachments></div>
 <div contenteditable="true" style="min-height:24px" role="textbox" id="prompt-textarea"></div>
 <input type="file" multiple accept=".txt"><button type="button" data-testid="composer-plus-btn" aria-label="Add files and more">+</button><button type="submit" data-testid="send-button">Send</button>
 </div></form></main>`;
 try {
  const context=await browser.newContext();
  await context.route('**/*',r=>r.request().isNavigationRequest()&&r.request().url()==='https://chatgpt.com/'
   ?r.fulfill({contentType:'text/html; charset=utf-8',body:html}):r.abort());
  await context.addInitScript({content:`window.chrome={runtime:{onMessage:{addListener(fn){window.facility=(m)=>new Promise(resolve=>fn(m,{},resolve));}}}};\n${source}`});
  const page=await context.newPage();await page.goto('https://chatgpt.com/');
  await page.addScriptTag({content:attachmentSource});
  await page.waitForFunction(()=>!!document.querySelector('#cgpui-zip-mode-button'));
  const operation=randomUUID();
  const snap=()=>page.evaluate(()=>__cgpuiAttachmentSnapshot(document.querySelector('form')));
  const prepare=()=>page.evaluate(operation=>facility({app:'chatgpt-tweaks',type:'reload-prepare',operation,expectedUrl:location.href}),operation);
  const commit=lease=>page.evaluate(({operation,lease})=>facility({app:'chatgpt-tweaks',type:'reload-commit',operation,lease,expectedUrl:location.href}),{operation,lease});
  const container=page.locator('[data-composer-attachments]');
  const fill=markup=>container.evaluate((node,html)=>node.innerHTML=html,markup);
  const card='<span class="group/composer-attachment"><span class="composer-attachment-surface"><button type="button" class="composer-attachment-surface" aria-label="synthetic.txt">synthetic.txt</button></span><button type="button" aria-label="synthetic.txt 제거">Remove</button></span>';
  assert.deepEqual(await snap(),{known:true,count:0});
  let p=await prepare();assert.equal(p.status,'clear');
  await fill(card);
  assert.deepEqual(await snap(),{known:true,count:1});
  assert.equal((await commit(p.lease)).status,'busy');
  assert.equal((await commit(p.lease)).status,'unknown');
  assert.equal((await prepare()).status,'busy');
  await fill('<div>unknown attachment wrapper</div>');
  assert.deepEqual(await snap(),{known:false,count:0});
  assert.equal((await prepare()).status,'unknown');
  await fill('');
  assert.equal((await prepare()).status,'clear');
  await container.evaluate(node=>node.removeAttribute('data-visible-attachments'));
  assert.deepEqual(await snap(),{known:false,count:0});
  assert.equal((await prepare()).status,'unknown');
  await container.evaluate(node=>node.setAttribute('data-visible-attachments',''));
  assert.equal((await prepare()).status,'clear');
  await container.evaluate(node=>node.hidden=true);
  assert.deepEqual(await snap(),{known:false,count:0});
  assert.equal((await prepare()).status,'unknown');
 } finally {await browser.close();}
});
