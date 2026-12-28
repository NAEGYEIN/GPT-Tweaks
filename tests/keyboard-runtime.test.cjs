const test=require("node:test"), assert=require("node:assert/strict"), fs=require("node:fs"), path=require("node:path");
const root=path.join(__dirname,"..");
test("Enter and Ctrl+Enter are owned by ChatGPT, not the extension",()=>{
 const manifest=JSON.parse(fs.readFileSync(path.join(root,"manifest.json"),"utf8"));
 assert.ok(manifest.content_scripts.every(x=>x.world==="ISOLATED"));
 assert.ok(!fs.existsSync(path.join(root,"src","keyboard-main.js")));
 const popup=fs.readFileSync(path.join(root,"popup","popup.html"),"utf8");
 assert.doesNotMatch(popup,/sendShortcut|newlineShortcut|wideChat/);
});

test("Dots middle-click respects authoritative native targets and independent settings",()=>{
 const script=fs.readFileSync(path.join(root,"src","tweaks.js"),"utf8");
 const handler=script.match(/document\.addEventListener\('auxclick', e => \{[\s\S]*?\n    \}, true\);/)[0];
 const first=script.indexOf("  function dotsNavigationAllowed()");
 const last=script.indexOf("  function findNewChatAuto()",first);
 assert.ok(first>=0&&last>first);
 const location=new URL("https://chatgpt.com/dots/test"), state={settings:{menuLinks:true,newChatLink:true}};
 let run;const opens=[];
 const document={addEventListener:(_,fn)=>{run=fn}},window={open:(...args)=>opens.push(args)};
 new Function("document","window","location","state","isOwnedNode","currentSurface","visibleRect","projectRowFor","textOf","MENU_LINKS",
   script.slice(first,last)+"\n"+handler)(
   document,window,location,state,()=>false,"unknown",()=>({width:30,height:30}),()=>null,n=>n.textContent,[]);
 function event(raw,{anchor=false,nav=true,button=1,newChat=false,prevented=false,isTrusted=true}={}){
   const sidebar=nav?{getAttribute:k=>k==="aria-label"?"채팅 기록":null}:null;
   const control={textContent:newChat?"새 채팅":"Link",querySelector:()=>null,
     closest:s=>s.startsWith("nav")?sidebar:null,getAttribute:k=>k==="data-href"?raw:null};
   const target={closest:s=>s==="a[href]"?anchor:control};
   const value={button,defaultPrevented:prevented,isTrusted,target,
     preventDefault(){this.defaultPrevented=true},stopImmediatePropagation(){}};
   run(value);return value.defaultPrevented;
 }
 assert.equal(event("/c/demo"),true);
 for (const raw of ["#missing","?mode=chat","javascript:void(0)","https://other.example/c/demo","",null]) assert.equal(event(raw),false);
 assert.equal(event("/c/demo",{anchor:true}),false);
 assert.equal(event("/c/demo",{nav:false}),false);
 assert.equal(event("/c/demo",{button:0}),false);
 assert.equal(event("/c/demo",{isTrusted:false}),false);
 assert.equal(event(null,{newChat:true}),true);
 state.settings.menuLinks=false;
 assert.equal(event("/c/demo"),false);
 assert.equal(event(null,{newChat:true}),true);
 state.settings.newChatLink=false;
 assert.equal(event(null,{newChat:true}),false);
 assert.deepEqual(opens,[
   ["https://chatgpt.com/c/demo","_blank","noopener"],
   ["https://chatgpt.com/","_blank","noopener"],
   ["https://chatgpt.com/","_blank","noopener"]]);
});
