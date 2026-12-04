import { createServer, type Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import type { VoiceConfig } from './config.js';
import { createVoiceProvider } from './providers/provider.js';
import { loadVoiceResources } from './agent/resources.js';

function authorized(header: string | undefined, secret: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const left = Buffer.from(header.slice(7));
  const right = Buffer.from(secret);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createVoiceServer(config: VoiceConfig): Server {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}');
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/voice' || !authorized(req.headers.authorization, config.serviceSecret)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    if (wss.clients.size >= 20) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, client => {
      wss.emit('connection', client, req);
      const earlyMessage = () => {
        client.send(JSON.stringify({ type: 'error', message: '語音代理人尚未就緒' }));
        client.close();
      };
      const earlyError = () => client.terminate();
      client.once('message', earlyMessage);
      client.on('error', earlyError);
      void loadVoiceResources(config).then(async resources => {
        const AdkVoiceSession = config.runtime === 'adk'
          ? (await import('./agent/adk-session.js')).AdkVoiceSession : undefined;
        client.off('message', earlyMessage);
        client.off('error', earlyError);
        if (client.readyState === client.OPEN) {
          if (AdkVoiceSession) new AdkVoiceSession(client, config, resources);
          else createVoiceProvider(client, config, resources);
        }
      }).catch(error => {
        console.error('[voice] agent initialization failed', error instanceof Error ? error.message : 'UnknownError');
        if (client.readyState === client.OPEN) {
          client.send(JSON.stringify({ type: 'error', message: '語音代理人無法啟動' }));
          client.close();
        }
      });
    });
  });
  server.on('close', () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  });
  return server;
}
