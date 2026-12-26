import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BAI_CREDENTIAL_NAME, namedEnvironmentSecretLookup, staticSecretLookup } from '../src/net/secrets.ts';
import { SYNTHETIC_BAI_SECRET } from './helpers/bai.ts';

test('named environment lookup returns only the requested allowed name', () => {
  const lookup = namedEnvironmentSecretLookup([BAI_CREDENTIAL_NAME], {
    [BAI_CREDENTIAL_NAME]: SYNTHETIC_BAI_SECRET,
    OTHER_SECRET: 'should-not-be-visible',
    PATH: 'C:\\Windows',
  });
  assert.equal(lookup(BAI_CREDENTIAL_NAME), SYNTHETIC_BAI_SECRET);
  assert.equal(lookup('OTHER_SECRET'), undefined);
  assert.equal(lookup('PATH'), undefined);
});

test('named environment lookup treats missing and blank values as absent', () => {
  const lookup = namedEnvironmentSecretLookup([BAI_CREDENTIAL_NAME], {
    [BAI_CREDENTIAL_NAME]: '   ',
  });
  assert.equal(lookup(BAI_CREDENTIAL_NAME), undefined);
  const missing = namedEnvironmentSecretLookup([BAI_CREDENTIAL_NAME], {});
  assert.equal(missing(BAI_CREDENTIAL_NAME), undefined);
});

test('static lookup used by tests never enumerates extra names', () => {
  const lookup = staticSecretLookup({ [BAI_CREDENTIAL_NAME]: SYNTHETIC_BAI_SECRET });
  assert.equal(lookup(BAI_CREDENTIAL_NAME), SYNTHETIC_BAI_SECRET);
  assert.equal(lookup('OTHER_SECRET'), undefined);
});
