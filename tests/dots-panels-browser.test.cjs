const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('Dots panel defaults use native controls and respect manual choices, settings and wrong surfaces', {
  skip: process.env.RUN_DOTS_BROWSER !== '1' && 'Run in the isolated Chromium gate',
  timeout:30000
}, async () => {
  const {chromium} = require('playwright');
  const browser = await chromium.launch({executablePath:process.env.DOTS_CHROMIUM || '/usr/bin/chromium',headless:true,args:['--no-sandbox']});
  const source = fs.readFileSync(path.join(__dirname,'../src/tweaks.js'),'utf8');
  const fixture = `<!doctype html><html><body>
    <div class="messaging-root messaging-embedded">
      <div class="message-list"><button aria-expanded="false">요약</button><button aria-expanded="true">완료</button></div>
      <div class="composer-wrap"><textarea id="draft"></textarea></div>
    </div>
    <div role="group" aria-label="dot 제어">
      <button id="summary" aria-expanded="false" aria-controls="summary-region">요약</button>
      </div><section role="region" aria-label="dot 패널" id="summary-region" hidden><button id="close">요약 닫기</button></section>
    <section role="region" aria-label="dot 패널"><section role="region" aria-label="활동 내역">
      <button id="open" aria-expanded="true">진행 중</button>
      <details id="completed" open><summary>완료 5개</summary><p id="item">완료 활동</p></details>
      <button id="sort" aria-expanded="false">정렬</button>
      <button id="filter" aria-pressed="true">필터</button>
    </section></section>
    <script>
      const b=document.querySelector('#summary'), panel=document.querySelector('#summary-region');
      function toggle(){const open=b.getAttribute('aria-expanded')!=='true';b.setAttribute('aria-expanded',String(open));panel.hidden=!open;}
      b.addEventListener('click',toggle);document.querySelector('#close').addEventListener('click',toggle);
      window.events=[];document.addEventListener('click',e=>events.push([e.target.id||e.target.textContent,e.isTrusted]));
    </script>
    </body></html>`;
  try {
    const context=await browser.newContext();
    const page=await context.newPage();
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await context.route('https://fixture.invalid/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:fixture}));
    // Actual product entry point with fixture Chrome messaging bridge.
    await context.addInitScript({content:`
      window.chrome={runtime:{onMessage:{addListener(fn){window.__bridge=(message)=>new Promise(resolve=>fn(message,{},resolve));}}}};
      ` + source});
    const waitState=async (s,c)=>page.waitForFunction(([s,c])=>
      document.querySelector('#summary').getAttribute('aria-expanded')===String(s) &&
      document.querySelector('#completed').open===c,[s,c]);
    const patch=async v=>page.evaluate(v=>__bridge({app:'chatgpt-tweaks',type:'patch-settings',patch:v}),v);
    await page.goto('https://fixture.invalid/dots/fixture');await waitState(true,false);
    assert.equal(await page.locator('#open').getAttribute('aria-expanded'),'true');
    assert.equal(await page.locator('#sort').getAttribute('aria-expanded'),'false');
    assert.equal(await page.locator('#filter').getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('.message-list button').first().getAttribute('aria-expanded'),'false');
    assert.equal(await page.locator('.message-list button').last().getAttribute('aria-expanded'),'true');
    assert.equal(await page.locator('#item').count(),1);
    assert.equal(await page.evaluate(()=>events.length),2);
    await page.locator('#close').click();
    await page.locator('#completed summary').click();
    await waitState(false,true);
    await page.locator('#draft').fill('초안 draft');
    await page.evaluate(()=>{document.querySelector('[aria-label="활동 내역"]').append(document.createElement('span'));});
    await page.waitForTimeout(150);
    await waitState(false,true);
    assert.equal(await page.locator('#draft').inputValue(),'초안 draft');
    await patch({dotsAutoSummary:false,dotsCollapseCompleted:true});
    await page.reload();await waitState(false,false);
    assert.equal(await page.evaluate(()=>events.length),1);
    await patch({dotsAutoSummary:true,dotsCollapseCompleted:false});
    await page.reload();await waitState(true,true);
    assert.equal(await page.evaluate(()=>events.length),1);
    // Query route uses exactly the same real controls, and reports actual panel states.
    await patch({dotsAutoSummary:true,dotsCollapseCompleted:true});
    await page.goto('https://fixture.invalid/dots?id=fixture&message_id=ignored');
    await waitState(true,false);
    const diag = await page.evaluate(()=>__bridge({app:'chatgpt-tweaks',type:'diagnostic-snapshot'}));
    assert.equal(diag.surface,'dots');
    assert.deepEqual(diag.dotsPanels,{summary:'open',completed:'closed'});
    assert.equal(diag.toolbar,false);
    await page.goto('https://fixture.invalid/dots?id=fixture&id=ambiguous');
    await waitState(false,true);
    // Explicit Work mode on a Dots route must not manipulate retained controls.
    await patch({dotsAutoSummary:true,dotsCollapseCompleted:true});
    await page.goto('https://fixture.invalid/dots?id=test&mode=work');
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==='work');
    await page.waitForTimeout(180);await waitState(false,true);
    // Defaults never run on ordinary chat even when fixture includes both controls.
    await patch({dotsAutoSummary:true,dotsCollapseCompleted:true});
    await page.goto('https://fixture.invalid/c/test');
    await page.waitForTimeout(150);await waitState(false,true);
    assert.deepEqual(errors,[]);
    // User's manual choice survives an in-tab route re-entry.
    await page.goto('https://fixture.invalid/dots/another');
    await waitState(true,false);
    await page.locator('#close').click();
    await page.locator('#completed summary').click();
    await waitState(false,true);
    await page.evaluate(()=>history.pushState({},'', '/dots/third'));
    await page.waitForTimeout(100);
    await waitState(false,true);
    // Ambiguous controls: no arbitrary native click, even with matching labels.
    await context.unroute('https://fixture.invalid/**');
    const ambiguous=fixture.replace('id="summary" aria-expanded="false"','id="summary" aria-expanded="false"')
      .replace('요약</button>', '요약</button>'); // preserve message decoy
    const withDuplicate=ambiguous.replace('aria-controls="summary-region">요약</button>',
      'aria-controls="summary-region">요약</button><button id="duplicate" aria-expanded="false">요약</button>');
    await context.route('https://fixture.invalid/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:withDuplicate}));
    await page.goto('https://fixture.invalid/dots/ambiguous');
    await waitState(false,false);
    assert.equal(await page.locator('#duplicate').getAttribute('aria-expanded'),'false');
  } finally {await browser.close();}
});

test('Dots disclosure retry covers background return and late mount without a persistent body watch', {
  skip: process.env.RUN_DOTS_BROWSER !== '1' && 'Run in the isolated Chromium gate',
  timeout:30000,
}, async () => {
  const {chromium}=require('playwright');
  const browser=await chromium.launch({executablePath:process.env.DOTS_CHROMIUM || '/usr/bin/chromium',
    headless:true,args:['--no-sandbox']});
  const source=fs.readFileSync(path.join(__dirname,'../src/tweaks.js'),'utf8');
  try {
    const context=await browser.newContext();
    await context.route('https://fixture.invalid/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',
      body:'<!doctype html><main><div id="late"></div></main>'}));
    await context.addInitScript({content:`
      window.chrome={runtime:{onMessage:{addListener(fn){window.__bridge=(message)=>new Promise(resolve=>fn(message,{},resolve));}}}};
      let hidden=false;
      Object.defineProperty(document,'visibilityState',{get:()=>hidden?'hidden':'visible'});
      window.setHidden=v=>{hidden=v;document.dispatchEvent(new Event('visibilitychange'));};
      window.mountPanel=()=>{
        document.getElementById('late').innerHTML='<div role="group" aria-label="dot 제어"><button id="summary" aria-expanded="false">요약</button></div>';
        const summary=document.getElementById('summary');
        summary.addEventListener('click',()=>summary.setAttribute('aria-expanded', summary.getAttribute('aria-expanded') === 'false'));
      };
    ` + source});
    const page=await context.newPage();
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.clock.install();
    const show=()=>page.waitForFunction(()=>document.getElementById('summary')?.getAttribute('aria-expanded')==='true');
    await page.goto('https://fixture.invalid/dots/background');
    await page.clock.runFor(30);
    await page.evaluate(()=>__bridge({app:'chatgpt-tweaks',type:'get-state'}));
    await page.evaluate(()=>{setHidden(true);mountPanel();});
    await page.clock.runFor(8500);
    assert.equal(await page.locator('#summary').getAttribute('aria-expanded'),'false');
    await page.evaluate(()=>setHidden(false));
    await page.clock.runFor(100);
    await show();

    await page.goto('https://fixture.invalid/dots/late');
    await page.evaluate(()=>__bridge({app:'chatgpt-tweaks',type:'get-state'}));
    await page.clock.runFor(9000);
    await page.evaluate(()=>mountPanel());
    await page.clock.runFor(100);
    assert.equal(await page.locator('#summary').getAttribute('aria-expanded'),'false');
    await page.clock.runFor(3100);
    await show();

    await page.goto('https://fixture.invalid/dots/expired');
    await page.evaluate(()=>__bridge({app:'chatgpt-tweaks',type:'get-state'}));
    await page.clock.runFor(12500);
    await page.evaluate(()=>mountPanel());
    await page.clock.runFor(500);
    assert.equal(await page.locator('#summary').getAttribute('aria-expanded'),'false');
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
});

test('Dots initial body discovery narrows to pending named roots and abandons detached controls', {
  skip: process.env.RUN_DOTS_BROWSER !== '1' && 'Run in the isolated Chromium gate',
  timeout: 30000
}, async () => {
  const {chromium}=require('playwright');
  const browser=await chromium.launch({executablePath:process.env.DOTS_CHROMIUM || '/usr/bin/chromium',
    headless:true,args:['--no-sandbox']});
  const source=fs.readFileSync(path.join(__dirname,'../src/tweaks.js'),'utf8');
  try {
    const context=await browser.newContext();
    await context.route('https://fixture.invalid/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',
      body:'<!doctype html><main><div id="host"></div><textarea id="draft">draft stays</textarea></main>'}));
    await context.addInitScript({content:`
      localStorage.setItem('cgpui.settings.v1',JSON.stringify({dotsAutoSummary:true,dotsCollapseCompleted:false}));
      window.chrome={runtime:{onMessage:{addListener(fn){window.__bridge=(m)=>new Promise(resolve=>fn(m,{},resolve));}}}};
      const NativeObserver=window.MutationObserver;
      window.panelWatches=[];
      window.MutationObserver=class extends NativeObserver {
        constructor(callback){super(callback);this.scopes=new Map();
          if(callback.name==='dotsPanelMutations')panelWatches.push(this);}
        observe(root,options){this.scopes.set(root,options);return super.observe(root,options);}
        disconnect(){this.scopes.clear();return super.disconnect();}
      };
      window.panelScopes=()=>panelWatches.flatMap(w=>[...w.scopes].map(([root,options])=>({
        id:root.id || root.tagName, subtree:!!options.subtree,attrs:options.attributeFilter||[]
      })));
      window.mountLandmark=(id='panel-root')=>{
        document.getElementById('host').innerHTML='<div id="'+id+'" role="group" aria-label="dot 제어"></div>';
        return document.getElementById(id);
      };
      window.mountControl=(root,state='false')=>{
        root.innerHTML='<button aria-expanded="'+state+'">요약</button>';
        const node=root.querySelector('button');node.onclick=()=>node.setAttribute('aria-expanded','true');return node;
      };
    `+source});
    const page=await context.newPage();
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.clock.install();
    await page.goto('https://fixture.invalid/dots/scope-fixture');
    await page.evaluate(()=>__bridge({app:'chatgpt-tweaks',type:'get-state'}));
    await page.clock.runFor(100);
    const scopes=async()=>page.evaluate(()=>panelScopes());
    assert.deepEqual((await scopes()).filter(s=>s.id==='BODY'&&s.subtree).map(s=>s.attrs),
      [['role','aria-label','aria-labelledby']]);
    await page.evaluate(()=>mountLandmark());
    await page.clock.runFor(100);
    assert.equal((await scopes()).some(s=>s.id==='BODY'&&s.subtree),false);
    assert.equal((await scopes()).some(s=>s.id==='panel-root'&&s.subtree&&s.attrs.includes('aria-expanded')),true);
    await page.evaluate(()=>{
      document.getElementById('draft').focus();
      window.detachedSummary=mountControl(document.getElementById('panel-root'));
      window.replacementSummary=mountControl(mountLandmark('replacement-root'));
    });
    await page.clock.runFor(100);
    assert.equal((await scopes()).some(s=>s.id==='replacement-root'&&s.subtree),true);
    assert.equal(await page.evaluate(()=>detachedSummary.getAttribute('aria-expanded')),'false');
    assert.equal(await page.evaluate(()=>replacementSummary.getAttribute('aria-expanded')),'false');
    await page.locator('#draft').blur();
    await page.clock.runFor(100);
    assert.equal(await page.evaluate(()=>replacementSummary.getAttribute('aria-expanded')),'true');
    assert.equal(await page.evaluate(()=>detachedSummary.getAttribute('aria-expanded')),'false');
    assert.deepEqual(await scopes(),[]);
    assert.equal(await page.locator('#draft').inputValue(),'draft stays');
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});
