const {syntheticAttachmentSource} = require("./fixtures/attachment-input.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawn, spawnSync} = require("node:child_process");

const root = path.resolve(__dirname, "..");

test("replaced composer never receives a stale attachment and a fresh task still works", {
  skip: process.env.RUN_BROWSER_TEST !== "1" && "Run in dedicated Chromium browser gate",
  timeout: 30000
}, async () => {
  const {chromium} = require("playwright");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "attachment-target-"));
  let server=null, context=null;
  try {
    const ext=path.join(temp,"extension");
    fs.mkdirSync(path.join(ext,"src"),{recursive:true});
    for(const name of ["content.js","zip-worker.js","zip-bridge.js","zip-bridge.html","vendor-fflate.js"]){
      if (name==="content.js") fs.writeFileSync(path.join(ext,"src",name),syntheticAttachmentSource());
      else fs.copyFileSync(path.join(root,"src",name),path.join(ext,"src",name));
    }
    fs.writeFileSync(path.join(ext,"manifest.json"),JSON.stringify({
      manifest_version:3,name:"Attachment target safety fixture",version:"0.0.1",
      content_scripts:[{matches:["https://chatgpt.com/*"],js:["src/content.js"],run_at:"document_idle",world:"ISOLATED"}],
      web_accessible_resources:[{resources:["src/zip-bridge.html"],matches:["https://chatgpt.com/*"]}]
    }));

    const key=path.join(temp,"key.pem"),cert=path.join(temp,"cert.pem");
    const openssl=spawnSync("openssl",["req","-x509","-nodes","-newkey","rsa:2048","-keyout",key,"-out",cert,"-days","1","-subj","/CN=chatgpt.com"],{encoding:"utf8",timeout:10000});
    assert.equal(openssl.status,0,openssl.stderr);
    const fixture=fs.readFileSync(path.join(__dirname,"fixtures","attachment-target-safety.html"));
    const port=18448;
    const serverJs=[
      'const https=require("node:https"),fs=require("node:fs");',
      'const html=fs.readFileSync(process.argv[4]);',
      'const srv=https.createServer({key:fs.readFileSync(process.argv[1]),cert:fs.readFileSync(process.argv[2])},(req,res)=>{',
      'res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end(html);});',
      'srv.listen(Number(process.argv[3]),"127.0.0.1",()=>process.stdout.write("READY\\n"));'
    ].join("");
    server=spawn(process.execPath,["-e",serverJs,key,cert,String(port),path.join(__dirname,"fixtures","attachment-target-safety.html")],{stdio:["ignore","pipe","pipe"]});
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("fixture start timeout")),5000);
      server.stdout.once("data",d=>{clearTimeout(timer);String(d).includes("READY")?resolve():reject(new Error(String(d)))});
      server.once("error",reject);
    });

    context=await chromium.launchPersistentContext(path.join(temp,"profile"),{
      channel:"chromium",headless:true,ignoreHTTPSErrors:true,
      args:["--no-proxy-server","--host-resolver-rules=MAP chatgpt.com 127.0.0.1","--disable-extensions-except="+ext,"--load-extension="+ext]
    });
    const page=await context.newPage();
    const errors=[];
    page.on("pageerror",e=>errors.push("pageerror: "+e.message));
    await page.goto("https://chatgpt.com:"+port+"/c/a",{waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.documentElement.dataset.result!=="pending",null,{timeout:10000});
    assert.equal(await page.locator("html").getAttribute("data-result"),"pass",errors.join("\n"));
  } finally {
    if(context) await context.close();
    if(server) server.kill();
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  }
});
