import assert from 'node:assert/strict';
import test from 'node:test';
import { DESKTOP_CREDENTIAL_NAMES } from '../src/desktop/credentials.ts';
import { PROVIDER_INTEGRATIONS } from '../src/desktop/shared/integrations.ts';

test('supported API integrations map one-to-one onto the current encrypted credential allowlist', () => {
  const supported = PROVIDER_INTEGRATIONS.filter(
    (integration) => integration.kind === 'api' && integration.support === 'supported',
  );
  assert.deepEqual(
    supported.map((integration) => integration.id),
    ['b-ai', 'xai', 'openai', 'anthropic'],
  );

  const credentials = supported
    .map((integration) => integration.credential?.name)
    .filter((name): name is (typeof DESKTOP_CREDENTIAL_NAMES)[number] => name !== undefined);

  assert.equal(new Set(credentials).size, credentials.length);
  assert.deepEqual([...credentials].sort(), [...DESKTOP_CREDENTIAL_NAMES].sort());
});

test('unsupported and future integrations cannot accept a credential in the current build', () => {
  const inactive = PROVIDER_INTEGRATIONS.filter(
    (integration) =>
      integration.support === 'not_supported' ||
      integration.support === 'adapter_required' ||
      integration.support === 'local_detected',
  );
  assert.equal(inactive.every((integration) => integration.credential === undefined), true);
});

test('supported provider capabilities remain lane-specific and source-backed', () => {
  const supported = PROVIDER_INTEGRATIONS.filter(
    (integration) => integration.support === 'supported',
  );
  for (const integration of supported) {
    assert.ok(integration.sourceIds.length > 0, integration.name + ' must declare real collector sources');
    assert.ok(integration.capabilities.length > 0, integration.name + ' must declare at least one capability');
    assert.equal(new Set(integration.capabilities).size, integration.capabilities.length);
    assert.equal(integration.capabilities.includes('local_history'), false);
  }
});

test('local integrations are local-history only and never ask for provider credentials', () => {
  const local = PROVIDER_INTEGRATIONS.filter((integration) => integration.kind === 'local');
  assert.ok(local.length > 0);
  for (const integration of local) {
    assert.deepEqual(integration.capabilities, ['local_history']);
    assert.equal(integration.credential, undefined);
  }
});
