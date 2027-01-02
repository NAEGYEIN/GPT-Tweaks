const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../src/tweaks.js'), 'utf8');

const fixture = `<!doctype html><meta charset="utf-8">
<main>
  <form data-chatgpt-composer id="owner">
    <textarea aria-label="Message">untouched draft</textarea>
    <button type="button" aria-label="Add files and more">+</button>
    <button id="start" type="button" aria-label="Start dictation">Start dictation</button>
    <button id="stop" type="button" aria-label="Cancel dictation">Cancel</button>
    <div id="mount"></div>
  </form>
  <button id="other" type="button" aria-label="Start dictation">Unrelated action</button>
</main>
<script>
  const mount = document.getElementById('mount');
  const start = document.getElementById('start');
  window.count = {toggle:0, submit:0, start:0};
  window.mountDelay = 0;
  window.mode = 'normal';
  const button = \`<button type="button" id="toggle" aria-label="Show transcript"
        aria-controls="transcript" aria-expanded="false">Show text</button>\`;
  window.deployFixture = () => {
    const visibility = mode === 'already-visible' || mode === 'contradiction' ? '' : 'hidden';
    const toggleMarkup = mode === 'already-visible'
      ? button.replace('Show transcript','Hide transcript').replace('aria-expanded="false"','aria-expanded="true"')
      : mode === 'unknown' ? button.replace('aria-expanded="false"','') : button;
    mount.innerHTML = \`<div role="group" aria-label="Live dictation">
        <div role="status" aria-label="Recording">Recording</div>
        \${toggleMarkup}\${mode === 'duplicate' ? button.replace('id="toggle"','id="duplicate"') : ''}
        <section id="transcript" role="region" aria-label="Transcript" \${visibility}><p>Private sample</p></section>
      </div>\`;
    mount.querySelectorAll('button').forEach(toggle => toggle.onclick = () => {
      count.toggle++;
      if (mode === 'no-ack') return;
      const shown = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!shown));
      toggle.setAttribute('aria-label', shown ? 'Show transcript' : 'Hide transcript');
      mount.querySelector('section').hidden = shown;
    });
  };
  start.onclick = () => { count.start++; setTimeout(deployFixture, mountDelay); };
  document.getElementById('owner').onsubmit = event => { count.submit++; event.preventDefault(); };
</script>`;

test('dictation opt-in acts once on exact supported disclosure and does not infer ambiguous or hidden state', {
  skip: process.env.RUN_BROWSER_TEST !== '1' && 'Run in isolated Chromium with the synthetic dictation fixture',
  timeout: 40000
}, async t => {
  const {chromium} = require('playwright');
  const browser = await chromium.launch({headless:true,args:['--no-sandbox'],
    ...(process.env.DOTS_CHROMIUM ? {executablePath:process.env.DOTS_CHROMIUM} : {})});
  async function open(mode='normal', enabled=true, route='/?mode=chat') {
    const context = await browser.newContext();
    await context.addInitScript(value=>localStorage.setItem('cgpui.settings.v1',JSON.stringify(value)),
      {dictationTextDefault:enabled,screenOptimization:false,dotsAutoSummary:false,dotsCollapseCompleted:false});
    await context.addInitScript({content:`
      window.chrome={runtime:{onMessage:{addListener(fn){window.facility=(m)=>new Promise(resolve=>fn(m,{},resolve));}}}};
    `+source});
    await context.route('https://fixture.invalid/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:fixture}));
    const page=await context.newPage();
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.clock.install();
    await page.goto('https://fixture.invalid'+route);
    await page.evaluate(value=>{window.mode=value;},mode);
    await page.evaluate(()=>facility({app:'chatgpt-tweaks',type:'get-state'}));
    await page.clock.runFor(60);
    const status=()=>page.evaluate(async()=>(
      await facility({app:'chatgpt-tweaks',type:'diagnostic-snapshot'})).dictationText);
    return {context,page,errors,status};
  }
  async function expectNoIncidentalWork(page, toggles) {
    assert.equal(await page.evaluate(()=>count.toggle),toggles);
    assert.equal(await page.evaluate(()=>count.submit),0);
    assert.equal(await page.locator('textarea').inputValue(),'untouched draft');
  }
  try {
    await t.test('trusted user start, exact hidden state, then verified shown; manual hide is retained',async()=>{
      const {context,page,status,errors}=await open();
      try {
        await page.locator('#start').click();
        await page.clock.runFor(160);
        assert.equal(await page.locator('#transcript').isVisible(),true);
        assert.equal(await status(),'shown');
        await expectNoIncidentalWork(page,1);
        await page.locator('#toggle').click();
        await page.clock.runFor(4501);
        assert.equal(await page.locator('#transcript').isVisible(),false);
        await expectNoIncidentalWork(page,2);
        assert.deepEqual(errors,[]);
      } finally {await context.close();}
    });
    await t.test('unknown, duplicate, and contradictory visibility stay unchanged',async()=>{
      for (const mode of ['unknown','duplicate','contradiction']) {
        const {context,page,status,errors}=await open(mode);
        try {
          await page.locator('#start').click();
          await page.clock.runFor(4600);
          await expectNoIncidentalWork(page,0);
          assert.equal(await status(),'unsupported');
          assert.deepEqual(errors,[]);
        } finally {await context.close();}
      }
    });
    await t.test('already shown remains shown; a failed or lost acknowledgement is not retried',async()=>{
      for (const [mode,clicks,result] of [['already-visible',0,'shown'],['no-ack',1,'unconfirmed']]) {
        const {context,page,status,errors}=await open(mode);
        try {
          await page.locator('#start').click();
          await page.clock.runFor(4600);
          await expectNoIncidentalWork(page,clicks);
          assert.equal(await status(),result);
          assert.deepEqual(errors,[]);
        } finally {await context.close();}
      }
    });
    await t.test('explicit native cancel wins before the late disclosure mounts',async()=>{
      const {context,page,status,errors}=await open();
      try {
        await page.evaluate(()=>{mountDelay=240;});
        await page.locator('#start').click();
        await page.locator('#stop').click();
        await page.clock.runFor(600);
        await expectNoIncidentalWork(page,0);
        assert.equal(await status(),'manual');
        assert.deepEqual(errors,[]);
      } finally {await context.close();}
    });
    await t.test('reload blocks pending or known recording and asks about an ambiguous recorder without reading the transcript',async()=>{
      const {context,page,errors}=await open();
      const reload=()=>page.evaluate(()=>facility({app:'chatgpt-tweaks',type:'reload-safety'}));
      try {
        await page.evaluate(()=>{document.querySelector('textarea').value='';mountDelay=240;});
        await page.locator('#start').click();
        assert.deepEqual(await reload(),{ok:true,status:'busy'});
        await page.clock.runFor(450);
        await page.evaluate(()=>{
          document.querySelector('#stop').hidden=true;
          const transcriptEditor=document.createElement('textarea');
          Object.defineProperty(transcriptEditor,'value',{get(){throw Error('transcript read');}});
          document.querySelector('#transcript').append(transcriptEditor);
        });
        assert.deepEqual(await reload(),{ok:true,status:'busy'});
        await page.locator('[role=status]').evaluate(node=>node.setAttribute('aria-label','Unknown state'));
        assert.deepEqual(await reload(),{ok:true,status:'unknown'});
        await page.evaluate(()=>document.querySelector('#mount').replaceChildren());
        // This isolated dictation fixture intentionally loads no attachment script.
        assert.deepEqual(await reload(),{ok:true,status:'unknown'});
        assert.deepEqual(errors,[]);
      } finally {await context.close();}
    });
    await t.test('setting off, synthetic starts, unrelated controls and route changes are not automatic starts',async()=>{
      const off=await open('normal',false);
      try {
        await off.page.locator('#start').click();
        await off.page.clock.runFor(100);
        assert.equal(await off.status(),'disabled');
        await expectNoIncidentalWork(off.page,0);
      } finally {await off.context.close();}
      const {context,page,errors}=await open();
      try {
        await page.locator('#other').click();
        await page.evaluate(()=>document.getElementById('start').click());
        await page.clock.runFor(100);
        await expectNoIncidentalWork(page,0);
        await page.evaluate(()=>{document.getElementById('mount').replaceChildren(); mountDelay=250;});
        await page.locator('#start').click();
        await page.evaluate(()=>history.pushState({},'','/work/fake'));
        await page.clock.runFor(700);
        await expectNoIncidentalWork(page,0);
        assert.deepEqual(errors,[]);
      } finally {await context.close();}
    });
  } finally {await browser.close();}
});
