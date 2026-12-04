import { randomUUID } from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import type { VoiceConfig } from '../config.js';
import type { VoiceResources } from '../agent/resources.js';
import { voiceInstructions } from '../agent/tools.js';

export const MAX_FRAME = 128 * 1024;
const MAX_AUDIO_BYTES = 16_000 * 2 * 60;
const MAX_BUFFERED = 1024 * 1024;
const SETUP_TIMEOUT = 15_000;
const RESPONSE_TIMEOUT = 30_000;

type State = 'connecting' | 'configuring' | 'ready' | 'recording' | 'committing' | 'responding' | 'discarding' | 'closed';
type Event = Record<string, unknown> & { type: string };

export function parseEvent(data: RawData): Event | undefined {
  try {
    const value: unknown = JSON.parse(data.toString());
    if (value && typeof value === 'object' && !Array.isArray(value) && typeof (value as Record<string, unknown>).type === 'string') {
      return value as Event;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function pcmBytes(value: unknown): number {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_FRAME
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return 0;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length > 0 && bytes.length % 2 === 0 ? bytes.length : 0;
}

export class RealtimeAdapter {
  private readonly client: WebSocket;
  private readonly config: VoiceConfig;
  private readonly upstream: WebSocket;
  private readonly resources: VoiceResources;
  private state: State = 'connecting';
  private timer: NodeJS.Timeout | undefined;
  private bytes = 0;
  private receivedAudio = false;
  private configured = false;
  private awaitingCommit = false;
  private outputId = '';
  private seenAudio = new Set<string>();

  constructor(client: WebSocket, config: VoiceConfig, resources: VoiceResources) {
    this.client = client;
    this.config = config;
    this.resources = resources;
    const url = new URL(config.upstreamUrl);
    url.searchParams.set('model', config.model);
    this.upstream = new WebSocket(url, {
      headers: { Authorization: `Bearer ${config.apiKey}` },
      maxPayload: MAX_FRAME,
      handshakeTimeout: SETUP_TIMEOUT,
      followRedirects: false,
    });
    this.setTimeout('語音服務連線逾時');
    this.upstream.on('open', () => {
      this.state = 'configuring';
      if (config.profile === 'auto-commit') this.configure();
    });
    this.upstream.on('message', data => this.onUpstream(data));
    this.upstream.on('unexpected-response', (_request, response) => {
      this.fail(`語音服務拒絕連線（HTTP ${response.statusCode ?? '未知'}）`);
    });
    this.upstream.on('error', () => this.fail('無法連接語音服務'));
    this.upstream.on('close', () => {
      if (this.state !== 'closed') this.fail('語音服務連線已中斷');
    });
    client.on('message', data => this.onClient(data));
    client.on('error', () => this.close());
    client.on('close', () => this.close());
  }

  private setTimeout(message: string, duration = RESPONSE_TIMEOUT): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(message), duration);
    this.timer.unref();
  }

  private clearTimeout(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private sendClient(event: object): void {
    if (this.client.readyState !== WebSocket.OPEN) return;
    if (this.client.bufferedAmount > MAX_BUFFERED) return this.close();
    this.client.send(JSON.stringify(event));
  }

  private sendUpstream(event: Record<string, unknown>): void {
    if (this.upstream.readyState !== WebSocket.OPEN) return this.fail('語音服務連線已中斷');
    if (this.upstream.bufferedAmount > MAX_BUFFERED) return this.fail('音訊傳送速度不足，連線已停止');
    this.upstream.send(JSON.stringify(this.config.profile === 'explicit-create'
      ? { event_id: randomUUID(), ...event }
      : event));
  }

  private configure(): void {
    if (this.configured) return;
    this.configured = true;
    const session = this.config.profile === 'auto-commit'
      ? { type: 'realtime', output_modalities: ['audio'], audio: { input: { format: { type: 'audio/pcm', rate: 16000 }, turn_detection: null } } }
      : { modalities: ['text', 'audio'], turn_detection: null };
    const instructions = voiceInstructions(this.resources, false);
    this.sendUpstream({ type: 'session.update', session: { ...session, ...(instructions ? { instructions } : {}) } });
  }

  private onClient(data: RawData): void {
    const event = parseEvent(data);
    if (!event) return this.fail('無效的語音訊息');
    this.accept(event);
  }

  accept(event: Event): void {
    if (event.type === 'start') {
      if (this.state !== 'ready') return this.sendClient({ type: 'error', message: '前一輪語音尚未結束' });
      this.state = 'recording';
      this.bytes = 0;
      this.setTimeout('發話時間過長', 60_000);
      this.sendClient({ type: 'recording' });
      return;
    }
    if (event.type === 'audio') {
      if (this.state !== 'recording') return this.fail('不在發話狀態');
      const length = pcmBytes(event.audio);
      if (!length || this.bytes + length > MAX_AUDIO_BYTES) return this.fail('音訊格式或長度不正確');
      this.bytes += length;
      this.sendUpstream({ type: 'input_audio_buffer.append', audio: event.audio });
      return;
    }
    if (event.type === 'end') {
      if (this.state !== 'recording' || this.bytes === 0) return this.fail('沒有可提交的音訊');
      this.outputId = randomUUID();
      this.seenAudio.clear();
      this.receivedAudio = false;
      this.awaitingCommit = this.config.profile === 'explicit-create';
      this.state = this.config.profile === 'explicit-create' ? 'committing' : 'responding';
      this.setTimeout('語音回覆逾時');
      this.sendUpstream({ type: 'input_audio_buffer.commit' });
      this.sendClient({ type: 'waiting', outputId: this.outputId });
      return;
    }
    if (event.type === 'interrupt') {
      if (this.state === 'responding' || this.state === 'committing') {
        this.state = 'discarding';
        this.sendClient({ type: 'interrupted', outputId: this.outputId });
      } else if (this.state === 'recording') {
        this.fail('發話已中止，請重新開啟語音');
      }
      return;
    }
    if (event.type === 'close') return this.close();
    this.fail('不支援的語音操作');
  }

  private onUpstream(data: RawData): void {
    const event = parseEvent(data);
    if (!event) return this.fail('語音服務回傳無效訊息');
    if (event.type === 'error') return this.fail('語音服務回報錯誤，請檢查設定與服務狀態');
    if (event.type === 'session.created' && this.state === 'configuring' && this.config.profile === 'explicit-create') {
      this.configure();
      return;
    }
    if (event.type === 'session.updated' && this.state === 'configuring' && this.configured) {
      this.clearTimeout();
      this.state = 'ready';
      this.sendClient({ type: 'ready', displayName: this.config.displayName, dataLocation: this.config.dataLocation, toolsAvailable: false });
      return;
    }
    if (event.type === 'input_audio_buffer.committed' && this.awaitingCommit && (this.state === 'committing' || this.state === 'discarding')) {
      this.awaitingCommit = false;
      if (this.state === 'committing') this.state = 'responding';
      this.sendUpstream({ type: 'response.create' });
      return;
    }
    if (event.type === 'response.audio.delta' || event.type === 'response.output_audio.delta') {
      if (this.state !== 'responding') return;
      if (!pcmBytes(event.delta)) return this.fail('語音服務回傳無效音訊');
      if (typeof event.event_id === 'string') {
        if (this.seenAudio.has(event.event_id)) return;
        if (this.seenAudio.size >= 4096) return this.fail('語音回覆片段過多');
        this.seenAudio.add(event.event_id);
      }
      this.setTimeout('語音回覆逾時');
      this.receivedAudio = true;
      this.sendClient({ type: 'audio', outputId: this.outputId, audio: event.delta });
      return;
    }
    if (event.type === 'response.done' && (this.state === 'responding' || this.state === 'discarding')) {
      const response = event.response;
      if (response && typeof response === 'object' && 'status' in response) {
        const status = String(response.status);
        if (['failed', 'incomplete'].includes(status) || (status === 'cancelled' && this.state !== 'discarding')) {
          return this.fail('語音服務未完成回覆');
        }
      }
      this.clearTimeout();
      const interrupted = this.state === 'discarding';
      if (!interrupted && !this.receivedAudio) return this.fail('語音服務沒有回傳音訊');
      this.state = 'ready';
      this.sendClient({ type: 'done', outputId: this.outputId, interrupted });
      this.sendClient({ type: 'ready', displayName: this.config.displayName, dataLocation: this.config.dataLocation, toolsAvailable: false });
    }
  }

  private fail(message: string): void {
    if (this.state === 'closed') return;
    this.sendClient({ type: 'error', message });
    this.close();
  }

  private close(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.clearTimeout();
    if (this.upstream.readyState === WebSocket.CONNECTING) this.upstream.terminate();
    else if (this.upstream.readyState === WebSocket.OPEN) this.upstream.close();
    if (this.client.readyState === WebSocket.OPEN) this.client.close();
  }
}
