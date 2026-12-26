/**
 * Diagnostic sanitizer for provider-state collectors.
 *
 * Strips credential-shaped strings and credential-keyword lines before a
 * diagnostic can be persisted. Never a substitute for not putting secrets or
 * raw bodies into diagnostics in the first place.
 */

const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bsk_live_[A-Za-z0-9]+/g,
  /\bsk_test_[A-Za-z0-9]+/g,
  /\bAKIA[A-Z0-9]{8,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]+/g,
  /\bAIza[A-Za-z0-9_-]{8,}/g,
  /\bnpm_[A-Za-z0-9]+/g,
  /\bghp_[A-Za-z0-9]+/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
  /\bBearer\s+\S+/gi,
];

const REDACTED = '«redacted»';

const redactCredentialShapes = (line: string): string => {
  let redacted = line;
  for (const pattern of CREDENTIAL_SHAPES) {
    pattern.lastIndex = 0;
    redacted = redacted.replace(pattern, REDACTED);
  }
  return redacted;
};

export const sanitizeProviderDiagnostic = (text: string, extraSecrets: readonly string[] = [], maxLength = 300): string => {
  let working = text.replace(/\r/g, '');
  for (const secret of extraSecrets) {
    if (secret.length === 0) continue;
    working = working.split(secret).join(REDACTED);
  }
  const collapsed = working
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map(redactCredentialShapes)
    .filter((line) => !/(api[-_]?key|token|secret|password|authorization)/i.test(line))
    .slice(0, 3)
    .join(' | ');
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}…` : collapsed;
};
