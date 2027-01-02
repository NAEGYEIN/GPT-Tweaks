const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const root=path.resolve(__dirname,'..');
const fixture=(draft='')=>`<!doctype html><meta charset="utf-8"><main>
<form data-chatgpt-composer data-composer-placement="home"><div data-composer-body>
<textarea aria-label="Message" style="width:480px;height:50px">${draft}</textarea>
<button type="button" data-testid="composer-plus-btn" aria-label="Add files and more">+</button>
<input type="file" multiple hidden></div></form></main>`;

// Actual local Chromium extension and worker; all page requests are synthetic.
// The shared classifier is separately tested by the attachment suite. Here a
// fixture-only bounded classifier isolates refresh policy and lease behavior.
test('actual Chromium MV3 worker reloads safe documents only; document-local leases reject stale owners and busy state',{
  skip:process.env.RUN_EXTENSION_RELOAD_BROWSER_TEST!=="1"&&'Full persistent Chromium MV3 extension gate not supported by the headless-shell fixture',timeout:60000
},async()=>{
  const {chromium}=require('playwright');
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'gpt-tweaks-refresh-fixture-'));
  let context;
  try {
    const ext=path.join(temp,'extension');fs.mkdirSync(ext);
    for(const folder of ['popup','src'])fs.cpSync(path.join(root,folder),path.join(ext,folder),{recursive:true});
    fs.mkdirSync(path.join(ext,'icons'));
    for(const size of [16,32,48,128])fs.writeFileSync(path.join(ext,`icons/icon-${size}.png`),Buffer.from(fs.readFileSync(path.join(root,`store/assets/icon-${size}.png.b64`),'utf8').trim(),'base64'));
    const manifest=JSON.parse(fs.readFileSync(path.join(root,'manifest.json'),'utf8'));
    assert.equal(manifest.permissions,undefined);
    // This fixture exposes a controllable classifier and ready marker only in
    // its private test extension's isolated world; no production test hook.
    const probe=`
    globalThis.__cgpuiAttachmentSnapshot = root => ({known:root?.hasAttribute('data-chatgpt-composer')===true && !root.hasAttribute('data-fixture-ambiguous'),count:root?.hasAttribute('data-fixture-attached')?1:0});
    chrome.runtime.onMessage.addListener((m,_s,reply)=>{if(m.type==='fixture-ready'){reply(true);return;}});`;
    fs.writeFileSync(path.join(ext,'src/reload-fixture.js'),probe);
    manifest.content_scripts[1].js.push('src/reload-fixture.js');
    fs.writeFileSync(path.join(ext,'manifest.json'),JSON.stringify(manifest));
    context=await chromium.launchPersistentContext(path.join(temp,'profile'),{channel:'chromium',headless:true,
      ...(process.env.DOTS_CHROMIUM ? {executablePath:process.env.DOTS_CHROMIUM} : {}),ignoreHTTPSErrors:true,args:['--no-proxy-server','--host-resolver-rules=MAP chatgpt.com 127.0.0.1, MAP example.invalid 127.0.0.1','--disable-extensions-except='+ext,'--load-extension='+ext]});
    const loads=new Map();
    await context.route('**/*',r=>{
      const url=new URL(r.request().url());
      if (url.origin==='https://chatgpt.com' && r.request().isNavigationRequest()) {
        loads.set(url.pathname,(loads.get(url.pathname)||0)+1);
        const draft=url.pathname==='/c/draft'?'keep my synthetic draft':'';
        const html=url.pathname==='/c/unknown'?'<!doctype html><main>No composer</main>':fixture(draft);
        return r.fulfill({contentType:'text/html; charset=utf-8',body:html});
      }
      return r.abort();
    });
    const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');
    const id=new URL(worker.url()).host;
    const open=async name=>{const p=await context.newPage();await p.goto('https://chatgpt.com/c/'+name);return p;};
    const tabId=async url=>worker.evaluate(async u=>(await chrome.tabs.query({url:[u]}))[0]?.id,url);
    const message=async (id,type,extra={})=>worker.evaluate(({id,type,extra})=>chrome.tabs.sendMessage(id,{app:'chatgpt-tweaks',type,...extra},{frameId:0}),{id,type,extra});
    const ready=async p=>{await p.waitForFunction(()=>!!document.querySelector('#cgpui-zip-mode-button')); const id=await tabId(p.url());assert(await message(id,'fixture-ready'));return id;};
    const first=await open('clear');const firstId=await ready(first);
    const draft=await open('draft');await ready(draft);
    const unknown=await open('unknown');
    const card=await open('card');await ready(card);
    await card.locator('[data-composer-body]').evaluate(n=>n.insertAdjacentHTML('afterbegin','<div data-composer-attachments data-visible-attachments><span class="group/composer-attachment"><button class="composer-attachment-surface" aria-label="synthetic.txt"></button><button aria-label="synthetic.txt 제거"></button></span></div>'));
    const pending=await open('pending');await ready(pending);
    await pending.locator('input[type=file]').setInputFiles({name:'synthetic.txt',mimeType:'text/plain',buffer:Buffer.from('synthetic')});
    const streaming=await open('streaming');await ready(streaming);
    await streaming.locator('main').evaluate(n=>n.insertAdjacentHTML('beforeend','<button data-testid="stop-button">Stop</button>'));
    const otherPagePromise=context.waitForEvent('page');
    await worker.evaluate(()=>chrome.windows.create({url:'https://chatgpt.com/c/other-window'}));
    const other=await otherPagePromise;await other.waitForURL('https://chatgpt.com/c/other-window');await ready(other);
    const operation=randomUUID();
    const prepare=()=>message(firstId,'reload-prepare',{operation,expectedUrl:first.url()});
    const commit=lease=>message(firstId,'reload-commit',{operation,expectedUrl:first.url(),lease});
    let prepared=await prepare();assert.equal(prepared.status,'clear');
    await first.locator('textarea').fill('changed after preparation');
    assert.equal((await commit(prepared.lease)).status,'busy');
    assert.equal((await commit(prepared.lease)).status,'unknown');
    await first.locator('textarea').fill('');
    prepared=await prepare();assert.equal(prepared.status,'clear');
    await first.locator('textarea').evaluate(n=>n.replaceWith(n.cloneNode(true)));
    assert.equal((await commit(prepared.lease)).status,'unknown');
    prepared=await prepare();assert.equal(prepared.status,'clear');
    await first.evaluate(()=>history.pushState({},'',location.href));
    assert.equal((await commit(prepared.lease)).status,'unknown');
    assert.equal(loads.get('/c/clear'),1);
    const popup=await context.newPage();await popup.goto(`chrome-extension://${id}/popup/popup.html`);
    const click=popup.locator('#reloadPage').click();await click;
    // Close the requesting UI while the asynchronous coordinator is in flight.
    await popup.close();
    // Reopen the actual extension UI and join/read the coordinator's result.
    const reopened=await context.newPage();await reopened.goto(`chrome-extension://${id}/popup/popup.html`);
    await reopened.waitForFunction(()=>/실제 로드 완료를 뜻하지 않습니다/.test(document.querySelector('#reloadResult')?.textContent||''));
    const summary=await reopened.locator('#reloadResult').textContent();
    assert.match(summary,/대상 7 · 요청 2 · 보호 4 · 판별 불가 1 · 실패\/확인 불가 0/);
    await first.waitForLoadState('domcontentloaded');await other.waitForLoadState('domcontentloaded');
    for(const [name,expected] of Object.entries({clear:2,'other-window':2,draft:1,unknown:1,card:1,pending:1,streaming:1}))assert.equal(loads.get('/c/'+name),expected,name);
    assert.equal(await draft.locator('textarea').inputValue(),'keep my synthetic draft');
    assert.equal(await card.locator('[aria-label="synthetic.txt 제거"]').count(),1);
    assert.equal(await pending.locator('input').evaluate(n=>n.files.length),1);
  } finally {if(context)await context.close();fs.rmSync(temp,{recursive:true,force:true});}
});
