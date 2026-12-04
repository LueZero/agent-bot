import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff } from 'lucide-react';
import type { VAD } from '@ozymandiasthegreat/vad';
import { coreJson, nativeId } from './pi-chat/context';
import { VoiceTurns, type VoiceCommand, type VoiceTurnMode, type VoiceTurnState } from './voice-turns';
import { hasVoiceLevel, isEchoDominant, VoiceEcho } from './voice-echo';

type Phase = 'idle' | 'connecting' | VoiceTurnState | 'replying' | 'error';

function base64(bytes: ArrayBuffer): string {
  const data = new Uint8Array(bytes);
  let text = '';
  for (const byte of data) text += String.fromCharCode(byte);
  return btoa(text);
}

export default function VoiceControl({ size, sessionId, agentId }: {
  size: number; sessionId?: string; agentId?: string;
}) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [message, setMessage] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [dataLocation, setDataLocation] = useState('');
  const [toolsAvailable, setToolsAvailable] = useState(false);
  const [toolStatus, setToolStatus] = useState('');
  const button = useRef<HTMLButtonElement | null>(null);
  const phaseRef = useRef<Phase>('idle'), attempt = useRef(0);
  const activeBinding = useRef<{ sessionId: string; agentId: string } | null>(null);
  const socket = useRef<WebSocket | null>(null), stream = useRef<MediaStream | null>(null);
  const audio = useRef<AudioContext | null>(null), capture = useRef<AudioWorkletNode | null>(null);
  const vad = useRef<VAD | null>(null), turns = useRef<VoiceTurns | null>(null);
  const sources = useRef(new Set<AudioBufferSourceNode>()), nextPlayback = useRef(0);
  const currentOutput = useRef<string | null>(null), discardOutput = useRef(false);
  const turnMode = useRef<VoiceTurnMode>('legacy');
  const toolsAvailableRef = useRef(false);
  const outbound = useRef<string[]>([]), outboundBytes = useRef(0);
  const drainTimer = useRef<ReturnType<typeof setTimeout> | null>(null), blockedAt = useRef(0);

  const updatePhase = (value: Phase) => { phaseRef.current = value; setPhase(value); };
  const stopPlayback = () => {
    for (const source of sources.current) source.stop();
    sources.current.clear();
    nextPlayback.current = 0;
  };
  const dispose = () => {
    attempt.current++;
    activeBinding.current = null;
    stopPlayback();
    turns.current = null;
    if (drainTimer.current) clearTimeout(drainTimer.current);
    drainTimer.current = null;
    outbound.current = [];
    outboundBytes.current = 0;
    blockedAt.current = 0;
    if (capture.current) {
      capture.current.port.onmessage = null;
      capture.current.disconnect();
      capture.current = null;
    }
    if (vad.current) {
      vad.current.destroy();
      vad.current = null;
    }
    stream.current?.getTracks().forEach(track => track.stop());
    stream.current = null;
    if (socket.current) {
      socket.current.onopen = null;
      socket.current.onmessage = null;
      socket.current.onerror = null;
      socket.current.onclose = null;
      socket.current.close();
      socket.current = null;
    }
    if (audio.current) {
      void audio.current.close().catch(error => console.warn('無法關閉語音音訊裝置', error));
      audio.current = null;
    }
  };
  useEffect(() => () => dispose(), []);
  useEffect(() => {
    const binding = activeBinding.current;
    if (binding && (binding.sessionId !== sessionId || binding.agentId !== agentId)) {
      dispose();
      setMessage('對話已切換，語音已停止');
      setDisplayName('');
      setDataLocation('');
      updatePhase('error');
    }
  }, [sessionId, agentId]);

  const fail = (text: string) => {
    dispose();
    setMessage(text);
    setToolStatus(previous => previous === '代理人處理中' ? '代理人任務狀態待確認，請查看對話' : previous);
    updatePhase('error');
  };
  useEffect(() => {
    const fieldset = button.current?.closest('fieldset');
    if (!fieldset) return;
    const observer = new MutationObserver(() => {
      if (fieldset.disabled && phaseRef.current !== 'idle' && phaseRef.current !== 'error') {
        fail('聊天輸入暫時停用，語音已停止');
      }
    });
    observer.observe(fieldset, { attributes: true, attributeFilter: ['disabled'] });
    return () => observer.disconnect();
  }, []);
  const drain = () => {
    drainTimer.current = null;
    try {
      const connection = socket.current;
      if (!connection || connection.readyState !== WebSocket.OPEN) throw Error('語音連線已中斷');
      while (outbound.current.length && connection.bufferedAmount < 256 * 1024) {
        const item = outbound.current.shift()!;
        outboundBytes.current -= item.length;
        connection.send(item);
      }
      if (outbound.current.length) {
        if (!blockedAt.current) blockedAt.current = Date.now();
        if (Date.now() - blockedAt.current > 10_000) throw Error('語音傳送逾時');
        drainTimer.current = setTimeout(drain, 20);
      } else {
        blockedAt.current = 0;
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : '音訊傳送失敗');
    }
  };
  const send = (command: VoiceCommand) => {
    if (socket.current?.readyState !== WebSocket.OPEN) throw Error('語音連線已中斷');
    const item = JSON.stringify(command.type === 'audio' ? { type: 'audio', audio: base64(command.audio) } : command);
    if (outboundBytes.current + item.length > 4 * 1024 * 1024) throw Error('音訊傳送緩衝已滿');
    outbound.current.push(item);
    outboundBytes.current += item.length;
    if (!drainTimer.current) drain();
  };
  const play = (encoded: string) => {
    const context = audio.current;
    if (!context) throw Error('音訊播放器未啟動');
    if (nextPlayback.current - context.currentTime > 30) throw Error('語音播放緩衝已滿');
    const raw = atob(encoded);
    if (!raw.length || raw.length % 2 !== 0) throw Error('收到無效的音訊');
    const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
    const data = new DataView(bytes.buffer);
    const buffer = context.createBuffer(1, bytes.byteLength / 2, 24000);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < channel.length; i++) channel[i] = data.getInt16(i * 2, true) / 32768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    if (capture.current) source.connect(capture.current, 0, 1);
    sources.current.add(source);
    source.onended = () => {
      sources.current.delete(source);
      if (!sources.current.size && phaseRef.current === 'replying') updatePhase('listening');
    };
    const start = Math.max(context.currentTime + 0.02, nextPlayback.current);
    source.start(start);
    nextPlayback.current = start + buffer.duration;
    if (phaseRef.current === 'waiting' || phaseRef.current === 'listening') updatePhase('replying');
  };
  const connect = async () => {
    if (!sessionId || !agentId || (phaseRef.current !== 'idle' && phaseRef.current !== 'error')) return;
    dispose();
    activeBinding.current = { sessionId, agentId };
    toolsAvailableRef.current = false;
    const generation = attempt.current;
    updatePhase('connecting'); setMessage('正在連線，請允許麥克風權限'); setDisplayName(''); setDataLocation(''); setToolStatus(''); setToolsAvailable(false);
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) throw Error('瀏覽器不支援語音，請使用安全連線與支援的瀏覽器');
      const context = new AudioContext();
      audio.current = context;
      if (context.sampleRate < 16000) throw Error('麥克風取樣率不支援');
      const resumed = context.resume().then(() => null, (error: unknown) => error);
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      if (generation !== attempt.current) { microphone.getTracks().forEach(track => track.stop()); return; }
      stream.current = microphone;
      const resumeError = await resumed;
      if (resumeError) throw resumeError;
      const module = await import('@ozymandiasthegreat/vad');
      const Vad = await module.default();
      const detector = new Vad(module.VADMode.AGGRESSIVE, 16000);
      if (generation !== attempt.current) { detector.destroy(); return; }
      vad.current = detector;
      await context.audioWorklet.addModule('/voice-capture-worklet.js?v=2');
      if (generation !== attempt.current) return;
      const node = new AudioWorkletNode(context, 'voice-capture', { numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [1] });
      capture.current = node;
      context.createMediaStreamSource(microphone).connect(node);
      node.connect(context.destination);
      turns.current = new VoiceTurns({
        send,
        speechStarted: () => {
          discardOutput.current = true;
          stopPlayback();
          if (toolsAvailableRef.current) {
            setToolStatus(previous => previous === '代理人處理中' ? previous : '尚未呼叫所選代理人');
          }
        },
        turnStarted: () => { currentOutput.current = null; discardOutput.current = false; },
        stateChanged: state => {
          updatePhase(state === 'listening' && sources.current.size ? 'replying' : state);
          setMessage('');
        },
      });
      const echo = new VoiceEcho();
      let playbackTailFrames = 0;
      node.port.onmessage = ({ data }: MessageEvent<{ type: string; bytes?: ArrayBuffer; reference?: ArrayBuffer }>) => {
        if (data.type !== 'audio' || !data.bytes || !vad.current || !turns.current) return;
        try {
          if (data.bytes.byteLength !== 640 || data.reference?.byteLength !== 640) throw Error('麥克風音訊格式不正確');
          const view = new DataView(data.bytes);
          const referenceView = new DataView(data.reference);
          const samples = new Int16Array(320);
          const reference = new Int16Array(320);
          for (let i = 0; i < samples.length; i++) {
            samples[i] = view.getInt16(i * 2, true);
            reference[i] = referenceView.getInt16(i * 2, true);
          }
          const cleaned = echo.suppress(samples, reference);
          const result = vad.current.processFrame(cleaned);
          if (result === module.VADEvent.ERROR) throw Error('語音偵測失敗');
          playbackTailFrames = hasVoiceLevel(reference) ? 40 : Math.max(0, playbackTailFrames - 1);
          let output = data.bytes;
          if (cleaned !== samples) {
            output = new ArrayBuffer(640);
            const cleanView = new DataView(output);
            for (let i = 0; i < cleaned.length; i++) cleanView.setInt16(i * 2, cleaned[i], true);
          }
          turns.current.accept(output, result === module.VADEvent.VOICE && hasVoiceLevel(cleaned, playbackTailFrames > 0) && !isEchoDominant(samples, cleaned), playbackTailFrames > 0);
        } catch (error) { fail(error instanceof Error ? error.message : '語音偵測失敗'); }
      };
      for (const track of microphone.getAudioTracks()) {
        track.addEventListener('ended', () => { if (generation === attempt.current) fail('麥克風已中斷'); });
      }
      const result = await coreJson('/api/voice/tickets', {
        method: 'POST', body: JSON.stringify({ sessionId, agentId }),
      }) as { ticket: string };
      if (generation !== attempt.current) return;
      const url = new URL('/api/orchestration/api/voice/ws', window.location.origin);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const connection = new WebSocket(url);
      socket.current = connection;
      let captureStarted = false;
      connection.onopen = () => {
        if (generation === attempt.current) connection.send(JSON.stringify({ type: 'authenticate', ticket: result.ticket }));
      };
      connection.onmessage = event => {
        try {
          const value: unknown = JSON.parse(String(event.data));
          if (!value || typeof value !== 'object' || !('type' in value)) throw Error('收到無效的語音訊息');
          const data = value as Record<string, unknown>;
          if (data.type === 'ready') {
            if (typeof data.displayName !== 'string' || (data.dataLocation !== 'local' && data.dataLocation !== 'external')) {
              throw Error('語音服務未提供資料目的地');
            }
            setDisplayName(data.displayName);
            setDataLocation(data.dataLocation);
            setToolsAvailable(data.toolsAvailable === true);
            toolsAvailableRef.current = data.toolsAvailable === true;
            if (data.toolMode !== undefined && data.toolMode !== 'selected') {
              throw Error('語音服務模式不相容，請更新語音服務');
            }
            if (!captureStarted) {
              if (data.turnMode !== undefined && data.turnMode !== 'client-live' && data.turnMode !== 'server-vad') {
                throw Error('語音服務回傳不支援的回合模式');
              }
              turnMode.current = data.turnMode === 'client-live' || data.turnMode === 'server-vad' ? data.turnMode : 'legacy';
              turns.current?.setMode(turnMode.current);
              captureStarted = true;
              node.port.postMessage('start');
            }
            turns.current?.providerReady();
          } else if (data.type === 'waiting' && typeof data.outputId === 'string') {
            currentOutput.current = data.outputId;
            if (turnMode.current !== 'legacy') {
              discardOutput.current = false;
              turns.current?.responseStarted();
              updatePhase('waiting');
            }
          } else if (data.type === 'audio' && typeof data.audio === 'string' && typeof data.outputId === 'string') {
            if (!discardOutput.current && data.outputId === currentOutput.current) play(data.audio);
          } else if (data.type === 'interrupted' && data.outputId === currentOutput.current) {
            discardOutput.current = true;
            stopPlayback();
          } else if (data.type === 'done' && data.outputId === currentOutput.current && turnMode.current !== 'legacy') {
            turns.current?.responseFinished();
          } else if (data.type === 'tool_status') {
            if (data.status === 'running') setToolStatus('代理人處理中');
            else if (data.status === 'done' || data.status === 'error' || data.status === 'needs_confirmation') {
              setToolStatus(data.status === 'done' ? '代理人已完成'
                : typeof data.message === 'string' && data.message ? data.message
                  : data.status === 'needs_confirmation' ? '代理人等待回答' : '代理人未完成或狀態待確認，請查看對話');
              const binding = activeBinding.current;
              if (binding) window.dispatchEvent(new CustomEvent('pi-voice:session-updated', {
                detail: { id: nativeId(binding.agentId, binding.sessionId) },
              }));
            }
            else throw Error('語音工具狀態無效');
          } else if (data.type === 'error') {
            fail(typeof data.message === 'string' ? data.message : '語音服務發生錯誤');
          }
        } catch (error) { fail(error instanceof Error ? error.message : '無法處理語音訊息'); }
      };
      connection.onerror = () => { if (generation === attempt.current) fail('無法連接語音服務'); };
      connection.onclose = event => {
        if (generation === attempt.current) {
          fail(event.code === 1000 && event.reason === 'Voice session expired'
            ? '語音連線已達時間上限，請重新開啟'
            : '語音連線已中斷');
        }
      };
    } catch (error) {
      if (generation === attempt.current) {
        const message = error instanceof DOMException && error.name === 'NotAllowedError'
          ? '未取得麥克風權限'
          : error instanceof Error ? error.message : '無法啟動語音';
        fail(message);
      }
    }
  };
  const active = phase !== 'idle' && phase !== 'error';
  const status: Record<Phase, string> = {
    idle: '', connecting: '連線中', listening: '聆聽中', speaking: '正在聆聽',
    waiting: '等待回覆', buffering: '等待前一輪 · 持續聆聽', replying: '正在回覆', error: message,
  };
  const detail = displayName
    ? `${displayName} · ${dataLocation === 'local' ? '語音代理人所在主機' : '語音代理人主機以外'} · ${toolsAvailable ? '可呼叫所選代理人' : '代理人工具未啟用'} · 上游可能保留資料`
    : '';
  return <>
    <button ref={button} type="button" className={`ab-voice-input-action${active ? ' is-active' : ''}`} style={{ width: size, height: size }}
      title={active ? '結束即時語音' : '開啟即時語音'} aria-label="即時語音" aria-pressed={active}
      disabled={!sessionId || !agentId} onClick={() => {
        if (active) { dispose(); setMessage(''); setDisplayName(''); setDataLocation(''); setToolStatus(''); setToolsAvailable(false); updatePhase('idle'); }
        else void connect();
      }}>
      {active ? <MicOff size={size === 44 ? 18 : 15} /> : <Mic size={size === 44 ? 18 : 15} />}
    </button>
    {(active || phase === 'error') && <span className="ab-voice-inline" title={[status[phase], detail || message].filter(Boolean).join(' · ')}>
      <span role={phase === 'error' ? 'alert' : 'status'} aria-live="polite">{phase === 'connecting' ? message : status[phase]}</span>
      {detail && <small>{detail}</small>}
      {toolStatus && <small role="status" aria-live="polite">{toolStatus}</small>}
    </span>}
  </>;
}
