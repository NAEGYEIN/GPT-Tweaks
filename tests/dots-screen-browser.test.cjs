const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('Dots screen optimizer runs only on known historical message siblings', {
  skip: process.env.RUN_DOTS_BROWSER !== '1' && 'Run in the isolated Chromium gate',
}, async () => {
  const {chromium} = require('playwright');
  const browser = await chromium.launch({executablePath:process.env.DOTS_CHROMIUM || '/usr/bin/chromium',
    headless:true,args:['--no-sandbox']});
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.route('https://fixture.invalid/**', route => route.fulfill({contentType:'text/html; charset=utf-8',body:
      '<div class="messaging-root messaging-embedded"><div role="group" aria-label="대화" id="known">' +
      '<div role="document" id="older">old</div><div role="document" id="playing"><video></video></div>' +
      '<div role="document" id="mid" style="margin-top:1000px">middle</div><div role="document" id="latest">latest</div></div>' +
      '<div class="conversation-footer"><div id="context"></div><div contenteditable="true" id="composer"></div></div></div>' +
      '<aside><div role="group" aria-label="대화"><div role="document" id="outside">outside</div></div></aside>'}));
    const source = fs.readFileSync(path.join(__dirname,'../src/tweaks.js'),'utf8');
    const part = source.slice(source.indexOf('  const SCREEN_TURN_SELECTOR'), source.indexOf('  let rootMutationObserver'));
    await page.goto('https://fixture.invalid/dots/fixture');
    await page.addScriptTag({content:'(() => {const APP="cgpui", state={settings:{screenOptimization:true}}, currentSurface="unknown", isChatSurface=()=>false;'+part+
      'installScreenOptimizationInteractionHooks();window.fixture={syncScreenOptimization,state};syncScreenOptimization();})()'});
    async function expect(name,value) {
      await page.waitForFunction(([selector, result]) =>
        getComputedStyle(document.querySelector(selector)).contentVisibility === result,[name,value]);
    }
    await expect('#mid','auto');
    for (const selector of ['#latest','#playing','#outside','#composer']) await expect(selector,'visible');
    for (const mode of ['main','message','activity']) {
      await page.evaluate(mode => {
        document.querySelector('#context').className = mode === 'message' ? 'reply-chain-host reply-chain-host-open' : '';
        document.querySelector('#context').setAttribute('data-test-reply-context',mode);
        if (mode === 'message') document.querySelector('#context').append(document.querySelector('#composer'));
        else document.querySelector('.conversation-footer').append(document.querySelector('#composer'));
      },mode);
      const editor = page.locator('#composer');
      await editor.pressSequentially('draft');
      assert.equal(await editor.textContent(),'draft');
      await editor.fill('');
      await expect('#composer','visible');
      await expect('#mid','auto');
    }
    await page.evaluate(()=> {
      fixture.state.settings.screenOptimization=false; fixture.syncScreenOptimization();
    });
    await expect('#mid','visible');
    assert.equal(await page.locator('[data-cgpui-dots-history],[data-cgpui-screen-optimized],#cgpui-screen-style').count(),0);
    await page.evaluate(()=> {
      fixture.state.settings.screenOptimization=true;
      document.querySelector('#known').removeAttribute('aria-label');
      fixture.syncScreenOptimization();
    });
    await expect('#older','visible');
    assert.equal(await page.locator('[data-cgpui-dots-history],[data-cgpui-screen-optimized]').count(),0);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
});

test('Dots discovery rejects invalid routes, ambiguous roots, and activity/reply landmarks', () => {
  const source = fs.readFileSync(path.join(__dirname,'../src/tweaks.js'),'utf8');
  const part = source.slice(source.indexOf('  const DOTS_SHELL'), source.indexOf('  function screenOptimizationEnabled'));
  const role = {matches: selector => selector === '[role="document"]'};
  const plain = {matches: () => false};
  const candidate = (opts={}) => ({getAttribute:()=>opts.label ?? '대화',closest:()=>opts.unsafe ?? null,
    children:opts.children ?? [role,role,role,plain]});
  const doc = {querySelectorAll:()=>doc.shells,querySelector:()=>null,shells:[]};
  const url = {pathname:'/dots/test'};
  const api = new Function('document','location','isChatSurface','currentSurface',
    part+'return {screenHistoryRoot,screenSupportedSurface};')(doc,url,()=>false,'unknown');
  const read = new Function('document','state','screenOptimizationSuspended','screenOptimizationThread','screenOptimizationTurns',
    'const currentSurface="unknown";' + part + 'function screenOptimizationEnabled(){return state.settings.screenOptimization}return dotsOptimizationReport;');
  const report = (on=true, selected=false, root=null, turns=new Set()) =>
    read(doc,{settings:{screenOptimization:on}},selected,root,turns)();
  doc.visibilityState='visible';
  assert.deepEqual(report(false),{reason:'disabled'});
  assert.deepEqual(report(true,true),{reason:'selection'});
  doc.visibilityState='hidden';assert.deepEqual(report(),{reason:'hidden'});doc.visibilityState='visible';
  assert.deepEqual(report(),{reason:'no-shell'});
  const main = candidate();
  let landmarks = [main,candidate({unsafe:true}),candidate({label:'활동 내역'})];
  const shell = {querySelectorAll:()=>landmarks};
  assert.equal(api.screenHistoryRoot(),null);
  doc.shells=[shell];
  assert.equal(api.screenHistoryRoot(),main);
  assert.deepEqual(report(),{reason:'waiting'});
  main.hasAttribute=()=>true;
  assert.deepEqual(report(true,false,main),{reason:'unmarked'});
  assert.deepEqual(report(true,false,main,new Set([role])),{reason:'marked'});
  landmarks.push(candidate());
  assert.equal(api.screenHistoryRoot(),null);
  assert.deepEqual(report(),{reason:'multiple-histories'});
  landmarks=[];assert.deepEqual(report(),{reason:'no-group'});
  landmarks=[candidate({children:[role,role]})];
  assert.deepEqual(report(),{reason:'no-messages'});
  assert.equal(api.screenHistoryRoot(),null);
  landmarks=[main];
  doc.shells=[shell,{querySelectorAll:()=>[]},shell];
  assert.equal(api.screenHistoryRoot(),main);
  assert.deepEqual(report(true,false,main),{reason:'unmarked'});
  doc.shells=[shell,{querySelectorAll:()=>[candidate()]}];
  assert.equal(api.screenHistoryRoot(),null);
  assert.deepEqual(report(),{reason:'multiple-histories'});
  url.pathname='/dots';
  url.search='?id=valid-id&message_id=ignored';
  doc.shells=[shell];
  assert.equal(api.screenHistoryRoot(),main);
  doc.shells=[];
  assert.equal(api.screenHistoryRoot(),null);
  url.search='?id=';
  assert.equal(api.screenSupportedSurface(),false);
  url.search='?id=a&id=b';
  assert.equal(api.screenSupportedSurface(),false);
  url.pathname='/project/example';
  assert.equal(api.screenSupportedSurface(),false);
});

test('observed Dots adapter preserves visible, site-skipped, newest and sidebar rows', {
  skip: process.env.RUN_DOTS_BROWSER !== '1' && 'Run in the isolated Chromium gate',
  timeout: 30000,
}, async () => {
  const {chromium} = require('playwright');
  const browser = await chromium.launch({executablePath:process.env.DOTS_CHROMIUM || '/usr/bin/chromium',
    headless:true,args:['--no-sandbox']});
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(4000);
    const source = fs.readFileSync(path.join(__dirname,'../src/tweaks.js'),'utf8');
    const part = source.slice(source.indexOf('  const SCREEN_TURN_SELECTOR'), source.indexOf('  let rootMutationObserver'));
    const row = (id,attr='') => '<article class="message-row" id="'+id+'" data-message-id="fixture" '+attr+'>sample</article>';
    await page.route('https://fixture.invalid/**', r=>r.fulfill({contentType:'text/html; charset=utf-8',body:
      '<style>.messages-scroll{height:180px;overflow-y:auto}article{height:240px}</style>'+
      '<main class="messaging-root messaging-embedded"><div class="messaging-root messaging-embedded"><div role="group" aria-label="대화" data-role="messages-scroll" class="messages-scroll">'+
      '<div class="message-list" data-keyboard-replies>'+row('visible')+'<div>divider</div>'+row('native','data-message-render-skipped')+
      row('off')+row('newest')+'</div></div><footer class="conversation-footer"><div id="editor" contenteditable="true"></div></footer></div></main>'+
      '<div id="alternate" class="messaging-root messaging-embedded"></div>'+
      '<aside>'+row('activity')+'</aside>'}));
    await page.goto('https://fixture.invalid/dots/fixture');
    const geometry = () => page.evaluate(()=>[document.querySelector('.messages-scroll').scrollHeight,
      document.querySelector('#newest').offsetTop]);
    await page.locator('#off').evaluate(n=>{n.style.height='auto';n.style.padding='15px';n.style.border='3px solid';});
    const before = await geometry();
    await page.addScriptTag({content:'(() => {const APP="cgpui", state={settings:{screenOptimization:true}}, currentSurface="unknown", isChatSurface=()=>false;'+part+
      'window.fixture={state,syncScreenOptimization,dotsOptimizationReport};syncScreenOptimization();})()'});
    const cv = (id,v) => page.waitForFunction(([id,v])=>getComputedStyle(document.getElementById(id)).contentVisibility===v,[id,v]);
    await cv('off','auto');
    assert.deepEqual(await geometry(),before);
    assert.equal(await page.locator('[data-cgpui-dots-history]').count(),1);
    await page.locator('#alternate').evaluate(alt=>{
      const clone = document.querySelector('.messages-scroll').cloneNode(true);
      for (const node of clone.querySelectorAll('[id]')) node.removeAttribute('id');
      alt.append(clone);
    });
    await page.waitForFunction(()=>fixture.dotsOptimizationReport().reason==='multiple-histories' &&
      !document.querySelector('main [data-cgpui-dots-history],main [data-cgpui-screen-optimized]'));
    await page.locator('#alternate').evaluate(alt=>alt.replaceChildren());
    await cv('off','auto');
    assert.deepEqual(await geometry(),before);
    for(const id of ['visible','native','newest','activity','editor']) await cv(id,'visible');
    assert.equal(await page.locator('#off').getAttribute('data-cgpui-screen-optimized'),'1');
    for(const id of ['visible','native','newest','activity','editor'])
      assert.equal(await page.locator('#'+id).getAttribute('data-cgpui-screen-optimized'),null);
    await page.locator('#editor').fill('한글 초안');
    await page.locator('#off').evaluate(n=>n.setAttribute('data-message-render-skipped',''));
    await cv('off','visible');
    await page.waitForFunction(()=>!document.querySelector('#off').hasAttribute('data-cgpui-screen-optimized'));
    await page.locator('#off').evaluate(n=>n.removeAttribute('data-message-render-skipped'));await cv('off','auto');
    await page.locator('.messages-scroll').evaluate(n=>n.scrollTop=480);
    await cv('off','visible');
    await page.locator('.messages-scroll').evaluate(n=>n.setAttribute('aria-label','activity'));
    await page.waitForFunction(()=>!document.querySelector('[data-cgpui-dots-history]'));
    assert.equal(await page.locator('#editor').textContent(),'한글 초안');
  } finally {await browser.close();}
});
