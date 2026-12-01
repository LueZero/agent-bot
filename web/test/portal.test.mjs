import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM, VirtualConsole } from 'jsdom';
import { captureVisual } from './helpers/visual-snapshot.mjs';

const script=(await build({stdin:{contents:'import React from "react";import {createRoot}from"react-dom/client";import App from"./src/App";createRoot(document.getElementById("root")).render(<App/>);',resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,platform:'browser',format:'iife',jsx:'automatic',target:'es2022',loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'},logLevel:'silent',plugins:[{name:'portal-fixtures',setup(build){
  build.onResolve({filter:/context\/(AuthContext|AppContext)$/},args=>({path:args.path,namespace:'fixture-context'}));
  build.onLoad({filter:/.*/,namespace:'fixture-context'},args=>({loader:'js',resolveDir:process.cwd(),contents:args.path.endsWith('AuthContext')?`import{useSyncExternalStore}from'react';const subscribe=listener=>{addEventListener('fixture-auth',listener);return()=>removeEventListener('fixture-auth',listener)};export function useAuth(){const member=useSyncExternalStore(subscribe,()=>window.testMember);return{member,token:member?'fixture-token':null,isLoading:false,refreshMe:async()=>{},login:async(username,password)=>{window.testCredentials={username,password};if(window.failLogin)throw Error('帳號或密碼不正確');window.testMember=window.testLoginMember;dispatchEvent(new Event('fixture-auth'))},logout:async()=>{window.testMember=null;dispatchEvent(new Event('fixture-auth'))}}}`:`import{useSyncExternalStore}from'react';const subscribe=listener=>{addEventListener('fixture-theme',listener);return()=>removeEventListener('fixture-theme',listener)};export function useApp(){const theme=useSyncExternalStore(subscribe,()=>window.testTheme);return{theme,apiConnected:true,toggleTheme:()=>{window.testTheme=theme==='dark'?'light':'dark';document.documentElement.classList.toggle('dark',window.testTheme==='dark');dispatchEvent(new Event('fixture-theme'))}}}`}));
  build.onResolve({filter:/pages\/.*Page$/},args=>args.path.endsWith('/LoginPage')?null:({path:args.path,namespace:'fixture-page'}));
  build.onLoad({filter:/.*/,namespace:'fixture-page'},args=>({loader:'jsx',resolveDir:process.cwd(),contents:args.path.endsWith('/ChatPage')?`import React from'react';import{WorkspaceBrand,WorkspaceAccount}from'./src/components/bot/pi-chat/WorkspaceChrome';export default function Chat(){return <section data-chat-workspace><WorkspaceBrand/><p>聊天工作區</p><WorkspaceAccount/></section>}`:`import React from'react';export default function Page(){return <section data-feature-page>功能頁面</section>}`}));
}}]})).outputFiles[0].text;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test,message){const end=Date.now()+5000;while(Date.now()<end){if(test())return;await sleep(15)}throw Error('Timeout: '+message)}
async function mount(t,{url='/',member=true,permissions=['chat','agents','leaderboard'],admin=false,failLogin=false,dark=false}={}){
  const errors=[],calls=[],vc=new VirtualConsole();vc.on('jsdomError',error=>errors.push(error.detail?.stack??error.stack));
  const dom=new JSDOM('<!doctype html><html><head><title>Agent Bot</title></head><body><div id="root"></div></body></html>',{url:'http://localhost:5174'+url,runScripts:'outside-only',pretendToBeVisual:true,virtualConsole:vc});
  const w=dom.window;
  w.testLoginMember={id:'alice',username:'alice',display_name:'Alice',is_admin:admin,auth_source:'manual',permissions:[],menuPermissions:permissions};w.testMember=member?w.testLoginMember:null;w.failLogin=failLogin;w.testTheme=dark?'dark':'light';w.document.documentElement.classList.toggle('dark',dark);
  Object.assign(w,{Response,Headers,AbortController,AbortSignal,TextEncoder,TextDecoder,structuredClone});
  w.matchMedia=media=>({matches:false,media,addEventListener(){},removeEventListener(){},addListener(){},removeListener(){}});
  w.fetch=async(input,init={})=>{calls.push({path:String(input),init});if(String(input).endsWith('/api/agents'))return new Response('[]',{headers:{'Content-Type':'application/json'}});throw Error('Unexpected request '+input)};
  t.after(()=>w.close());w.eval(script);await until(()=>w.document.querySelector('h1,[data-chat-workspace],[data-feature-page]'),'entry loaded');return{w,errors,calls};
}
function setInput(w,id,value){const input=w.document.getElementById(id);Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new w.Event('input',{bubbles:true}));}

test('default entry opens an authorized chat without a second platform sidebar',async t=>{
  const f=await mount(t);assert.equal(f.w.location.pathname,'/chat');assert.ok(f.w.document.querySelector('.ab-workspace-main'));assert.equal(f.w.document.querySelector('.ab-platform-sidebar'),null);assert.deepEqual(f.errors,[]);
});
test('platform menu keeps granted applications, hides unauthorized routes, and navigates inside the app',async t=>{
  const f=await mount(t);f.w.document.querySelector('[aria-label="Agent Bot 功能選單"]').click();await until(()=>f.w.document.querySelector('.ab-apps-dialog'),'platform menu');
  const menu=f.w.document.querySelector('.ab-apps-dialog');assert.ok(menu.querySelector('a[href="/agents"]'));assert.ok(menu.querySelector('a[href="/leaderboard"]'));assert.equal(menu.querySelector('a[href="/members"]'),null);assert.deepEqual([...menu.querySelectorAll('a[href]')].map(link=>link.getAttribute('href')).sort(),['/agents','/chat','/leaderboard']);
  await captureVisual(f.w,'applications');menu.querySelector('a[href="/leaderboard"]').click();await until(()=>f.w.location.pathname==='/leaderboard'&&f.w.document.querySelector('.ab-platform-sidebar'),'feature route');assert.equal(f.w.document.querySelector('.ab-apps-dialog'),null);assert.deepEqual(f.errors,[]);
});
test('members without chat permission land on their first permitted feature',async t=>{
  const f=await mount(t,{permissions:['agents']});assert.equal(f.w.location.pathname,'/agents');assert.ok(f.w.document.querySelector('.ab-platform-sidebar'));assert.equal(f.w.document.querySelector('a[href="/chat"]'),null);assert.deepEqual(f.errors,[]);
});
test('login keeps the requested conversation query and uses the existing authentication action',async t=>{
  const f=await mount(t,{url:'/chat?agent=main&session=existing',member:false});assert.equal(f.w.location.pathname,'/login');await until(()=>f.w.document.title==='登入 · Agent Bot','login page title');
  await captureVisual(f.w,'login');setInput(f.w,'ab-username',' alice ');setInput(f.w,'ab-password','test-password');await sleep(20);f.w.document.querySelector('.ab-login-form').dispatchEvent(new f.w.Event('submit',{bubbles:true,cancelable:true}));await until(()=>f.w.location.pathname==='/chat','returned to chat');
  assert.equal(f.w.location.search,'?agent=main&session=existing');assert.deepEqual(JSON.parse(JSON.stringify(f.w.testCredentials)),{username:'alice',password:'test-password'});assert.deepEqual(f.errors,[]);
});
test('login errors stay visible and password visibility remains accessible',async t=>{
  const f=await mount(t,{url:'/login',member:false,failLogin:true,dark:true});setInput(f.w,'ab-username','alice');setInput(f.w,'ab-password','wrong');await sleep(20);f.w.document.querySelector('[aria-label="顯示密碼"]').click();await until(()=>f.w.document.getElementById('ab-password').type==='text','visible password');f.w.document.querySelector('.ab-login-form').dispatchEvent(new f.w.Event('submit',{bubbles:true,cancelable:true}));await until(()=>f.w.document.querySelector('[role="alert"]'),'login error');assert.equal(f.w.location.pathname,'/login');assert.ok(f.w.document.body.textContent.includes('帳號或密碼不正確'));await captureVisual(f.w,'login-dark');assert.deepEqual(f.errors,[]);
});
test('settings preserve keyboard focus and expose unimplemented sections without backend writes',async t=>{
  const f=await mount(t,{url:'/agents'});const opener=f.w.document.querySelector('button[aria-label="設定"]');opener.focus();opener.click();await until(()=>f.w.document.querySelector('.ab-settings-dialog'),'settings');const dialog=f.w.document.querySelector('.ab-settings-dialog');[...dialog.querySelectorAll('.ab-settings-nav>button')].find(button=>button.textContent==='MCP').click();await until(()=>dialog.textContent.includes('尚未開放'),'MCP placeholder');assert.equal(f.calls.length,0);dialog.dispatchEvent(new f.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await until(()=>!f.w.document.querySelector('[role="dialog"]'),'closed');assert.equal(f.w.document.activeElement,opener);assert.deepEqual(f.errors,[]);
});

test('signing in as another member reloads that member input preferences',async t=>{
  const f=await mount(t,{url:'/agents'});
  const openGeneral=async()=>{f.w.document.querySelector('button[aria-label="設定"]').click();await until(()=>f.w.document.getElementById('ab-send-mode'),'general settings');};
  await openGeneral();let mode=f.w.document.getElementById('ab-send-mode');mode.value='ctrlEnter';mode.dispatchEvent(new f.w.Event('change',{bubbles:true}));await sleep(20);
  f.w.document.querySelector('[aria-label="關閉視窗"]').click();f.w.document.querySelector('button[aria-label="帳號設定"]').click();await until(()=>f.w.document.querySelector('.ab-account-signout button'),'account settings');
  f.w.testLoginMember={...f.w.testLoginMember,id:'bob',username:'bob',display_name:'Bob'};
  f.w.document.querySelector('.ab-account-signout button').click();await until(()=>f.w.document.getElementById('ab-username'),'signed out');
  setInput(f.w,'ab-username','bob');setInput(f.w,'ab-password','test-password');await sleep(20);f.w.document.querySelector('.ab-login-form').dispatchEvent(new f.w.Event('submit',{bubbles:true,cancelable:true}));await until(()=>f.w.location.pathname==='/chat'&&f.w.document.querySelector('[data-chat-workspace]'),'signed in');
  f.w.document.querySelector('button[aria-label="帳號設定"]').click();await until(()=>f.w.document.querySelector('.ab-settings-dialog'),'account dialog');[...f.w.document.querySelectorAll('.ab-settings-nav>button')].find(button=>button.textContent==='一般').click();await until(()=>f.w.document.getElementById('ab-send-mode'),'general settings');
  assert.equal(f.w.document.getElementById('ab-send-mode').value,'enter');assert.equal(f.w.localStorage.getItem('pi-chat:alice:pi-enter-send-mode'),'ctrlEnter');assert.equal(f.w.localStorage.getItem('pi-chat:bob:pi-enter-send-mode'),null);assert.deepEqual(f.errors,[]);
});
