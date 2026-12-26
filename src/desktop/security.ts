/**
 * Desktop security constants. BrowserWindow preferences, CSP, and navigation
 * policy live here so tests can inspect them without launching Electron.
 */

export const DESKTOP_WEB_PREFERENCES = {
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
  webviewTag: false,
} as const;

export const BROWSER_WINDOW_WEB_PREFERENCES = DESKTOP_WEB_PREFERENCES;

/**
 * Packaged (and only supported) document policy: no eval, no network, no frames.
 * This is what ships, enforced by the packaged HTML document and by the response
 * header the main process applies.
 */
export const DESKTOP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'self'; form-action 'none'";

/** Development server port, kept in sync with the Forge webpack plugin config. */
export const DESKTOP_DEV_SERVER_PORT = 3000;

/**
 * Development document policy. Every directive is the packaged policy except
 * `connect-src`, which admits only the loopback development server and its
 * websocket so hot reload works. It still forbids eval, remote origins, frames
 * and any provider/API connectivity.
 */
export const DESKTOP_DEV_CSP = DESKTOP_CSP.replace(
  "connect-src 'none'",
  `connect-src 'self' ws://localhost:${DESKTOP_DEV_SERVER_PORT}`,
);

/** The document policy for the current run: development policy or packaged policy. */
export const desktopCsp = (mode: { readonly development: boolean }): string =>
  mode.development ? DESKTOP_DEV_CSP : DESKTOP_CSP;

/**
 * Response headers carrying exactly one CSP. Any policy the response already had
 * is dropped, whatever its header casing, so a development server cannot add a
 * second (more permissive) policy alongside the one we enforce.
 */
export const withContentSecurityPolicy = (
  headers: Readonly<Record<string, readonly string[]>> | undefined,
  csp: string,
): Record<string, string[]> => {
  const next: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === 'content-security-policy') continue;
    next[key] = [...value];
  }
  next['Content-Security-Policy'] = [csp];
  return next;
};

/**
 * Rewrites the document policy of a development HTML build only. The packaged
 * build is left untouched, so the shipped document keeps the production policy.
 */
export const applyDevelopmentCsp = (html: string): string =>
  html.replace(/(<meta\s+http-equiv="Content-Security-Policy"\s+content=")[^"]*(")/i, `$1${DESKTOP_DEV_CSP}$2`);

export const shouldAllowNavigation = (url: string, allowedEntry: string): boolean => {
  if (url === allowedEntry) return true;
  try {
    const target = new URL(url);
    const allowed = new URL(allowedEntry);
    if (allowed.protocol === 'file:' || target.protocol === 'file:') return false;
    if (target.protocol !== 'http:') return false;
    return target.host === allowed.host;
  } catch {
    return false;
  }
};
