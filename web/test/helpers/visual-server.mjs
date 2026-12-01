import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const root=path.resolve(process.env.AGENT_BOT_VISUAL_ROOT??'');
if(!root.startsWith(path.resolve(os.tmpdir())+path.sep)||!/^agent-bot-ui-/.test(path.basename(root)))throw Error('Expected visual fixture directory in TEMP');
const mime={'.html':'text/html; charset=utf-8','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf','.js':'text/javascript'};
const server=http.createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://localhost');const pathname=decodeURIComponent(url.pathname);
    const [base,relative]=pathname.startsWith('/assets/')?[path.resolve('dist'),pathname.slice(1)]:pathname.startsWith('/pi-chat/')||pathname==='/agent-bot.svg'?[path.resolve('public'),pathname.slice(1)]:[root,pathname.slice(1)];
    const filename=path.resolve(base,relative);if(!filename.startsWith(base+path.sep))throw Error('Invalid file path');
    const body=await fs.readFile(filename);res.writeHead(200,{'Content-Type':mime[path.extname(filename)]??'application/octet-stream','Cache-Control':'no-store'});res.end(body);
  }catch{res.writeHead(404);res.end('Not found')}
});
server.listen(0,'127.0.0.1',()=>console.log('Visual fixtures: http://127.0.0.1:'+server.address().port));
