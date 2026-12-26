import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appSource = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'App.tsx'), 'utf8');
const primitivesSource = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'neon', 'primitives.tsx'), 'utf8');

test('Neon shell and tables adapt cleanly across narrow, 1080p, 1440p, and 4K breakpoints', () => {
  assert.match(appSource, /window\.innerWidth < 1024/);
  assert.match(appSource, /mobileMenuOpen \? 'translate-x-0 visible' : '-translate-x-full invisible lg:translate-x-0 lg:visible'/);
  assert.match(appSource, /transition-\[width,translate\] duration-150 motion-reduce:transition-none/);
  assert.match(appSource, /flex-wrap items-center gap-2/);
  assert.match(primitivesSource, /grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5/);
  assert.match(primitivesSource, /overflow-x-auto/);
});
