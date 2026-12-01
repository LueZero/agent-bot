import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const root=path.resolve(process.env.AGENT_BOT_VISUAL_ROOT??'');
if(!root.startsWith(path.resolve(os.tmpdir())+path.sep)||!/^agent-bot-ui-/.test(path.basename(root)))throw Error('Expected a task fixture directory in TEMP');
if(!process.env.AGENT_BOT_VISUAL_URL)throw Error('Set AGENT_BOT_VISUAL_URL to the visual-server address');
const base=new URL(process.env.AGENT_BOT_VISUAL_URL);
if(base.hostname!=='127.0.0.1')throw Error('Visual fixtures must be local');
const profile=path.join(root,'profile-render');await fs.mkdir(profile,{recursive:true});
await fs.rm(path.join(profile,'DevToolsActivePort'),{force:true});
const browser=spawn(process.env.CHROME_BIN??'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',[
  '--headless=new','--disable-gpu','--disable-background-networking','--disable-background-mode','--no-first-run','--no-default-browser-check','--disable-extensions','--hide-scrollbars','--remote-debugging-port=0','--user-data-dir='+profile,
],{windowsHide:true,stdio:'ignore'});
let websocket;
try{
  let connection;for(let attempt=0;attempt<100;attempt++){try{connection=(await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);break}catch{await new Promise(resolve=>setTimeout(resolve,100))}}
  if(!connection)throw Error('Headless Chrome did not start');
  websocket=new WebSocket('ws://127.0.0.1:'+connection[0]+connection[1]);await once(websocket,'open');
  const pending=new Map(),listeners=new Set();let sequence=0;
  websocket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.id){const entry=pending.get(message.id);if(entry){pending.delete(message.id);clearTimeout(entry.timer);message.error?entry.reject(Error(message.error.message)):entry.resolve(message.result)}}else for(const listener of listeners)listener(message)});
  websocket.addEventListener('close',()=>{for(const entry of pending.values()){clearTimeout(entry.timer);entry.reject(Error('Browser closed'))}pending.clear()});
  const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Error('Timed out: '+method))},10000);pending.set(id,{resolve,reject,timer});websocket.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}))});
  for(const [name,width,height,fixture=name]of [['chat-empty',1440,1000],['chat-desktop',1440,1000],['chat-medium',1024,800,'chat-desktop'],['chat-delegated',1440,1000],['chat-mobile',390,844],['chat-mobile-tools',390,844],['settings-desktop',1440,1000],['settings-mobile',390,844],['login',1440,1000],['login-dark',390,844],['applications',1440,1000],['analysis-progress',1440,1000],['analysis-desktop',1440,1000],['analysis-mobile',390,844],['schedule-desktop',1440,1000],['schedule-mobile',390,844],['schedule-create-mobile',390,844],['schedule-runs',1440,1000]]){
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});const{sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    await send('Page.enable',{},sessionId);await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<768},sessionId);
    const loaded=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{listeners.delete(listener);reject(Error('Page did not load'))},10000);const listener=event=>{if(event.sessionId===sessionId&&event.method==='Page.loadEventFired'){clearTimeout(timer);listeners.delete(listener);resolve()}};listeners.add(listener)});
    await send('Page.navigate',{url:new URL('/'+fixture+'.html',base).href},sessionId);await loaded;
    const metrics=await send('Runtime.evaluate',{expression:`(async()=>{await document.fonts.ready;await Promise.all([...document.images].filter(image=>!image.complete).map(image=>new Promise(resolve=>{image.onload=resolve;image.onerror=resolve})));for(const animation of document.getAnimations()){if(Number.isFinite(animation.effect.getComputedTiming().endTime))animation.finish();else animation.pause()}const dialog=document.querySelector('[role=dialog]');const rect=dialog?.getBoundingClientRect();return{width:innerWidth,scrollWidth:document.documentElement.scrollWidth,font:getComputedStyle(document.querySelector('h1')??document.body).fontFamily,dialog:rect?{left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom,width:rect.width,scrollWidth:dialog.scrollWidth,clientWidth:dialog.clientWidth,foreground:document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)?.closest('[role=dialog]')===dialog}:null}})()`,awaitPromise:true,returnByValue:true},sessionId);
    const result=metrics.result.value;console.log(JSON.stringify({name,...result}));
    if(result.width!==width||result.scrollWidth>width+1||result.dialog&&(result.dialog.left<0||result.dialog.right>width+1))throw Error('Horizontal overflow: '+name);
    if(result.dialog&&(result.dialog.top<0||result.dialog.bottom>height+1||result.dialog.scrollWidth>result.dialog.clientWidth+1||!result.dialog.foreground))throw Error('Dialog placement: '+name);
    const screenshot=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false},sessionId);await fs.writeFile(path.join(root,name+'.png'),Buffer.from(screenshot.data,'base64'));
    await send('Target.closeTarget',{targetId});
  }
  await send('Browser.close').catch(()=>{});
}finally{websocket?.close();if(browser.exitCode===null){const stop=setTimeout(()=>browser.kill(),3000);stop.unref()}}
