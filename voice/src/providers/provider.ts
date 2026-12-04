import type WebSocket from 'ws';
import type { VoiceConfig } from '../config.js';
import type { VoiceResources } from '../agent/resources.js';
import { LiveAdapter } from './live.js';
import { RealtimeAdapter } from './realtime.js';

export type VoiceEvent = Record<string, unknown> & { type: string };

export interface VoiceProvider {
  accept(event: VoiceEvent): void;
}

export interface VoiceProviderHooks {
  handleEvents(event: VoiceEvent): boolean;
  onClose(): void;
}

export function createVoiceProvider(
  client: WebSocket, config: VoiceConfig, resources: VoiceResources, hooks?: VoiceProviderHooks,
): VoiceProvider {
  switch (config.adapter) {
    case 'realtime-events':
      if (config.profile === 'auto-live' || config.profile === 'server-vad') {
        return new LiveAdapter(client, config, hooks, resources);
      }
      if (hooks) throw new Error('This voice profile does not support a live runtime');
      return new RealtimeAdapter(client, config, resources);
    default: throw new Error('Unsupported voice provider adapter');
  }
}
