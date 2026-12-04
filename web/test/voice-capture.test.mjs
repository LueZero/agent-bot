import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

for (const inputRate of [44100, 48000]) {
  test(`capture converts ${inputRate} Hz mono to 16 kHz PCM and stops`, async () => {
    let Processor;
    const messages = [];
    class Base {
      port = { postMessage: message => messages.push(message) };
    }
    const source = await readFile('public/voice-capture-worklet.js', 'utf8');
    vm.runInNewContext(source, {
      AudioWorkletProcessor: Base,
      sampleRate: inputRate,
      registerProcessor: (_name, value) => { Processor = value; },
      ArrayBuffer, DataView, Math,
    });
    const processor = new Processor();
    processor.port.onmessage({ data: 'start' });
    let remaining = inputRate;
    while (remaining > 0) {
      const count = Math.min(128, remaining);
      processor.process([[new Float32Array(count).fill(0.25)]]);
      remaining -= count;
    }
    processor.port.onmessage({ data: 'stop' });
    const chunks = messages.filter(message => message.type === 'audio');
    assert.equal(chunks.reduce((sum, chunk) => sum + chunk.bytes.byteLength, 0), 16000 * 2);
    assert.equal(new DataView(chunks[0].bytes).getInt16(0, true), 8192);
    assert.equal(new DataView(chunks[0].reference).getInt16(0, true), 0);
    assert.equal(messages.at(-1).type, 'stopped');
    const count = messages.length;
    processor.process([[new Float32Array(128).fill(1)]]);
    assert.equal(messages.length, count);
  });
}

test('capture aligns the playback reference with microphone samples', async () => {
  let Processor;
  const messages = [];
  class Base { port = { postMessage: message => messages.push(message) }; }
  const source = await readFile('public/voice-capture-worklet.js', 'utf8');
  vm.runInNewContext(source, {
    AudioWorkletProcessor: Base, sampleRate: 48000,
    registerProcessor: (_name, value) => { Processor = value; }, ArrayBuffer, DataView, Math,
  });
  const processor = new Processor();
  processor.port.onmessage({ data: 'start' });
  for (let i = 0; i < 10; i++) {
    processor.process([[new Float32Array(96).fill(0.25)], [new Float32Array(96).fill(0.5)]]);
  }
  const frame = messages.find(message => message.type === 'audio');
  assert.equal(frame.bytes.byteLength, 640);
  assert.equal(frame.reference.byteLength, 640);
  assert.equal(new DataView(frame.bytes).getInt16(0, true), 8192);
  assert.equal(new DataView(frame.reference).getInt16(0, true), 16384);
});
