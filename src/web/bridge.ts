import type {
  AiUsageHubBridge,
  CredentialStatus,
  DashboardSnapshot,
  DashboardSnapshotQuery,
  DesktopAppInfo,
  DesktopCredentialName,
  DesktopSettingsPatch,
  DesktopSettingsV1,
  RefreshState,
  SubscriptionSnapshot,
  SubscriptionSnapshotInput,
} from '../desktop/shared/protocol.ts';

const SESSION_STORAGE_KEY = 'aiuh-web-key';

const resolveSessionKey = (): string => {
  const fromFragment = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
  if (/^[A-Za-z0-9_-]{43}$/.test(fromFragment)) {
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, fromFragment);
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    return fromFragment;
  }
  const stored = window.sessionStorage.getItem(SESSION_STORAGE_KEY) ?? '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(stored)) throw new Error('Local web session unavailable');
  return stored;
};

const sessionKey = resolveSessionKey();

const readJson = async <T>(response: Response): Promise<T> => {
  const payload = (await response.json()) as { error?: unknown } | T;
  if (!response.ok) {
    const error =
      typeof payload === 'object' &&
      payload !== null &&
      'error' in payload &&
      typeof (payload as { error?: unknown }).error === 'string'
        ? (payload as { error: string }).error
        : 'Operation failed';
    throw new Error(error);
  }
  return payload as T;
};

const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: {
      Accept: 'application/json',
      'X-AIUH-Session-Key': sessionKey,
      ...(init?.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(init?.headers ?? {}),
    },
  });
  return readJson<T>(response);
};
const applyTheme = (theme: DesktopSettingsV1['theme']): void => {
  // Local Web Mode is intentionally light-first so the browser dashboard keeps
  // the soft-tech visual system even when Windows itself is dark. Users who
  // explicitly choose Dark still get the dark palette.
  document.documentElement.dataset['aiuhTheme'] = theme === 'dark' ? 'dark' : 'light';
};

const snapshotPath = (query?: DashboardSnapshotQuery): string => {
  const params = new URLSearchParams();
  if (query?.from !== undefined) params.set('from', query.from);
  if (query?.to !== undefined) params.set('to', query.to);
  for (const agent of query?.agents ?? []) params.append('agent', agent);
  const suffix = params.toString();
  return suffix.length === 0 ? '/api/snapshot' : '/api/snapshot?' + suffix;
};

export const createWebBridge = (): AiUsageHubBridge => ({
  getSnapshot: (query?: DashboardSnapshotQuery) =>
    request<DashboardSnapshot>(snapshotPath(query)),
  refreshNow: () =>
    request<RefreshState>('/api/refresh', { method: 'POST' }),
  getRefreshState: () =>
    request<RefreshState>('/api/refresh-state'),
  subscribeRefreshState: (listener: (state: RefreshState) => void) => {
    let active = true;
    let previous = '';
    const poll = async (): Promise<void> => {
      try {
        const state = await request<RefreshState>('/api/refresh-state');
        const serialized = JSON.stringify(state);
        if (active && serialized !== previous) {
          previous = serialized;
          listener(state);
        }
      } catch {
        // The App has its own explicit request error paths; polling stays quiet.
      }
    };
    const timer = window.setInterval(() => void poll(), 1000);
    void poll();
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  },
  getAppInfo: () =>
    request<DesktopAppInfo>('/api/app-info'),
  getSettings: async () => {
    const settings = await request<DesktopSettingsV1>('/api/settings');
    applyTheme(settings.theme);
    return settings;
  },
  updateSettings: async (patch: DesktopSettingsPatch) => {
    const settings = await request<DesktopSettingsV1>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    applyTheme(settings.theme);
    return settings;
  },
  getCredentialStatuses: () =>
    request<readonly CredentialStatus[]>('/api/credentials'),
  openCredentialWindow: async (name: DesktopCredentialName) => {
    const response = await fetch('/api/credentials/' + encodeURIComponent(name) + '/open', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'X-AIUH-Session-Key': sessionKey,
      },
    });
    if (!response.ok) await readJson<{ error: string }>(response);
  },
  clearCredential: (name: DesktopCredentialName) =>
    request<CredentialStatus>('/api/credentials/' + encodeURIComponent(name), {
      method: 'DELETE',
    }),
  // Browser preview intentionally cannot write personal subscription records.
  // The native desktop app owns the authenticated IPC and local JSON store.
  getConnectorCatalog: async () => {
    throw new Error('Connector activity is available in the Windows desktop app.');
  },
  getChatGptActivity: async () => {
    throw new Error('ChatGPT import activity is available in the Windows desktop app.');
  },
  importChatGptExport: async (_accountAlias: string) => {
    throw new Error('Use the Windows desktop app to import ChatGPT ZIP files.');
  },
  listApiAccounts: async () => {
    throw new Error('API account profiles are available only in the native desktop app.');
  },
  createApiAccount: async () => {
    throw new Error('Use the native desktop app to create an API account.');
  },
  setApiAccountEnabled: async () => {
    throw new Error('Use the native desktop app to manage API accounts.');
  },
  openApiAccountCredentialWindow: async () => {
    throw new Error('Use the native desktop app to add isolated account credentials.');
  },
  clearApiAccountCredential: async () => {
    throw new Error('Use the native desktop app to clear account credentials.');
  },
  syncApiAccount: async () => {
    throw new Error('Use the native desktop app to sync an API account.');
  },
  getT3CodeGrokActivity: async ()=>({source:'t3code-local' as const,status:'unavailable' as const,
    completedTurns:0,turnsWithoutTokenData:0,models:[],checkedAt:new Date().toISOString()}),
  getModelPricing: async () => ({entries:[],source:'LiteLLM community model cost map',state:'offline' as const}),
  refreshModelPricing: async () => ({entries:[],source:'LiteLLM community model cost map',state:'offline' as const}),
  getExchangeRate: async () => ({
    baseCurrency: 'USD' as const,
    quoteCurrency: 'INR' as const,
    rate: null,
    source: 'Frankfurter API (ECB reference rate)',
    state: 'offline' as const,
  }),
  refreshExchangeRate: async () => ({
    baseCurrency: 'USD' as const,
    quoteCurrency: 'INR' as const,
    rate: null,
    source: 'Frankfurter API (ECB reference rate)',
    state: 'offline' as const,
  }),
  listHistoricalPins: () => request<unknown>('/api/historical-pins'),
  addHistoricalPin: (input: unknown) => request<unknown>('/api/historical-pins', {method: 'POST', body: JSON.stringify(input)}),
  getSubscriptionLedger: async () => {
    throw new Error('Subscription tracking is available only in the Windows desktop app.');
  },
  createSubscriptionProfile: async () => {
    throw new Error('Use the Windows desktop app to add subscriptions.');
  },
  addSubscriptionReading: async () => {
    throw new Error('Use the Windows desktop app to record usage.');
  },
  getSubscriptionSnapshots: async (): Promise<readonly SubscriptionSnapshot[]> => {
    throw new Error('Subscription history is available only in the Windows desktop app.');
  },
  addSubscriptionSnapshot: async (_input: SubscriptionSnapshotInput): Promise<SubscriptionSnapshot> => {
    throw new Error('Use the Windows desktop app to save observations.');
  },
  openDataFolder: async () => {
    await fetch('/api/open-data-folder', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'X-AIUH-Session-Key': sessionKey,
      },
    }).then(async (response) => {
      if (response.ok) return;
      throw new Error((await readJson<{ error: string }>(response)).error);
    });
  },
});
