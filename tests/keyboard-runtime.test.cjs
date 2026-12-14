const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../src/keyboard-main.js"), "utf8");

function openKeyboard(initialSettings = {sendShortcut:"Ctrl+Enter",newlineShortcut:"Enter"}) {
  const listeners={}, windowListeners={}, microtasks=[], inputEvents=[];
  const root={dataset:{cgpuiSurface:"chat",...(initialSettings===null?{}:{cgpuiKeyboardSettings:JSON.stringify(initialSettings)})}};
  class Node {
    constructor(parent=null){this.parentElement=parent;this.isConnected=true;}
    contains(node){for(let p=node;p;p=p.parentElement)if(p===this)return true;return false;}
  }
  class Element extends Node {
    getAttribute(name){return this.attrs?.[name]??null;}
    closest(){return null;}
    matches(){return false;}
  }
  class HTMLElement extends Element {}
  class HTMLInputElement extends HTMLElement {}
  class HTMLButtonElement extends HTMLElement {
    constructor(){super();this.clicks=0;this.disabled=false;}
    getClientRects(){return [{}];}
    click(){this.clicks++;}
  }
  class HTMLTextAreaElement extends HTMLElement {
    constructor(form){super(form);this.id="prompt-textarea";this.form=form;this.value="한글";this.selectionStart=2;this.selectionEnd=2;this.disabled=false;this.readOnly=false;}
    closest(s){if(s==="form")return this.form;if(s==="main")return this.form.parentElement;if(s.includes("#prompt-textarea"))return this;return null;}
    matches(s){return s.includes("#prompt-textarea");}
    focus(){document.activeElement=this;}
    setRangeText(text,start,end){this.value=this.value.slice(0,start)+text+this.value.slice(end);this.selectionStart=this.selectionEnd=start+text.length;}
    dispatchEvent(event){inputEvents.push(event);}
  }
  class InputEvent{constructor(type,opts){this.type=type;Object.assign(this,opts);}}
  class KeyboardEvent extends InputEvent {}
  const warnings=[];
  const document={documentElement:root,activeElement:null,addEventListener:(t,f)=>listeners[t]=f,
    createElement(){return new HTMLElement();}};
  const window={location:{pathname:"/"},addEventListener:(t,f)=>windowListeners[t]=f};
  new Function("window","document","Node","Element","HTMLElement","HTMLInputElement","HTMLTextAreaElement","HTMLButtonElement","InputEvent","KeyboardEvent","queueMicrotask","console",source)(
    window,document,Node,Element,HTMLElement,HTMLInputElement,HTMLTextAreaElement,HTMLButtonElement,InputEvent,KeyboardEvent,fn=>microtasks.push(fn),{warn(...args){warnings.push(args);}});
  const main=new HTMLElement(), buttons=[];
  main.querySelectorAll=s=>s==="#composer-submit-button"?buttons:[];
  function makeComposer({externalSend=false}={}){
    const button=new HTMLButtonElement();
    const form=new HTMLElement(main);
    button.form=form;
    button.parentElement=externalSend?main:form;
    buttons.push(button);
    form.querySelectorAll=s=>s==="#composer-submit-button"&&!externalSend?[button]:[];
    const editor=new HTMLTextAreaElement(form);
    return{editor,button,form};
  }
  function makeNonFormComposer(){
    const shell=new HTMLElement(main);
    shell.closest=s=>s.includes("composer")?shell:null;
    const editor=new HTMLElement(shell);
    editor.id="prompt-textarea";
    editor.closest=s=>s.includes("#prompt-textarea")?editor:s==="main"?main:null;
    editor.matches=s=>s.includes("#prompt-textarea");
    const button=new HTMLButtonElement();
    button.form=null;button.parentElement=shell;buttons.push(button);
    shell.querySelectorAll=s=>s==="#composer-submit-button"?[button]:s.includes("#prompt-textarea")?[editor]:[];
    return {editor,button,shell};
  }
  function makeProjectComposer({canonical=true, marked=false, withSend=true}={}){
    window.location.pathname="/g/g-p-demo/project";
    const shell=new HTMLElement(main), editor=new HTMLTextAreaElement(shell);
    const button=new HTMLButtonElement();
    main.matches=s=>s.includes("main");
    button.parentElement=shell;
    button.form=null;
    editor.form=null;
    editor.id=canonical?"prompt-textarea":"source-editor";
    editor.matches=s=>(canonical&&s.includes("#prompt-textarea"))||(marked&&s.includes("data-cgpui-project-editor"));
    editor.closest=s=>s==="main"?main:s==="form"?null:
      s.includes("#prompt-textarea")?editor:
      marked&&s.includes("data-cgpui-project-composer")?shell:null;
    shell.querySelectorAll=s=>s.includes("#composer-submit-button")?(withSend?[button]:[]):
      s.includes("#prompt-textarea")||(marked&&s.includes("data-cgpui-project-editor"))?[editor]:[];
    main.querySelectorAll=s=>s.includes("#composer-submit-button")?[button]:[];
    return {editor,button,shell,main};
  }
  function makeRichComposer({foreign=false, becomeReadonly=false}={}){
    const editor=new HTMLElement(), outside=new HTMLElement(), inside=new Node(editor);
    const changes={foreignDeletes:0,insideDeletes:0,foreignInserts:0,insideInserts:0,appends:0};
    editor.id="prompt-textarea";editor.innerHTML="한글";
    editor.closest=s=>s.includes("#prompt-textarea")?editor:null;
    editor.matches=s=>s.includes("#prompt-textarea");
    editor.focus=()=>{document.activeElement=editor;};
    editor.appendChild=()=>{changes.appends++;editor.innerHTML+="<br>";};
    editor.dispatchEvent=event=>{
      if(event.type==="keydown"&&becomeReadonly)editor.attrs={"aria-readonly":"true"};
      if(event.type==="input")inputEvents.push(event);
    };
    const range={
      startContainer:inside,endContainer:foreign?outside:inside,
      deleteContents(){if(foreign)changes.foreignDeletes++;else changes.insideDeletes++;},
      insertNode(){if(foreign)changes.foreignInserts++;else changes.insideInserts++;},
      setStartAfter(){},collapse(){}
    };
    const selection={rangeCount:1,getRangeAt:()=>range,removeAllRanges(){},addRange(){}};
    editor.ownerDocument={getSelection:()=>selection,createRange:()=>({selectNodeContents(){},collapse(){}})};
    return {editor,changes};
  }
  function makeDotsComposer({disabled=false, ambiguous=false, nested=false}={}){
    window.location.pathname="/dots/example";
    root.dataset.cgpuiSurface="unknown";
    const {editor,changes}=makeRichComposer();
    const shell=new HTMLElement(main), outer=new HTMLElement(main), button=new HTMLButtonElement();
    editor.parentElement=shell;
    editor.getClientRects=()=>[{}];
    editor.matches=s=>s.includes('[contenteditable="true"]')&&s.includes('[data-composer-markdown]');
    editor.closest=s=>s==='[data-dot-composer][data-codex-composer-root]'?shell:
      s.includes('[hidden]')?null:s.includes('contenteditable')?editor:null;
    shell.closest=s=>s==='main'?main:null;
    button.parentElement=nested?outer:shell;button.disabled=disabled;
    button.attrs={'aria-label':'보내기'};
    button.closest=s=>s==='[data-dot-composer][data-codex-composer-root]'?(nested?outer:shell):null;
    shell.querySelectorAll=s=>s.includes('data-composer-trailing-controls')?(ambiguous?[button,button]:[button]):[editor];
    return {editor,button,changes};
  }
  function key(editor,opts={}){
    const event={target:editor,key:"Enter",keyCode:13,ctrlKey:true,defaultPrevented:false,stopped:false,...opts,
      preventDefault(){this.defaultPrevented=true;},stopPropagation(){},stopImmediatePropagation(){this.stopped=true;}};
    windowListeners.keydown(event);return event;
  }
  function emit(type,target,extra={}){listeners[type]?.({target,...extra});}
  function drain(){while(microtasks.length)microtasks.shift()();}
  return{makeComposer,makeNonFormComposer,makeProjectComposer,makeRichComposer,makeDotsComposer,window,key,emit,drain,root,document,inputEvents,warnings};
}

test("IME flags, legacy 229 and composition lifecycle prevent remapped sending",()=>{
  const r=openKeyboard(),{editor,button}=r.makeComposer();
  assert.equal(r.key(editor,{isComposing:true}).defaultPrevented,false);
  assert.equal(r.key(editor,{keyCode:229}).defaultPrevented,false);
  r.emit("compositionstart",editor);
  assert.equal(r.key(editor).defaultPrevented,false);
  r.emit("compositionend",editor);
  assert.equal(r.key(editor).defaultPrevented,false);
  r.drain();
  assert.equal(r.key(editor).defaultPrevented,true);
  assert.equal(button.clicks,1);
});

test("detached editor without compositionend cannot block a new composer",()=>{
  const r=openKeyboard(),old=r.makeComposer(),fresh=r.makeComposer();
  r.emit("compositionstart",old.editor);
  old.editor.isConnected=false;
  assert.equal(r.key(fresh.editor).defaultPrevented,true);
  assert.equal(fresh.button.clicks,1);
  assert.equal(old.button.clicks,0);
});

test("a prior compositionend microtask cannot clear a newer composition",()=>{
  const r=openKeyboard(),{editor,button}=r.makeComposer();
  r.emit("compositionstart",editor);r.emit("compositionend",editor);
  r.emit("compositionstart",editor);r.drain();
  assert.equal(r.key(editor).defaultPrevented,false);assert.equal(button.clicks,0);
  r.emit("compositionend",editor);r.drain();
  assert.equal(r.key(editor).defaultPrevented,true);assert.equal(button.clicks,1);
});

test("focusout without compositionend clears abandoned editor composition",()=>{
  const r=openKeyboard(),{editor,button}=r.makeComposer();
  r.emit("compositionstart",editor);
  r.emit("focusout",editor,{relatedTarget:null});r.document.activeElement=null;r.drain();
  assert.equal(r.key(editor).defaultPrevented,true);assert.equal(button.clicks,1);
});

test("normal Enter inserts a newline with input event, Ctrl+Enter sends, Work and unknown untouched",()=>{
  const r=openKeyboard(),{editor,button}=r.makeComposer();
  const newline=r.key(editor,{ctrlKey:false});
  assert.equal(newline.defaultPrevented,true);assert.equal(editor.value,"한글\n");
  assert.equal(r.inputEvents.length,1);assert.equal(r.inputEvents[0].inputType,"insertLineBreak");
  assert.equal(r.key(editor).defaultPrevented,true);assert.equal(button.clicks,1);
  for(const surface of ["work","unknown"]){r.root.dataset.cgpuiSurface=surface;assert.equal(r.key(editor).defaultPrevented,false);assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,false);}
  assert.equal(button.clicks,1);assert.equal(editor.value,"한글\n");
});

test("cached disabled editor is not intercepted",()=>{
  const r=openKeyboard(),{editor,button}=r.makeComposer();
  r.emit("focusin",editor);editor.readOnly=true;
  assert.equal(r.key(editor).defaultPrevented,false);assert.equal(button.clicks,0);
});

test("a disabled send button cannot redirect a shortcut to another composer",()=>{
  const r=openKeyboard(),first=r.makeComposer(),second=r.makeComposer();
  first.button.disabled=true;
  assert.equal(r.key(first.editor).defaultPrevented,false);
  assert.equal(first.button.clicks,0);
  assert.equal(second.button.clicks,0);
  assert.equal(r.key(second.editor).defaultPrevented,true);
  assert.equal(second.button.clicks,1);
});

test("an explicitly form-associated external send button remains usable",()=>{
  const r=openKeyboard(),other=r.makeComposer(),own=r.makeComposer({externalSend:true});
  assert.equal(r.key(own.editor).defaultPrevented,true);
  assert.equal(other.button.clicks,0);
  assert.equal(own.button.clicks,1);
});

test("ARIA readonly and disabled editors preserve native keydown",()=>{
  for(const attr of ["aria-readonly","aria-disabled"]){
    const r=openKeyboard(),{editor,button}=r.makeComposer();
    r.emit("focusin",editor);editor.attrs={[attr]:"true"};
    assert.equal(r.key(editor).defaultPrevented,false);
    assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,false);
    assert.equal(button.clicks,0);
    assert.equal(editor.value,"한글");
  }
});

test("direct newline fallback never deletes or inserts into a selection crossing the editor boundary",()=>{
  const r=openKeyboard(),{editor,changes}=r.makeRichComposer({foreign:true});
  assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,true);
  assert.equal(changes.foreignDeletes,0);
  assert.equal(changes.foreignInserts,0);
  assert.equal(changes.appends,1);
  assert.equal(r.inputEvents.length,1);
});

test("direct newline fallback still replaces an in-editor selection",()=>{
  const r=openKeyboard(),{editor,changes}=r.makeRichComposer();
  assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,true);
  assert.equal(changes.insideDeletes,1);
  assert.equal(changes.insideInserts,1);
  assert.equal(changes.appends,0);
  assert.equal(r.inputEvents.length,1);
});

test("newline fallback does not edit a composer made readonly by the native key handler",()=>{
  const r=openKeyboard(),{editor,changes}=r.makeRichComposer({becomeReadonly:true});
  assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,true);
  assert.equal(changes.insideDeletes,0);
  assert.equal(changes.insideInserts,0);
  assert.equal(changes.appends,0);
  assert.equal(r.inputEvents.length,0);
  assert.equal(r.warnings.length,1);
});


test("invalid or duplicate settings do not intercept ordinary input or send",()=>{
  for(const settings of [{sendShortcut:"A",newlineShortcut:"Shift+B"},
    {sendShortcut:"Space",newlineShortcut:"Shift+Space"},
    {sendShortcut:"Ctrl+Enter",newlineShortcut:"Ctrl+Enter"}]){
    const r=openKeyboard(settings),{editor,button}=r.makeComposer();
    for(const shared of [false,true]){
      if(shared){
        r.root.dataset.cgpuiKeyboardSettings=JSON.stringify(settings);
        r.emit("cgpui-keyboard-settings",editor);
      }
      for(const opts of [{key:"a",ctrlKey:false},{key:"B",ctrlKey:false,shiftKey:true},{key:" ",ctrlKey:false},{key:" ",ctrlKey:false,shiftKey:true},{key:"Enter",ctrlKey:true}]){
        assert.equal(r.key(editor,opts).defaultPrevented,false);
      }
      assert.equal(button.clicks,0);
    }
  }
});

test("valid modifier shortcuts and OFF work while AltGraph remains native",()=>{
  const r=openKeyboard({sendShortcut:"Ctrl+Alt+A",newlineShortcut:""}),{editor,button}=r.makeComposer();
  assert.equal(r.key(editor,{key:"a",altKey:true,getModifierState:key=>key==="AltGraph"}).defaultPrevented,false);
  assert.equal(r.key(editor,{key:"Enter",ctrlKey:false}).defaultPrevented,false);
  assert.equal(r.key(editor,{key:"a",altKey:true}).defaultPrevented,true);
  assert.equal(button.clicks,1);
});

test("ordinary non-ASCII printable input cannot match an uppercased multi-character setting",()=>{
  const r=openKeyboard({sendShortcut:"SS",newlineShortcut:""}),{editor,button}=r.makeComposer();
  assert.equal(r.key(editor,{key:"ß",ctrlKey:false}).defaultPrevented,false);
  assert.equal(button.clicks,0);
});

test("non-form shortcut is confined to its own composer shell",()=>{
  const r=openKeyboard(),other=r.makeNonFormComposer(),own=r.makeNonFormComposer();
  assert.equal(r.key(own.editor).defaultPrevented,true);
  assert.equal(own.button.clicks,1);
  assert.equal(other.button.clicks,0);
  own.button.disabled=true;
  assert.equal(r.key(own.editor).defaultPrevented,false);
  assert.equal(other.button.clicks,0);
});

test("unscoped non-form editor does not send via another composer",()=>{
  const r=openKeyboard(),other=r.makeNonFormComposer(),own=r.makeNonFormComposer();
  own.shell.closest=()=>null;
  assert.equal(r.key(own.editor).defaultPrevented,false);
  assert.equal(own.button.clicks,0);
  assert.equal(other.button.clicks,0);
});

test("MAIN keyboard waits for a committed shared snapshot and then follows updates",()=>{
  const r=openKeyboard(null),{editor,button}=r.makeComposer();
  assert.equal(r.key(editor).defaultPrevented,false);
  assert.equal(button.clicks,0);
  r.root.dataset.cgpuiKeyboardSettings=JSON.stringify({sendShortcut:"Ctrl+Enter",newlineShortcut:"Enter"});
  r.emit("cgpui-keyboard-settings",editor);
  assert.equal(r.key(editor).defaultPrevented,true);
  assert.equal(button.clicks,1);
  r.root.dataset.cgpuiKeyboardSettings=JSON.stringify({sendShortcut:"",newlineShortcut:""});
  r.emit("cgpui-keyboard-settings",editor);
  assert.equal(r.key(editor).defaultPrevented,false);
});

test("project native composer without extension controls blocks Enter and sends only on Ctrl+Enter",()=>{
  const r=openKeyboard(),{editor,button}=r.makeProjectComposer();
  const newline=r.key(editor,{ctrlKey:false});
  assert.equal(newline.defaultPrevented,true);
  assert.equal(newline.stopped,true);
  assert.equal(editor.value,"한글\n");
  assert.equal(button.clicks,0);
  assert.equal(r.key(editor).defaultPrevented,true);
  assert.equal(button.clicks,1);
});

test("project newline stays protected without a usable send button",()=>{
  const r=openKeyboard(),{editor,button}=r.makeProjectComposer({withSend:false});
  assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,true);
  assert.equal(editor.value,"한글\n");
  assert.equal(r.key(editor).defaultPrevented,false);
  assert.equal(button.clicks,0);
});

test("project source editor and Work/unknown remain native",()=>{
  const r=openKeyboard(),source=r.makeProjectComposer({canonical:false});
  assert.equal(r.key(source.editor,{ctrlKey:false}).defaultPrevented,false);
  assert.equal(r.key(source.editor).defaultPrevented,false);
  const {editor,button}=r.makeProjectComposer();
  for(const surface of ["work","unknown"]){
    r.root.dataset.cgpuiSurface=surface;
    assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,false);
    assert.equal(r.key(editor).defaultPrevented,false);
  }
  assert.equal(button.clicks,0);
});

test("previously marked generic project editor remains supported",()=>{
  const r=openKeyboard(),{editor,button}=r.makeProjectComposer({canonical:false,marked:true});
  assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,true);
  assert.equal(r.key(editor).defaultPrevented,true);
  assert.equal(button.clicks,1);
});

test("Dots-only composer uses stored shortcuts even while global surface is unknown",()=>{
  const r=openKeyboard(),{editor,button,changes}=r.makeDotsComposer();
  assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,true);
  assert.equal(changes.insideInserts,1);
  assert.equal(button.clicks,0);
  assert.equal(r.key(editor).defaultPrevented,true);
  assert.equal(r.key(editor,{repeat:true}).defaultPrevented,true);
  assert.equal(button.clicks,1);
  assert.equal(r.key(editor,{isComposing:true}).defaultPrevented,false);
  assert.equal(r.key(editor,{keyCode:229}).defaultPrevented,false);
  assert.equal(button.clicks,1);
});

test("Dots refuses unrelated page fields, ambiguous, disabled or foreign send controls",()=>{
  const r=openKeyboard(),{editor}=r.makeDotsComposer();
  assert.equal(r.key(r.makeComposer().editor).defaultPrevented,false);
  for(const options of [{disabled:true},{ambiguous:true},{nested:true}]){
    const {editor,button}=r.makeDotsComposer(options);
    assert.equal(r.key(editor).defaultPrevented,false);
    assert.equal(button.clicks,0);
  }
  r.root.dataset.cgpuiSurface="work";
  assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,false);
  r.root.dataset.cgpuiSurface="unknown";
  r.window.location.pathname="/work";
  assert.equal(r.key(editor).defaultPrevented,false);
});

test("Dots supports user remaps without intercepting an unassigned key",()=>{
  const r=openKeyboard({sendShortcut:"Shift+Enter",newlineShortcut:"Alt+Enter"});
  const {editor,button,changes}=r.makeDotsComposer();
  assert.equal(r.key(editor,{ctrlKey:false}).defaultPrevented,false);
  assert.equal(r.key(editor,{ctrlKey:false,shiftKey:true}).defaultPrevented,true);
  assert.equal(r.key(editor,{ctrlKey:false,altKey:true}).defaultPrevented,true);
  assert.equal(button.clicks,1);
  assert.equal(changes.insideInserts,1);
});
