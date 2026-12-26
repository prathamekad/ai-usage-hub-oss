import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Database, Filter, RotateCcw } from 'lucide-react';
import { compactCountField } from '../../shared/common.ts';
import type { Metric } from '../../shared/common.ts';
import { formatCredits } from '../../shared/neon-adapter.ts';
import type { DisplayDensity } from '../../shared/protocol.ts';
import { resolveProviderBrand, type ProviderBrandId } from '../../shared/provider-brand.ts';
import { ProviderLogo } from '../components/ProviderLogo.tsx';
import { getDensity, getProviderColor, getTheme } from './theme.ts';

export function BrandMark({ accent }: { readonly accent: string }) {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true" className="shrink-0">
      <rect x="1.5" y="1.5" width="17" height="17" rx="4" stroke={accent} strokeWidth="1.4" />
      <rect x="5" y="10.5" width="2.2" height="4.5" rx="0.8" fill={accent} fillOpacity="0.65" />
      <rect x="8.9" y="6.5" width="2.2" height="8.5" rx="0.8" fill={accent} />
      <rect x="12.8" y="8.5" width="2.2" height="6.5" rx="0.8" fill={accent} fillOpacity="0.8" />
    </svg>
  );
}

export type ProvenanceStatus =
  | 'verified'
  | 'healthy'
  | 'ok'
  | 'estimated'
  | 'partial'
  | 'stale'
  | 'error'
  | 'unavailable'
  | 'unknown'
  | 'local'
  | 'manual';

export function ProvenanceBadge({
  status,
  label,
  isDark,
  title,
  compact = false,
}: {
  readonly status: ProvenanceStatus;
  readonly label?: string;
  readonly isDark: boolean;
  readonly title?: string;
  readonly compact?: boolean;
}) {
  const t = getTheme(isDark);
  const map: Record<ProvenanceStatus, { bg: string; color: string; dot: string; label: string }> = {
    verified: { bg: t.positiveSoft, color: t.positive, dot: t.positive, label: 'Verified' },
    healthy: { bg: t.positiveSoft, color: t.positive, dot: t.positive, label: 'Healthy' },
    ok: { bg: t.positiveSoft, color: t.positive, dot: t.positive, label: 'OK' },
    estimated: { bg: t.warningSoft, color: t.warning, dot: t.warning, label: 'Estimated' },
    partial: { bg: t.warningSoft, color: t.warning, dot: t.warning, label: 'Partial' },
    stale: { bg: t.dangerSoft, color: t.danger, dot: t.danger, label: 'Stale' },
    error: { bg: t.dangerSoft, color: t.danger, dot: t.danger, label: 'Error' },
    unavailable: {
      bg: isDark ? 'rgba(164,161,154,0.12)' : 'rgba(88,85,78,0.09)',
      color: t.textSecondary,
      dot: t.textMuted,
      label: 'Unavailable',
    },
    unknown: {
      bg: isDark ? 'rgba(164,161,154,0.12)' : 'rgba(88,85,78,0.09)',
      color: t.textSecondary,
      dot: t.textMuted,
      label: 'Unknown',
    },
    local: { bg: t.accentSoft, color: t.accentText, dot: t.accent, label: 'Local SQLite' },
    manual: { bg: t.violetSoft, color: t.violet, dot: t.violet, label: 'Manual' },
  };
  const cfg = map[status] ?? map.unknown;

  return (
    <span
      title={title}
      style={{
        backgroundColor: cfg.bg,
        color: cfg.color,
        borderColor: `${cfg.dot}35`,
      }}
      className={`neon-provenance inline-flex items-center gap-1.5 font-mono uppercase tracking-[0.06em] rounded-[3px] border leading-none select-none shrink-0 ${
        compact ? 'px-1.5 py-[3px] text-[9.5px]' : 'px-2 py-[3.5px] text-[10px]'
      }`}
    >
      <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: cfg.dot }} />
      {label ?? cfg.label}
    </span>
  );
}

export function ProviderBadge({
  providerKey,
  providerLabel,
  brandId,
  modelKey,
  isDark,
  compact = false,
}: {
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly brandId?: ProviderBrandId;
  readonly modelKey?: string;
  readonly isDark: boolean;
  readonly compact?: boolean;
}) {
  const t = getTheme(isDark);
  const color = getProviderColor(providerKey, t);
  const hasModelBrand = resolveProviderBrand({ modelKey }) !== undefined;
  const hasLogo = hasModelBrand || brandId !== undefined;
  return (
    <span
      className="neon-provider-badge"
      data-compact={compact ? 'true' : 'false'}
      title={providerLabel}
      style={{ color: t.textPrimary }}
    >
      <span className="neon-provider-mark" style={{ color }} aria-hidden="true">
        {hasLogo ? (
          <ProviderLogo integrationId={hasModelBrand ? undefined : brandId} modelKey={modelKey} providerName={providerLabel} name={providerLabel} size="sm" colorMode="inherit" />
        ) : (
          <span className="neon-provider-dot" />
        )}
      </span>
      {(!compact || !hasLogo) && <span className="neon-provider-name">{providerLabel}</span>}
    </span>
  );
}

export function Panel({
  title,
  subtitle,
  rightAction,
  children,
  isDark,
  density = 'comfortable',
  className = '',
  noPad = false,
}: {
  readonly title?: string;
  readonly subtitle?: string;
  readonly rightAction?: ReactNode;
  readonly children: ReactNode;
  readonly isDark: boolean;
  readonly density?: DisplayDensity;
  readonly className?: string;
  readonly noPad?: boolean;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  return (
    <section
      style={{
        backgroundColor: t.surface,
        borderColor: t.border,
      }}
      className={`neon-panel border rounded-[6px] flex flex-col min-w-0 ${className}`}
    >
      {(title || rightAction) && (
        <header
          style={{ borderColor: t.borderSubtle }}
          className={`neon-panel-heading ${d.panelHeaderPad} border-b flex flex-wrap items-center justify-between gap-x-3 gap-y-2 shrink-0`}
        >
          <div className="min-w-0">
            {title && (
              <h3 style={{ color: t.textPrimary }} className={`${d.titleSize} font-semibold tracking-[0.02em]`}>
                {title}
              </h3>
            )}
            {subtitle && (
              <p style={{ color: t.textMuted }} className="text-[11px] mt-0.5 leading-snug">
                {subtitle}
              </p>
            )}
          </div>
          {rightAction && <div className="shrink-0 flex items-center gap-2">{rightAction}</div>}
        </header>
      )}
      <div className={noPad ? 'flex-1 min-h-0' : `${d.panelBodyPad} flex-1 min-h-0`}>{children}</div>
    </section>
  );
}

export interface MetricRibbonItem {
  readonly label: string;
  readonly value: string;
  readonly subtext?: string;
  readonly detail?: string;
  readonly provenance?: ProvenanceStatus;
  readonly provenanceLabel?: string;
  readonly provenanceTitle?: string;
  readonly accentBar?: string;
  readonly accentColor?: string;
  readonly deltaBadge?: ReactNode;
  readonly onClick?: () => void;
}

export function MetricRibbon({
  items,
  isDark,
  density = 'comfortable',
}: {
  readonly items: readonly MetricRibbonItem[];
  readonly isDark: boolean;
  readonly density?: DisplayDensity;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  const colsClass =
    items.length === 3
      ? 'grid-cols-1 md:grid-cols-3'
      : items.length === 4
        ? 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-4'
        : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5';

  return (
    <div
      style={{
        backgroundColor: t.surface,
        borderColor: t.border,
      }}
      className={`neon-metric-ribbon border rounded-[6px] overflow-hidden grid ${colsClass}`}
    >
      {items.map((item, idx) => {
        const Cell = item.onClick ? 'button' : 'div';
        return (
          <Cell
            key={item.label}
            {...(item.onClick ? { type: 'button', onClick: item.onClick } as const : {})}
            style={{ borderColor: t.borderSubtle }}
            className={`neon-metric-cell ${d.kpiPad} relative flex flex-col justify-start min-w-0 text-left transition-colors border-b sm:border-b-0 sm:border-r last:border-r-0 last:border-b-0 ${item.onClick ? 'kpi-interactive' : ''}`}
            data-idx={idx}
            data-missing={item.provenance === 'unavailable' || item.provenance === 'unknown' || undefined}
          >
            {item.accentBar && <span className="neon-metric-accent absolute top-0 inset-x-0 h-[2px] opacity-75" style={{ backgroundColor: item.accentBar }} />}
            <span className="neon-metric-heading flex items-center justify-between gap-2 mb-1.5 w-full">
              <span style={{ color: t.textSecondary }} className="neon-metric-label text-[10.5px] font-medium uppercase tracking-[0.06em] text-ellipsis-1">
                {item.label}
              </span>
              {item.provenance && <ProvenanceBadge status={item.provenance} label={item.provenanceLabel} isDark={isDark} title={item.provenanceTitle} compact />}
            </span>
            <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1 my-0.5">
              <span style={{ color: item.accentColor || t.textPrimary }} className={`neon-metric-value ${d.kpiValueClass} font-semibold font-mono tabular-nums tracking-[-0.02em] leading-none`}>
                {item.value}
              </span>
              {item.deltaBadge && <span className="shrink-0">{item.deltaBadge}</span>}
            </span>
            {item.subtext && <span style={{ color: t.textMuted }} title={item.subtext} className="neon-metric-note block text-[11px] mt-1.5 text-ellipsis-1 font-mono leading-snug max-w-full">{item.subtext}</span>}
            {item.detail && <span title={item.detail} style={{ color: t.textMuted }} className="neon-metric-note block text-[10px] mt-0.5 font-mono leading-snug text-ellipsis-1 max-w-full">{item.detail}</span>}
          </Cell>
        );
      })}
    </div>
  );
}

/** Credits are a separate unit, so they get their own lane instead of a cell beside token or currency totals. */
export function CreditsLane({
  credits,
  isDark,
  estimate,
}: {
  readonly credits: Metric<number>;
  readonly isDark: boolean;
  /** Opt-in credit-derived USD, already formatted; shown with its provenance badge. */
  readonly estimate?: { readonly valueText: string; readonly label: string; readonly note: string };
}) {
  const text = formatCredits(credits);
  if (text === null) return null;
  const t = getTheme(isDark);
  return (
    <section
      aria-label="Kiro credits"
      style={{ backgroundColor: t.surface, borderColor: t.border, color: t.textSecondary }}
      className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-[6px] border px-4 py-2.5 text-xs"
    >
      <span className="text-[10.5px] font-medium uppercase tracking-[0.06em]">Kiro credits</span>
      <span style={{ color: t.textPrimary }} className="font-mono text-sm font-semibold tabular-nums">{text}</span>
      {estimate ? (
        <>
          <KiroCreditEstimateValue valueText={estimate.valueText} label={estimate.label} title={estimate.note} isDark={isDark} />
          <span>{estimate.note}</span>
        </>
      ) : (
        <span>Not converted to money and not included in token or cost totals.</span>
      )}
    </section>
  );
}

/** A credit-derived USD figure never appears without its provenance badge. */
export function KiroCreditEstimateValue({
  valueText,
  label,
  title,
  isDark,
}: {
  readonly valueText: string;
  readonly label: string;
  readonly title?: string;
  readonly isDark: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="font-semibold">~{valueText}</span>
      <ProvenanceBadge status="estimated" label={label} title={title} isDark={isDark} compact />
    </span>
  );
}

export interface TokenSplitMetrics {
  readonly input: Metric<number>;
  readonly cacheRead: Metric<number>;
  readonly cacheWrite: Metric<number>;
  readonly output: Metric<number>;
  readonly reasoning: Metric<number>;
  readonly total: Metric<number>;
}

export function TokenSplitBar({
  metrics,
  isDark,
  density = 'comfortable',
  showLegend = true,
  narrowLegend = false,
}: {
  readonly metrics: TokenSplitMetrics;
  readonly isDark: boolean;
  readonly density?: DisplayDensity;
  readonly showLegend?: boolean;
  readonly narrowLegend?: boolean;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  const numericVal = (m: Metric<number>): number => (m.state === 'known' ? m.value : 0);

  const segments = [
    { key: 'input', label: 'Uncached Input', metric: metrics.input, value: numericVal(metrics.input), color: t.tokens.inputUncached },
    { key: 'cacheRead', label: 'Cache Read (Hit)', metric: metrics.cacheRead, value: numericVal(metrics.cacheRead), color: t.tokens.cacheRead },
    { key: 'cacheWrite', label: 'Cache Write', metric: metrics.cacheWrite, value: numericVal(metrics.cacheWrite), color: t.tokens.cacheWrite },
    { key: 'output', label: 'Visible Output', metric: metrics.output, value: numericVal(metrics.output), color: t.tokens.outputVisible },
    { key: 'reasoning', label: 'Reasoning', metric: metrics.reasoning, value: numericVal(metrics.reasoning), color: t.tokens.reasoning },
  ];

  const knownSum = segments.reduce((sum, s) => sum + s.value, 0);
  const totalDenom = metrics.total.state === 'known' && metrics.total.value > 0 ? metrics.total.value : knownSum > 0 ? knownSum : 1;

  return (
    <div className={d.isAnalyst ? 'space-y-2' : 'space-y-3'}>
      <div style={{ backgroundColor: t.trackBg }} className={`${d.isAnalyst ? 'h-2' : 'h-2.5'} w-full rounded-[3px] overflow-hidden flex`}>
        {segments.map((seg) => {
          const pct = (seg.value / totalDenom) * 100;
          if (pct <= 0) return null;
          return (
            <div
              key={seg.key}
              style={{
                width: `${pct}%`,
                backgroundColor: seg.color,
                borderRightColor: t.surface,
              }}
              title={`${seg.label}: ${compactCountField(seg.metric).text} (${pct.toFixed(1)}%)`}
              className="h-full transition-all duration-300 border-r last:border-r-0"
            />
          );
        })}
      </div>

      {showLegend && (
        <div className={narrowLegend ? 'grid grid-cols-2 sm:grid-cols-3 gap-2' : 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2'}>
          {segments.map((seg) => {
            const isKnown = seg.metric.state === 'known';
            const pct = isKnown && totalDenom > 0 ? (seg.value / totalDenom) * 100 : null;
            return (
              <div
                key={seg.key}
                style={{
                  backgroundColor: t.surfaceSubtle,
                  borderColor: t.borderSubtle,
                }}
                className={`border rounded-[4px] ${d.isAnalyst ? 'px-2.5 py-1.5' : 'px-3 py-2'} min-w-0`}
              >
                <div className="flex items-center gap-1.5 mb-1">
                  <span className="w-2 h-2 rounded-[2px] shrink-0" style={{ backgroundColor: seg.color }} />
                  <span style={{ color: t.textSecondary }} className="text-[10.5px] text-ellipsis-1">
                    {seg.label}
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-1 font-mono tabular-nums">
                  <span style={{ color: t.textPrimary }} className="text-[12.5px] font-semibold">
                    {isKnown ? compactCountField(seg.metric).text : '—'}
                  </span>
                  <span style={{ color: t.textMuted }} className="text-[10.5px]">
                    {pct !== null ? `${pct.toFixed(1)}%` : 'UNAVAIL'}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface TooltipPayloadEntry {
  readonly color?: string;
  readonly fill?: string;
  readonly name?: string;
  readonly value?: number | string | null;
}

export function ChartTooltip({
  active,
  payload,
  label,
  isDark,
  formatter,
}: {
  readonly active?: boolean;
  readonly payload?: readonly TooltipPayloadEntry[];
  readonly label?: string | number;
  readonly isDark: boolean;
  readonly formatter?: (value: number | string | null | undefined, name?: string) => string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const t = getTheme(isDark);
  return (
    <div
      className="neon-chart-tooltip px-3 py-2.5 rounded-[5px] border text-xs"
      style={{
        backgroundColor: t.tooltipBg,
        borderColor: t.tooltipBorder,
        boxShadow: isDark ? '0 8px 24px rgba(0,0,0,0.35)' : '0 8px 24px rgba(34,33,30,0.09)',
      }}
    >
      <div
        style={{ borderColor: t.borderSubtle, color: t.textPrimary }}
        className="font-mono text-[11px] font-semibold pb-1.5 mb-1.5 border-b"
      >
        {label}
      </div>
      <div className="space-y-1.5">
        {payload.map((entry, idx) => (
          <div key={idx} className="flex items-center justify-between gap-5 font-mono tabular-nums">
            <span className="flex items-center gap-2 text-[11px]" style={{ color: t.textSecondary }}>
              <span className="w-2 h-2 rounded-[2px] shrink-0" style={{ backgroundColor: entry.color || entry.fill }} />
              {entry.name}
            </span>
            <span style={{ color: t.textPrimary }} className="text-[11px] font-semibold">
              {entry.value == null ? 'Unavailable' : formatter ? formatter(entry.value, entry.name) : entry.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export interface DataTableColumn<T> {
  readonly key: string;
  readonly label: string;
  readonly align?: 'left' | 'right';
  readonly sortable?: boolean;
  readonly sortValue?: (row: T) => string | number | null | undefined;
  readonly render?: (row: T) => ReactNode;
}

export function DataTable<T extends object>({
  columns,
  rows,
  rowKey,
  defaultSortKey,
  defaultSortDir = 'desc',
  onRowClick,
  rowActionColumn,
  paginationScope,
  tableLabel,
  isDark,
  density = 'comfortable',
  emptyTitle = 'No matching telemetry records',
  emptyAction,
}: {
  readonly columns: readonly DataTableColumn<T>[];
  readonly rows: readonly T[];
  readonly rowKey: (row: T, index: number) => string;
  readonly defaultSortKey?: string;
  readonly defaultSortDir?: 'asc' | 'desc';
  readonly onRowClick?: (row: T) => void;
  /** Column whose existing text is the inspect button's accessible name. */
  readonly rowActionColumn?: string;
  readonly paginationScope?: string;
  readonly tableLabel?: string;
  readonly isDark: boolean;
  readonly density?: DisplayDensity;
  readonly emptyTitle?: string;
  readonly emptyAction?: ReactNode;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  const [sortKey, setSortKey] = useState<string | undefined>(defaultSortKey);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>(defaultSortDir);
  const [pageSize, setPageSize] = useState(50);
  const scope = paginationScope ?? rows;
  const [paging, setPaging] = useState({ scope, page: 0 });
  const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  const page = paging.scope === scope ? Math.min(paging.page, lastPage) : 0;
  if (paging.scope !== scope || paging.page !== page) {
    setPaging({ scope, page });
  }
  const firstIndex = page * pageSize;
  const end = Math.min(firstIndex + pageSize, rows.length);
  const showPager = rows.length > pageSize || pageSize !== 50 || rows.length > 25;
  const controls = 'rounded border px-2 py-1 surface-interactive focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2';
  const controlStyle = { color: t.textPrimary, backgroundColor: t.input, borderColor: t.borderStrong, outlineColor: t.accentText };

  const handleSort = (key: string) => {
    setPaging({ scope, page: 0 });
    if (sortKey === key) {
      setSortDir((dir) => (dir === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('desc');
    }
  };

  const sortedRows = useMemo(() => {
    if (!sortKey) return rows;
    const col = columns.find((c) => c.key === sortKey);
    return [...rows].sort((a, b) => {
      const av = col?.sortValue ? col.sortValue(a) : (a as Record<string, unknown>)[sortKey];
      const bv = col?.sortValue ? col.sortValue(b) : (b as Record<string, unknown>)[sortKey];
      if (av === null || av === undefined) return bv === null || bv === undefined ? 0 : 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'number' && typeof bv === 'number') {
        return sortDir === 'asc' ? av - bv : bv - av;
      }
      return sortDir === 'asc' ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
    });
  }, [rows, columns, sortKey, sortDir]);

  if (rows.length === 0) {
    return (
      <PresentationState isDark={isDark} title={emptyTitle} action={emptyAction} />
    );
  }

  return (
    <div>
      {showPager && (
        <div role="group" aria-label={`${tableLabel ?? 'Table'} pagination`} className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs">
          <button type="button" aria-disabled={page === 0} onClick={() => page > 0 && setPaging({ scope, page: page - 1 })} className={controls} style={controlStyle}>Previous</button>
          <button type="button" aria-disabled={page === lastPage} onClick={() => page < lastPage && setPaging({ scope, page: page + 1 })} className={controls} style={controlStyle}>Next</button>
          <label className="inline-flex items-center gap-2">
            Rows per page
            <select value={pageSize} className={controls} style={controlStyle} onChange={(event) => {
              const size = Number(event.target.value);
              if (size !== 25 && size !== 50 && size !== 100) return;
              setPageSize(size);
              setPaging({ scope, page: 0 });
            }}>
              {[25, 50, 100].map((size) => <option key={size} value={size}>{size}</option>)}
            </select>
          </label>
          <span role="status" style={{ color: t.textSecondary }}>
            Rows {firstIndex + 1}–{end} of {rows.length} · Page {page + 1} of {lastPage + 1}
          </span>
        </div>
      )}
      <div className="neon-table-scroll overflow-x-auto">
      <table aria-label={tableLabel} aria-rowcount={rows.length + 1} className="neon-data-table w-full border-collapse text-left">
        <thead>
          <tr aria-rowindex={1} style={{ backgroundColor: t.surfaceSubtle, borderColor: t.border }} className="border-b">
            {columns.map((col) => (
              <th
                key={col.key}
                scope="col"
                aria-sort={sortKey === col.key ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
                style={{ color: sortKey === col.key ? t.accentText : t.textSecondary }}
                className={`${d.tableHeadPad} font-semibold uppercase tracking-[0.06em] whitespace-nowrap select-none transition-colors ${
                  col.align === 'right' ? 'text-right' : 'text-left'
                }`}
              >
                {col.sortable === false ? col.label : (
                <button type="button" onClick={() => handleSort(col.key)} style={{ outlineColor: t.accentText }} className={`inline-flex items-center gap-1 rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${col.align === 'right' ? 'flex-row-reverse' : ''}`}>
                  {col.label}
                    <span aria-hidden="true" className="opacity-65">
                      {sortKey === col.key ? (
                        sortDir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />
                      ) : (
                        <ArrowUpDown className="w-2.5 h-2.5 opacity-40" />
                      )}
                    </span>
                </button>)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sortedRows.slice(firstIndex, end).map((row, idx) => (
            <tr
              key={rowKey(row, firstIndex + idx)}
              aria-rowindex={firstIndex + idx + 2}
              onClick={onRowClick ? (event) => {
                if (!(event.target instanceof Element && event.target.closest('button, input, select, a'))) onRowClick(row);
              } : undefined}
              style={{ borderColor: t.borderSubtle }}
              className={`border-b last:border-b-0 transition-colors ${
                onRowClick ? 'cursor-pointer table-row-interactive' : ''
              }`}
            >
              {columns.map((col) => {
                const content = col.render ? col.render(row) : String((row as Record<string, unknown>)[col.key] ?? '—');
                return (
                <td
                  key={col.key}
                  style={{ color: t.textPrimary }}
                  className={`${d.tableCellPad} whitespace-nowrap ${
                    col.align === 'right' ? 'text-right font-mono tabular-nums' : ''
                  }`}
                >
                  {onRowClick && col.key === rowActionColumn ? (
                    <button type="button" title="Inspect session" style={{ outlineColor: t.accentText }} className="rounded text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2" onClick={() => onRowClick(row)}>{content}</button>
                  ) : content}
                </td>
              ); })}
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </div>
  );
}

export function PresentationState({ isDark, title, detail, action }: {
  readonly isDark: boolean;
  readonly title: string;
  readonly detail?: string;
  readonly action?: ReactNode;
}) {
  const t = getTheme(isDark);
  return (
    <div className="neon-empty-state flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-xs" style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle, color: t.textSecondary }}>
      <Database aria-hidden="true" className="w-4 h-4 shrink-0" style={{ color: t.textMuted }} />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{title}</p>
        {detail && <p className="mt-0.5 leading-snug" style={{ color: t.textMuted }}>{detail}</p>}
      </div>
      {action}
    </div>
  );
}

export function LoadingSkeleton({ isDark, density = 'comfortable' }: { readonly isDark: boolean; readonly density?: DisplayDensity }) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  return (
    <div className={`${d.sectionGap} animate-pulse`}>
      <div style={{ backgroundColor: t.surface, borderColor: t.border }} className="border rounded-[6px] grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} style={{ borderColor: t.borderSubtle }} className={`${d.kpiPad} border-r last:border-r-0`}>
            <div style={{ backgroundColor: t.elevated }} className="h-3 w-24 rounded mb-3" />
            <div style={{ backgroundColor: t.elevated }} className="h-6 w-28 rounded mb-2" />
            <div style={{ backgroundColor: t.elevated }} className="h-2.5 w-20 rounded" />
          </div>
        ))}
      </div>
      <div className={`grid grid-cols-1 xl:grid-cols-3 ${d.gridGap}`}>
        <div style={{ backgroundColor: t.surface, borderColor: t.border }} className="border rounded-[6px] p-5 h-72 xl:col-span-2">
          <div style={{ backgroundColor: t.elevated }} className="h-4 w-48 rounded mb-4" />
          <div style={{ backgroundColor: t.elevated }} className="h-52 w-full rounded" />
        </div>
        <div style={{ backgroundColor: t.surface, borderColor: t.border }} className="border rounded-[6px] p-5 h-72">
          <div style={{ backgroundColor: t.elevated }} className="h-4 w-36 rounded mb-4" />
          <div style={{ backgroundColor: t.elevated }} className="h-52 w-full rounded" />
        </div>
      </div>
    </div>
  );
}

export function EmptyWorkspaceState({
  isDark,
  title,
  description,
  onReset,
  resetLabel = 'Reset Active Filters',
}: {
  readonly isDark: boolean;
  readonly title: string;
  readonly description: string;
  readonly onReset?: () => void;
  readonly resetLabel?: string;
}) {
  const t = getTheme(isDark);
  return (
    <div
      style={{ backgroundColor: t.surface, borderColor: t.border }}
      className="neon-empty-workspace border rounded-[6px] p-5 flex flex-col items-start max-w-lg"
    >
      <div style={{ backgroundColor: t.elevated, borderColor: t.border }} className="w-11 h-11 rounded-[6px] border flex items-center justify-center mb-3.5">
        <Filter className="w-5 h-5" style={{ color: t.textMuted }} />
      </div>
      <h3 style={{ color: t.textPrimary }} className="text-sm font-semibold">
        {title}
      </h3>
      <p style={{ color: t.textSecondary }} className="text-xs mt-1.5 max-w-md leading-relaxed">
        {description}
      </p>
      {onReset && (
        <button
          type="button"
          onClick={onReset}
          style={{ backgroundColor: t.accent, color: t.onAccent }}
          className="mt-5 inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-[5px] transition-opacity hover:opacity-90"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          {resetLabel}
        </button>
      )}
    </div>
  );
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  isDark,
  size = 'sm',
  label,
}: {
  readonly options: ReadonlyArray<{ readonly id: T; readonly label: string; readonly danger?: boolean; readonly title?: string }>;
  readonly value: T;
  readonly onChange: (next: T) => void;
  readonly isDark: boolean;
  readonly size?: 'xs' | 'sm';
  readonly label?: string;
}) {
  const t = getTheme(isDark);
  return (
    <div role={label ? 'group' : undefined} aria-label={label} style={{ backgroundColor: t.input, borderColor: t.border }} className="neon-segmented inline-flex items-center rounded-[5px] border p-[2px] gap-0.5">
      {options.map((opt) => {
        const active = opt.id === value;
        const activeBg = opt.danger && active ? t.danger : active ? t.accent : 'transparent';
        return (
          <button
            key={opt.id}
            type="button"
            aria-pressed={active}
            title={opt.title}
            onClick={() => onChange(opt.id)}
            style={{
              backgroundColor: activeBg,
              color: active ? (opt.danger ? t.onDanger : t.onAccent) : t.textSecondary,
            }}
            className={`${size === 'xs' ? 'px-2 py-[3px] text-[10.5px]' : 'px-2.5 py-1 text-[11px]'} font-medium rounded-[3.5px] transition-colors whitespace-nowrap`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
