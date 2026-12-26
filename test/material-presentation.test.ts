import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts: string[]): string => readFileSync(path.join(appRoot, ...parts), 'utf8');

test('Neon design system uses bundled local fonts, tabular figures, and zero remote URLs', () => {
  const css = read('src', 'desktop', 'renderer', 'styles', 'neon.css');
  const entry = read('src', 'desktop', 'renderer', 'index.tsx');
  const webEntry = read('src', 'web', 'renderer.tsx');
  const theme = read('src', 'desktop', 'renderer', 'neon', 'theme.ts');
  const primitives = read('src', 'desktop', 'renderer', 'neon', 'primitives.tsx');

  assert.match(entry, /@fontsource\/ibm-plex-sans\/latin-400\.css/);
  assert.match(entry, /@fontsource\/ibm-plex-mono\/latin-400\.css/);
  assert.match(webEntry, /@fontsource\/ibm-plex-sans\/latin-400\.css/);
  assert.match(primitives, /tabular-nums/);
  assert.match(theme, /Nocturne/);
  assert.match(theme, /Atelier/);
  assert.equal(/https?:\/\//i.test(css), false);
});

test('Overview and Usage workspaces render disjoint TokenSplitBar without decorative donuts', () => {
  const overview = read('src', 'desktop', 'renderer', 'workspaces', 'OverviewWorkspace.tsx');
  const usage = read('src', 'desktop', 'renderer', 'workspaces', 'UsageWorkspace.tsx');
  assert.match(overview, /TokenSplitBar/);
  assert.match(overview, /ProviderBadge/);
  assert.match(usage, /ComposedChart/);
  assert.equal(overview.includes('<DonutSummary'), false);
});

test('ProviderBadge binds official provider logos via ProviderLogo across workspaces', () => {
  const primitives = read('src', 'desktop', 'renderer', 'neon', 'primitives.tsx');
  const models = read('src', 'desktop', 'renderer', 'workspaces', 'ModelsWorkspace.tsx');
  const providers = read('src', 'desktop', 'renderer', 'workspaces', 'ProvidersWorkspace.tsx');
  const cost = read('src', 'desktop', 'renderer', 'workspaces', 'CostWorkspace.tsx');
  assert.match(primitives, /<ProviderLogo /);
  assert.match(models, /<ProviderBadge /);
  assert.match(providers, /<ProviderBadge /);
  assert.match(cost, /<ProviderBadge /);
});
