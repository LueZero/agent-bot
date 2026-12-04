import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';
import loadVad, { VADMode, VADEvent } from '@ozymandiasthegreat/vad';

const result = await build({
  entryPoints: [
    path.join('src', 'components', 'bot', 'voice-echo.ts'),
    path.join('src', 'components', 'bot', 'voice-turns.ts'),
  ],
  bundle: true, write: false, platform: 'node', format: 'esm', outdir: 'unused', logLevel: 'silent',
});
const load = name => import('data:text/javascript;base64,' + Buffer.from(result.outputFiles.find(file => file.path.endsWith(name)).text).toString('base64'));
const { VoiceEcho, hasVoiceLevel, isEchoDominant } = await load('voice-echo.js');
const { VoiceTurns } = await load('voice-turns.js');

function referenceSignal(count) {
  let state = 1234567;
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    samples[i] = Math.round(((state / 0xffffffff) * 2 - 1) * 12000);
  }
  return samples;
}

function energy(samples) {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

test('playback echo does not trigger interruption after the user stops speaking', () => {
  const echo = new VoiceEcho(), commands = [];
  const turns = new VoiceTurns({ send: event => commands.push(event.type), speechStarted() {}, turnStarted() {}, stateChanged() {} });
  turns.providerReady();
  for (let i = 0; i < 3; i++) turns.accept(new ArrayBuffer(640), true);
  for (let i = 0; i < 50; i++) turns.accept(new ArrayBuffer(640), false);
  const output = referenceSignal(320 * 100);
  const delay = 2117;
  for (let at = 0; at < output.length; at += 320) {
    const reference = output.slice(at, at + 320);
    const mic = new Int16Array(320);
    for (let i = 0; i < 320; i++) if (at + i >= delay) mic[i] = Math.round(output[at + i - delay] * 0.6);
    const cleaned = echo.suppress(mic, reference);
    turns.accept(mic.buffer, energy(cleaned) > 500 && !isEchoDominant(mic, cleaned));
  }
  assert.equal(commands.filter(type => type === 'interrupt').length, 0);
});

test('near-end speech mixed with playback echo remains detectable', () => {
  const echo = new VoiceEcho(), output = referenceSignal(320 * 30), delay = 1440;
  const speech = referenceSignal(320 * 31).slice(320);
  let detected = 0;
  for (let at = 0; at < output.length; at += 320) {
    const reference = output.slice(at, at + 320);
    const mic = new Int16Array(320);
    for (let i = 0; i < 320; i++) {
      const reflected = at + i >= delay ? output[at + i - delay] * 0.6 : 0;
      mic[i] = Math.round(reflected + speech[at + i] * 0.4);
    }
    const cleaned = echo.suppress(mic, reference);
    if (at > delay && energy(cleaned) > 1200 && !isEchoDominant(mic, cleaned)) detected++;
  }
  assert.ok(detected > 15, 'local speech must remain available for VAD');
});

test('microphone speech without playback is unchanged', () => {
  const echo = new VoiceEcho();
  const mic = referenceSignal(320);
  assert.deepEqual(echo.suppress(mic, new Int16Array(320)), mic);
});

test('near-silent residual echo cannot trigger VAD hangover as an interruption', () => {
  const quiet = new Int16Array(320).fill(11);
  const residual = new Int16Array(320).fill(200);
  const speech = new Int16Array(320).fill(500);
  assert.equal(hasVoiceLevel(quiet), false);
  assert.equal(hasVoiceLevel(residual), true);
  assert.equal(hasVoiceLevel(residual, true), false);
  assert.equal(hasVoiceLevel(speech), true);
  assert.equal(hasVoiceLevel(speech, true), true);
});

test('echo-dominant residual is not considered speech merely because VAD holds its state', () => {
  const mic = new Int16Array(320).fill(2000);
  assert.equal(isEchoDominant(mic, new Int16Array(320).fill(400)), true);
  assert.equal(isEchoDominant(mic, new Int16Array(320).fill(1200)), false);
  assert.equal(isEchoDominant(mic, mic), false);
});

test('real VAD does not interpret delayed speech playback as a new user turn', async () => {
  const Vad = await loadVad();
  const vad = new Vad(VADMode.AGGRESSIVE, 16000);
  const unfiltered = new Vad(VADMode.AGGRESSIVE, 16000);
  const echo = new VoiceEcho(), commands = [];
  const turns = new VoiceTurns({ send: event => commands.push(event.type), speechStarted() {}, turnStarted() {}, stateChanged() {} });
  turns.providerReady();
  for (let i = 0; i < 3; i++) turns.accept(new ArrayBuffer(640), true);
  for (let i = 0; i < 50; i++) turns.accept(new ArrayBuffer(640), false);
  const output = new Int16Array(320 * 150), delay = 2117;
  for (let i = 0; i < output.length; i++) {
    const time = i / 16000, envelope = 0.4 + 0.6 * Math.sin(2 * Math.PI * 3 * time) ** 2;
    output[i] = Math.round(envelope * (3500 * Math.sin(2 * Math.PI * 183 * time)
      + 1500 * Math.sin(2 * Math.PI * 366 * time) + 700 * Math.sin(2 * Math.PI * 549 * time)));
  }
  let referenceTail = 0, unfilteredVoice = 0;
  try {
    for (let at = 0; at < output.length + delay; at += 320) {
      const reference = new Int16Array(320), mic = new Int16Array(320);
      for (let i = 0; i < 320; i++) {
        reference[i] = output[at + i] ?? 0;
        mic[i] = Math.round((output[at + i - delay] ?? 0) * 0.45);
      }
      if (unfiltered.processFrame(mic) === VADEvent.VOICE) unfilteredVoice++;
      const cleaned = echo.suppress(mic, reference);
      referenceTail = hasVoiceLevel(reference) ? 40 : Math.max(0, referenceTail - 1);
      const speech = vad.processFrame(cleaned) === VADEvent.VOICE
        && hasVoiceLevel(cleaned, referenceTail > 0) && !isEchoDominant(mic, cleaned);
      turns.accept(cleaned.buffer, speech);
    }
    assert.ok(unfilteredVoice > 3, 'the actual VAD detects the speaker echo as speech without filtering');
    assert.equal(commands.filter(type => type === 'interrupt').length, 0);
  } finally {
    vad.destroy();
    unfiltered.destroy();
  }
});
