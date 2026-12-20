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
    await page.route('https://fixture.invalid/**', route => route.fulfill({contentType:'text/html',body:
      '<div class="messaging-root messaging-embedded"><div role="group" aria-label="대화" id="known">' +
      '<div role="document" id="older">old</div><div role="document" id="playing"><video></video></div>' +
      '<div role="document" id="mid" style="margin-top:1000px">middle</div><div role="document" id="latest">latest</div></div>' +
      '<div class="conversation-footer"><div id="context"></div><div contenteditable="true" id="composer"></div></div></div>' +
      '<aside><div role="group" aria-label="대화"><div role="document" id="outside">outside</div></div></aside>'}));
    const source = fs.readFileSync(path.join(__dirname,'../src/tweaks.js'),'utf8');
    const part = source.slice(source.indexOf('  const SCREEN_TURN_SELECTOR'), source.indexOf('  let rootMutationObserver'));
    await page.goto('https://fixture.invalid/dots/fixture');
    await page.addScriptTag({content:'(() => {const APP="cgpui", state={settings:{screenOptimization:true}}, isChatSurface=()=>false;'+part+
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
  const api = new Function('document','location','isChatSurface',
    part+'return {screenHistoryRoot,screenSupportedSurface};')(doc,url,()=>false);
  const main = candidate();
  let landmarks = [main,candidate({unsafe:true}),candidate({label:'활동 내역'})];
  const shell = {querySelectorAll:()=>landmarks};
  assert.equal(api.screenHistoryRoot(),null);
  doc.shells=[shell];
  assert.equal(api.screenHistoryRoot(),main);
  landmarks.push(candidate());
  assert.equal(api.screenHistoryRoot(),null);
  landmarks=[candidate({children:[role,role]})];
  assert.equal(api.screenHistoryRoot(),null);
  doc.shells=[shell,shell];
  assert.equal(api.screenHistoryRoot(),null);
  url.pathname='/project/example';
  assert.equal(api.screenSupportedSurface(),false);
});
