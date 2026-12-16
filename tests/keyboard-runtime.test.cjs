const test=require("node:test"), assert=require("node:assert/strict"), fs=require("node:fs"), path=require("node:path");
const root=path.join(__dirname,"..");
test("Enter and Ctrl+Enter are owned by ChatGPT, not the extension",()=>{
 const manifest=JSON.parse(fs.readFileSync(path.join(root,"manifest.json"),"utf8"));
 assert.ok(manifest.content_scripts.every(x=>x.world==="ISOLATED"));
 assert.ok(!fs.existsSync(path.join(root,"src","keyboard-main.js")));
 const popup=fs.readFileSync(path.join(root,"popup","popup.html"),"utf8");
 assert.doesNotMatch(popup,/sendShortcut|newlineShortcut|wideChat/);
});

test("Dots middle-click opens only one authoritative navigation destination",()=>{
 const script=fs.readFileSync(path.join(root,"src","tweaks.js"),"utf8");
 const handler=script.match(/document\.addEventListener\('auxclick', e => \{[\s\S]*?\n    \}, true\);/)[0];
 const resolver=script.match(/  function dotsAuthoritativeHref\(node\) \{[\s\S]*?\n  \}/)[0];
 const location=new URL("https://chatgpt.com/dots/test"), state={settings:{menuLinks:true,newChatLink:true}};
 let run;const opens=[];
 const document={addEventListener:(_,fn)=>{run=fn}},window={open:(...args)=>opens.push(args)};
 new Function("document","window","location","state","NAV_SELECTOR","isOwnedNode","dotsNavigationAllowed",resolver+"\n"+handler)(document,window,location,state,"nav",()=>false,()=>true);
 function event(raw,{anchor=false,nav=true,button=1}={}){
   const node={closest:s=>s==="nav"?nav:null,getAttribute:()=>raw};
   const value={button,defaultPrevented:false,target:{closest:s=>s==="a[href]"?anchor:node},preventDefault(){this.defaultPrevented=true},stopImmediatePropagation(){}};
   run(value);return value.defaultPrevented;
 }
 assert.equal(event("/c/demo"),true);
 for (const raw of ["#missing","?mode=chat","javascript:void(0)","https://other.example/c/demo","",null]) assert.equal(event(raw),false);
 assert.equal(event("/c/demo",{anchor:true}),false);
 assert.equal(event("/c/demo",{nav:false}),false);
 assert.equal(event("/c/demo",{button:0}),false);
 state.settings.menuLinks=state.settings.newChatLink=false;
 assert.equal(event("/c/demo"),false);
 assert.deepEqual(opens,[["https://chatgpt.com/c/demo","_blank","noopener"]]);
});
