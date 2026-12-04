import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Router } from 'express';
import { z } from 'zod';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import { getUserId } from '../middleware/auth.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import { runVoiceAgent, type VoiceAgentBinding, type VoiceAgentResult } from './voice-agent-run.js';
import { StreamFailure } from '../utils/sse.js';

const TICKET_TTL = 30_000;
const MAX_CONNECTIONS = 100;
const MAX_BUFFERED = 1024 * 1024;
const MAX_FRAME = 128 * 1024;
const MAX_SESSION_TIME = 30 * 60_000;

interface VoiceGatewayConfig {
  serviceUrl: string;
  serviceSecret: string;
  allowedOrigins: string[];
  agentToolEnabled: boolean;
}
interface Ticket {
  userId: string;
  sessionId: string;
  agentId: string;
  expiresAt: number;
}

function configFromEnv(env: NodeJS.ProcessEnv): VoiceGatewayConfig | undefined {
  const removed = ['VOICE_A2A_ENABLED', 'VOICE_A2A_ALLOWED_TARGETS'].filter(name => env[name]?.trim());
  if (removed.length) throw new Error(`Unsupported removed configuration: ${removed.join(', ')}; use the selected chat session`);
  if (!env.VOICE_SERVICE_URL && !env.VOICE_SERVICE_SECRET && !env.VOICE_ALLOWED_ORIGINS) return undefined;
  if (!env.VOICE_SERVICE_URL || !env.VOICE_SERVICE_SECRET || !env.VOICE_ALLOWED_ORIGINS) {
    throw new Error('Voice service URL, secret and allowed origins must all be configured');
  }
  if (Buffer.byteLength(env.VOICE_SERVICE_SECRET) < 32) throw new Error('Voice service secret must be at least 32 bytes');
  let url: URL;
  try { url = new URL(env.VOICE_SERVICE_URL); }
  catch { throw new Error('Invalid voice service URL'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/voice') {
    throw new Error('Voice service URL must use wss, or ws on loopback, and end with /voice');
  }
  const allowedOrigins = env.VOICE_ALLOWED_ORIGINS.split(',').map(value => value.trim());
  if (!allowedOrigins.length || allowedOrigins.some(value => {
    try {
      const origin = new URL(value);
      return !['http:', 'https:'].includes(origin.protocol) || origin.origin !== value;
    } catch { return true; }
  })) throw new Error('Invalid voice allowed origins');
  const toolSetting = env.VOICE_AGENT_TOOL_ENABLED?.trim() || 'false';
  if (toolSetting !== 'true' && toolSetting !== 'false') throw new Error('Invalid VOICE_AGENT_TOOL_ENABLED');
  return { serviceUrl: url.toString(), serviceSecret: env.VOICE_SERVICE_SECRET, allowedOrigins, agentToolEnabled: toolSetting === 'true' };
}

function parseEvent(data: RawData): Record<string, unknown> | undefined {
  try {
    const event: unknown = JSON.parse(data.toString());
    if (event && typeof event === 'object' && !Array.isArray(event)) return event as Record<string, unknown>;
  } catch {
    return undefined;
  }
  return undefined;
}

export class VoiceGateway {
  private readonly tickets = new Map<string, Ticket>();
  private readonly activeUsers = new Set<string>();
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  private readonly sessions: SessionStore;
  private readonly config: VoiceGatewayConfig | undefined;

  constructor(
    sessions: SessionStore,
    env: NodeJS.ProcessEnv = process.env,
    private readonly executeAgent: (binding: VoiceAgentBinding, message: string) => Promise<VoiceAgentResult> =
      (binding, message) => runVoiceAgent(sessions, binding, message),
  ) {
    this.sessions = sessions;
    this.config = configFromEnv(env);
    this.sockets.on('connection', socket => this.handleConnection(socket));
  }

  router(): Router {
    const router = Router();
    const schema = z.object({ sessionId: z.string().min(1).max(128), agentId: z.string().min(1).max(128) }).strict();
    router.post('/tickets', (req, res) => {
      if (!this.config) return res.status(503).json({ error: '即時語音服務尚未設定', code: 'VOICE_UNAVAILABLE' });
      const body = schema.safeParse(req.body);
      if (!body.success) return res.status(400).json({ error: '無效的對話資訊' });
      const userId = getUserId(req);
      const ticket = { ...body.data, userId, expiresAt: Date.now() + TICKET_TTL };
      if (!this.ownsDirectSession(ticket)) return res.status(404).json({ error: '對話不存在或無法使用' });
      for (const [key, existing] of this.tickets) if (existing.expiresAt <= Date.now()) this.tickets.delete(key);
      if (this.activeUsers.has(userId)) return res.status(409).json({ error: '已有進行中的語音對話' });
      if (this.tickets.size >= 512) return res.status(503).json({ error: '語音服務忙碌' });
      const token = randomBytes(32).toString('base64url');
      this.tickets.set(token, ticket);
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ ticket: token, expiresAt: ticket.expiresAt });
    });
    return router;
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.config || req.url !== '/api/voice/ws'
      || !req.headers.origin || !this.config.allowedOrigins.includes(req.headers.origin)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (this.sockets.clients.size >= MAX_CONNECTIONS) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    this.sockets.handleUpgrade(req, socket, head, client => this.sockets.emit('connection', client, req));
  }

  close(): void {
    for (const socket of this.sockets.clients) socket.terminate();
    this.sockets.close();
    this.tickets.clear();
  }

  private ownsDirectSession(ticket: Ticket): boolean {
    const session = this.sessions.getByAgent(ticket.sessionId, ticket.agentId);
    return !!session && session.userId === ticket.userId && session.mode === 'direct'
      && !session.legacySharedSession && session.status !== 'creating' && !isSessionClosed(session);
  }

  private handleConnection(client: WebSocket): void {
    let ticket: Ticket | undefined;
    let service: WebSocket | undefined;
    let isAlive = true;
    let toolsAvailable = false;
    let toolRunning = false;
    let userTurn = 0;
    let selectedPausedTurn = -1;
    const calls = new Map<string, string>();
    const toolCall = z.object({
      type: z.literal('tool_call'), callId: z.string().min(1).max(128), message: z.string().trim().min(1).max(4000),
    }).strict();
    const sendClient = (event: object) => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount > MAX_BUFFERED) return client.close(1011, 'Audio buffer exceeded');
      client.send(JSON.stringify(event));
    };
    const authTimer = setTimeout(() => client.close(4401, 'Authentication required'), 5000);
    const lifetime = setTimeout(() => client.close(1000, 'Voice session expired'), MAX_SESSION_TIME);
    const heartbeat = setInterval(() => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (!isAlive) return client.terminate();
      isAlive = false;
      client.ping();
    }, 20_000);
    client.on('pong', () => { isAlive = true; });
    client.on('message', data => {
      const event = parseEvent(data);
      if (!event) return client.close(1008, 'Invalid message');
      if (!ticket) {
        if (event.type !== 'authenticate' || typeof event.ticket !== 'string') return client.close(4401, 'Authentication required');
        const found = this.tickets.get(event.ticket);
        this.tickets.delete(event.ticket);
        if (!found || found.expiresAt <= Date.now() || !this.ownsDirectSession(found) || this.activeUsers.has(found.userId)) {
          return client.close(4401, 'Voice ticket is invalid');
        }
        ticket = found;
        this.activeUsers.add(ticket.userId);
        clearTimeout(authTimer);
        const config = this.config!;
        service = new WebSocket(config.serviceUrl, {
          headers: { Authorization: `Bearer ${config.serviceSecret}` },
          maxPayload: MAX_FRAME,
          handshakeTimeout: 10_000,
          followRedirects: false,
        });
        service.on('message', message => {
          if (!ticket || !this.ownsDirectSession(ticket)) return client.close(4403, 'Session unavailable');
          const value = parseEvent(message);
          if (!value || typeof value.type !== 'string') return client.close(1011, 'Invalid service message');
          if (value.type === 'ready') {
            toolsAvailable = value.toolsAvailable === true;
            if (toolsAvailable && !config.agentToolEnabled) {
              sendClient({ type: 'error', message: '平台代理人工具尚未在入口啟用' });
              return client.close(1011, 'Voice agent tool not enabled');
            }
            if (value.toolMode !== undefined && value.toolMode !== 'selected') {
              sendClient({ type: 'error', message: '語音服務模式不相容，請更新語音服務' });
              return client.close(1011, 'Unsupported voice service mode');
            }
          }
          if (value.type === 'user_turn') {
            userTurn++;
            return;
          }
          if (value.type === 'tool_call') {
            const parsed = toolCall.safeParse(value);
            if (!toolsAvailable || !config.agentToolEnabled || !parsed.success) return client.close(1011, 'Invalid tool call');
            const { callId, message: task } = parsed.data;
            const previous = calls.get(callId);
            if (previous !== undefined) {
              if (previous !== task) client.close(1011, 'Conflicting tool call');
              return;
            }
            if (calls.size >= 64) return client.close(1011, 'Too many tool calls');
            calls.set(callId, task);
            const respond = (output: { status: string; message?: string; result?: string; code?: string }, status: 'done' | 'error' | 'needs_confirmation') => {
              if (!ticket || !this.ownsDirectSession(ticket)) {
                if (client.readyState === WebSocket.OPEN) client.close(4403, 'Session unavailable');
                return;
              }
              let serialized = JSON.stringify(output);
              let actualStatus = status;
              if (Buffer.byteLength(serialized) > 16_384) {
                output = { status: 'error', message: '代理人回覆過長，請查看對話' };
                serialized = JSON.stringify(output);
                actualStatus = 'error';
              }
              if (service?.readyState === WebSocket.OPEN) {
                if (service.bufferedAmount > MAX_BUFFERED) return client.close(1011, 'Audio buffer exceeded');
                service.send(JSON.stringify({ type: 'tool_result', callId, output: serialized }));
              }
              sendClient({ type: 'tool_status', status: actualStatus,
                ...(actualStatus !== 'done' && output.message ? { message: output.message } : {}) });
            };
            if (toolRunning) {
              respond({ status: 'busy', message: '代理人正在處理其他任務' }, 'error');
              return;
            }
            if (selectedPausedTurn >= userTurn) {
              respond({ status: 'needs_confirmation', message: '代理人已暫停，請先回答是否繼續' }, 'needs_confirmation');
              return;
            }
            toolRunning = true;
            sendClient({ type: 'tool_status', status: 'running' });
            const binding = { userId: ticket.userId, sessionId: ticket.sessionId, agentId: ticket.agentId };
            void this.executeAgent(binding, task).then(result => {
              if (result.paused) {
                selectedPausedTurn = userTurn;
                respond({
                  status: 'needs_confirmation',
                  message: '代理人已暫停，請回答是否繼續；沒有新回覆前不會自動續跑',
                  ...(result.text ? { result: result.text } : {}),
                }, 'needs_confirmation');
              } else respond({ status: 'completed', result: result.text }, 'done');
            }).catch(error => {
              console.error('[voice] selected agent task failed', error);
              const output = error instanceof StreamFailure && error.code === 'SESSION_BUSY'
                ? { status: 'error', code: 'SESSION_BUSY', message: '目前對話正在處理其他任務，請稍後再試' }
                : error instanceof StreamFailure && (error.code === 'MODEL_ERROR' || error.code === 'LLM_UNAVAILABLE')
                  ? { status: 'error', code: error.code, message: '目前代理人的模型服務發生錯誤，請檢查模型服務設定' }
                  : { status: 'error', message: '代理人任務未完成或狀態待確認，請查看對話' };
              respond(output, 'error');
            }).finally(() => { toolRunning = false; });
            return;
          }
          if (!['ready', 'recording', 'waiting', 'audio', 'done', 'interrupted', 'error'].includes(value.type)) {
            return client.close(1011, 'Invalid service message');
          }
          if (client.readyState === WebSocket.OPEN) {
            if (client.bufferedAmount > MAX_BUFFERED) return client.close(1011, 'Audio buffer exceeded');
            client.send(message.toString());
          }
        });
        service.on('error', () => {
          if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: 'error', message: '無法連接語音服務' }));
        });
        service.on('close', () => {
          if (client.readyState === WebSocket.OPEN) client.close(1011, 'Voice service disconnected');
        });
        return;
      }
      if (!this.ownsDirectSession(ticket)) return client.close(4403, 'Session unavailable');
      if (!['start', 'audio', 'end', 'interrupt', 'close'].includes(String(event.type))) return client.close(1008, 'Unsupported message');
      if (service?.readyState !== WebSocket.OPEN) return client.close(1011, 'Voice service not ready');
      if (service.bufferedAmount > MAX_BUFFERED) return client.close(1011, 'Audio buffer exceeded');
      service.send(data.toString());
    });
    client.on('error', () => client.terminate());
    client.on('close', () => {
      clearTimeout(authTimer);
      clearTimeout(lifetime);
      clearInterval(heartbeat);
      if (ticket) this.activeUsers.delete(ticket.userId);
      if (service?.readyState === WebSocket.CONNECTING) service.terminate();
      else if (service?.readyState === WebSocket.OPEN) service.close();
    });
  }
}
