import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PROVIDER_INTEGRATIONS } from '../src/desktop/shared/integrations.ts';
import { resolveProviderBrand } from '../src/desktop/shared/provider-brand.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('every integration id resolves to an explicit brand', () => {
  for (const integration of PROVIDER_INTEGRATIONS) {
    assert.notEqual(resolveProviderBrand({ integrationId: integration.id }), undefined, integration.id);
  }
});

test('collector provider names resolve, and agents do not inherit a model logo', () => {
  assert.equal(resolveProviderBrand({ providerName: 'OpenAI' }), 'openai');
  assert.equal(resolveProviderBrand({ providerName: 'Anthropic' }), 'anthropic');
  assert.equal(resolveProviderBrand({ providerName: 'xAI' }), 'xai');
  assert.equal(resolveProviderBrand({ providerName: 'B.AI' }), 'b-ai');
  assert.equal(resolveProviderBrand({ providerName: 'Hermes (runtime)' }), undefined);
  assert.equal(resolveProviderBrand({ modelKey: 'hermes' }), undefined);
  assert.equal(resolveProviderBrand({ modelKey: 'ccusage' }), undefined);
  assert.equal(resolveProviderBrand({ providerName: 'not a provider' }), undefined);
});

test('pricing-catalog aliases resolve only when the source names a known provider', () => {
  const catalog = readFileSync(path.join(appRoot, 'src', 'metrics', 'api-equivalent-cost.ts'), 'utf8');
  const blocks = [...catalog.matchAll(/aliases: \[([^\]]+)\],[\s\S]*?source: '([^']+)'/g)];
  assert.equal(blocks.length >= 10, true);
  const expected = (source: string): string | undefined => {
    if (source.startsWith('Anthropic ')) return 'anthropic';
    if (source.startsWith('OpenAI ')) return 'openai';
    if (source.startsWith('xAI ')) return 'xai';
    if (source.startsWith('DeepSeek ')) return 'deepseek';
    if (source.startsWith('Z.AI ')) return 'zai';
    return undefined;
  };
  for (const block of blocks) {
    const aliases = [...(block[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1] ?? '');
    const source = block[2] ?? '';
    for (const alias of aliases) {
      assert.equal(resolveProviderBrand({ modelKey: alias }), expected(source), alias);
      assert.equal(resolveProviderBrand({ source }), expected(source), source);
    }
  }
});

test('a known model takes precedence over its routing provider and pricing source', () => {
  assert.equal(resolveProviderBrand({ modelKey: 'deepseek-v4.1-flash', providerName: 'xai', source: 'xAI public API pricing' }), 'deepseek');
});

test('explicit integration branding still wins, and an unknown model leaves the provider fallback intact', () => {
  assert.equal(resolveProviderBrand({ integrationId: 'xai', modelKey: 'deepseek-v4.1-flash' }), 'xai');
  assert.equal(resolveProviderBrand({ providerName: 'xai', modelKey: 'unknown' }), 'xai');
});

for (const [modelKey, brand] of [
  ['deepseek-v4.1-flash-uncensored', 'deepseek'],
  ['gemini-4-hydrogen-tiered-high', 'gemini'],
  ['gemini-4-hydrogen-tiered-xhigh', 'gemini'],
  ['gemini-4-hydrogen-high', 'gemini'],
  ['deepseek-r1-distill-qwen-32b', 'deepseek'],
  ['gemini-4-neon-preview', 'gemini'],
  [' GPT-6.2-SOL-HIGH ', 'openai'],
  ['claude-opus-5-5-thinking', 'anthropic'],
  ['grok-4.7-reasoning', 'xai'],
  ['mistral-small-2609', 'mistral'],
  ['glm-5.3-flash-thinking', 'zai'],
] as const) {
  test(`recognizes model brand for ${modelKey}`, () => {
    assert.equal(resolveProviderBrand({ modelKey }), brand);
  });
}

test('brand resolution does not guess from generic or malformed names or an embedded provider name', () => {
  for (const modelKey of ['unknown', 'default', 'constructor', 'deepseek-', 'gemini-default', 'gpt-unknown',
    'claude-unknown', 'grok-preview', 'grok-4 notes', 'my-grok-4', 'mistral-unknown', 'glm-5/other']) {
    assert.equal(resolveProviderBrand({ modelKey }), undefined, modelKey);
  }
  assert.equal(resolveProviderBrand({ integrationId: 'constructor', providerName: 'constructor' }), undefined);
  assert.equal(resolveProviderBrand({ source: 'Notes mention xAI later' }), undefined);
  assert.equal(resolveProviderBrand({ source: 'Xiaomi MiMo V2.6 Flash public API pricing' }), undefined);
  assert.equal(resolveProviderBrand({ modelKey: 'mimo-v2.6-flash' }), undefined);
});
