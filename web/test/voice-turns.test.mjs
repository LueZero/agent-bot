import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';

const result = await build({
  entryPoints: [path.join('src', 'components', 'bot', 'voice-turns.ts')],
  bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
});
const source = Buffer.from(result.outputFiles[0].text).toString('base64');
const { VoiceTurns } = await import('data:text/javascript;base64,' + source);

function fixture() {
  const commands = [], states = [], starts = [];
  const turns = new VoiceTurns({
    send: command => commands.push(command),
    speechStarted: () => starts.push('speech'),
    turnStarted: () => starts.push('turn'),
    stateChanged: state => states.push(state),
  });
  const frame = value => new Uint8Array(640).fill(value).buffer;
  const feed = (speech, count, value = speech ? 1 : 0) => {
    for (let i = 0; i < count; i++) turns.accept(frame(value), speech);
  };
  return { turns, commands, states, starts, feed };
}

test('voice detection sends pre-roll and ends a turn after silence', () => {
  const f = fixture();
  f.turns.providerReady();
  f.feed(false, 20);
  assert.deepEqual(f.commands, []);
  f.feed(true, 3);
  assert.equal(f.commands[0].type, 'start');
  assert.equal(f.commands.filter(command => command.type === 'audio').length, 15);
  f.feed(true, 5);
  f.feed(false, 44);
  assert.equal(f.commands.some(command => command.type === 'end'), false);
  f.feed(false, 1);
  assert.equal(f.commands.at(-1).type, 'end');
  assert.equal(f.states.at(-1), 'waiting');
});

test('brief noise does not start a voice turn', () => {
  const f = fixture();
  f.turns.providerReady();
  f.feed(false, 20);
  f.feed(true, 2);
  f.feed(false, 40);
  assert.deepEqual(f.commands, []);
});

test('a few false VAD positives during a pause do not keep the turn open', () => {
  const f = fixture();
  f.turns.providerReady();
  f.feed(true, 5);
  f.feed(false, 20);
  f.feed(true, 3);
  f.feed(false, 27);
  assert.equal(f.commands.at(-1).type, 'end');
});

test('a short pause followed by continued speech does not end the turn mid-sentence', () => {
  const f = fixture();
  f.turns.providerReady();
  f.feed(true, 5);
  f.feed(false, 40);
  f.feed(true, 6);
  f.feed(false, 4);
  assert.equal(f.commands.some(command => command.type === 'end'), false);
  f.feed(true, 5);
  assert.equal(f.commands.some(command => command.type === 'end'), false);
  f.feed(false, 50);
  assert.equal(f.commands.at(-1).type, 'end');
});

test('brief false speech while waiting does not interrupt the model', () => {
  const f = fixture();
  f.turns.providerReady();
  f.feed(true, 5);
  f.feed(false, 50);
  f.feed(true, 5);
  f.feed(false, 10);
  assert.equal(f.commands.filter(command => command.type === 'interrupt').length, 0);
});

test('brief noise during playback does not interrupt after the provider is ready', () => {
  const f = fixture();
  f.turns.providerReady();
  for (let i = 0; i < 5; i++) f.turns.accept(new ArrayBuffer(640), true, true);
  assert.deepEqual(f.commands, []);
  for (let i = 0; i < 3; i++) f.turns.accept(new ArrayBuffer(640), true, true);
  assert.equal(f.commands[0].type, 'start');
});

test('barge-in immediately interrupts and retains speech until the provider is ready', () => {
  const f = fixture();
  f.turns.providerReady();
  f.feed(true, 3);
  f.feed(false, 50);
  assert.equal(f.commands.at(-1).type, 'end');
  f.feed(true, 8, 42);
  assert.equal(f.commands.at(-1).type, 'interrupt');
  f.feed(true, 4, 42);
  f.feed(false, 50);
  assert.equal(f.commands.filter(command => command.type === 'start').length, 1);
  f.turns.providerReady();
  assert.equal(f.commands.filter(command => command.type === 'start').length, 2);
  assert.equal(f.commands.at(-1).type, 'end');
  const second = f.commands.slice(f.commands.findIndex(command => command.type === 'interrupt') + 1);
  assert.ok(second.some(command => command.type === 'audio' && new Uint8Array(command.audio)[0] === 42));
});

test('speech continues streaming when a provider becomes ready during an interruption', () => {
  const f = fixture();
  f.turns.providerReady();
  f.feed(true, 3);
  f.feed(false, 50);
  f.feed(true, 8);
  f.turns.providerReady();
  const before = f.commands.length;
  f.feed(true, 4);
  assert.equal(f.commands.slice(before).filter(command => command.type === 'audio').length, 4);
  f.feed(false, 50);
  assert.equal(f.commands.at(-1).type, 'end');
});

test('multiple interruptions while waiting are merged without overflowing or discarding speech', () => {
  const f = fixture();
  f.turns.providerReady();
  f.feed(true, 3, 1); f.feed(false, 50);
  for (let value = 2; value <= 7; value++) {
    f.feed(true, 8, value);
    f.feed(false, 50);
  }
  assert.equal(f.commands.filter(command => command.type === 'interrupt').length, 1);
  f.turns.providerReady();
  assert.equal(f.commands.filter(command => command.type === 'start').length, 2);
  assert.equal(f.commands.at(-1).type, 'end');
  const second = f.commands.slice(f.commands.findIndex(command => command.type === 'interrupt') + 1);
  for (let value = 2; value <= 7; value++) {
    assert.ok(second.some(command => command.type === 'audio' && new Uint8Array(command.audio)[0] === value));
  }
});

test('invalid audio and excessively long utterances fail explicitly', () => {
  const f = fixture();
  assert.throws(() => f.turns.accept(new ArrayBuffer(4), true), /格式/);
  f.turns.providerReady();
  assert.throws(() => f.feed(true, 2752), /時間過長/);
});

test('live mode sends an interruption without waiting for the previous response', () => {
  const f = fixture();
  f.turns.setMode('client-live');
  f.turns.providerReady();
  f.feed(true, 3);
  f.feed(false, 30);
  assert.equal(f.commands.at(-1).type, 'end');
  f.feed(true, 8, 42);
  assert.equal(f.commands.filter(command => command.type === 'interrupt').length, 1);
  assert.equal(f.commands.filter(command => command.type === 'start').length, 2);
  assert.ok(f.commands.some(command => command.type === 'audio' && new Uint8Array(command.audio)[0] === 42));
});

test('live mode waits for 600 ms of continuous silence and resets on speech', () => {
  const f = fixture();
  f.turns.setMode('client-live');
  f.turns.providerReady();
  f.feed(true, 5);
  f.feed(false, 29);
  assert.equal(f.commands.some(command => command.type === 'end'), false);
  f.feed(true, 1);
  f.feed(false, 29);
  assert.equal(f.commands.some(command => command.type === 'end'), false);
  f.feed(false, 1);
  assert.equal(f.commands.at(-1).type, 'end');
});

test('server VAD streams silence and speech while signalling local interruption', () => {
  const f = fixture();
  f.turns.setMode('server-vad');
  f.turns.providerReady();
  f.feed(false, 20);
  assert.equal(f.commands.filter(command => command.type === 'audio').length, 20);
  f.turns.responseStarted();
  f.feed(true, 8);
  assert.equal(f.commands.filter(command => command.type === 'interrupt').length, 1);
  assert.equal(f.commands.filter(command => command.type === 'start' || command.type === 'end').length, 0);
});
