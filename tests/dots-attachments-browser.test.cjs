const {syntheticAttachmentSource} = require("./fixtures/attachment-input.cjs");
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

test('Dots and Chat resolve one native composer; attachment events never cross owners', {
  skip: process.env.RUN_BROWSER_TEST !== '1' && 'Dedicated Chromium fixture', timeout: 45000
}, async () => {
  const {chromium} = require('playwright');
  const browser = await chromium.launch({channel:'chromium',headless:true});
  try {
    const page = await browser.newPage();
    const errors=[]; page.on('pageerror',error=>errors.push(error.message));
    const editor = id => '<form id="'+id+'"><div data-composer-markdown contenteditable="true" role="textbox" aria-label="메시지" style="min-height:30px"></div><button type="button" aria-label="파일 등 추가">+</button><input type="file" multiple></form>';
    // The network is fully stubbed. No user account, real files or upload.
    await page.route('**/*',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:'<main>'+editor('bodyEditor')+'</main><input id="foreign" type="file">'}));
    await page.goto('https://chatgpt.com/dots/local-fixture');
    await page.addScriptTag({path:path.join(__dirname,'../src/tweaks.js')});
    await page.addScriptTag({content:syntheticAttachmentSource()});
    const attach = page.locator('#cgpui-zip-mode-button');
    await attach.waitFor({timeout:4000});
    assert.equal(await page.locator('html').getAttribute('data-cgpui-surface'),'dots');
    await page.evaluate(()=>{window.received=[];document.addEventListener('change',e=>{
      if(e.target.type==='file'){window.received.push([e.target.form?.id,e.target.files[0].name]);e.target.value='';}
    });});
    async function paste(selector,type='text') {
      return page.locator(selector).evaluate((node,type)=>{
        const dt=new DataTransfer();
        if(type==='text') dt.setData('text/plain','a'.repeat(1200));
        else {
          const b=new Uint8Array(64); b.set([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,12,0,0,0,12]);
          dt.items.add(new File([b],'test.png',{type:'image/png'}));
        }
        return !node.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));
      },type);
    }
    const body='#bodyEditor [role=textbox]';
    assert.equal(await paste(body),true);
    await page.waitForFunction(()=>window.received.length===1);
    assert.deepEqual((await page.evaluate(()=>received))[0].slice(0,1),['bodyEditor']);
    await attach.click(); await page.waitForFunction(()=>document.querySelector('#cgpui-zip-mode-button').getAttribute('aria-pressed')==='false');
    assert.equal(await paste(body,'image'),false);
    await attach.click(); await page.waitForFunction(()=>document.querySelector('#cgpui-zip-mode-button').getAttribute('aria-pressed')==='true');
    assert.equal(await paste(body,'image'),true);
    await page.waitForFunction(()=>window.received.length===2);
    assert.deepEqual((await page.evaluate(()=>received))[1],['bodyEditor','test.png']);
    await page.evaluate(html=>{document.body.insertAdjacentHTML('beforeend','<section role="dialog" aria-label="메시지에 답장" id="reply">'+html+'</section>');},editor('replyEditor'));
    const reply='#replyEditor [role=textbox]'; await page.locator(reply).focus();
    await page.waitForFunction(()=>document.querySelector('#replyEditor #cgpui-zip-mode-button'));
    assert.equal(await paste(body),false);
    assert.equal(await paste(reply),true);
    await page.waitForFunction(()=>window.received.length===3);
    assert.equal((await page.evaluate(()=>received))[2][0],'replyEditor');
    await page.evaluate(()=>document.querySelector('#reply').setAttribute('aria-label','설정'));
    assert.equal(await paste(reply),false);
    await page.evaluate(()=>document.querySelector('#reply').remove());
    await page.evaluate(()=>document.querySelector('#bodyEditor input').remove());
    assert.equal(await paste(body),false); // The global input cannot receive this.
    await page.evaluate(html=>document.querySelector('main').insertAdjacentHTML('beforeend',html),editor('extraEditor'));
    assert.equal(await paste(body),false);
    assert.equal(await paste('#extraEditor [role=textbox]'),false);
    await page.evaluate(()=>{document.querySelector('#extraEditor').remove();history.pushState({},'', '/work/probe');});
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==='work');
    assert.equal(await attach.count(),0);
    await page.evaluate(()=>history.pushState({},'', '/c/test-fixture'));
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==='chat');
    assert.equal(await attach.count(),1);
    for (const [route, surface] of [['/dots?id=fixture_1','dots'], ['/dots?id=dot~room','dots'], ['/dots','unknown'],
      ['/dots?id=one&id=two','unknown'], ['/dots?id=test&mode=work','work']]) {
      await page.evaluate(path=>history.pushState({},'',path),route);
      await page.waitForFunction(s=>document.documentElement.dataset.cgpuiSurface===s,surface);
      assert.equal(await attach.count(),surface==='dots' ? 1 : 0);
    }
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});
