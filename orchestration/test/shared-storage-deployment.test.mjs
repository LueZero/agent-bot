import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import YAML from 'yaml';

for (const name of ['docker-compose.yml', 'docker-compose-qas.yml', 'docker-compose-prod.yml']) {
  test(`${name}: all Runners use the central callback and the same mounted storage domain`, async () => {
    const compose = YAML.parse(await fs.readFile(new URL('../' + name, import.meta.url), 'utf8'));
    let count = 0;
    for (const [id, service] of Object.entries(compose.services)) {
      if (id !== 'orchestrator' && !service.environment?.some(value => String(value).startsWith('AGENT_ID='))) continue;
      count++;
      if (id !== 'orchestrator') assert.deepEqual(service.environment.filter(value => String(value).startsWith('ORCHESTRATOR_URL=')),
        ['ORCHESTRATOR_URL=${ORCHESTRATOR_URL:-http://orchestrator:9999}'], id);
      assert.ok(service.environment.includes('FILE_ROOT=/agent-data'), id);
      assert.ok(service.environment.includes('STORAGE_DOMAIN_ID=${STORAGE_DOMAIN_ID:-shared-main}'), id);
      assert.ok(service.volumes.includes('${SMB_HOST_PATH:-./data/agent-data}:/agent-data'), id);
      assert.ok(!service.volumes.some(value => /:\/(workspace|shared)(:ro|:rw)?$/.test(value)), id);
    }
    assert.ok(count >= 2);
  });
}

const smb = YAML.parse(await fs.readFile(new URL('../docker-compose.smb.yml', import.meta.url), 'utf8'), { merge: true });
const exampleEnv = await fs.readFile(new URL('../.env.example', import.meta.url), 'utf8');

for (const name of ['docker-compose.yml', 'docker-compose-qas.yml', 'docker-compose-prod.yml']) {
  test(name + ': SMB overlay covers every storage consumer and changes only /agent-data', async () => {
    const compose = YAML.parse(await fs.readFile(new URL('../' + name, import.meta.url), 'utf8'));
    const consumers = Object.entries(compose.services)
      .filter(([id, service]) => id === 'orchestrator' || service.environment?.some(value => String(value).startsWith('AGENT_ID=')))
      .map(([id]) => id).sort();
    assert.deepEqual(Object.keys(smb.services).sort(), consumers);
    for (const id of consumers) {
      const mounts = smb.services[id].volumes;
      assert.equal(mounts.length, 1, id);
      assert.equal(mounts[0].type, 'volume', id);
      assert.equal(mounts[0].source, 'agent-shared-smb', id);
      assert.equal(mounts[0].target, '/agent-data', id);
      assert.equal(mounts[0].volume.nocopy, true, id);
      assert.equal(smb.services[id].environment?.some(value => /^SMB_(USERNAME|PASSWORD)=/.test(value)) ?? false, false, id);
    }
    assert.ok(smb.services.orchestrator.environment.includes('COMPOSE_SMB=1'));
  });
}

test('SMB configuration is documented in env example and requires connection credentials', () => {
  const volume = smb.volumes['agent-shared-smb'];
  assert.equal(volume.driver, 'local');
  assert.equal(volume.driver_opts.type, 'cifs');
  for (const variable of ['SMB_SHARE', 'SMB_USERNAME', 'SMB_PASSWORD']) {
    assert.match(JSON.stringify(volume.driver_opts), new RegExp('\\$\\{' + variable + ':\\?'));
  }
  const references = [...JSON.stringify(volume.driver_opts).matchAll(/\$\{([A-Z_]+)/g)].map(match => match[1]);
  for (const variable of new Set([...references, 'STORAGE_DOMAIN_ID'])) {
    // Remote CIFS settings are optional for the default host-directory mount.
    // Their commented assignments still document how to enable the overlay;
    // required credentials remain enforced by Compose's :? checks above.
    assert.ok(exampleEnv.split(/\r?\n/).some(line => line.replace(/^#\s*/, '').startsWith(variable + '=')), variable);
  }
});
