export type VoiceProfile = 'auto-commit' | 'explicit-create' | 'auto-live' | 'server-vad';
export type VoiceRuntime = 'native' | 'adk';

export interface VoiceConfig {
  adapter: 'realtime-events';
  outputFormat: 'pcm16le';
  host: string;
  port: number;
  serviceSecret: string;
  upstreamUrl: string;
  model: string;
  apiKey: string;
  profile: VoiceProfile;
  runtime: VoiceRuntime;
  displayName: string;
  dataLocation: 'local' | 'external';
  agentToolEnabled: boolean;
  diagnosticsEnabled: boolean;
  agentDir?: string;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): VoiceConfig {
  const removed = ['VOICE_INSTRUCTIONS', 'VOICE_TOOL_MODE'].filter(name => env[name]?.trim());
  if (removed.length) {
    throw new Error(`Unsupported removed configuration: ${removed.join(', ')}; use AGENTS.md and the selected chat session`);
  }
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const host = env.VOICE_HOST?.trim() || '127.0.0.1';
  const port = Number(env.VOICE_PORT ?? '9100');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid VOICE_PORT');
  const serviceSecret = required('VOICE_SERVICE_SECRET');
  if (Buffer.byteLength(serviceSecret) < 32) throw new Error('VOICE_SERVICE_SECRET must be at least 32 bytes');
  if (required('VOICE_ADAPTER') !== 'realtime-events') throw new Error('Unsupported VOICE_ADAPTER');
  if (required('VOICE_OUTPUT_FORMAT') !== 'pcm16le') throw new Error('VOICE_OUTPUT_FORMAT must be pcm16le');
  const upstreamUrl = required('VOICE_UPSTREAM_URL');
  let url: URL;
  try { url = new URL(upstreamUrl); }
  catch { throw new Error('VOICE_UPSTREAM_URL must be an absolute WebSocket URL'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback))
    || url.username || url.password || url.search || url.hash) {
    throw new Error('VOICE_UPSTREAM_URL must use wss or ws on loopback and contain no credentials, query, or fragment');
  }
  const profile = required('VOICE_PROFILE');
  if (profile !== 'auto-commit' && profile !== 'explicit-create' && profile !== 'auto-live' && profile !== 'server-vad') {
    throw new Error('Unsupported VOICE_PROFILE');
  }
  const runtime = env.VOICE_RUNTIME?.trim() || 'native';
  if (runtime !== 'native' && runtime !== 'adk') throw new Error('Unsupported VOICE_RUNTIME');
  if (runtime === 'adk' && profile !== 'auto-live' && profile !== 'server-vad') {
    throw new Error('VOICE_RUNTIME=adk requires a live profile');
  }
  if (runtime === 'adk' && /^(true|1)$/i.test(env.ADK_TELEMETRY_IGNORE_RUN_CONFIG?.trim() || '')) {
    throw new Error('ADK_TELEMETRY_IGNORE_RUN_CONFIG must be disabled');
  }
  const dataLocation = required('VOICE_DATA_LOCATION');
  if (dataLocation !== 'local' && dataLocation !== 'external') throw new Error('Invalid VOICE_DATA_LOCATION');
  const toolSetting = env.VOICE_AGENT_TOOL_ENABLED?.trim() || 'false';
  if (toolSetting !== 'true' && toolSetting !== 'false') throw new Error('Invalid VOICE_AGENT_TOOL_ENABLED');
  if (toolSetting === 'true' && profile !== 'auto-live' && profile !== 'server-vad') {
    throw new Error('VOICE_AGENT_TOOL_ENABLED requires a live profile');
  }
  const diagnosticsSetting = env.VOICE_DIAGNOSTICS?.trim() || 'false';
  if (diagnosticsSetting !== 'true' && diagnosticsSetting !== 'false') throw new Error('Invalid VOICE_DIAGNOSTICS');
  return {
    adapter: 'realtime-events', outputFormat: 'pcm16le',
    host, port, serviceSecret, upstreamUrl, profile, runtime,
    model: required('VOICE_MODEL_ID'),
    apiKey: required('VOICE_API_KEY'),
    displayName: required('VOICE_DISPLAY_NAME'),
    dataLocation,
    agentToolEnabled: toolSetting === 'true',
    diagnosticsEnabled: diagnosticsSetting === 'true',
    ...(env.VOICE_AGENT_DIR?.trim() ? { agentDir: env.VOICE_AGENT_DIR.trim() } : {}),
  };
}
