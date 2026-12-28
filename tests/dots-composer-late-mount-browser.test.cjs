const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

test('Dots composer ready after initial mount reconciles actual surface and Z', {
  skip: process.env.RUN_BROWSER_TEST !== '1' && 'Dedicated Chromium fixture',timeout: 30000
}, async () => {
  const {chromium}=require('playwright');
  const browser=await chromium.launch({channel:'chromium',headless:true});
  try {
    const page=await browser.newPage();
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:
      '<main><section id="mount"><form><div role="textbox" contenteditable="false" aria-disabled="true" aria-label="메시지" style="height:32px"></div><button disabled type="button" aria-label="파일 등 추가">+</button><input type="file" multiple></form></section></main>'}));
    await page.goto('https://chatgpt.com/dots/local-fixture');
    for(const file of ['tweaks.js','content.js']) await page.addScriptTag({path:path.join(__dirname,'../src',file)});
    await page.waitForFunction(()=>typeof window.__cgpuiOwnedComposer==='function' && document.documentElement.dataset.cgpuiAttachmentSettings);
    const z=page.locator('#cgpui-zip-mode-button');
    await page.waitForTimeout(450);
    assert.equal(await z.count(),0);
    assert.equal(await page.evaluate(()=>!!window.__cgpuiOwnedComposer()),false);
    // Existing node receives only an attribute update; no mount or navigation.
    await page.locator('form button').evaluate(node=>{node.disabled=false;});
    assert.equal(await z.count(),0);
    await page.locator('[role=textbox]').evaluate(node=>{node.contentEditable='true';node.removeAttribute('aria-disabled');});
    assert.equal(await page.evaluate(()=>!!window.__cgpuiOwnedComposer()),true);
    await z.waitFor({timeout:2000});
    assert.equal(await page.locator('html').getAttribute('data-cgpui-surface'),'dots');
    await page.locator('#mount').evaluate(node=>node.hidden=true);
    await z.waitFor({state:'detached',timeout:2000});
    await page.locator('#mount').evaluate(node=>node.hidden=false);
    await z.waitFor({timeout:2000});
    await page.evaluate(()=>history.pushState({},'', '/work/fake'));
    await z.waitFor({state:'detached',timeout:2000});
    assert.equal(await page.locator('html').getAttribute('data-cgpui-surface'),'work');
    assert.deepEqual(errors,[]);
  }finally{await browser.close();}
});
