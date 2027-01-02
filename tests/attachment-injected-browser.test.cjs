const {syntheticAttachmentSource} = require("./fixtures/attachment-input.cjs");
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Exercise the real content.js in a local browser fixture without requiring
// extension service-worker or local HTTPS support. Not a real-account test.
test('isolated browser: long text and stale attachment targets', {
  skip: process.env.RUN_BROWSER_TEST !== '1' && 'Run in dedicated Chromium browser gate',
  timeout: 45000
}, async t => {
  const {chromium} = require('playwright');
  const browser = await chromium.launch({channel:'chromium', headless:true,
    ...(process.env.DOTS_NAV_CHROMIUM ? {executablePath:process.env.DOTS_NAV_CHROMIUM} : {}), args:['--no-sandbox']});
  const source = syntheticAttachmentSource();
  try {
    for (const name of ['long-text','attachment-target-safety']) {
      await t.test(name, async () => {
        const ctx = await browser.newContext();
        try {
          const page = await ctx.newPage();
          const errors = [];
          page.on('pageerror',error => errors.push(error.message));
          const html = fs.readFileSync(path.join(__dirname,'fixtures',name+'.html'),'utf8');
          await ctx.route('https://fixture.invalid/**',route => route.fulfill({contentType:'text/html; charset=utf-8', body:html}));
          await ctx.addInitScript({content:source});
          await page.goto('https://fixture.invalid/c/a',{waitUntil:'load'});
          await page.waitForFunction(()=>document.documentElement.dataset.result!=='pending',null,{timeout:30000});
          assert.equal(await page.locator('html').getAttribute('data-result'),'pass',errors.join('\n'));
          assert.deepEqual(errors,[]);
        } finally { await ctx.close(); }
      });
    }
  } finally { await browser.close(); }
});
