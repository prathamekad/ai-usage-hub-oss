import { RefreshCw } from 'lucide-react';
import { refreshActionDisabled, refreshActionLabel } from '../../shared/common.ts';
import type { NeonViewModel } from '../../shared/neon-adapter.ts';
import { formatSystemStamp, formatTokenNumber } from '../../shared/neon-adapter.ts';
import type { DisplayDensity, RefreshState } from '../../shared/protocol.ts';
import type { InspectedItem } from '../neon/InspectorDrawer.tsx';
import { DataTable, MetricRibbon, Panel, ProvenanceBadge } from '../neon/primitives.tsx';
import { getDensity, getTheme } from '../neon/theme.ts';
import { previewCollectorScope } from '../../shared/preview-health.ts';

export function CollectorsWorkspace({
  vm,
  refreshState,
  busy,
  offline,
  nativePreview = false,
  isDark,
  density,
  onRefreshNow,
  onInspect,
}: {
  readonly vm: NeonViewModel;
  readonly refreshState: RefreshState;
  readonly busy: boolean;
  readonly offline: boolean;
  readonly nativePreview?: boolean;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
  readonly onRefreshNow: () => void;
  readonly onInspect: (item: InspectedItem) => void;
}) {
  const t = getTheme(isDark);
  const scope = nativePreview ? previewCollectorScope(vm.collectors.items) : null;
  const d = getDensity(density);
  const disabled = refreshActionDisabled({ busy, refreshStatus: refreshState.status });
  const hermesDiagnostics = vm.collectors.items.find(r => r.catalog.id === 'hermes-statedb')?.diagnostics ?? [];
  const ledgerDiagnostics = hermesDiagnostics.filter(r => r.code.startsWith('hermes_ledger_') || r.code === 'hermes_perf_cache');
  const auxiliaryDiagnostics = hermesDiagnostics.filter(r => r.code === 'hermes_auxiliary_task');

  const statusBadge = (status: string) => {
    if (status === 'ok' || status === 'empty') return 'healthy' as const;
    if (status === 'partial') return 'partial' as const;
    if (status === 'error') return 'error' as const;
    if (status === 'stale') return 'stale' as const;
    return 'unavailable' as const;
  };

  return (
    <div className={d.sectionGap}>
      <MetricRibbon
        isDark={isDark}
        density={density}
        items={[
          {
            label: scope ? 'Local sources reporting' : 'Healthy Collectors',
            value: scope ? `${scope.healthy+scope.partial} / ${scope.active.length}` : `${vm.collectors.healthyCount} / ${vm.collectors.total}`,
            subtext: scope ? String(scope.healthy)+' clean / '+String(scope.partial)+' partial' : 'Status ok or clean empty',
            provenance: scope ? (scope.partial||scope.failed?'partial':'healthy') : vm.collectors.degradedCount === 0 ? 'healthy' : 'partial',
          },
          {
            label: scope ? 'Coverage warnings' : 'Degraded / Stale / Error',
            value: `${scope ? scope.partial : vm.collectors.degradedCount}`,
            subtext: scope ? 'Reporting with incomplete evidence' : 'Partial, stale, or failed runs',
            accentColor: scope ? (scope.partial?t.warning:t.positive) : vm.collectors.degradedCount > 0 ? t.danger : t.positive,
            provenance: scope ? (scope.partial?'partial':'healthy') : vm.collectors.degradedCount > 0 ? 'stale' : 'healthy',
          },
          {
            label: scope ? 'Local failures / stale' : 'Unavailable Sources',
            value: `${scope ? scope.failed : vm.collectors.unavailableCount}`,
            subtext: scope ? String(scope.outside)+' outside active local scope' : 'Inactive, unsupported, offline, or unrun',
            provenance: scope ? (scope.failed?'error':'healthy') : 'unavailable',
          },
          {
            label: scope ? 'Snapshot refresh' : 'Engine Sync State',
            value: refreshState.status.toUpperCase(),
            subtext: refreshState.finishedAt ? formatSystemStamp(refreshState.finishedAt) : 'No manual refresh yet',
            provenance: refreshState.status === 'error' ? 'error' : 'local',
          },
        ]}
      />

      {scope && <Panel title="Local collection coverage" subtitle="Refresh checks supported local sources only; no provider API polling or account changes." isDark={isDark} density={density}>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {scope.active.map(r=><div key={r.catalog.id} className="rounded border p-3 space-y-2" style={{borderColor:t.borderSubtle}}>
            <div className="flex items-center justify-between gap-2"><span className="font-medium text-xs">{r.catalog.name}</span><ProvenanceBadge status={statusBadge(r.status)} label={r.status.toUpperCase()} isDark={isDark} compact/></div>
            <div className="font-mono text-lg font-semibold">{formatTokenNumber(r.records)} <span className="text-xs" style={{color:t.textMuted}}>records</span></div>
            <div className="text-xs" style={{color:t.textSecondary}}>{r.latestFinishedAt?formatSystemStamp(r.latestFinishedAt):'Not collected yet'}</div>
            {r.diagnostics.filter(d=>['hermes_model_reconciliation','agy_native_coverage','agy_unverified_generation','hermes_auth_pool_read'].includes(d.code)).map((d,i)=><div key={i} className="text-xs leading-relaxed" style={{color:d.level==='warn'?t.warning:t.textSecondary}}>{d.message}</div>)}
          </div>)}
        </div>
        <div className="mt-3 text-xs leading-relaxed" style={{color:t.textMuted}}>{scope.outside} other registry sources are not part of active local refresh. {!scope.optionalConnected?'Antigravity numerical quota is not connected; token usage and Hermes account status are not numerical quota. ':''}See the complete registry below for historical, unsupported and unconfigured integrations.</div>
      </Panel>}
      {ledgerDiagnostics.length > 0 && <Panel title="Hermes Incremental Usage Ledger" subtitle="Observed counter changes only; never a retrospective estimate or an addition to headline totals" isDark={isDark} density={density}>
        <div className="space-y-2">
          {ledgerDiagnostics.map((r,i)=><div key={r.code+i} style={{color:r.level==='warn'?t.warning:t.textSecondary}} className="text-xs leading-relaxed">{r.message}</div>)}
        </div>
      </Panel>}
      {auxiliaryDiagnostics.length > 0 && <Panel title="Hermes Auxiliary Usage" subtitle="Cumulative task-specific counters, separate from primary session accounting" isDark={isDark} density={density}>
        <div className="space-y-2">
          {auxiliaryDiagnostics.map((r,i)=><div key={r.code+i} style={{color:t.textSecondary}} className="text-xs font-mono leading-relaxed">{r.message}</div>)}
        </div>
      </Panel>}
      <Panel
        title={`Production Collector Registry (${vm.collectors.total} Sources)`}
        subtitle={scope ? "Complete registry, including sources outside active local refresh; historical status is not a fresh result." : "Safe manual refresh and recorded diagnostics; failed or partial sources never show healthy"}
        isDark={isDark}
        density={density}
        rightAction={
          <button
            type="button"
            disabled={disabled}
            onClick={onRefreshNow}
            style={{ backgroundColor: t.accent, color: t.onAccent }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[5px] hover:opacity-90 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${disabled ? 'animate-spin' : ''}`} />
            {refreshActionLabel({ busy, refreshStatus: refreshState.status })}
          </button>
        }
        noPad
      >
        <DataTable
          isDark={isDark}
          density={density}
          rows={vm.collectors.items}
          rowKey={(r) => r.catalog.id}
          onRowClick={(r) => onInspect({ type: 'collector', data: r })}
          columns={[
            {
              key: 'name',
              label: 'Collector',
              sortValue: (r) => r.catalog.name,
              render: (r) => (
                <div>
                  <div className="font-medium">{r.catalog.name}</div>
                  <div style={{ color: t.textMuted }} className="text-[10.5px] font-mono">
                    {r.catalog.id} · {r.catalog.mechanism}
                  </div>
                </div>
              ),
            },
            {
              key: 'lane',
              label: 'Data Lane',
              sortValue: (r) => r.catalog.lane,
              render: (r) => (
                <span style={{ color: t.textSecondary }} className="font-mono text-[11px]">
                  {r.catalog.lane}
                </span>
              ),
            },
            {
              key: 'status',
              label: 'Health',
              render: (r) => (
                <ProvenanceBadge
                  status={statusBadge(r.status)}
                  label={offline && r.catalog.networkRequired ? 'OFFLINE' : r.status === 'inactive' ? 'Inactive — no local source' : r.status.toUpperCase()}
                  isDark={isDark}
                  compact
                />
              ),
            },
            {
              key: 'records',
              label: 'Records',
              align: 'right',
              render: (r) => <span className="font-mono">{formatTokenNumber(r.records)}</span>,
            },
            {
              key: 'latestFinishedAt',
              label: 'Last Completed',
              align: 'right',
              sortValue: (r) => r.latestFinishedAt ?? '',
              render: (r) => (
                <span style={{ color: t.textMuted }} className="font-mono text-[11px]">
                  {r.latestFinishedAt ? formatSystemStamp(r.latestFinishedAt) : 'Never'}
                </span>
              ),
            },
            {
              key: 'diagnostics',
              label: 'Diagnostics',
              align: 'right',
              sortValue: (r) => r.diagnostics.length,
              render: (r) => (
                <span
                  style={{ color: r.diagnostics.length > 0 ? t.warning : t.textMuted }}
                  className="font-mono text-[11px]"
                >
                  {r.diagnostics.length > 0 ? `${r.diagnostics.length} note(s)` : 'Clean'}
                </span>
              ),
            },
          ]}
        />
      </Panel>
    </div>
  );
}
