import { randomUUID } from 'node:crypto';
import {
  AsyncQueue, BaseLlm, FunctionTool, InMemoryRunner, LiveRequestQueue, LlmAgent,
  type BaseLlmConnection, type LlmRequest, type LlmResponse,
} from '@google/adk';
import WebSocket, { type RawData } from 'ws';
import type { VoiceConfig } from '../config.js';
import { createVoiceProvider, type VoiceProvider } from '../providers/provider.js';
import { parseEvent, pcmBytes } from '../providers/realtime.js';
import { SELECTED_AGENT_TOOL_NAME, voiceInstructions, voiceTools } from './tools.js';
import { VoiceSkillSession, type VoiceResources } from './resources.js';

const MAX_BUFFERED = 1024 * 1024;
const MAX_CONTROLS = 128;
const MAX_FRAMES = 4096;
type LiveEvent = Record<string, unknown> & { type: string };
type LiveContent = Parameters<BaseLlmConnection['sendContent']>[0];
type LiveBlob = Parameters<BaseLlmConnection['sendRealtime']>[0];

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

class VoiceModel extends BaseLlm {
  private readonly session: AdkVoiceSession;

  constructor(model: string, session: AdkVoiceSession) {
    super({ model });
    this.session = session;
  }

  async *generateContentAsync(_request: LlmRequest): AsyncGenerator<LlmResponse, void> {
    throw new Error('語音代理人只支援即時連線');
  }

  async connect(_request: LlmRequest): Promise<BaseLlmConnection> {
    return this.session.connectModel();
  }
}

export class AdkVoiceSession implements BaseLlmConnection {
  private readonly client: WebSocket;
  private readonly config: VoiceConfig;
  private readonly transport: VoiceProvider;
  private readonly resources: VoiceResources;
  private readonly skills: VoiceSkillSession;
  private readonly input = new LiveRequestQueue();
  private readonly output = new AsyncQueue<LlmResponse>();
  private readonly abort = new AbortController();
  private readonly controls: Array<'start' | 'interrupt' | 'end'> = [];
  private readonly calls = new Map<string, { state: 'pending' | 'returned'; outputId: string; name: string }>();
  private readonly discardedOutputs = new Set<string>();
  private readonly ready: Promise<LiveEvent>;
  private resolveReady!: (event: LiveEvent) => void;
  private rejectReady!: (error: Error) => void;
  private readySeen = false;
  private closed = false;
  private queuedInputBytes = 0;
  private queuedInputFrames = 0;
  private queuedOutputBytes = 0;

  constructor(client: WebSocket, config: VoiceConfig, resources: VoiceResources) {
    this.client = client;
    this.config = config;
    this.resources = resources;
    this.skills = new VoiceSkillSession(resources);
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.transport = createVoiceProvider(client, config, resources, {
      handleEvents: event => this.handleTransport(event),
      onClose: () => this.shutdown(),
    });
    client.on('message', data => this.onClient(data));
    client.on('close', () => this.shutdown());
    void this.run().catch(error => {
      if (!this.closed) {
        console.error('[voice] ADK session failed', error instanceof Error ? error.name : 'UnknownError');
        this.fail('語音代理人發生錯誤，請重新開啟');
      }
    });
  }

  private async run(): Promise<void> {
    const tools = voiceTools(this.config, this.resources).map(tool => new FunctionTool({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      isLongRunning: true,
      execute: (args, context) => {
        const id = context?.functionCallId;
        const call = id ? this.calls.get(id) : undefined;
        if (!id || !call || call.state !== 'pending' || call.name !== tool.name) throw new Error('無效的代理人工具呼叫');
        if (this.discardedOutputs.has(call.outputId)) {
          call.state = 'returned';
          this.input.sendContent({ parts: [{ functionResponse: {
            id, name: call.name, response: { status: 'cancelled', message: '語音回覆已中斷，工具未執行' },
          } }] });
          return undefined;
        }
        if (tool.name === 'load_skill' || tool.name === 'read_skill_reference') {
          void this.skills.execute(tool.name, args).then(response => {
            if (this.closed) return;
            call.state = 'returned';
            this.input.sendContent({ parts: [{ functionResponse: { id, name: call.name, response } }] });
          }).catch(error => {
            console.error('[voice] skill tool failed', error instanceof Error ? error.message : 'UnknownError');
            if (this.closed) return;
            call.state = 'returned';
            this.input.sendContent({ parts: [{ functionResponse: {
              id, name: call.name, response: { status: 'error', message: '無法讀取語音技能或參考資料' },
            } }] });
          });
          return undefined;
        }
        this.forward({ type: 'tool_call', callId: id, message: 'message' in args ? args.message : '' });
        return undefined;
      },
    }));
    const instructions = voiceInstructions(this.resources);
    const agent = new LlmAgent({
      name: 'voice_agent', model: new VoiceModel(this.config.model, this), tools,
      ...(instructions ? { instruction: instructions } : {}),
    });
    const runner = new InMemoryRunner({ agent, appName: 'pi-voice' });
    const userId = randomUUID();
    const session = await runner.sessionService.createSession({ appName: 'pi-voice', userId });
    try {
      for await (const event of runner.runLive({
        userId, sessionId: session.id, liveRequestQueue: this.input, abortSignal: this.abort.signal,
        runConfig: { telemetry: { captureMessageContent: 'NO_CONTENT', adkExperimentalTelemetryOptIn: false } },
      })) {
        const metadata = object(event.customMetadata);
        const outputId = metadata?.outputId;
        if (typeof outputId !== 'string') continue;
        if (metadata?.voiceEvent === 'audio') {
          if (this.discardedOutputs.has(outputId)) continue;
          for (const part of event.content?.parts ?? []) {
            if (typeof part.inlineData?.data === 'string') this.forward({ type: 'audio', outputId, audio: part.inlineData.data });
          }
        } else if (metadata?.voiceEvent === 'done') {
          this.forward({ type: 'done', outputId, interrupted: metadata.interrupted === true });
        } else if (metadata?.voiceEvent === 'interrupted') {
          this.forward({ type: 'interrupted', outputId });
        }
      }
      if (!this.closed) this.fail('語音代理人連線已結束');
    } finally {
      await runner.sessionService.deleteSession({ appName: 'pi-voice', userId, sessionId: session.id });
    }
  }

  async connectModel(): Promise<BaseLlmConnection> {
    const event = await this.ready;
    if (this.closed) throw new Error('語音代理人連線已結束');
    this.readySeen = true;
    this.forward(event);
    return this;
  }

  private handleTransport(event: LiveEvent): boolean {
    if (event.type === 'ready') {
      this.resolveReady(event);
      return true;
    }
    if (['audio', 'done', 'interrupted', 'tool_call'].includes(event.type) && this.output.size >= MAX_FRAMES) {
      this.fail('語音接收緩衝已滿');
      return true;
    }
    if (event.type === 'audio' && typeof event.outputId === 'string' && typeof event.audio === 'string') {
      const length = pcmBytes(event.audio);
      if (!length || this.queuedOutputBytes + length > MAX_BUFFERED) {
        this.fail('語音接收緩衝已滿');
        return true;
      }
      this.queuedOutputBytes += length;
      this.output.push({
        content: { role: 'model', parts: [{ inlineData: { data: event.audio, mimeType: 'audio/pcm;rate=24000' } }] },
        partial: true, customMetadata: { voiceEvent: 'audio', outputId: event.outputId, bytes: length },
      });
      return true;
    }
    if ((event.type === 'done' || event.type === 'interrupted') && typeof event.outputId === 'string') {
      if (event.type === 'interrupted' || event.interrupted === true) this.discardedOutputs.add(event.outputId);
      this.output.push({
        ...(event.type === 'done' ? { turnComplete: true } : { interrupted: true }),
        customMetadata: { voiceEvent: event.type, outputId: event.outputId, interrupted: event.interrupted === true },
      });
      return true;
    }
    if (event.type === 'tool_call' && typeof event.callId === 'string' && typeof event.outputId === 'string') {
      const name = typeof event.name === 'string' ? event.name : SELECTED_AGENT_TOOL_NAME;
      const tool = voiceTools(this.config, this.resources).find(item => item.name === name);
      const parsed = tool?.parameters.safeParse(name === SELECTED_AGENT_TOOL_NAME ? { message: event.message } : event.arguments);
      if (!parsed?.success) {
        this.fail('語音工具呼叫無效');
        return true;
      }
      if (this.calls.has(event.callId) || this.calls.size >= 64) {
        this.fail('語音工具呼叫無效');
        return true;
      }
      this.calls.set(event.callId, { state: 'pending', outputId: event.outputId, name });
      this.output.push({
        content: { role: 'model', parts: [{ functionCall: {
          id: event.callId, name, args: parsed.data,
        } }] },
      });
      return true;
    }
    return false;
  }

  private onClient(data: RawData): void {
    const event = parseEvent(data);
    if (!event) return this.fail('無效的語音訊息');
    if (event.type === 'close') {
      this.transport.accept({ type: 'close' });
      return this.shutdown();
    }
    if (!this.readySeen || this.closed) return this.fail('語音代理人尚未就緒');
    if (event.type === 'start' || event.type === 'interrupt' || event.type === 'end') {
      if (this.controls.length >= MAX_CONTROLS) return this.fail('語音控制訊息過多');
      this.controls.push(event.type);
      if (event.type === 'end') this.input.sendActivityEnd();
      else this.input.sendActivityStart();
      return;
    }
    if (event.type === 'audio') {
      const length = pcmBytes(event.audio);
      if (!length || typeof event.audio !== 'string' || this.queuedInputBytes + length > MAX_BUFFERED
        || this.queuedInputFrames >= MAX_FRAMES) {
        return this.fail('音訊格式或傳送緩衝不正確');
      }
      this.queuedInputBytes += length;
      this.queuedInputFrames++;
      this.input.sendRealtime({ data: event.audio, mimeType: 'audio/pcm;rate=16000' });
      return;
    }
    if (event.type === 'tool_result') {
      const call = typeof event.callId === 'string' ? this.calls.get(event.callId) : undefined;
      if (typeof event.callId !== 'string' || !call || call.state !== 'pending'
        || typeof event.output !== 'string' || Buffer.byteLength(event.output) > 16_384) return this.fail('代理人工具結果無效');
      let result: unknown;
      try { result = JSON.parse(event.output); }
      catch { return this.fail('代理人工具結果無效'); }
      const response = object(result);
      if (!response) return this.fail('代理人工具結果無效');
      call.state = 'returned';
      this.input.sendContent({ parts: [{ functionResponse: { id: event.callId, name: call.name, response } }] });
      return;
    }
    this.fail('不支援的語音操作');
  }

  async sendHistory(history: LiveContent[]): Promise<void> {
    if (history.length) throw new Error('語音服務不支援恢復此會話');
  }

  async sendContent(content: LiveContent): Promise<void> {
    if (!content.parts?.length) throw new Error('代理人工具結果無效');
    for (const part of content.parts ?? []) {
      const response = part.functionResponse;
      if (!response || typeof response.id !== 'string' || !response.response
        || this.calls.get(response.id)?.name !== response.name) {
        throw new Error('代理人工具結果無效');
      }
      this.transport.accept({ type: 'tool_result', callId: response.id, output: JSON.stringify(response.response) });
    }
  }

  async sendRealtime(blob: LiveBlob): Promise<void> {
    if (typeof blob.data !== 'string' || blob.mimeType !== 'audio/pcm;rate=16000') throw new Error('音訊格式不正確');
    this.queuedInputBytes -= pcmBytes(blob.data);
    this.queuedInputFrames--;
    this.transport.accept({ type: 'audio', audio: blob.data });
  }

  async sendActivityStart(): Promise<void> {
    const type = this.controls.shift();
    if (!type || type === 'end') throw new Error('語音控制訊息無效');
    this.transport.accept({ type });
  }

  async sendActivityEnd(): Promise<void> {
    if (this.controls.shift() !== 'end') throw new Error('語音控制訊息無效');
    this.transport.accept({ type: 'end' });
  }

  async *receive(): AsyncGenerator<LlmResponse, void, void> {
    for await (const event of this.output) {
      const bytes = event.customMetadata?.bytes;
      if (typeof bytes === 'number') this.queuedOutputBytes -= bytes;
      yield event;
    }
  }

  async close(): Promise<void> {
    this.transport.accept({ type: 'close' });
  }

  private forward(event: LiveEvent): void {
    if (this.client.readyState !== WebSocket.OPEN) return;
    if (this.client.bufferedAmount > MAX_BUFFERED) return this.fail('語音接收緩衝已滿');
    this.client.send(JSON.stringify(event));
  }

  private fail(message: string): void {
    if (this.closed) return;
    if (this.client.readyState === WebSocket.OPEN && this.client.bufferedAmount <= MAX_BUFFERED) {
      this.client.send(JSON.stringify({ type: 'error', message }));
    }
    this.transport.accept({ type: 'close' });
    this.shutdown();
  }

  private shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.readySeen) this.rejectReady(new Error('語音連線已中斷'));
    this.input.close();
    this.output.close();
    this.abort.abort();
  }
}
