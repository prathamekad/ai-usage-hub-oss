import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PROVIDER_INTEGRATIONS } from '../src/desktop/shared/integrations.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const brandSource = readFileSync(
  path.join(appRoot, 'src', 'desktop', 'shared', 'provider-brand.ts'),
  'utf8',
);
const primitivesSource = readFileSync(
  path.join(appRoot, 'src', 'desktop', 'renderer', 'neon', 'primitives.tsx'),
  'utf8',
);
const providersWorkspace = readFileSync(
  path.join(appRoot, 'src', 'desktop', 'renderer', 'workspaces', 'ProvidersWorkspace.tsx'),
  'utf8',
);

test('every current integration has an explicit logo treatment', () => {
  for (const integration of PROVIDER_INTEGRATIONS) {
    assert.equal(brandSource.includes("'" + integration.id + "'"), true, integration.id);
  }
});

test('ProviderBadge delegates logo rendering to shared ProviderLogo and Providers workspace uses ProviderBadge', () => {
  assert.match(primitivesSource, /<ProviderLogo /);
  assert.match(providersWorkspace, /<ProviderBadge /);
});

test('Neon provider identities reserve the same icon slot and use a shared label layout', () => {
  const css = readFileSync(path.join(appRoot, 'src/desktop/renderer/styles/neon.css'), 'utf8');
  const overview = readFileSync(path.join(appRoot, 'src/desktop/renderer/workspaces/OverviewWorkspace.tsx'), 'utf8');
  assert.match(primitivesSource, /className="neon-provider-mark"/);
  assert.match(primitivesSource, /className="neon-provider-name"/);
  assert.match(primitivesSource, /colorMode="inherit"/);
  assert.match(css, /\.neon-provider-mark\s*\{[^}]*flex: 0 0 24px/s);
  assert.match(css, /\.neon-provider-distribution-heading\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\) auto/s);
  assert.match(overview, /className="neon-provider-distribution-heading"/);
});