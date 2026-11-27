import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { composeFileArgs } from '../src/utils/compose-config.ts';

const directory = path.resolve('compose-config-fixture');
for (const [environment, file] of Object.entries({ dev: 'docker-compose.yml', qas: 'docker-compose-qas.yml', prod: 'docker-compose-prod.yml' })) {
  test(environment + ': admin commands keep the selected SMB storage mode', () => {
    const base = ['-f', path.join(directory, file)];
    assert.deepEqual(composeFileArgs(directory, environment, false), base);
    assert.deepEqual(composeFileArgs(directory, environment, true), [...base, '-f', path.join(directory, 'docker-compose.smb.yml')]);
  });
}

test('admin storage mode follows the launch configuration on every call', () => {
  const previous = process.env.COMPOSE_SMB;
  try {
    process.env.COMPOSE_SMB = '1';
    assert.equal(composeFileArgs(directory, 'dev').length, 4);
    process.env.COMPOSE_SMB = '0';
    assert.equal(composeFileArgs(directory, 'dev').length, 2);
  } finally {
    if (previous === undefined) delete process.env.COMPOSE_SMB;
    else process.env.COMPOSE_SMB = previous;
  }
});

test('Compose file selection rejects unknown and inherited environment names', () => {
  for (const value of ['../prod', 'constructor', '__proto__', 'other']) {
    assert.throws(() => composeFileArgs(directory, value, true), /Invalid Compose environment/);
  }
});
