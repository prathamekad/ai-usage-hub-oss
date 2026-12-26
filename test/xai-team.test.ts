import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveXaiTeam } from '../src/collectors/xai/team.ts';
import {
  TEAM_A,
  TEAM_B,
  ORG_ID,
  deprecatedTeamValidation,
  orgScopedValidation,
  teamScopedValidation,
} from './helpers/xai.ts';

test('team-scoped management key uses scopeId as the team', () => {
  const resolved = resolveXaiTeam(teamScopedValidation(TEAM_A), undefined);
  assert.deepEqual(resolved, { status: 'ok', teamId: TEAM_A, source: 'scopeId' });
});

test('matching configured team id does not conflict with scopeId', () => {
  const resolved = resolveXaiTeam(teamScopedValidation(TEAM_A), TEAM_A);
  assert.equal(resolved.status, 'ok');
  if (resolved.status === 'ok') assert.equal(resolved.teamId, TEAM_A);
});

test('deprecated teamId is a fallback only when scope and scopeId are absent', () => {
  const resolved = resolveXaiTeam(deprecatedTeamValidation(TEAM_A), undefined);
  assert.deepEqual(resolved, { status: 'ok', teamId: TEAM_A, source: 'teamId' });
});

test('organization-scoped key requires an explicit XAI_TEAM_ID and does not use scopeId', () => {
  const missing = resolveXaiTeam(orgScopedValidation(), undefined);
  assert.equal(missing.status, 'error');
  if (missing.status === 'error') assert.equal(missing.code, 'team_id_required');

  const configured = resolveXaiTeam(orgScopedValidation(), TEAM_B);
  assert.deepEqual(configured, { status: 'ok', teamId: TEAM_B, source: 'configured' });
  if (configured.status === 'ok') assert.notEqual(configured.teamId, ORG_ID);
});

test('configured team id conflicting with a team-scoped key fails closed', () => {
  const resolved = resolveXaiTeam(teamScopedValidation(TEAM_A), TEAM_B);
  assert.equal(resolved.status, 'error');
  if (resolved.status === 'error') assert.equal(resolved.code, 'team_id_conflict');
});

test('malformed scope and missing team identity fail closed', () => {
  const unspecified = resolveXaiTeam({ scope: 'SCOPE_UNSPECIFIED', scopeId: TEAM_A }, undefined);
  assert.equal(unspecified.status, 'error');
  if (unspecified.status === 'error') assert.equal(unspecified.code, 'malformed_scope');

  const missing = resolveXaiTeam({ scope: 'SCOPE_TEAM' }, undefined);
  assert.equal(missing.status, 'error');
  if (missing.status === 'error') assert.equal(missing.code, 'missing_team_id');

  const pathTeam = resolveXaiTeam(deprecatedTeamValidation('../evil'), undefined);
  assert.equal(pathTeam.status, 'error');
});
