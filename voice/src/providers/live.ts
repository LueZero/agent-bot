import { randomUUID } from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import type { VoiceConfig } from '../config.js';
import { providerTool, SELECTED_AGENT_TOOL_NAME, voiceInstructions, voiceTools } from '../agent/tools.js';
import { VoiceSkillSession, type VoiceResources } from '../agent/resources.js';
import type { VoiceProviderHooks } from './provider.js';
import { MAX_FRAME, parseEvent, pcmBytes } from './realtime.js';

const MAX_BUFFERED = 1024 * 1024;
const MAX_AUDIO_BYTES = 16_000 * 2 * 60;
const MAX_RESPONSES = 64;
const MAX_DISCARDED = 4096;

interface ResponseState {
  discarded: boolean;
  audio: boolean;
  tool: boolean;
  events: Set<string>;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export class LiveAdapter {
  private readonly client: WebSocket;
  private readonly config: VoiceConfig;
  private readonly upstream: WebSocket;
  private readonly responses = new Map<string, ResponseState>();
  private readonly discardedResponses = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private state: 'connecting' | 'configuring' | 'ready' | 'closed' = 'connecting';
  private configured = false;
  private recording = false;
  private bytes = 0;
  private awaiting = 0;
  private discardPending = 0;
  private interruptedTerminalPending = false;
  private readonly calls = new Map<string, 'pending' | 'done'>();
  private readonly localCalls = new Set<string>();
  private pendingContinuations = 0;
  private serverSpeaking = false;
  private readonly traceId = randomUUID().slice(0, 8);
  private readonly startedAt = Date.now();
  private readonly hooks: VoiceProviderHooks | undefined;
  private readonly resources: VoiceResources | undefined;
  private readonly skills: VoiceSkillSession | undefined;

  constructor(client: WebSocket, config: VoiceConfig, hooks?: VoiceProviderHooks, resources?: VoiceResources) {
    this.client = client;
    this.config = config;
    this.hooks = hooks;
    this.resources = resources;
    this.skills = !hooks && resources ? new VoiceSkillSession(resources) : undefined;
    const url = new URL(config.upstreamUrl);
    url.searchParams.set('model', config.model);
    this.upstream = new WebSocket(url, {
      headers: { Authorization: `Bearer ${config.apiKey}` },
      maxPayload: MAX_FRAME, handshakeTimeout: 15_000, followRedirects: false,
    });
    this.timeout('語音服務連線逾時', 15_000);
    this.upstream.on('open', () => {
      this.state = 'configuring';
      if (config.profile === 'auto-live') this.configure();
    });
    this.upstream.on('message', data => this.onUpstream(data));
    this.upstream.on('unexpected-response', (_request, response) => this.fail(`語音服務拒絕連線（HTTP ${response.statusCode ?? '未知'}）`));
    this.upstream.on('error', () => this.fail('無法連接語音服務'));
    this.upstream.on('close', () => { if (this.state !== 'closed') this.fail('語音服務連線已中斷'); });
    if (!hooks) client.on('message', data => this.onClient(data));
    client.on('error', () => this.close());
    client.on('close', () => this.close());
  }

  private timeout(message: string, ms = 30_000): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(message), ms);
    this.timer.unref();
  }

  private clearTimeout(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private trace(event: string, detail = ''): void {
    if (this.config.diagnosticsEnabled) {
      console.info(`[voice-trace] ${this.traceId} +${Date.now() - this.startedAt}ms ${event}${detail ? ` ${detail}` : ''}`);
    }
  }

  private sendClient(event: Record<string, unknown> & { type: string }): void {
    if (this.client.readyState !== WebSocket.OPEN) return;
    if (this.client.bufferedAmount > MAX_BUFFERED) return this.fail('語音接收緩衝已滿');
    if (this.hooks?.handleEvents(event)) return;
    this.client.send(JSON.stringify(event));
  }

  private sendUpstream(event: Record<string, unknown>): void {
    if (this.upstream.readyState !== WebSocket.OPEN) return this.fail('語音服務連線已中斷');
    if (this.upstream.bufferedAmount > MAX_BUFFERED) return this.fail('音訊傳送速度不足，連線已停止');
    this.upstream.send(JSON.stringify(this.config.profile === 'server-vad' ? { event_id: randomUUID(), ...event } : event));
  }

  private configure(): void {
    if (this.configured) return;
    this.configured = true;
    const definitions = voiceTools(this.config, this.resources).map(providerTool);
    const toolConfig = definitions.length
      ? { tools: definitions.map(definition => this.config.profile === 'auto-live'
        ? { type: 'function', ...definition } : { type: 'function', function: definition }) }
      : {};
    const session = this.config.profile === 'auto-live'
      ? { type: 'realtime', output_modalities: ['audio'], audio: { input: { format: { type: 'audio/pcm', rate: 16000 }, turn_detection: null } } }
      : { modalities: ['text', 'audio'], turn_detection: { type: 'server_vad', silence_duration_ms: 500 } };
    const instructions = voiceInstructions(this.resources);
    this.sendUpstream({
      type: 'session.update',
      session: { ...session, ...toolConfig, ...(instructions ? { instructions } : {}) },
    });
  }

  private interrupt(): void {
    this.trace('interrupt', `active=${this.responses.size} awaiting=${this.awaiting}`);
    let interrupted = this.awaiting > 0;
    for (const [id, response] of this.responses) {
      if (!response.discarded) {
        interrupted = true;
        response.discarded = true;
        this.sendClient({ type: 'interrupted', outputId: id });
      }
    }
    this.discardPending += this.awaiting;
    this.awaiting = 0;
    if (interrupted && this.config.profile === 'auto-live') this.interruptedTerminalPending = true;
  }

  private onClient(data: RawData): void {
    const event = parseEvent(data);
    if (!event) return this.fail('無效的語音訊息');
    this.accept(event);
  }

  accept(event: Record<string, unknown> & { type: string }): void {
    if (event.type === 'close') return this.close();
    if (this.state !== 'ready') return this.fail('語音服務尚未就緒');
    if (event.type === 'tool_result') {
      if (typeof event.callId !== 'string'
        || this.calls.get(event.callId) !== 'pending' || this.localCalls.has(event.callId) || typeof event.output !== 'string'
        || Buffer.byteLength(event.output) > 16_384) return this.fail('代理人工具結果無效');
      this.sendToolResult(event.callId, event.output);
      return;
    }
    if (event.type === 'interrupt') return this.interrupt();
    if (event.type === 'start' && this.config.profile === 'auto-live') {
      if (this.recording) return this.fail('語音發話狀態不正確');
      if (this.awaiting || [...this.responses.values()].some(response => !response.discarded)) this.interrupt();
      this.recording = true;
      this.bytes = 0;
      this.trace('input-start');
      this.timeout('發話時間過長', 60_000);
      this.sendClient({ type: 'recording' });
      return;
    }
    if (event.type === 'audio') {
      if (this.config.profile === 'auto-live' && !this.recording) return this.fail('不在發話狀態');
      const length = pcmBytes(event.audio);
      if (!length || (this.recording && this.bytes + length > MAX_AUDIO_BYTES)) return this.fail('音訊格式或長度不正確');
      if (this.recording) this.bytes += length;
      this.sendUpstream({ type: 'input_audio_buffer.append', audio: event.audio });
      return;
    }
    if (event.type === 'end' && this.config.profile === 'auto-live') {
      if (!this.recording || !this.bytes) return this.fail('沒有可提交的音訊');
      this.recording = false;
      this.trace('input-commit', `bytes=${this.bytes}`);
      this.discardPending = 0;
      this.awaiting++;
      this.timeout('語音回覆逾時');
      this.sendUpstream({ type: 'input_audio_buffer.commit' });
      if (this.config.agentToolEnabled) this.sendClient({ type: 'user_turn' });
      return;
    }
    this.fail('不支援的語音操作');
  }

  private onUpstream(data: RawData): void {
    const event = parseEvent(data);
    if (!event) return this.fail('語音服務回傳無效訊息');
    if (event.type === 'error') return this.fail('語音服務回報錯誤，請檢查設定與服務狀態');
    if (event.type === 'session.created' && this.state === 'configuring' && this.config.profile === 'server-vad') return this.configure();
    if (event.type === 'session.updated' && this.state === 'configuring' && this.configured) {
      if (this.config.profile === 'server-vad') {
        const detection = object(object(event.session)?.turn_detection);
        if (detection?.type !== 'server_vad' || detection.silence_duration_ms !== 500) {
          return this.fail('語音服務未確認自動語音偵測設定');
        }
      }
      this.clearTimeout();
      this.state = 'ready';
      this.trace('ready', `mode=${this.config.profile}`);
      this.sendClient({
        type: 'ready', displayName: this.config.displayName, dataLocation: this.config.dataLocation,
        toolsAvailable: this.config.agentToolEnabled === true, turnMode: this.config.profile === 'server-vad' ? 'server-vad' : 'client-live',
      });
      return;
    }
    if (this.state !== 'ready') return;
    if (event.type === 'input_audio_buffer.speech_started' && this.config.profile === 'server-vad') {
      this.trace('server-speech-start');
      this.serverSpeaking = true;
      this.interrupt();
      return;
    }
    if (event.type === 'input_audio_buffer.speech_stopped' && this.config.profile === 'server-vad') {
      this.trace('server-speech-stop');
      this.serverSpeaking = false;
      this.awaiting++;
      this.timeout('語音回覆逾時');
      if (this.config.agentToolEnabled) this.sendClient({ type: 'user_turn' });
      return;
    }
    if (event.type === 'response.created') {
      const id = object(event.response)?.id;
      if (typeof id !== 'string' || !id || this.responses.has(id) || this.responses.size >= MAX_RESPONSES) {
        return this.fail('語音服務未提供有效的回覆識別');
      }
      const discarded = this.discardPending > 0 || (this.config.profile === 'auto-live' && this.recording);
      if (this.discardPending > 0) this.discardPending--;
      else if (this.awaiting > 0) {
        this.awaiting--;
        this.interruptedTerminalPending = false;
      }
      this.responses.set(id, { discarded, audio: false, tool: false, events: new Set() });
      this.trace('response-created', `discarded=${discarded} awaiting=${this.awaiting}`);
      if (!discarded) this.sendClient({ type: 'waiting', outputId: id });
      return;
    }
    if (event.type === 'response.function_call_arguments.done') {
      const tool = voiceTools(this.config, this.resources).find(item => item.name === event.name);
      if (!tool || typeof event.call_id !== 'string' || !event.call_id
        || event.call_id.length > 128
        || typeof event.arguments !== 'string' || Buffer.byteLength(event.arguments) > 8192) {
        return this.fail('語音服務回傳無效的工具呼叫');
      }
      if (this.calls.has(event.call_id)) return;
      if (this.calls.size >= 64) return this.fail('語音工具呼叫過多');
      let args: unknown;
      try { args = JSON.parse(event.arguments); }
      catch { return this.fail('語音服務回傳無效的工具參數'); }
      const parsed = tool.parameters.safeParse(args);
      if (!parsed.success) return this.fail('語音服務回傳無效的工具參數');
      const responseId = typeof event.response_id === 'string'
        ? event.response_id
        : this.responses.size === 1 ? this.responses.keys().next().value : undefined;
      let response: ResponseState | undefined;
      if (typeof responseId === 'string') {
        response = this.responses.get(responseId);
        if (!response) return this.fail('工具呼叫缺少有效的回覆識別');
      } else return this.fail('工具呼叫缺少有效的回覆識別');
      if (!response) return this.fail('工具呼叫缺少有效的回覆識別');
      response.tool = true;
      if (response.discarded) {
        this.calls.set(event.call_id, 'done');
        this.sendUpstream({ type: 'conversation.item.create', item: {
          type: 'function_call_output', call_id: event.call_id,
          output: JSON.stringify({ status: 'cancelled', message: '語音回覆已中斷，工具未執行' }),
        } });
        return;
      }
      this.calls.set(event.call_id, 'pending');
      if (this.skills && (tool.name === 'load_skill' || tool.name === 'read_skill_reference')) {
        const callId = event.call_id;
        this.localCalls.add(callId);
        void this.skills.execute(tool.name, parsed.data).then(result => {
          if (this.state !== 'closed') this.sendToolResult(callId, JSON.stringify(result));
        }).catch(error => {
          console.error('[voice] skill tool failed', error instanceof Error ? error.message : 'UnknownError');
          if (this.state !== 'closed') this.sendToolResult(callId, JSON.stringify({
            status: 'error', message: '無法讀取語音技能或參考資料',
          }));
        });
        return;
      }
      this.sendClient({
        type: 'tool_call', callId: event.call_id,
        ...(tool.name === SELECTED_AGENT_TOOL_NAME ? { message: 'message' in parsed.data ? parsed.data.message : '' }
          : { name: tool.name, arguments: parsed.data }),
        ...(this.hooks ? { outputId: responseId } : {}),
      });
      return;
    }
    if (event.type === 'response.audio.delta' || event.type === 'response.output_audio.delta') {
      const id = event.response_id;
      if (typeof id === 'string' && this.discardedResponses.has(id)) return;
      if (typeof id !== 'string' || !this.responses.has(id)) return this.fail('語音服務的音訊缺少回覆識別');
      const response = this.responses.get(id)!;
      if (response.discarded) {
        if (!response.audio) this.trace('response-audio-discarded');
        response.audio = true;
        return;
      }
      if (!pcmBytes(event.delta)) return this.fail('語音服務回傳無效音訊');
      if (typeof event.event_id === 'string') {
        if (response.events.has(event.event_id)) return;
        if (response.events.size >= 4096) return this.fail('語音回覆片段過多');
        response.events.add(event.event_id);
      }
      if (!response.audio) this.trace('response-audio-forwarded');
      response.audio = true;
      this.timeout('語音回覆逾時');
      this.sendClient({ type: 'audio', outputId: id, audio: event.delta });
      return;
    }
    if (event.type === 'response.done') {
      const result = object(event.response);
      const id = result?.id;
      if (typeof id !== 'string' || !this.responses.has(id)) {
        const pendingTool = [...this.calls.values()].some(state => state === 'pending');
        if (typeof id === 'string' && id.length > 0 && this.config.profile === 'auto-live'
          && (this.interruptedTerminalPending || pendingTool) && result?.status === 'completed'
          && Array.isArray(result.output) && result.output.length === 0) {
          this.trace('extra-empty-response-done', pendingTool ? 'pending-tool' : 'interruption');
          console.warn('[voice] ignored an extra empty terminal event');
          return;
        }
        return this.fail('語音服務的回覆終態缺少識別');
      }
      const response = this.responses.get(id)!;
      this.responses.delete(id);
      this.trace('response-done', `status=${['completed', 'cancelled', 'failed', 'incomplete'].includes(String(result?.status)) ? String(result?.status) : 'other'} discarded=${response.discarded} audio=${response.audio} tool=${response.tool}`);
      if (result?.status === 'cancelled' && object(result.status_details)?.reason === 'turn_detected') {
        if (!response.discarded) {
          response.discarded = true;
          this.sendClient({ type: 'interrupted', outputId: id });
        }
      }
      if (response.discarded) {
        this.discardedResponses.add(id);
        if (this.discardedResponses.size > MAX_DISCARDED) return this.fail('語音回覆識別過多，請重新開啟');
      }
      if (!response.discarded && (result?.status === 'failed' || result?.status === 'incomplete' || result?.status === 'cancelled')) {
        return this.fail('語音服務未完成回覆');
      }
      if (!response.discarded && !response.audio && !response.tool) return this.fail('語音服務沒有回傳音訊');
      if (!this.recording && !this.awaiting && !this.discardPending && !this.responses.size) this.clearTimeout();
      this.sendClient({ type: 'done', outputId: id, interrupted: response.discarded });
      this.continueToolResponse();
    }
  }

  private sendToolResult(callId: string, output: string): void {
    this.calls.set(callId, 'done');
    this.localCalls.delete(callId);
    this.sendUpstream({ type: 'conversation.item.create', item: {
      type: 'function_call_output', call_id: callId, output,
    } });
    if (this.config.profile === 'server-vad') {
      this.pendingContinuations++;
      this.continueToolResponse();
    }
  }

  private continueToolResponse(): void {
    if (!this.pendingContinuations || this.recording || this.serverSpeaking || this.awaiting || this.discardPending || this.responses.size) return;
    this.pendingContinuations--;
    this.awaiting++;
    this.timeout('語音工具回覆逾時');
    this.sendUpstream({ type: 'response.create' });
  }

  private fail(message: string): void {
    if (this.state === 'closed') return;
    this.trace('error', message);
    if (this.client.readyState === WebSocket.OPEN) this.client.send(JSON.stringify({ type: 'error', message }));
    this.close();
  }

  private close(): void {
    if (this.state === 'closed') return;
    this.trace('closed');
    this.state = 'closed';
    this.clearTimeout();
    if (this.upstream.readyState === WebSocket.CONNECTING) this.upstream.terminate();
    else if (this.upstream.readyState === WebSocket.OPEN) this.upstream.close();
    if (this.client.readyState === WebSocket.OPEN) this.client.close();
    this.hooks?.onClose();
  }
}
