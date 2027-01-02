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
      let splitLongImageZip=false;
      let dictationTextDefault=false;
      window.chrome={
        runtime:{getManifest:()=>({version:"0.7.6"}),sendMessage:async message=>{
          if (message.app==="chatgpt-tweaks" && message.type==="reload-all-status") return {ok:true,job:{phase:"idle"}};
          throw Error("Unexpected worker message in popup layout fixture");
        }},
        tabs:{query:async()=>[{id:1}],sendMessage:async(_id,message)=>{
          if(message.type==="patch-settings"){
            if (Object.hasOwn(message.patch,"pasteTextThreshold")) value=message.patch.pasteTextThreshold;
            if (Object.hasOwn(message.patch,"splitLongImageZip")) splitLongImageZip=message.patch.splitLongImageZip;
            if (Object.hasOwn(message.patch,"dictationTextDefault")) dictationTextDefault=message.patch.dictationTextDefault;
          }
          return {ok:true,version:"0.7.6",surface:"chat",settings:{pasteTextThreshold:value,splitLongImageZip,dictationTextDefault,chatMaxWidth:1400,wideChat:true,screenOptimization:true,newChatLink:true,menuLinks:true,sendShortcut:"Ctrl+Enter",newlineShortcut:"Enter"}};
        }}
      };
    });
    await page.addScriptTag({content:fs.readFileSync(path.join(root,"popup.js"),"utf8")});
    await page.waitForFunction(()=>document.getElementById("surface").textContent==="Chat · 활성");
    assert.equal(await page.locator("#version").textContent(),"v0.7.6");
    const layout=await page.evaluate(()=>({
      options:[...document.querySelectorAll("#pasteTextThreshold option")].filter(o=>!o.hidden&&getComputedStyle(o).display!=="none").map(o=>o.value),
      checks:[...document.querySelectorAll(".toggle-row input")].map(n=>{const r=n.getBoundingClientRect();return [n.id,r.width,r.height]}),
      width:document.documentElement.scrollWidth
    }));
    assert.deepEqual(layout.options,["1000","2500","5000"]);
    assert.equal(await page.locator("#pasteTextThreshold option").count(),3);
    // The two explicit experimental attachment toggles already existed in 0.11.
    // Verify all exact IDs and dimensions rather than only checking the count.
    assert.deepEqual(layout.checks,[
      ["newChatInstant",18,18],["dictationTextDefault",18,18],
      ["screenOptimization",18,18],["dotsAutoSummary",18,18],
      ["dotsCollapseCompleted",18,18],["newChatLink",18,18],["menuLinks",18,18],
      ["experimentalChatAttachments",18,18],["experimentalDotsAttachments",18,18],
      ["splitLongImageZip",18,18]
    ]);
    assert.equal(layout.width,340);
    assert.equal(await page.locator("#pasteTextThreshold").inputValue(),"1000");
    assert.equal(await page.locator("#splitLongImageZip").isChecked(),false);
    await page.locator("#splitLongImageZip").check();
    await page.waitForFunction(()=>document.getElementById("splitLongImageZip").checked);
    assert.equal(await page.locator("#dictationTextDefault").isChecked(),false);
    await page.locator("#dictationTextDefault").check();
    await page.waitForFunction(()=>document.getElementById("dictationTextDefault").checked);
    await page.locator("#pasteTextThreshold").selectOption("5000");
    await page.waitForFunction(()=>document.getElementById("pasteTextThreshold").value==="5000");
  } finally {await browser.close();}
});
