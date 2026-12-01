import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
// Export rendered fixture DOM for local headless layout checks. All identities,
// messages and requests in these fixtures are synthetic; no deployment token.
export async function captureVisual(window, name) {
  if (!process.env.AGENT_BOT_VISUAL_ROOT) return;
  const root=path.resolve(process.env.AGENT_BOT_VISUAL_ROOT);
  if(!root.startsWith(path.resolve(os.tmpdir())+path.sep)||!/^agent-bot-ui-/.test(path.basename(root)))throw Error('Visual fixture directory must be a task directory in TEMP');
  if(!/^[a-z-]+$/.test(name))throw Error('Invalid fixture name');
  await fs.mkdir(root,{recursive:true});
  const document=window.document.cloneNode(true);
  // Form properties are live DOM state; serializing a clone alone loses them.
  const originals=window.document.querySelectorAll('input,textarea,select');
  document.querySelectorAll('input,textarea,select').forEach((element,index)=>{
    const original=originals[index];
    if(element.tagName==='SELECT')for(const option of element.options)option.toggleAttribute('selected',option.value===original.value);
    else if(element.tagName==='TEXTAREA')element.textContent=original.value;
    else {element.setAttribute('value',original.value);element.toggleAttribute('checked',original.checked)}
  });
  for(const element of document.querySelectorAll('[style]'))element.style.removeProperty('--app-viewport-height');
  for(const script of document.querySelectorAll('script'))script.remove();
  const meta=document.createElement('meta');meta.name='viewport';meta.content='width=device-width, initial-scale=1';document.head.append(meta);
  const assets=(await fs.readdir('dist/assets')).filter(file=>/^(index|ChatPage)-.*\.css$/.test(file)).sort((a,b)=>Number(!a.startsWith('index-'))-Number(!b.startsWith('index-')));
  for(const file of assets){const link=document.createElement('link');link.rel='stylesheet';link.href='/assets/'+file;document.head.append(link)}
  await fs.writeFile(path.join(root,name+'.html'),'<!doctype html>\n'+document.documentElement.outerHTML,'utf8');
}
