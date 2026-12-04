import { readConfig } from './config.js';
import { createVoiceServer } from './server.js';

try {
  const config = readConfig();
  if (config.runtime === 'adk') await import('./agent/adk-session.js');
  const server = createVoiceServer(config);
  server.listen(config.port, config.host, () => {
    console.log(`Voice service listening on ${config.host}:${config.port}`);
  });
  server.on('error', error => {
    console.error('Voice service failed:', error.message);
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => server.close());
  }
} catch (error) {
  console.error('Voice service initialization error:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
