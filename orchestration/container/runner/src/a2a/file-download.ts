import { Resolver } from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { Readable } from 'node:stream';

const nonPublic = new BlockList();
// IANA IPv4 special-purpose registry (including its globally reachable exceptions), plus multicast/reserved.
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24],
  ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['192.175.48.0', 24],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) nonPublic.addSubnet(prefix, bits, 'ipv4');
nonPublic.addAddress('168.63.129.16', 'ipv4'); // Azure virtual host services, despite the public-looking address.

export class FileSourceError extends Error {
  constructor(readonly code: 'A2A_URL_UNTRUSTED' | 'A2A_DOWNLOAD_FAILED', reason: string) { super(`${code}: ${reason}`); }
}
const untrusted = () => new FileSourceError('A2A_URL_UNTRUSTED', 'expected a public IPv4 HTTPS URL or the configured ticket download endpoint');

async function resolve4(host: string, signal: AbortSignal): Promise<string[]> {
  const resolver = new Resolver({ timeout: 3000, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try { return await resolver.resolve4(host); }
  finally { signal.removeEventListener('abort', cancel); }
}

export async function fetchFileSource(
  value: string, signal: AbortSignal,
  io = { resolve4, request: https.request },
): Promise<Response> {
  if (value.length > 16_384 || /[\u0000-\u0020\u007f\\#]/.test(value) || !/^https?:\/\/[^/?#]+/i.test(value)
    || /^https?:\/\/[^/?#]*@/i.test(value) || !URL.canParse(value)) throw untrusted();
  const url = new URL(value);
  const configured = process.env.ORCHESTRATOR_BASE_URL?.trim();
  const base = configured && URL.canParse(configured) ? new URL(configured) : undefined;
  try {
    if (base?.origin === url.origin) {
      const prefix = base.href.replace(/\/+$/, '') + '/api/attachment-download?ticket=';
      if (base.username || base.password || /[?#]/.test(base.href) || !value.startsWith(prefix)
        || !/^[A-Za-z0-9_-]{1,12000}$/.test(value.slice(prefix.length))) throw untrusted();
      return await fetch(url, { signal, redirect: 'error', credentials: 'omit', headers: { 'Accept-Encoding': 'identity' } });
    }
    const host = url.hostname;
    if (url.protocol !== 'https:' || url.port || !host.includes('.') || host.startsWith('[')
      || /(?:^|\.)(?:localhost|local|internal|home\.arpa)\.?$/i.test(host)) throw untrusted();
    const addresses = isIPv4(host) ? [host] : await io.resolve4(host, signal);
    if (!addresses.length || addresses.some(ip => !isIPv4(ip) || nonPublic.check(ip, 'ipv4'))) throw untrusted();
    signal.throwIfAborted();
    const address = addresses[0];
    return await new Promise<Response>((resolve, reject) => {
      // Keep the original URL for Host, SNI and certificate verification. Never run a second DNS
      // lookup at connect time, reuse a pooled socket, consult a proxy, or follow a redirect.
      const req = io.request(url, {
        method: 'GET', agent: false, family: 4, rejectUnauthorized: true, signal,
        headers: { 'Accept-Encoding': 'identity' },
        lookup: (_host, opts, cb) => cb(null, opts.all ? [{ address, family: 4 }] : address, 4),
      }, res => {
        if (res.statusCode !== 200) {
          res.destroy();
          reject(new FileSourceError('A2A_DOWNLOAD_FAILED', `HTTP ${res.statusCode}`));
          return;
        }
        const headers = new Headers();
        for (const key of ['content-length', 'content-type', 'content-encoding']) {
          const entry = res.headers[key];
          if (typeof entry === 'string') headers.set(key, entry);
        }
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { headers }));
      });
      req.once('error', reject);
      req.end();
    });
  } catch (error) {
    if (error instanceof FileSourceError) throw error;
    throw new FileSourceError('A2A_DOWNLOAD_FAILED', 'download was unavailable or timed out');
  }
}
