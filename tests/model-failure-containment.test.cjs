const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawn, spawnSync} = require("node:child_process");

const root = path.resolve(__dirname, "..");

test("manual model switch contains failures to one click and requires explicit retry", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in dedicated Chromium browser gate",
  timeout: 90000
}, async () => {
  const {chromium} = require("playwright");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "manual-model-buttons-"));
  let server = null;
  let browser = null;
  try {
    const key = path.join(temp, "key.pem");
    const cert = path.join(temp, "cert.pem");
    const openssl = spawnSync("openssl", [
      "req","-x509","-nodes","-newkey","rsa:2048",
      "-keyout",key,"-out",cert,"-days","1","-subj","/CN=chatgpt.com"
    ], {encoding:"utf8", timeout:10000});
    assert.equal(openssl.status, 0, openssl.stderr);

    const fixturePath = path.join(__dirname, "fixtures", "manual-model-picker.html");
    const tweaksPath = path.join(root, "src", "tweaks.js");
    const port = 18531;
    const serverJs = [
      'const https=require("node:https"),fs=require("node:fs");',
      'const html=fs.readFileSync(process.argv[4]),js=fs.readFileSync(process.argv[5]);',
      'const srv=https.createServer({key:fs.readFileSync(process.argv[1]),cert:fs.readFileSync(process.argv[2])},(req,res)=>{',
      'if(req.url.split("?")[0]==="/tweaks.js"){res.writeHead(200,{"Content-Type":"application/javascript"});return res.end(js);}',
      'res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end(html);});',
      'srv.listen(Number(process.argv[3]),"127.0.0.1",()=>process.stdout.write("READY\\n"));'
    ].join("");
    server = spawn(process.execPath, ["-e",serverJs,key,cert,String(port),fixturePath,tweaksPath], {
      stdio:["ignore","pipe","pipe"]
    });
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("HTTPS fixture start timeout")),5000);
      server.stdout.once("data",d=>{
        clearTimeout(timer);
        String(d).includes("READY") ? resolve() : reject(new Error(String(d)));
      });
      server.once("error",reject);
    });

    browser = await chromium.launch({
      channel:"chromium",
      headless:true,
      args:["--no-proxy-server","--host-resolver-rules=MAP chatgpt.com 127.0.0.1"]
    });
    const context = await browser.newContext({ignoreHTTPSErrors:true});
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push("pageerror: "+error.message));
    page.on("console", message => {
      if (message.type() === "error") errors.push("console: "+message.text());
    });

    await page.goto("https://chatgpt.com:"+port+"/c/manual-model", {waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==="chat");
    await page.waitForFunction(()=>window.__cgpuiManualModelEngine?.switchToEffort);
    await page.waitForFunction(()=>{
      const slot=document.getElementById("cgpui-quick-model-slot");
      return JSON.stringify([...(slot?.children||[])].map(node=>node.id))===JSON.stringify([
        "cgpui-zip-mode-button","cgpui-model-l-button","cgpui-model-h-button"
      ]);
    });
    await page.waitForTimeout(700);

    const idle = await page.evaluate(()=>({
      triggerClicks:window.modelPickerState.triggerClicks,
      modelClicks:window.modelPickerState.modelClicks,
      effortKeys:window.modelPickerState.effortKeys,
      escapeCount:window.modelPickerState.escapeCount
    }));
    assert.deepEqual(idle, {
      triggerClicks:0,
      modelClicks:{"GPT-5.6":0,"GPT-6.2":0},
      effortKeys:[],
      escapeCount:0
    });

    await page.evaluate(()=>history.pushState({}, "", "/c/manual-model-route"));
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(()=>window.modelPickerState.triggerClicks), 0);

    await page.evaluate(()=>{
      const old=document.querySelector("form[data-chatgpt-composer]");
      const fresh=document.createElement("form");
      fresh.setAttribute("data-chatgpt-composer","");
      fresh.innerHTML='<div class="toolbar"><button type="button" data-testid="composer-plus-btn" aria-label="Add files and more">+</button></div><textarea id="prompt-textarea"></textarea>';
      old.replaceWith(fresh);
    });
    await page.waitForFunction(()=>{
      const slot=document.getElementById("cgpui-quick-model-slot");
      return JSON.stringify([...(slot?.children||[])].map(node=>node.id))===JSON.stringify([
        "cgpui-zip-mode-button","cgpui-model-l-button","cgpui-model-h-button"
      ]);
    });
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(()=>window.modelPickerState.triggerClicks), 0);
    assert.equal(await page.locator("#cgpui-model-l-button").count(),1);
    assert.equal(await page.locator("#cgpui-model-h-button").count(),1);
    assert.equal(await page.locator("#cgpui-model-56h-button").count(),0);

    const editor=page.locator("#prompt-textarea");
    // Failure scenarios go through the real button. A direct engine call skips the
    // handler that re-enables the buttons and can leave them disabled.
    const clickAndReadToast=async id=>{
      await page.evaluate(()=>{const el=document.getElementById("cgpui-toast");if(el)el.textContent="";});
      await page.locator(id).click();
      await page.waitForFunction(id=>!document.querySelector(id).disabled,id);
      return page.evaluate(()=>document.getElementById("cgpui-toast")?.textContent||"");
    };
    await editor.fill("한글 입력");
    await editor.evaluate(node=>{node.focus();node.setSelectionRange(2,2);});
    const zip=page.locator("#cgpui-zip-mode-button");
    await zip.click();
    await page.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button").getAttribute("aria-pressed")==="false");
    assert.equal(await editor.evaluate(node=>document.activeElement===node),true,"Z must not blur the composer");
    await zip.click();
    await page.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button").getAttribute("aria-pressed")==="true");
    assert.equal(await editor.evaluate(node=>document.activeElement===node),true);

    // Current production fixture starts on GPT-5.6 High.
    // Only GPT-6.2 can be selected, even via the isolated API.
    assert.equal((await page.evaluate(()=>window.__cgpuiManualModelEngine.switchTo("GPT-5.6","high"))).code,"invalid-target");
    await page.evaluate(()=>{ window.modelPickerFailureMode="unmounted-selected-row"; });
    await page.locator("#cgpui-model-h-button").click();
    await page.waitForFunction(()=>window.modelPickerState.selectedModel==="GPT-6.2" &&
      window.modelPickerState.effortToken==="high" &&
      !document.getElementById("cgpui-model-h-button").disabled);
    assert.equal(await page.locator("#radix-model-trigger").innerText(),"6.2 High");
    assert.equal(await editor.evaluate(node=>document.activeElement===node),true);
    // Seed a different native model without reintroducing a shortcut for it.
    const resetNativeModel=()=>page.evaluate(()=>{
      window.modelPickerState.selectedModel="GPT-5.6";
      document.getElementById("radix-model-trigger").textContent="5.6 High";
    });
    await resetNativeModel();

    // Current Brave path: changing to GPT-6.2 can close the native picker
    // immediately. A confirmed model change may reopen only to finish High.
    const beforeClosedSelection=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    await page.evaluate(()=>{ window.modelPickerFailureMode="close-after-model-select"; });
    await page.locator("#cgpui-model-h-button").click();
    await page.waitForFunction(()=>window.modelPickerState.selectedModel==="GPT-6.2" &&
      window.modelPickerState.effortToken==="high" &&
      document.getElementById("radix-model-trigger")?.getAttribute("aria-expanded")==="false" &&
      !document.getElementById("cgpui-model-h-button").disabled);
    const afterClosedSelection=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.equal(afterClosedSelection.triggerClicks,beforeClosedSelection.triggerClicks+2);
    assert.equal(afterClosedSelection.modelClicks["GPT-6.2"],beforeClosedSelection.modelClicks["GPT-6.2"]+1);
    assert.deepEqual(afterClosedSelection.effortKeys.slice(beforeClosedSelection.effortKeys.length),["ArrowRight"]);
    assert.equal(await page.locator("#radix-model-trigger").innerText(),"6.2 High");
    assert.equal(await editor.evaluate(node=>document.activeElement===node),true);

    // A closed picker is not enough: without exact target confirmation there is
    // no reopen/retry inside the same user action.
    await resetNativeModel();
    await page.evaluate(()=>{ window.modelPickerFailureMode="close-without-model-select"; });
    const beforeUnconfirmedClose=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.equal(await clickAndReadToast("#cgpui-model-h-button"),"H 모델 선택에 실패했습니다.");
    const afterUnconfirmedClose=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.equal(afterUnconfirmedClose.triggerClicks,beforeUnconfirmedClose.triggerClicks+1);
    assert.equal(afterUnconfirmedClose.modelClicks["GPT-6.2"],beforeUnconfirmedClose.modelClicks["GPT-6.2"]+1);
    assert.equal(afterUnconfirmedClose.selectedModel,"GPT-5.6");
    assert.deepEqual(afterUnconfirmedClose.effortKeys,beforeUnconfirmedClose.effortKeys);

    await page.evaluate(()=>{
      window.modelPickerFailureMode=null;
      const state=window.modelPickerState;
      state.triggerClicks=0;
      state.modelClicks["GPT-5.6"]=0;
      state.modelClicks["GPT-6.2"]=0;
      state.effortKeys.length=0;
      state.escapeCount=0;
    });

    await page.locator("#cgpui-model-l-button").click();
    await page.waitForFunction(()=>window.modelPickerState.selectedModel==="GPT-6.2"&&window.modelPickerState.effortToken==="none"&&window.modelPickerState.escapeCount===1&&!document.getElementById("cgpui-model-l-button").disabled);
    assert.equal(await editor.evaluate(node=>document.activeElement===node),true,"L must return focus to its original composer");
    assert.deepEqual(await editor.evaluate(node=>[node.value,node.selectionStart,node.selectionEnd]),["한글 입력",2,2]);
    assert.deepEqual(await page.evaluate(()=>window.modelPickerState), {
      triggerClicks:1,
      modelClicks:{"GPT-5.6":0,"GPT-6.2":1},
      effortKeys:["ArrowLeft"],
      escapeCount:1,
      selectedModel:"GPT-6.2",
      effortValue:0,
      effortToken:"none"
    });

    await page.locator("#cgpui-model-h-button").click();
    await page.waitForFunction(()=>window.modelPickerState.selectedModel==="GPT-6.2"&&window.modelPickerState.effortToken==="high"&&window.modelPickerState.escapeCount===2&&!document.getElementById("cgpui-model-h-button").disabled);
    assert.equal(await editor.evaluate(node=>document.activeElement===node),true,"H must return focus to its original composer");
    assert.deepEqual(await page.evaluate(()=>window.modelPickerState), {
      triggerClicks:2,
      modelClicks:{"GPT-5.6":0,"GPT-6.2":2},
      effortKeys:["ArrowLeft","ArrowRight"],
      escapeCount:2,
      selectedModel:"GPT-6.2",
      effortValue:2,
      effortToken:"high"
    });

    const beforeInvalid = await page.evaluate(()=>JSON.stringify(window.modelPickerState));
    const invalid = await page.evaluate(() =>
      window.__cgpuiManualModelEngine.switchToEffort("GPT-6.1 Sol")
    );
    assert.deepEqual(invalid, {
      ok:false,
      code:"invalid-target",
      targetModel:"GPT-6.2"
    });
    assert.equal(await page.evaluate(()=>JSON.stringify(window.modelPickerState)), beforeInvalid);

    await page.locator("#work-mode").click();
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==="work");
    await page.waitForFunction(()=>!document.getElementById("cgpui-quick-model-slot"));
    const beforeWork = await page.evaluate(()=>JSON.stringify(window.modelPickerState));
    const work = await page.evaluate(() =>
      window.__cgpuiManualModelEngine.switchToEffort("instant")
    );
    assert.deepEqual(work, {
      ok:false,
      code:"not-chat",
      targetModel:"GPT-6.2"
    });
    assert.equal(await page.evaluate(()=>JSON.stringify(window.modelPickerState)), beforeWork);

    await page.locator("#chat-mode").click();
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==="chat");
    await page.waitForFunction(()=>{
      const slot=document.getElementById("cgpui-quick-model-slot");
      return JSON.stringify([...(slot?.children||[])].map(node=>node.id))===JSON.stringify([
        "cgpui-zip-mode-button","cgpui-model-l-button","cgpui-model-h-button"
      ]);
    });
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(()=>JSON.stringify(window.modelPickerState)), beforeWork);
    assert.equal(await page.locator("#cgpui-model-l-button").count(),1);
    assert.equal(await page.locator("#cgpui-model-h-button").count(),1);
    assert.equal(await page.locator("#cgpui-model-56h-button").count(),0);

    // Even a malformed opened menu belongs to this click and is closed once.
    await page.evaluate(()=>{ window.modelPickerFailureMode="missing-picker"; });
    const beforeMissingPicker=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    await page.locator("#cgpui-model-l-button").click();
    await page.waitForFunction(()=>window.modelPickerState.triggerClicks===3);
    await page.waitForFunction(()=>{
      const a=document.getElementById("cgpui-model-l-button");
      const b=document.getElementById("cgpui-model-h-button");
      const trigger=document.getElementById("radix-model-trigger");
      return !!(a&&b&&!a.disabled&&!b.disabled&&trigger?.getAttribute("aria-expanded")==="false"&&
        !document.querySelector('[data-radix-menu-content][data-state="open"][role="menu"]'));
    },null,{timeout:3000});
    const afterMissingPicker=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.equal(afterMissingPicker.triggerClicks,beforeMissingPicker.triggerClicks+1);
    assert.deepEqual(afterMissingPicker.modelClicks,beforeMissingPicker.modelClicks);
    assert.equal(afterMissingPicker.escapeCount,beforeMissingPicker.escapeCount+1);
    const triggerAfterMissingPicker=afterMissingPicker.triggerClicks;
    await page.waitForTimeout(1200);
    assert.equal(await page.evaluate(()=>window.modelPickerState.triggerClicks),triggerAfterMissingPicker);

    // A failed model lookup is contained to this one explicit click.
    await page.evaluate(()=>{ window.modelPickerFailureMode="missing-target"; });
    const beforeMissingModel=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    await page.locator("#cgpui-model-l-button").click();
    await page.waitForFunction(()=>window.modelPickerState.triggerClicks===4);
    await page.waitForFunction(()=>{
      const a=document.getElementById("cgpui-model-l-button");
      const b=document.getElementById("cgpui-model-h-button");
      const trigger=document.getElementById("radix-model-trigger");
      return !!(a&&b&&!a.disabled&&!b.disabled&&trigger?.getAttribute("aria-expanded")==="false"&&
        !document.querySelector('[data-radix-menu-content][data-state="open"][role="menu"]'));
    },null,{timeout:3000});
    const afterMissingModel=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.equal(afterMissingModel.triggerClicks,beforeMissingModel.triggerClicks+1);
    assert.deepEqual(afterMissingModel.modelClicks,beforeMissingModel.modelClicks);
    assert.equal(afterMissingModel.escapeCount,beforeMissingModel.escapeCount+1);
    const triggerAfterMissingModel=afterMissingModel.triggerClicks;
    await page.waitForTimeout(1200);
    assert.equal(await page.evaluate(()=>window.modelPickerState.triggerClicks),triggerAfterMissingModel);

    // Only a second user click may start a fresh attempt.
    await page.evaluate(()=>{ window.modelPickerFailureMode=null; });
    await page.locator("#cgpui-model-l-button").click();
    await page.waitForFunction(()=>window.modelPickerState.triggerClicks===5&&window.modelPickerState.selectedModel==="GPT-6.2"&&window.modelPickerState.effortToken==="none");
    assert.equal(await page.locator("#cgpui-model-l-button").isDisabled(),false);
    assert.equal(await page.locator("#cgpui-model-h-button").isDisabled(),false);

    // A High-control failure also closes the picker and never auto-retries.
    await page.evaluate(()=>{ window.modelPickerFailureMode="missing-slider"; });
    const beforeMissingSlider=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    await page.locator("#cgpui-model-h-button").click();
    await page.waitForFunction(()=>window.modelPickerState.triggerClicks===6);
    await page.waitForFunction(()=>{
      const a=document.getElementById("cgpui-model-l-button");
      const b=document.getElementById("cgpui-model-h-button");
      const trigger=document.getElementById("radix-model-trigger");
      return !!(a&&b&&!a.disabled&&!b.disabled&&trigger?.getAttribute("aria-expanded")==="false"&&
        !document.querySelector('[data-radix-menu-content][data-state="open"][role="menu"]'));
    },null,{timeout:3000});
    const afterMissingSlider=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.equal(afterMissingSlider.triggerClicks,beforeMissingSlider.triggerClicks+1);
    assert.equal(afterMissingSlider.modelClicks["GPT-6.2"],beforeMissingSlider.modelClicks["GPT-6.2"]+1);
    assert.equal(afterMissingSlider.escapeCount,beforeMissingSlider.escapeCount+1);
    const triggerAfterMissingSlider=afterMissingSlider.triggerClicks;
    await page.waitForTimeout(1200);
    assert.equal(await page.evaluate(()=>window.modelPickerState.triggerClicks),triggerAfterMissingSlider);

    await page.evaluate(()=>{ window.modelPickerFailureMode=null; });
    await page.locator("#cgpui-model-h-button").click();
    await page.waitForFunction(()=>window.modelPickerState.triggerClicks===7&&window.modelPickerState.selectedModel==="GPT-6.2"&&window.modelPickerState.effortToken==="high");

    // Leaving Chat during one failed attempt cancels it; returning to Chat never resumes it.
    await page.evaluate(()=>{ window.modelPickerFailureMode="missing-target"; });
    await page.locator("#cgpui-model-l-button").click();
    await page.waitForFunction(()=>window.modelPickerState.triggerClicks===8);
    await page.locator("#work-mode").click();
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==="work");
    await page.waitForFunction(()=>document.getElementById("radix-model-trigger")?.getAttribute("aria-expanded")==="false");
    const triggerAfterSurfaceCancel=await page.evaluate(()=>window.modelPickerState.triggerClicks);
    await page.waitForTimeout(1000);
    assert.equal(await page.evaluate(()=>window.modelPickerState.triggerClicks),triggerAfterSurfaceCancel);
    await page.locator("#chat-mode").click();
    await page.waitForFunction(()=>document.documentElement.dataset.cgpuiSurface==="chat");
    await page.waitForFunction(()=>document.getElementById("cgpui-model-l-button"));
    await page.waitForTimeout(700);
    assert.equal(await page.evaluate(()=>window.modelPickerState.triggerClicks),triggerAfterSurfaceCancel);
    await page.evaluate(()=>{ window.modelPickerFailureMode=null; });

    // The wider slider has Extra High above High. Verify the requested
    // named effort rather than using the rightmost value.
    await page.evaluate(()=>{window.modelPickerFailureMode="start-extra-high";});
    const beforeExtra=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    await page.locator("#cgpui-model-h-button").click();
    await page.waitForFunction(()=>window.modelPickerState.effortToken==="high" &&
      document.getElementById("radix-model-trigger")?.getAttribute("aria-expanded")==="false" &&
      !document.getElementById("cgpui-model-h-button")?.disabled);
    const afterExtra=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.equal(afterExtra.modelClicks["GPT-6.2"],beforeExtra.modelClicks["GPT-6.2"]+1);
    assert.deepEqual(afterExtra.effortKeys.slice(beforeExtra.effortKeys.length),["ArrowLeft"]);
    await page.locator("#cgpui-model-l-button").click();
    await page.waitForFunction(()=>window.modelPickerState.effortToken==="none" &&
      document.getElementById("radix-model-trigger")?.getAttribute("aria-expanded")==="false" &&
      !document.getElementById("cgpui-model-l-button")?.disabled);
    const afterInstant=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.deepEqual(afterInstant.effortKeys.slice(afterExtra.effortKeys.length),["ArrowLeft","ArrowLeft","ArrowLeft"]);

    // No ambiguous GPT-6.2 row, old family or automatic retry may be selected.
    await page.evaluate(()=>{window.modelPickerFailureMode="ambiguous-target";});
    const beforeAmbiguous=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    await page.locator("#cgpui-model-h-button").click();
    await page.waitForFunction(expected=>window.modelPickerState.triggerClicks===expected &&
      document.getElementById("radix-model-trigger")?.getAttribute("aria-expanded")==="false" &&
      !document.getElementById("cgpui-model-h-button")?.disabled,beforeAmbiguous.triggerClicks+1,{timeout:3000});
    const afterAmbiguous=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.equal(afterAmbiguous.triggerClicks,beforeAmbiguous.triggerClicks+1);
    assert.deepEqual(afterAmbiguous.modelClicks,beforeAmbiguous.modelClicks);
    assert.deepEqual(afterAmbiguous.effortKeys,beforeAmbiguous.effortKeys);
    // Conflicting row/trigger evidence must fail closed rather than accept either model.
    await page.evaluate(()=>{window.modelPickerFailureMode="conflicting-model-evidence";});
    const beforeConflict=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.equal(await clickAndReadToast("#cgpui-model-h-button"),"H 모델 선택에 실패했습니다.");
    const afterConflict=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.equal(afterConflict.triggerClicks,beforeConflict.triggerClicks+1);
    assert.equal(afterConflict.modelClicks["GPT-6.2"],beforeConflict.modelClicks["GPT-6.2"]+1);

    // A model-family variant must not be accepted as exact GPT-6.2 when rows disappear.
    await page.evaluate(()=>{window.modelPickerFailureMode="variant-trigger-label";});
    assert.equal(await clickAndReadToast("#cgpui-model-h-button"),"H 모델 선택에 실패했습니다.");
    assert.match(await page.locator("#radix-model-trigger").innerText(),/^GPT-6\.2 Pro\b/);
    await page.evaluate(()=>{window.modelPickerFailureMode=null;});

    // A user-opened picker is never commandeered or closed.
    await page.evaluate(()=>{
      window.modelPickerFailureMode=null;
      document.getElementById("radix-model-trigger").click();
    });
    const beforeUserMenu=await page.evaluate(()=>JSON.stringify(window.modelPickerState));
    const preOpened=await page.evaluate(()=>window.__cgpuiManualModelEngine.switchToEffort("high"));
    assert.equal(preOpened.ok,false);
    assert.equal(await page.evaluate(()=>JSON.stringify(window.modelPickerState)),beforeUserMenu);
    assert.equal(await page.locator("#radix-model-trigger").getAttribute("aria-expanded"),"true");
    await page.evaluate(()=>document.getElementById("radix-model-trigger").click());

    // Delayed rows must not be selected after A→B→A in one user attempt,
    // even when the same composer/trigger/menu is still mounted.
    await page.evaluate(()=>{window.modelPickerFailureMode="delayed-rows";});
    const beforeRouteCancel=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    await page.locator("#cgpui-model-h-button").click();
    await page.waitForFunction(()=>document.querySelector('[data-model-picker-view="advanced"]'));
    await page.evaluate(()=>{
      const original=location.pathname;
      history.pushState({}, "", "/c/manual-model-other");
      history.pushState({}, "", original);
    });
    await page.waitForFunction(()=>document.getElementById("radix-model-trigger")?.getAttribute("aria-expanded")==="false" &&
      !document.getElementById("cgpui-model-h-button")?.disabled,null,{timeout:3000});
    await page.waitForTimeout(400);
    const afterRouteCancel=await page.evaluate(()=>JSON.parse(JSON.stringify(window.modelPickerState)));
    assert.deepEqual(afterRouteCancel.modelClicks,beforeRouteCancel.modelClicks);
    assert.deepEqual(afterRouteCancel.effortKeys,beforeRouteCancel.effortKeys);
    assert.equal(afterRouteCancel.triggerClicks,beforeRouteCancel.triggerClicks+1);

    await page.evaluate(()=>{window.modelPickerFailureMode=null;});
    await page.locator("#cgpui-model-h-button").click();
    await page.waitForFunction(()=>window.modelPickerState.effortToken==="high" &&
      document.getElementById("radix-model-trigger")?.getAttribute("aria-expanded")==="false" &&
      !document.getElementById("cgpui-model-h-button")?.disabled);
    // A unique native-looking trigger inside another form must not be clicked.
    const beforeForeign=await page.evaluate(()=>JSON.stringify(window.modelPickerState));
    await page.evaluate(()=>{
      const trigger=document.getElementById("radix-model-trigger");
      const foreign=document.createElement("form");
      foreign.id="foreign-model-form";
      document.body.appendChild(foreign);
      foreign.appendChild(trigger);
    });
    const foreignAttempt=await page.evaluate(()=>window.__cgpuiManualModelEngine.switchToEffort("instant"));
    assert.equal(foreignAttempt.ok,false);
    assert.equal(await page.evaluate(()=>JSON.stringify(window.modelPickerState)),beforeForeign);
    await page.evaluate(()=>{
      const foreign=document.getElementById("foreign-model-form");
      document.body.insertBefore(foreign.firstElementChild,foreign);
      foreign.remove();
    });
    // Ambiguous primary editor ownership is also fail-closed.
    await page.evaluate(()=>{
      const form=document.createElement("form");form.id="duplicate-composer";
      form.innerHTML='<textarea data-composer-markdown role="textbox" style="width:200px;height:40px"></textarea>';
      document.body.appendChild(form);
    });
    const ambiguousAttempt=await page.evaluate(()=>window.__cgpuiManualModelEngine.switchToEffort("instant"));
    assert.equal(ambiguousAttempt.ok,false);
    assert.equal(await page.evaluate(()=>JSON.stringify(window.modelPickerState)),beforeForeign);
    await page.evaluate(()=>document.getElementById("duplicate-composer").remove());
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    if (server) server.kill();
    fs.rmSync(temp, {recursive:true,force:true,maxRetries:3});
  }
});
