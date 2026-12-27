const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("popup renders a compact consistent UI with only 1000/2500/5000 TXT choices", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in dedicated Chromium browser gate",
  timeout: 30000
}, async () => {
  const {chromium}=require("playwright");
  const root=path.join(__dirname,"../popup");
  const browser=await chromium.launch({channel:"chromium",headless:true});
  try {
    const page=await browser.newPage({viewport:{width:340,height:600}});
    await page.setContent(fs.readFileSync(path.join(root,"popup.html"),"utf8").replace(/<script src="popup.js"><\/script>/,"").replace(/<link rel="stylesheet" href="popup.css">/,""));
    await page.addStyleTag({content:fs.readFileSync(path.join(root,"popup.css"),"utf8")});
    await page.evaluate(()=>{
      let value=1000;
      window.chrome={
        runtime:{getManifest:()=>({version:"0.7.6"})},
        tabs:{query:async()=>[{id:1}],sendMessage:async(_id,message)=>{
          if(message.type==="patch-settings")value=message.patch.pasteTextThreshold;
          return {ok:true,version:"0.7.6",surface:"chat",settings:{pasteTextThreshold:value,chatMaxWidth:1400,wideChat:true,screenOptimization:true,newChatLink:true,menuLinks:true,sendShortcut:"Ctrl+Enter",newlineShortcut:"Enter"}};
        }}
      };
    });
    await page.addScriptTag({content:fs.readFileSync(path.join(root,"popup.js"),"utf8")});
    await page.waitForFunction(()=>document.getElementById("surface").textContent==="Chat · 활성");
    assert.equal(await page.locator("#version").textContent(),"v0.7.6");
    const layout=await page.evaluate(()=>({
      options:[...document.querySelectorAll("#pasteTextThreshold option")].filter(o=>!o.hidden&&getComputedStyle(o).display!=="none").map(o=>o.value),
      checks:[...document.querySelectorAll(".toggle-row input")].map(n=>{const r=n.getBoundingClientRect();return [r.width,r.height]}),
      width:document.documentElement.scrollWidth
    }));
    assert.deepEqual(layout.options,["1000","2500","5000"]);
    assert.equal(await page.locator("#pasteTextThreshold option").count(),3);
    assert.deepEqual(layout.checks,[[18,18],[18,18],[18,18],[18,18],[18,18],[18,18]]);
    assert.equal(layout.width,340);
    assert.equal(await page.locator("#pasteTextThreshold").inputValue(),"1000");
    await page.locator("#pasteTextThreshold").selectOption("5000");
    await page.waitForFunction(()=>document.getElementById("pasteTextThreshold").value==="5000");
  } finally {await browser.close();}
});
