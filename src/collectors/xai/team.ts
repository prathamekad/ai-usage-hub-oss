/**
 * xAI Management-key team resolution.
 *
 * Billing endpoints are team-specific. A team-scoped key's `scopeId` is the
 * team. An organization-scoped key requires an explicit non-secret
 * `XAI_TEAM_ID`. Conflicting identities fail closed.
 */

export const XAI_TEAM_ID_NAME = 'XAI_TEAM_ID';

export const SCOPE_TEAM = 'SCOPE_TEAM';
export const SCOPE_ORGANIZATION = 'SCOPE_ORGANIZATION';
export const SCOPE_UNSPECIFIED = 'SCOPE_UNSPECIFIED';

const TEAM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type TeamIdSource = 'scopeId' | 'teamId' | 'configured';

export type TeamResolution =
  | { readonly status: 'ok'; readonly teamId: string; readonly source: TeamIdSource }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export const isWellFormedTeamId = (value: string): boolean => TEAM_ID_PATTERN.test(value);

export const parseConfiguredTeamId = (value: string | undefined): TeamResolution | { status: 'absent' } => {
  if (value === undefined) return { status: 'absent' };
  const trimmed = value.trim();
  if (trimmed.length === 0) return { status: 'absent' };
  if (!isWellFormedTeamId(trimmed)) {
    return { status: 'error', code: 'malformed_team_id', message: 'configured team id is not a well-formed identifier' };
  }
  return { status: 'ok', teamId: trimmed, source: 'configured' };
};

/**
 * Resolve the team to query for billing.
 *
 * `configuredTeamId` is the non-secret `XAI_TEAM_ID` when present. It never
 * silently overrides a conflicting team-scoped `scopeId`.
 */
export const resolveXaiTeam = (validation: unknown, configuredTeamId: string | undefined): TeamResolution => {
  if (!isRecord(validation)) {
    return { status: 'error', code: 'malformed_scope', message: 'management-key validation was not an object' };
  }

  const configured = parseConfiguredTeamId(configuredTeamId);
  if (configured.status === 'error') return configured;

  const scope = nonEmptyString(validation['scope']);
  const scopeId = nonEmptyString(validation['scopeId']);
  const deprecatedTeamId = nonEmptyString(validation['teamId']);

  if (scope !== undefined && scope !== SCOPE_TEAM && scope !== SCOPE_ORGANIZATION) {
    return { status: 'error', code: 'malformed_scope', message: 'management-key scope is not a known team or organization scope' };
  }

  if (scope === SCOPE_ORGANIZATION) {
    if (configured.status === 'absent') {
      return {
        status: 'error',
        code: 'team_id_required',
        message: 'organization-scoped management key requires an explicit XAI_TEAM_ID',
      };
    }
    return configured;
  }

  if (scope === SCOPE_TEAM) {
    if (scopeId === undefined || !isWellFormedTeamId(scopeId)) {
      return { status: 'error', code: 'missing_team_id', message: 'team-scoped management key did not provide a well-formed scopeId' };
    }
    if (configured.status === 'ok' && configured.teamId !== scopeId) {
      return {
        status: 'error',
        code: 'team_id_conflict',
        message: 'configured team id conflicts with the team-scoped management key',
      };
    }
    return { status: 'ok', teamId: scopeId, source: 'scopeId' };
  }

  // No scope field: deprecated teamId is a compatibility fallback only.
  if (scope === undefined && scopeId === undefined) {
    if (deprecatedTeamId !== undefined) {
      if (!isWellFormedTeamId(deprecatedTeamId)) {
        return { status: 'error', code: 'malformed_team_id', message: 'deprecated teamId is not a well-formed identifier' };
      }
      if (configured.status === 'ok' && configured.teamId !== deprecatedTeamId) {
        return {
          status: 'error',
          code: 'team_id_conflict',
          message: 'configured team id conflicts with the management key team',
        };
      }
      return { status: 'ok', teamId: deprecatedTeamId, source: 'teamId' };
    }
    if (configured.status === 'ok') {
      return configured;
    }
    return { status: 'error', code: 'missing_team_id', message: 'management key did not resolve a team id' };
  }

  // Scope absent but scopeId present without a documented scope: do not guess.
  return { status: 'error', code: 'malformed_scope', message: 'management-key scope was missing while scopeId was present' };
};
