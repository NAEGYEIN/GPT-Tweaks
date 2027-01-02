const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawn, spawnSync} = require("node:child_process");

const root = path.resolve(__dirname, "..");

test("ZIP-only toolbar keeps zero automatic model work and hot-path performance gates", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in dedicated Chromium browser gate",
  timeout: 90000
}, async () => {
  const {chromium} = require("playwright");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-browser-"));
  let server=null, browser=null;
  try {
    const key=path.join(temp,"key.pem"), cert=path.join(temp,"cert.pem");
    const openssl=spawnSync("openssl",["req","-x509","-nodes","-newkey","rsa:2048","-keyout",key,"-out",cert,"-days","1","-subj","/CN=chatgpt.com"],{encoding:"utf8",timeout:10000});
    assert.equal(openssl.status,0,openssl.stderr);

    const fixturePath=path.join(temp,"fixture.html");
    const tweaksPath=path.join(temp,"tweaks.js");
    fs.copyFileSync(path.join(__dirname,"fixtures","runtime-current.html"),fixturePath);
    fs.copyFileSync(path.join(root,"src","tweaks.js"),tweaksPath);
    const port=18449;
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

    // Only ZIP is present; native model UI stays untouched.
    const page=await context.newPage();
    const errors=[];
    page.on("pageerror",e=>errors.push("pageerror: "+e.message));
    page.on("console",m=>{if(m.type()==="error")errors.push("console: "+m.text())});
    await page.goto("https://chatgpt.com:"+port+"/c/model?described=1",{waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button"),null,{timeout:8000});
    await page.waitForTimeout(700);

    const toolbar=await page.evaluate(()=>{
      const plus=document.querySelector('[data-testid="composer-plus-btn"]');
      const slot=document.getElementById("cgpui-quick-model-slot");
      return {
        afterPlus:plus?.nextElementSibling===slot,
        children:[...(slot?.children||[])].map(x=>x.id),
        model6:!!document.getElementById("cgpui-model-h-button"),
        model56:!!document.getElementById("cgpui-model-56h-button")
      };
    });
    assert.equal(toolbar.afterPlus,true);
    assert.deepEqual(toolbar.children,[
      "cgpui-zip-mode-button",
    ]);
    assert.equal(toolbar.model6,false);
    assert.equal(toolbar.model56,false);
    const buttonStyles=await page.locator("#cgpui-quick-model-slot > button").evaluateAll(buttons=>buttons.map(button=>{
      const style=getComputedStyle(button);
      const rect=button.getBoundingClientRect();
      return {label:button.textContent, aria:button.getAttribute("aria-label"), title:button.title,
        width:rect.width,height:rect.height,padding:style.padding,font:style.font,radius:style.borderRadius};
    }));
    assert.deepEqual(buttonStyles.map(b=>b.label),["Z"]);
    for (const button of buttonStyles) {
      assert.ok(button.aria && button.title);
      assert.equal(button.width,28);
      assert.equal(button.height,28);
      assert.equal(button.radius,"8px");
      assert.equal(button.padding,"0px");
      assert.equal(button.font,buttonStyles[0].font);
    }

    assert.equal(await page.locator("#cgpui-quick-model-slot").evaluate(slot=>getComputedStyle(slot).columnGap),"4px");

    const idleModel=await page.evaluate(()=>({
      actual:document.getElementById("actual-model")?.textContent,
      trigger:window.modelTriggerClicks,
      choice:window.choiceClicks,
      effort:window.effortClicks
    }));
    assert.equal(idleModel.actual,"GPT-6.1 Sol High");
    assert.equal(idleModel.trigger,0);
    assert.deepEqual(idleModel.choice,{"GPT-6":0,"GPT-6.1 Sol":0,"GPT-6 Mini":0,"GPT-5.6 Sol":0});
    assert.deepEqual(idleModel.effort,{High:0,Medium:0,Instant:0});
    // Historical messages stay optimized; latest streaming changes must not rescan all turns.
    await page.waitForFunction(()=>document.querySelectorAll('[data-cgpui-screen-optimized="1"]').length===3,null,{timeout:8000});
    const turnsBefore=await page.evaluate(()=>window.queryCounts.turns);
    await page.evaluate(()=>{
      const el=document.getElementById("streaming-text");
      for(let i=0;i<30;i++) el.textContent="latest message "+i;
    });
    await page.waitForTimeout(300);
    const turnsAfter=await page.evaluate(()=>window.queryCounts.turns);
    assert.equal(turnsAfter,turnsBefore,"latest-answer streaming must not trigger a full turn query");

    // CSS must preserve host inline styles, focus/expanded controls and media playback.
    const cssState=await page.evaluate(()=>{
      const turn=document.querySelector('[data-testid="conversation-turn-2"]');
      const last=document.querySelector('[data-testid="conversation-turn-4"]');
      const control=document.createElement("button");
      control.textContent="expand";
      turn.appendChild(control);
      const visibility=()=>getComputedStyle(turn).contentVisibility;
      const idle=visibility();
      control.setAttribute("aria-expanded","true");
      const expanded=visibility();
      control.setAttribute("aria-expanded","false");
      control.focus();
      const focused=visibility();
      control.blur();
      const restored=visibility();
      control.remove();
      return {idle,expanded,focused,restored,last:getComputedStyle(last).contentVisibility,
        inline:turn.style.contentVisibility,intrinsic:turn.style.containIntrinsicSize};
    });
    assert.deepEqual(cssState,{idle:"auto",expanded:"visible",focused:"visible",restored:"auto",last:"visible",inline:"",intrinsic:""});
    // A plain click must not clear/reapply all optimized turns.
    await page.locator('[data-testid="conversation-turn-2"] p').click();
    await page.waitForTimeout(120);
    assert.equal(await page.locator('[data-cgpui-screen-optimized="1"]').count(),3);

    // Selection still suspends optimization and restores it after selection clears.
    const selected=await page.evaluate(()=>{
      const range=document.createRange();
      range.selectNodeContents(document.getElementById("thread"));
      const selection=getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      return selection.toString();
    });
    assert.match(selected,/alpha historical message/);
    await page.waitForFunction(()=>document.querySelectorAll('[data-cgpui-screen-optimized="1"]').length===0,null,{timeout:4000});
    await page.evaluate(()=>{
      getSelection().removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    await page.waitForFunction(()=>document.querySelectorAll('[data-cgpui-screen-optimized="1"]').length===3,null,{timeout:4000});

    // Preserve native anchors and native ordinary click for fallback overlays.
    assert.equal(await page.locator("#cgpui-newchat-overlay").isVisible(),false);
    await page.waitForFunction(()=>document.getElementById("cgpui-menu-overlay-library")?.style.display==="block");
    await page.locator("#cgpui-menu-overlay-library").click();
    assert.equal(await page.evaluate(()=>window.libraryClicks),1);
    // Projects: pinned icon and portalled menu share the existing overlay path.
    await page.evaluate(()=>{
      window.projectMenuClicks=0;
      const pinned=document.createElement("button");
      pinned.id="fixture-projects-pinned";pinned.setAttribute("aria-label","프로젝트");
      pinned.setAttribute("data-sidebar-destination","builtin:projects");
      pinned.textContent="▣";pinned.onclick=()=>window.projectMenuClicks++;
      document.getElementById("fixture-navigation").appendChild(pinned);
    });
    const projectsOverlay=page.locator("#cgpui-menu-overlay-projects");
    await projectsOverlay.waitFor({state:"visible"});
    assert.equal(await projectsOverlay.getAttribute("href"),"https://chatgpt.com:"+port+"/projects");
    await projectsOverlay.click();
    assert.equal(await page.evaluate(()=>window.projectMenuClicks),1);
    await page.evaluate(()=>{
      const decoy=document.createElement("button");decoy.textContent="프로젝트";
      decoy.id="fixture-projects-section";decoy.setAttribute("data-app-action-sidebar-section-toggle","");
      document.getElementById("fixture-navigation").appendChild(decoy);
      const popup=document.createElement("div");popup.id="fixture-projects-menu";
      popup.setAttribute("role","dialog");popup.setAttribute("data-slot","popover-content");
      popup.setAttribute("data-side","right");popup.setAttribute("data-state","open");
      popup.style.cssText="position:absolute;left:240px;top:80px;background:white";
      const row=document.createElement("div");row.setAttribute("data-explore-row","destination");
      const item=document.createElement("button");item.id="fixture-builtin:projects";item.textContent="Projects";
      row.setAttribute("aria-labelledby",item.id);
      item.onclick=()=>window.projectMenuClicks++;row.appendChild(item);popup.appendChild(row);document.body.appendChild(popup);
    });
    const exploreProjectsOverlay=page.locator("#cgpui-menu-overlay-projects-2");
    await exploreProjectsOverlay.waitFor({state:"visible"});
    assert.equal(await projectsOverlay.isVisible(),true);
    assert.equal(await exploreProjectsOverlay.getAttribute("href"),"https://chatgpt.com:"+port+"/projects");
    await exploreProjectsOverlay.click();
    assert.equal(await page.evaluate(()=>window.projectMenuClicks),2);
    await page.evaluate(()=>document.getElementById("fixture-projects-menu").remove());
    await exploreProjectsOverlay.waitFor({state:"detached"});
    assert.equal(await projectsOverlay.isVisible(),true);
    assert.equal(await page.locator("#fixture-project").getAttribute("draggable"),"true");
    await page.evaluate(()=>window.setLinkSettings({newChatLink:false,menuLinks:false}));
    assert.equal(await page.locator("#fixture-project").getAttribute("draggable"),"false");
    assert.equal(await page.locator("#cgpui-menu-overlay-library").isVisible(),false);
    assert.equal(await page.locator("#cgpui-wide-style").count(),0);
    await page.evaluate(()=>window.setLinkSettings({newChatLink:true,menuLinks:true}));
    assert.equal(await page.locator("#cgpui-wide-style").count(),0);

    // Reapplying settings must not measure conversation actions that cannot be
    // the global New chat control. Layout reads can force historical rendering.
    const excludedReads=await page.evaluate(async()=>{
      const turn=document.querySelector('[data-testid="conversation-turn-2"]');
      const buttons=[];
      let reads=0;
      for(let i=0;i<100;i++){
        const button=document.createElement("button");
        button.textContent="Copy";
        const getRect=button.getBoundingClientRect.bind(button);
        button.getBoundingClientRect=()=>{reads++;return getRect();};
        turn.appendChild(button);
        buttons.push(button);
      }
      try {
        await window.setLinkSettings({screenOptimization:false});
        return reads;
      } finally {
        buttons.forEach(button=>button.remove());
      }
    });
    assert.equal(excludedReads,0,"settings application must not measure excluded conversation buttons");

    // Scroll bursts may reposition overlays, but must never rescan project buttons.
    // Let previously queued settings and DOM-observer work settle before
    // attributing queries to the scroll burst. Never discard post-scroll work.
    const projectsBefore=await page.evaluate(async()=>{
      const deadline=performance.now()+4000;
      let count=window.queryCounts.projects, quietSince=performance.now();
      while(performance.now()-quietSince<300){
        if(performance.now()>=deadline) throw Error("Project query count did not settle");
        await new Promise(resolve=>setTimeout(resolve,20));
        if(window.queryCounts.projects!==count){
          count=window.queryCounts.projects;
          quietSince=performance.now();
        }
      }
      return count;
    });
    await page.evaluate(()=>{
      for(let i=0;i<50;i++) window.dispatchEvent(new Event("scroll"));
    });
    // Observe longer than the runtime's 110ms overlay debounce as well.
    await page.waitForTimeout(400);
    const projectsAfter=await page.evaluate(()=>window.queryCounts.projects);
    assert.equal(projectsAfter,projectsBefore,"scroll hot path must not rescan project buttons");

    // Work disables ZIP; model state remains untouched in Work and after returning to Chat.
    await page.evaluate(()=>window.setActualModel("GPT-5.6 Sol High"));
    await page.evaluate(()=>window.setSurface("work"));
    await page.waitForFunction(()=>!document.getElementById("cgpui-zip-mode-button"),null,{timeout:4000});
    await page.waitForTimeout(350);
    assert.equal(await page.evaluate(()=>window.modelTriggerClicks),0);
    assert.equal(await page.locator("#actual-model").textContent(),"GPT-5.6 Sol High");
    await page.evaluate(()=>window.setSurface("chat"));
    await page.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button"),null,{timeout:4000});
    await page.waitForTimeout(350);
    assert.equal(await page.evaluate(()=>window.modelTriggerClicks),0);
    assert.equal(await page.locator("#actual-model").textContent(),"GPT-5.6 Sol High");

    // Same-route composer replacement and New chat still perform zero model UI work.
    const rerender=await context.newPage();
    await rerender.goto("https://chatgpt.com:"+port+"/",{waitUntil:"domcontentloaded"});
    await rerender.waitForTimeout(350);
    await rerender.locator("#prompt-textarea").fill("draft");
    await rerender.evaluate(()=>window.setActualModel("GPT-5.6 Sol High"));
    await rerender.evaluate(()=>window.remountComposer());
    await rerender.waitForTimeout(650);
    assert.equal(await rerender.evaluate(()=>window.modelTriggerClicks),0);
    assert.equal(await rerender.locator("#actual-model").textContent(),"GPT-5.6 Sol High");
    await rerender.locator("#new-chat").click();
    await rerender.waitForTimeout(650);
    assert.equal(await rerender.evaluate(()=>window.modelTriggerClicks),0);
    assert.equal(await rerender.locator("#actual-model").textContent(),"GPT-6 Instant");
    assert.equal(await rerender.locator("#prompt-textarea").inputValue(),"");
    await rerender.close();

    // Route changes also perform zero background model UI work.
    const off=await context.newPage();
    await off.goto("https://chatgpt.com:"+port+"/c/off",{waitUntil:"domcontentloaded"});
    await off.waitForTimeout(450);
    assert.equal(await off.evaluate(()=>window.modelTriggerClicks),0);
    await off.evaluate(()=>history.pushState({},"","/c/off-next"));
    await off.waitForTimeout(300);
    assert.equal(await off.evaluate(()=>window.modelTriggerClicks),0);
    await off.close();
    // Blank/delayed composer still recovers ZIP automatically without rescan.
    const delayed=await context.newPage();
    await delayed.goto("https://chatgpt.com:"+port+"/?blank=1&delayed=1",{waitUntil:"domcontentloaded"});
    await delayed.waitForFunction(()=>document.getElementById("cgpui-zip-mode-button"),null,{timeout:8000});
    const delayedOrder=await delayed.evaluate(()=>{
      const plus=document.querySelector('[data-testid="composer-plus-btn"]');
      const slot=document.getElementById("cgpui-quick-model-slot");
      return [plus?.nextElementSibling===slot,...[...(slot?.children||[])].map(x=>x.id)];
    });
    assert.deepEqual(delayedOrder,[true,"cgpui-zip-mode-button"]);
    await delayed.close();

    assert.deepEqual(errors,[]);
  } finally {
    if(browser) await browser.close();
    if(server) server.kill();
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  }
});
