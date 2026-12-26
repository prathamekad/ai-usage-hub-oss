import { useState } from 'react';
import { KeyRound, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { PROVIDER_INTEGRATIONS } from '../../shared/integrations.ts';
import type { NeonViewModel } from '../../shared/neon-adapter.ts';
import { formatSystemStamp, formatTokenNumber } from '../../shared/neon-adapter.ts';
import type { CreateApiAccountInput, DisplayDensity } from '../../shared/protocol.ts';
import type { InspectedItem } from '../neon/InspectorDrawer.tsx';
import { DataTable, Panel, ProvenanceBadge, ProviderBadge } from '../neon/primitives.tsx';
import { getDensity, getTheme } from '../neon/theme.ts';

export function AccountsWorkspace({
  vm,
  desktopCapabilitiesAvailable,
  fixtureAccounts = false,
  localMetadataOnly = false,
  isDark,
  density,
  onInspect,
  onFilterByAccount,
  onCreateApiAccount,
  onToggleApiAccount,
  onOpenAccountSecretWindow,
  onClearAccountSecret,
  onSyncAccount,
}: {
  readonly vm: NeonViewModel;
  readonly desktopCapabilitiesAvailable: boolean;
  readonly fixtureAccounts?: boolean;
  readonly localMetadataOnly?: boolean;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
  readonly onInspect: (item: InspectedItem) => void;
  readonly onFilterByAccount?: (accountKey: string) => void;
  readonly onCreateApiAccount?: (input: CreateApiAccountInput) => Promise<void>;
  readonly onToggleApiAccount?: (id: string, enabled: boolean) => Promise<void>;
  readonly onOpenAccountSecretWindow?: (id: string) => Promise<void>;
  readonly onClearAccountSecret?: (id: string) => Promise<void>;
  readonly onSyncAccount?: (id: string) => Promise<void>;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  const [showAddForm, setShowAddForm] = useState(false);
  const [provider, setProvider] = useState<CreateApiAccountInput['provider']>('openai');
  const [alias, setAlias] = useState('');
  const [scopeId, setScopeId] = useState('');
  const [busy, setBusy] = useState(false);

  const handleCreate = async () => {
    if (!onCreateApiAccount || alias.trim().length < 2 || busy) return;
    setBusy(true);
    try {
      await onCreateApiAccount({
        provider,
        alias: alias.trim(),
        ...(!fixtureAccounts && !localMetadataOnly && scopeId.trim() !== '' ? { scopeId: scopeId.trim() } : {}),
      });
      setAlias('');
      setScopeId('');
      setShowAddForm(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={d.sectionGap}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 style={{ color: t.textPrimary }} className="text-sm font-semibold">
            Connected Accounts, Organization Profiles & Isolation
          </h2>
          <p style={{ color: t.textMuted }} className="text-xs mt-0.5">
            {fixtureAccounts ? 'Synthetic account metadata only. Credentials and provider sync are unavailable.' : localMetadataOnly ? 'Local account profiles only. Credentials and provider sync are unavailable.' : 'Each API profile uses its own isolated encrypted storage and SQLite DB without sharing secrets or pooling accounts.'}
          </p>
        </div>
        {desktopCapabilitiesAvailable && onCreateApiAccount && (
          <button
            type="button"
            onClick={() => setShowAddForm((s) => !s)}
            style={{ backgroundColor: t.accent, color: t.onAccent }}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-[5px] hover:opacity-90"
          >
            <Plus className="w-3.5 h-3.5" />
            Add API Profile
          </button>
        )}
      </div>

      {showAddForm && desktopCapabilitiesAvailable && onCreateApiAccount && (
        <Panel title="Register Isolated API Account Profile" isDark={isDark} density={density}>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
            <div>
              <label style={{ color: t.textSecondary }} className="block text-[11px] font-medium mb-1">
                Provider
              </label>
              <select
                value={provider}
                onChange={(e) => setProvider(e.target.value as CreateApiAccountInput['provider'])}
                style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                className="w-full px-2.5 py-1.5 text-xs rounded-[4px] border"
              >
                <option value="openai">OpenAI (Org Admin)</option>
                <option value="anthropic">Anthropic (Org Admin)</option>
                <option value="xai">xAI (Management)</option>
                <option value="b-ai">B.AI</option>
              </select>
            </div>
            <div>
              <label style={{ color: t.textSecondary }} className="block text-[11px] font-medium mb-1">
                Account Label (Personal / Org)
              </label>
              <input
                type="text"
                aria-label="Account Label (Personal / Org)"
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
                placeholder="e.g., Work Organization"
                style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                className="w-full px-2.5 py-1.5 text-xs rounded-[4px] border"
              />
            </div>
            {!fixtureAccounts && !localMetadataOnly && <div>
              <label style={{ color: t.textSecondary }} className="block text-[11px] font-medium mb-1">
                Scope / Team ID (Optional, xAI)
              </label>
              <input
                type="text"
                value={scopeId}
                onChange={(e) => setScopeId(e.target.value)}
                placeholder="Optional scope UUID"
                style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                className="w-full px-2.5 py-1.5 text-xs rounded-[4px] border font-mono"
              />
            </div>}
            <button
              type="button"
              disabled={busy || alias.trim().length < 2}
              onClick={handleCreate}
              style={{ backgroundColor: t.positive, color: '#FAF9F5' }}
              className="px-3 py-1.5 text-xs font-medium rounded-[4px] hover:opacity-90 disabled:opacity-50"
            >
              {busy ? 'Creating…' : 'Create Profile'}
            </button>
          </div>
        </Panel>
      )}

      <Panel
        title={`Isolated API Account Profiles (${vm.accounts.apiAccounts.length})`}
        subtitle={fixtureAccounts ? 'Local fixture metadata without credential or sync access' : localMetadataOnly ? 'No credentials or provider access' : 'Secret management opens in an isolated native window; tokens are synced explicitly per account'}
        isDark={isDark}
        density={density}
        noPad
      >
        <DataTable
          isDark={isDark}
          density={density}
          rows={vm.accounts.apiAccounts}
          rowKey={(r) => r.profile.id}
          onRowClick={(r) => onInspect({ type: 'api_account', data: r })}
          emptyTitle={
            desktopCapabilitiesAvailable
              ? 'No multi-account API profiles registered yet'
              : 'Isolated multi-account management requires the desktop application'
          }
          columns={[
            {
              key: 'alias',
              label: 'Account Alias',
              sortValue: (r) => r.profile.alias,
              render: (r) => (
                <div>
                  <div className="font-medium">{r.profile.alias}</div>
                  <div style={{ color: t.textMuted }} className="text-[10.5px] font-mono">
                    {r.profile.id.slice(0, 8)} · {r.profile.enabled ? 'Enabled' : 'Disabled'}
                  </div>
                </div>
              ),
            },
            {
              key: 'provider',
              label: 'Provider',
              sortValue: (r) => r.profile.provider,
              render: (r) => (
                <ProviderBadge
                  providerKey={r.profile.provider}
                  providerLabel={r.profile.provider.toUpperCase()}
                  brandId={r.profile.provider}
                  isDark={isDark}
                />
              ),
            },
            {
              key: 'auth',
              label: 'Auth Status',
              render: (r) => (
                <ProvenanceBadge
                  status={fixtureAccounts || localMetadataOnly ? 'unknown' : r.credential.configured ? 'healthy' : 'estimated'}
                  label={fixtureAccounts ? 'Credential unavailable' : localMetadataOnly ? 'Credential unavailable' : r.credential.configured ? 'Vault Ready' : 'Key Missing'}
                  isDark={isDark}
                  compact
                />
              ),
            },
            {
              key: 'latestAt',
              label: 'Last Sync',
              render: (r) => (
                <span style={{ color: t.textMuted }} className="font-mono text-[11px]">
                  {r.latestAt ? formatSystemStamp(r.latestAt) : 'Not synced'}
                </span>
              ),
            },
            {
              key: 'actions',
              label: 'Controls',
              sortable: false,
              render: (r) => (
                <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                  {!fixtureAccounts && onOpenAccountSecretWindow && !localMetadataOnly && (
                    <button
                      type="button"
                      onClick={() => onOpenAccountSecretWindow(r.profile.id)}
                      style={{ borderColor: t.border, color: t.textSecondary }}
                      className="px-2 py-1 text-[10.5px] font-mono rounded-[4px] border surface-interactive inline-flex items-center gap-1"
                    >
                      <KeyRound className="w-3 h-3" /> Vault
                    </button>
                  )}
                  {!fixtureAccounts && onSyncAccount && !localMetadataOnly && (
                    <button
                      type="button"
                      disabled={!r.credential.configured || !r.profile.enabled || r.syncInProgress}
                      onClick={() => onSyncAccount(r.profile.id)}
                      style={{ borderColor: t.border, color: t.accentText }}
                      className="px-2 py-1 text-[10.5px] font-mono rounded-[4px] border surface-interactive inline-flex items-center gap-1 disabled:opacity-40"
                    >
                      <RefreshCw className={`w-3 h-3 ${r.syncInProgress ? 'animate-spin' : ''}`} />
                      Sync
                    </button>
                  )}
                  {onToggleApiAccount && (
                    <button
                      type="button"
                      onClick={() => onToggleApiAccount(r.profile.id, !r.profile.enabled)}
                      style={{ borderColor: t.border, color: t.textSecondary }}
                      className="px-2 py-1 text-[10.5px] font-mono rounded-[4px] border surface-interactive"
                    >
                      {r.profile.enabled ? 'Disable' : 'Enable'}
                    </button>
                  )}
                  {!fixtureAccounts && onClearAccountSecret && !localMetadataOnly && r.credential.configured && (
                    <button
                      type="button"
                      onClick={() => onClearAccountSecret(r.profile.id)}
                      style={{ borderColor: t.border, color: t.danger }}
                      className="px-2 py-1 text-[10.5px] font-mono rounded-[4px] border surface-interactive inline-flex items-center gap-1"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                </div>
              ),
            },
          ]}
        />
      </Panel>

      <div className={`grid grid-cols-1 xl:grid-cols-2 ${d.gridGap}`}>
        {!fixtureAccounts && !localMetadataOnly && <Panel
          title="Default Integration Vault Status"
          subtitle="Primary provider integration slots managed via Settings"
          isDark={isDark}
          density={density}
        >
          <div className="space-y-2 text-xs font-mono">
            {vm.accounts.legacyCredentials.length === 0 ? (
              <div style={{ color: t.textMuted }}>No vault status slots available in web mode.</div>
            ) : (
              vm.accounts.legacyCredentials.map((cred) => {
                const meta = PROVIDER_INTEGRATIONS.find((i) => i.credential?.name === cred.name);
                return (
                <div
                  key={cred.name}
                  style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                  className="px-3 py-2 rounded-[4px] border flex items-center justify-between gap-2"
                >
                  <span>{meta ? `${meta.name} (${meta.credential?.label})` : cred.name}</span>
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-3.5 h-3.5" style={{ color: cred.configured ? t.positive : t.textMuted }} />
                    <ProvenanceBadge
                      status={cred.configured ? 'healthy' : 'unknown'}
                      label={cred.configured ? cred.source : 'missing'}
                      isDark={isDark}
                      compact
                    />
                  </div>
                </div>
                );
              })
            )}
          </div>
        </Panel>}

        <Panel
          title="Detected Local Harness Profiles"
          subtitle="Account tags recorded by local coding-agent state databases"
          isDark={isDark}
          density={density}
        >
          <div className="space-y-2 text-xs font-mono">
            {vm.accounts.detectedCliAccounts.length === 0 ? (
              <div style={{ color: t.textMuted }}>No explicit account identifiers emitted in current range.</div>
            ) : (
              vm.accounts.detectedCliAccounts.map((acc) => (
                <div
                  key={acc.filterKey}
                  style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                  className="px-3 py-2 rounded-[4px] border flex items-center justify-between gap-2"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span style={{ color: t.textPrimary }} className="font-medium">
                        {acc.account}
                      </span>
                      <ProvenanceBadge
                        status={acc.kind === 'unattributed' ? 'unknown' : acc.kind === 'personal' ? 'local' : 'verified'}
                        label={acc.kind === 'unattributed' ? 'Unattributed' : acc.kind === 'personal' ? 'Personal' : 'Profile'}
                        isDark={isDark}
                        compact
                      />
                    </div>
                    <div style={{ color: t.textMuted }} className="text-[10.5px]">
                      {acc.agents.join(', ')} · {acc.observations} obs
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span>{acc.tokens !== null ? `${formatTokenNumber(acc.tokens)} tok` : '—'}</span>
                    {onFilterByAccount && (
                      <button
                        type="button"
                        onClick={() => onFilterByAccount(acc.filterKey)}
                        style={{ borderColor: t.border, color: t.accentText }}
                        className="px-2 py-0.5 text-[10px] rounded-[3px] border surface-interactive"
                      >
                        Filter Slice
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </Panel>
      </div>
    </div>
  );
}
