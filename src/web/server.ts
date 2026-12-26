/**
 * Local-only browser surface for AI Usage Hub.
 *
 * The server binds only to 127.0.0.1, validates Host, exposes no CORS policy,
 * and requires an ephemeral fragment-derived key plus same-origin JSON requests
 * for every mutating operation. No raw backend error text is returned.
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DashboardSnapshotQuery } from '../application/snapshot.ts';
import type { RefreshState } from '../application/runtime.ts';
import {
  INVALID_REQUEST,
  parseSnapshotQuery,
  publicIpcError,
  publicRefreshState,
} from '../desktop/ipc.ts';
import type { DesktopAppInfo } from '../desktop/shared/protocol.ts';
import type { DesktopSettingsV1 } from '../desktop/settings.ts';
import type { CredentialStatus } from '../desktop/credentials.ts';

export const LOCAL_WEB_HOST = '127.0.0.1';
export const LOCAL_WEB_PORT = 4317;
const SESSION_HEADER = 'x-aiuh-session-key';
const MAX_BODY_BYTES = 64 * 1024;
export interface LocalWebRuntime {
  getSnapshot(query: DashboardSnapshotQuery): unknown;
  refreshNow(): Promise<RefreshState>;
  getRefreshState(): RefreshState;
  listHistoricalPins?(): unknown;
  addHistoricalPin?(input: unknown): unknown;
}

export interface LocalWebSettings {
  get(): DesktopSettingsV1;
  update(patch: unknown): Promise<DesktopSettingsV1>;
}

export interface LocalWebCredentials {
  statuses(): readonly CredentialStatus[];
  open(name: unknown): Promise<void>;
  clear(name: unknown): Promise<CredentialStatus>;
}

export interface LocalWebServerOptions {
  readonly bundlePath: string;
  readonly runtime: LocalWebRuntime;
  readonly appInfo: () => DesktopAppInfo;
  readonly settings: LocalWebSettings;
  readonly credentials: LocalWebCredentials;
  readonly openDataFolder: () => Promise<void>;
  readonly port?: number;
}

export interface LocalWebServer {
  readonly url: string;
  close(): Promise<void>;
}
const html =
  '<!doctype html><html lang="en"><head><meta charset="UTF-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>AI Usage Hub</title></head><body><div id="root"></div>' +
  '<script src="/app.js" defer></script></body></html>';

const csp =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "font-src 'self' data:; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-src 'none'; " +
  "frame-ancestors 'none'; base-uri 'self'; form-action 'none'";

const secureHeaders = (response: ServerResponse): void => {
  response.setHeader('Content-Security-Policy', csp);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Cache-Control', 'no-store');
};

const writeText = (response: ServerResponse, status: number, body: string, type: string): void => {
  secureHeaders(response);
  response.statusCode = status;
  response.setHeader('Content-Type', type);
  response.end(body);
};

const writeJson = (response: ServerResponse, status: number, value: unknown): void => {
  writeText(response, status, JSON.stringify(value), 'application/json; charset=utf-8');
};
const readJson = async (request: IncomingMessage): Promise<unknown> => {
  const type = request.headers['content-type'] ?? '';
  if (!type.toLowerCase().startsWith('application/json')) throw new Error(INVALID_REQUEST);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw new Error(INVALID_REQUEST);
    chunks.push(bytes);
  }
  if (size === 0) throw new Error(INVALID_REQUEST);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new Error(INVALID_REQUEST);
  }
};
const snapshotQuery = (url: URL): DashboardSnapshotQuery => {
  const input: Record<string, unknown> = {};
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const agents = url.searchParams.getAll('agent');
  if (from !== null) input['from'] = from;
  if (to !== null) input['to'] = to;
  if (agents.length > 0) input['agents'] = agents;
  return parseSnapshotQuery(input);
};

const isMutation = (method: string | undefined): boolean =>
  method !== undefined && method !== 'GET' && method !== 'HEAD';

const apiError = (response: ServerResponse, error: unknown): void => {
  writeJson(response, 400, { error: publicIpcError(error) });
};
export const startLocalWebServer = async (options: LocalWebServerOptions): Promise<LocalWebServer> => {
  const sessionKey = randomBytes(32).toString('base64url');
  let expectedHost = '';
  let expectedOrigin = '';

  const server = createServer(async (request, response) => {
    try {
      if (request.headers.host !== expectedHost) {
        writeJson(response, 421, { error: 'Operation failed' });
        return;
      }

      const method = request.method ?? 'GET';
      const url = new URL(request.url ?? '/', expectedOrigin);

      if (method === 'GET' && url.pathname === '/') {
        secureHeaders(response);
        response.statusCode = 200;
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(html);
        return;
      }

      if (method === 'GET' && url.pathname === '/app.js') {
        const bundle = await readFile(options.bundlePath);
        secureHeaders(response);
        response.statusCode = 200;
        response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        response.end(bundle);
        return;
      }
      if (!url.pathname.startsWith('/api/')) {
        writeJson(response, 404, { error: 'Not found' });
        return;
      }

      if (request.headers[SESSION_HEADER] !== sessionKey) {
        writeJson(response, 403, { error: 'Operation failed' });
        return;
      }

      if (isMutation(method) && request.headers.origin !== expectedOrigin) {
        writeJson(response, 403, { error: 'Operation failed' });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/snapshot') {
        writeJson(response, 200, options.runtime.getSnapshot(snapshotQuery(url)));
        return;
      }

      if (method === 'POST' && url.pathname === '/api/refresh') {
        writeJson(response, 200, publicRefreshState(await options.runtime.refreshNow()));
        return;
      }

      if (method === 'GET' && url.pathname === '/api/refresh-state') {
        writeJson(response, 200, publicRefreshState(options.runtime.getRefreshState()));
        return;
      }

      if (method === 'GET' && url.pathname === '/api/app-info') {
        writeJson(response, 200, options.appInfo());
        return;
      }
      if (method === 'GET' && url.pathname === '/api/settings') {
        writeJson(response, 200, options.settings.get());
        return;
      }

      if (method === 'PATCH' && url.pathname === '/api/settings') {
        writeJson(response, 200, await options.settings.update(await readJson(request)));
        return;
      }

      if (method === 'GET' && url.pathname === '/api/credentials') {
        writeJson(response, 200, options.credentials.statuses());
        return;
      }

      const credentialOpenMatch = /^\/api\/credentials\/([^/]+)\/open$/.exec(url.pathname);
      if (credentialOpenMatch !== null && method === 'POST') {
        const name = decodeURIComponent(credentialOpenMatch[1] ?? '');
        await options.credentials.open(name);
        secureHeaders(response);
        response.statusCode = 204;
        response.end();
        return;
      }

      const credentialMatch = /^\/api\/credentials\/([^/]+)$/.exec(url.pathname);

      if (credentialMatch !== null && method === 'DELETE') {
        const name = decodeURIComponent(credentialMatch[1] ?? '');
        writeJson(response, 200, await options.credentials.clear(name));
        return;
      }

      if (method === 'GET' && url.pathname === '/api/historical-pins') {
        if (!options.runtime.listHistoricalPins) {
          writeJson(response, 404, {error: 'historical pin management is not available'});
          return;
        }
        writeJson(response, 200, options.runtime.listHistoricalPins());
        return;
      }
      if (method === 'POST' && url.pathname === '/api/historical-pins') {
        if (!options.runtime.addHistoricalPin) {
          writeJson(response, 404, {error: 'historical pin management is not available'});
          return;
        }
        const body = await readJson(request);
        writeJson(response, 200, options.runtime.addHistoricalPin(body));
        return;
      }

      if (method === 'POST' && url.pathname === '/api/open-data-folder') {
        await options.openDataFolder();
        secureHeaders(response);
        response.statusCode = 204;
        response.end();
        return;
      }
      writeJson(response, 404, { error: 'Not found' });
    } catch (error) {
      apiError(response, error);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? LOCAL_WEB_PORT, LOCAL_WEB_HOST, () => resolve());
  });

  const address = server.address() as AddressInfo;
  expectedHost = LOCAL_WEB_HOST + ':' + address.port;
  expectedOrigin = 'http://' + expectedHost;

  return {
    url: expectedOrigin + '/#' + sessionKey,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
};
