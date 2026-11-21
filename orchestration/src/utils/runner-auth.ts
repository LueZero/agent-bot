import { A2A_SHARED_SECRET } from '../config.js';

export function runnerAuthHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return {
    ...headers,
    'X-A2A-Secret': A2A_SHARED_SECRET,
  };
}
