const {syntheticAttachmentSource} = require("./fixtures/attachment-input.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawn, spawnSync} = require("node:child_process");

const root = path.resolve(__dirname, "..");

test("composer controls keep Z across ordinary, project and Work/Chat transitions", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in dedicated Chromium browser gate",
  timeout: 90000
}, async t => {
  const {chromium} = require("playwright");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "composer-lifecycle-"));
  let server=null, browser=null;
  try {
    const key=path.join(temp,"key.pem"), cert=path.join(temp,"cert.pem");
    const openssl=spawnSync("openssl",["req","-x509","-nodes","-newkey","rsa:2048","-keyout",key,"-out",cert,"-days","1","-subj","/CN=chatgpt.com"],{encoding:"utf8",timeout:10000});
    assert.equal(openssl.status,0,openssl.stderr);

    const fixturePath=path.join(temp,"fixture.html");
    const tweaksPath=path.join(temp,"tweaks.js");
    fs.copyFileSync(path.join(__dirname,"fixtures","composer-lifecycle.html"),fixturePath);
    fs.copyFileSync(path.join(root,"src","tweaks.js"),tweaksPath);
    const port=18522;
    const serverJs=[
      'const https=require("node:https"),fs=require("node:fs");',
      'const html=fs.readFileSync(process.argv[4]),js=fs.readFileSync(process.argv[5]);',
      'const srv=https.createServer({key:fs.readFileSync(process.argv[1]),cert:fs.readFileSync(process.argv[2])},(req,res)=>{',
      'if(req.url==="/tweaks.js"){res.writeHead(200,{"Content-Type":"application/javascript"});return res.end(js);}',
      'res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end(html);});',
      'srv.listen(Number(process.argv[3]),"127.0.0.1",()=>process.stdout.write("READY\\n"));'
    ].join("");
    server=spawn(process.execPath,["-e",serverJs,key,cert,String(port),fixturePath,tweaksPath],{stdio:["ignore","pipe","pipe"]});
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("HTTPS fixture start timeout")),5000);
      server.stdout.once("data",d=>{clearTimeout(timer);String(d).includes("READY")?resolve():reject(new Error(String(d)))});
      server.once("error",reject);
    });

    browser=await chromium.launch({channel:"chromium",headless:true,args:[
      "--no-proxy-server","--host-resolver-rules=MAP chatgpt.com 127.0.0.1"
    ]});
    const context=await browser.newContext({ignoreHTTPSErrors:true});
    await context.route("https://chatgpt.com:"+port+"/**", route => {
      const pathname=new URL(route.request().url()).pathname;
      return route.fulfill(pathname==="/tweaks.js"
        ? {contentType:"application/javascript",body:fs.readFileSync(tweaksPath,"utf8")}
        : {contentType:"text/html; charset=utf-8",body:fs.readFileSync(fixturePath,"utf8")});
    });

    async function assertControlsAttached(page) {
      try {
        await page.waitForFunction(()=>{
          const plus=document.querySelector('button[data-composer-navigation-target="add-context"],[data-testid="composer-plus-btn"]');
          const slot=document.getElementById("cgpui-quick-model-slot");
          const order=[...(slot?.children||[])].map(node=>node.id);
          return !!(plus&&slot&&plus.nextElementSibling===slot&&
            JSON.stringify(order)===JSON.stringify([
              "cgpui-zip-mode-button"
            ]));
        },null,{timeout:6000});
      } catch (error) {
        const snapshot=await page.evaluate(()=>{
          const shell=document.getElementById("project-composer-shell");
          const editor=shell?.querySelector('[data-composer-markdown]');
          const plus=shell?.querySelector('button[data-composer-navigation-target="add-context"],[data-testid="composer-plus-btn"]');
          const trigger=shell?.querySelector('[data-composer-navigation-target="reasoning"]');
          const slot=document.getElementById("cgpui-quick-model-slot");
          return {path:location.pathname,surface:document.documentElement.dataset.cgpuiSurface,
            projectShell:!!shell,editor:!!editor,editorSize:editor?[editor.offsetWidth,editor.offsetHeight]:null,
            plus:!!plus,trigger:!!trigger,marked:shell?.getAttribute("data-cgpui-project-composer"),
            slot:!!slot,slotParent:slot?.parentElement?.className,
            observerStats:window.__observerStats};
        });
        throw new Error("Composer attach failed: "+JSON.stringify(snapshot),{cause:error});
      }
      assert.equal(await page.locator("#cgpui-quick-model-slot").count(),1);
      assert.equal(await page.locator("#cgpui-zip-mode-button").count(),1);
      assert.equal(await page.locator("#cgpui-model-l-button").count(),0);
      assert.equal(await page.locator("#cgpui-model-h-button").count(),0);
    assert.equal(await page.locator("#cgpui-model-56h-button").count(),0);
      const sizes=await page.locator("#cgpui-quick-model-slot").evaluate(slot=>({gap:getComputedStyle(slot).columnGap,buttons:[...slot.children].map(button=>{const r=button.getBoundingClientRect();return [r.width,r.height,getComputedStyle(button).borderRadius]})}));
      assert.deepEqual(sizes,{gap:"4px",buttons:[[28,28,"8px"]]});
    }

    // Direct new-chat load with a delayed current-style ProseMirror/unified composer.
    const direct=await context.newPage();
    const errors=[];
    direct.on("pageerror",e=>errors.push("pageerror: "+e.message));
    direct.on("console",m=>{if(m.type()==="error")errors.push("console: "+m.text())});
    await direct.goto("https://chatgpt.com:"+port+"/?delayed=1",{waitUntil:"domcontentloaded"});
    await assertControlsAttached(direct);

    // Same URL new-chat -> new-chat: replace the whole thread-bottom-container, not only the form.
    const firstGeneration=await direct.locator("#thread-bottom-container").getAttribute("data-generation");
    await direct.evaluate(()=>window.replaceSameRoute());
    await direct.waitForFunction(old=>document.querySelector("#thread-bottom-container")?.dataset.generation!==old,firstGeneration);
    await assertControlsAttached(direct);

    // Repeated whole-root replacements must not accumulate active observers or duplicate controls.
    const baseline=await direct.evaluate(()=>({...window.__observerStats}));
    const replacements=40;
    const loadStarted=Date.now();
    for(let i=0;i<replacements;i++){
      const previous=await direct.locator("#thread-bottom-container").getAttribute("data-generation");
      await direct.evaluate(()=>window.replaceSameRoute());
      await direct.waitForFunction(old=>document.querySelector("#thread-bottom-container")?.dataset.generation!==old,previous);
      await assertControlsAttached(direct);
    }
    const loadElapsed=Date.now()-loadStarted;
    const afterRepeat=await direct.evaluate(()=>({...window.__observerStats}));
    assert.ok(afterRepeat.active<=baseline.active+2,JSON.stringify({baseline,afterRepeat}));
    assert.equal(await direct.locator("#cgpui-zip-mode-button").count(),1);
    assert.equal(await direct.locator("#cgpui-model-l-button").count(),0);
    assert.equal(await direct.locator("#cgpui-model-h-button").count(),0);
    assert.equal(await direct.locator("#cgpui-model-56h-button").count(),0);
    assert.equal(await direct.locator("#cgpui-quick-model-slot").count(),1);
    assert.deepEqual(errors,[]);
    t.diagnostic("composer-load "+JSON.stringify({
      replacements,
      elapsedMs:loadElapsed,
      activeBefore:baseline.active,
      activeAfter:afterRepeat.active,
      maxActive:afterRepeat.maxActive,
      observersCreated:afterRepeat.created,
      createdDelta:afterRepeat.created-baseline.created,
      controls:{zip:1,modelL:0,modelH:0},
      errors:errors.length
    }));
    await direct.close();

    // Existing conversation -> new chat.
    const fromConversation=await context.newPage();
    await fromConversation.goto("https://chatgpt.com:"+port+"/c/existing",{waitUntil:"domcontentloaded"});
    await assertControlsAttached(fromConversation);
    await fromConversation.evaluate(()=>window.routeAndReplace("/"));
    await fromConversation.waitForFunction(()=>location.pathname==="/");
    await assertControlsAttached(fromConversation);
    await fromConversation.close();

    // Project conversation -> project new chat.
    const project=await context.newPage();
    const projectErrors=[];
    project.on("pageerror",e=>{projectErrors.push(e.message);t.diagnostic("project pageerror "+e.message);});
    await project.goto("https://chatgpt.com:"+port+"/g/g-p-demo/c/old",{waitUntil:"domcontentloaded"});
    await assertControlsAttached(project);
    await project.evaluate(()=>window.routeAndReplace("/g/g-p-demo"));
    await project.waitForFunction(()=>location.pathname==="/g/g-p-demo");
    await assertControlsAttached(project);
    await project.waitForFunction(()=>document.querySelector("#project-composer-shell")?.getAttribute("data-cgpui-project-composer")==="1");
    assert.equal(await project.locator("form").count(),0);
    await project.evaluate(()=>document.querySelector('[data-composer-navigation-target="reasoning"]')?.remove());
    await assertControlsAttached(project);
    assert.equal(await project.locator("#project-composer-shell [data-cgpui-project-editor='1']").count(),1);
    // Source editor outside the project shell cannot own the controls.
    await project.evaluate(()=>{
      const source=document.createElement("textarea");
      source.id="source-editor";
      document.querySelector("main").prepend(source);
    });
    await assertControlsAttached(project);
    assert.equal(await project.locator("#source-editor").getAttribute("data-cgpui-project-editor"),null);
    await project.addScriptTag({content:syntheticAttachmentSource()});
    // Exercise real browser events on the synthetic project shell without a
    // ChatGPT account or network submission.
    const projectResult=await project.evaluate(async()=>{
      const shell=document.getElementById("project-composer-shell");
      const editor=shell.querySelector('[data-cgpui-project-editor="1"]');
      const source=document.getElementById("source-editor");
      const upload=shell.querySelector('input[type="file"]');
      const send=shell.querySelector("#composer-submit-button");
      const delivered=[];let sends=0;
      upload.addEventListener("change",()=>{for(const file of upload.files)delivered.push(file.text());});
      send.addEventListener("click",()=>sends++);
      const text="한".repeat(3000)+"\n끝";
      function paste(target) {
        const transfer=new DataTransfer();
        transfer.setData("text/plain",text);
        const event=new ClipboardEvent("paste",{clipboardData:transfer,bubbles:true,cancelable:true,composed:true});
        target.dispatchEvent(event);return event.defaultPrevented;
      }
      function key(target) {
        const event=new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true,cancelable:true,composed:true});
        target.dispatchEvent(event);return event.defaultPrevented;
      }
      editor.focus();
      const unrelatedPaste=paste(source), unrelatedSend=key(source);
      const ownedPaste=paste(editor), ownedSend=key(editor);
      const fileTransfer=new DataTransfer();
      fileTransfer.items.add(new File([new Uint8Array([1,2,3])],"fake.png",{type:"image/png"}));
      const drop=new DragEvent("drop",{dataTransfer:fileTransfer,bubbles:true,cancelable:true,composed:true});
      source.dispatchEvent(drop);
      await new Promise(r=>setTimeout(r,250));
      return {unrelatedPaste,unrelatedSend,ownedPaste,ownedSend,unrelatedDrop:drop.defaultPrevented,sends,
        delivered:await Promise.all(delivered),text};
    });
    assert.equal(projectResult.unrelatedPaste,false);
    assert.equal(projectResult.unrelatedSend,false);
    assert.equal(projectResult.unrelatedDrop,false);
    assert.equal(projectResult.ownedPaste,true);
    assert.equal(projectResult.ownedSend,false);
    assert.equal(projectResult.sends,0);
    assert.deepEqual(projectResult.delivered,[projectResult.text]);
    await project.evaluate(()=>window.routeAndReplace("/g/g-p-demo/project"));
    await assertControlsAttached(project);
    await project.evaluate(()=>{
      const editor=document.querySelector('[data-cgpui-project-editor="1"]');
      const textarea=document.createElement("textarea");
      textarea.style.cssText="width:700px;height:64px";
      editor.replaceWith(textarea);
    });
    await project.waitForFunction(()=>document.querySelector('textarea[data-cgpui-project-editor="1"]'));
    const textareaResult=await project.evaluate(async()=>{
      const editor=document.querySelector('textarea[data-cgpui-project-editor="1"]');
      const shell=editor.closest('[data-cgpui-project-composer="1"]');
      const upload=shell.querySelector('input[type="file"]');
      const text="가".repeat(3001)+"\n끝";
      const received=[];
      upload.addEventListener("change",()=>{for(const file of upload.files)received.push(file.text());});
      const transfer=new DataTransfer();transfer.setData("text/plain",text);
      const event=new ClipboardEvent("paste",{clipboardData:transfer,bubbles:true,cancelable:true,composed:true});
      editor.dispatchEvent(event);
      const foreign=document.createElement("textarea");
      shell.appendChild(foreign);
      const dt=new DataTransfer();
      dt.items.add(new File([new Uint8Array([1,2,3])],"foreign.png",{type:"image/png"}));
      const drop=new DragEvent("drop",{dataTransfer:dt,bubbles:true,cancelable:true,composed:true});
      foreign.dispatchEvent(drop);
      foreign.remove();
      await new Promise(resolve=>setTimeout(resolve,250));
      return {intercepted:event.defaultPrevented,foreignDrop:drop.defaultPrevented,received:await Promise.all(received),text};
    });
    assert.equal(textareaResult.intercepted,true);
    assert.equal(textareaResult.foreignDrop,false);
    assert.deepEqual(textareaResult.received,[textareaResult.text]);
    assert.equal(await project.locator("[data-cgpui-project-composer='1']").count(),1);
    await project.evaluate(()=>window.routeAndReplace("/"));
    await assertControlsAttached(project);
    assert.equal(await project.locator("[data-cgpui-project-composer='1']").count(),0);
    assert.deepEqual(projectErrors,[]);
    await project.close();

    const projectDirect=await context.newPage();
    await projectDirect.goto("https://chatgpt.com:"+port+"/g/g-p-demo/project",{waitUntil:"domcontentloaded"});
    await assertControlsAttached(projectDirect);
    assert.equal(await projectDirect.locator("[data-cgpui-project-composer='1']").count(),1);
    await projectDirect.close();

    // Regression against the redacted native project composer structure.
    const nativeProject=await context.newPage();
    await nativeProject.goto("https://chatgpt.com:"+port+"/g/g-p-demo/project?native-project=1",{waitUntil:"domcontentloaded"});
    await assertControlsAttached(nativeProject);
    assert.equal(await nativeProject.locator("form[data-chatgpt-composer][data-cgpui-project-composer='1']").count(),1);
    assert.equal(await nativeProject.locator("form[data-cgpui-project-composer='1'] input[type='file']").count(),4);
    await nativeProject.addScriptTag({content:syntheticAttachmentSource()});
    const nativeResult=await nativeProject.evaluate(async()=>{
      const editor=document.querySelector("[data-cgpui-project-editor='1']");
      const form=editor.closest("form");
      const upload=form.querySelector("#fixture-general-upload");
      const send=form.querySelector("#composer-submit-button");
      let sends=0;
      const delivered=[];
      send.addEventListener("click",()=>sends++);
      upload.addEventListener("change",()=>{for(const file of upload.files)delivered.push(file.text());});
      editor.focus();
      const enter=new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true,composed:true});
      editor.dispatchEvent(enter);
      const sendsAfterEnter=sends;
      const ctrlEnter=new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true,cancelable:true,composed:true});
      editor.dispatchEvent(ctrlEnter);
      const text="가".repeat(3001)+"\n끝";
      const dt=new DataTransfer();
      dt.setData("text/plain",text);
      const paste=new ClipboardEvent("paste",{clipboardData:dt,bubbles:true,cancelable:true,composed:true});
      editor.dispatchEvent(paste);
      await new Promise(resolve=>setTimeout(resolve,250));
      return {newline:enter.defaultPrevented,sendsAfterEnter,send:ctrlEnter.defaultPrevented,sends,
        intercepted:paste.defaultPrevented,delivered:await Promise.all(delivered),text};
    });
    assert.equal(nativeResult.newline,false);
    assert.equal(nativeResult.sendsAfterEnter,0);
    assert.equal(nativeResult.send,false);
    assert.equal(nativeResult.sends,0);
    assert.equal(nativeResult.intercepted,true);
    assert.deepEqual(nativeResult.delivered,[nativeResult.text]);
    await nativeProject.close();

    // Work never gets ZIP; returning to Chat restores it automatically.
    const work=await context.newPage();
    await work.goto("https://chatgpt.com:"+port+"/work",{waitUntil:"domcontentloaded"});
    await work.waitForTimeout(500);
    assert.equal(await work.locator("#cgpui-zip-mode-button").count(),0);
    assert.equal(await work.locator("#cgpui-model-l-button").count(),0);
    assert.equal(await work.locator("#cgpui-model-h-button").count(),0);
    assert.equal(await work.locator("#cgpui-model-56h-button").count(),0);
    await work.evaluate(()=>window.routeAndReplace("/"));
    await work.waitForFunction(()=>location.pathname==="/");
    await assertControlsAttached(work);
    await work.evaluate(()=>window.routeAndReplace("/work"));
    await work.waitForFunction(()=>location.pathname==="/work");
    await work.waitForFunction(()=>!document.getElementById("cgpui-quick-model-slot"),null,{timeout:4000});
    await work.close();
  } finally {
    if(browser) await browser.close();
    if(server) server.kill();
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  }
});
