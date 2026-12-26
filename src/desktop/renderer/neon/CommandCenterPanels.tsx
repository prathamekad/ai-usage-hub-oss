import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  defaultDocument,
  effortMatrix,
  parseDocument,
  quotaResetTimeline,
  redactFinancialText,
  roiBarScale,
  selectInsights,
  serializeDocument,
  usageCalendar,
} from '../../shared/command-center.ts';
import type {
  CommandCenterDocument,
  EffortCellInput,
  Insight,
  QuotaTimelineInput,
  MonitorDisplayMode,
  WidgetId,
} from '../../shared/command-center.ts';

const PREFS_KEY = 'aiuh.commandCenter.v1';

export function useCommandCenterPrefs(): readonly [CommandCenterDocument, (next: CommandCenterDocument) => void, boolean] {
  const [recovered, setRecovered] = useState(false);
  const [document, setDocument] = useState<CommandCenterDocument>(() => defaultDocument());
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(PREFS_KEY);
      if (!stored) return;
      const parsed = parseDocument(stored);
      setDocument(parsed.document);
      setRecovered(parsed.recovered);
      if (parsed.recovered) window.localStorage.setItem(PREFS_KEY, serializeDocument(parsed.document));
    } catch {
      setRecovered(true);
    }
  }, []);
  const update = (next: CommandCenterDocument) => {
    setDocument(next);
    setRecovered(false);
    try {
      window.localStorage.setItem(PREFS_KEY, serializeDocument(next));
    } catch {
      setRecovered(true);
    }
  };
  return [document, update, recovered];
}

export function PrivateText({ text, enabled }: { readonly text: string; readonly enabled: boolean }): ReactNode {
  return redactFinancialText(text, enabled);
}

export function RoiBars({
  value,
  fee,
  valueLabel,
  feeLabel,
  ratioLabel,
  accent,
  valueColor,
  track,
}: {
  readonly value: number;
  readonly fee: number;
  readonly valueLabel: string;
  readonly feeLabel: string;
  readonly ratioLabel: string;
  readonly accent: string;
  readonly valueColor: string;
  readonly track: string;
}): ReactNode {
  const scale = roiBarScale(value, fee);
  if (!scale) return <div role="status">Comparison withheld. A positive recorded fee is required, and neither amount may be negative.</div>;
  const row = (label: string, pct: number, color: string) => (
    <div>
      <div className="text-xs">{label}</div>
      <div className="h-3 rounded" style={{ background: track }} aria-hidden="true">
        <div className="h-3 rounded" style={{ width: `${pct}%`, background: color }} />
      </div>
    </div>
  );
  return (
    <div className="grid gap-2" aria-label="Subscription value compared with recorded fee">
      {row(valueLabel, scale.valuePct, valueColor)}
      {row(feeLabel, scale.feePct, accent)}
      <div className="font-mono text-sm">{ratioLabel}. Not savings or profit.</div>
    </div>
  );
}

export function InsightList({ insights, onOpen }: { readonly insights: readonly (Insight | null)[]; readonly onOpen: (action: string) => void }): ReactNode {
  const visible = selectInsights(insights);
  if (visible.length === 0) return <div role="status" className="text-xs">No measured insight in this scope.</div>;
  return (
    <ul className="grid gap-2">
      {visible.map((insight) => (
        <li key={insight.id} className="text-xs">
          <button type="button" className="text-left hover:underline" onClick={() => onOpen(insight.action)}>
            {insight.fact}
          </button>
          <div>Scope: {insight.scope}. Comparison: {insight.comparison}. Evidence: {insight.evidence}. Change: {insight.change}.</div>
        </li>
      ))}
    </ul>
  );
}

export function UsageCalendarView({
  days,
  cohort,
  accent,
  border,
  track,
  onSelectDay,
}: {
  readonly days: readonly { readonly day: string; readonly value: number | null }[];
  readonly cohort: boolean;
  readonly accent: string;
  readonly border: string;
  readonly track: string;
  readonly onSelectDay?: (day: string) => void;
}): ReactNode {
  const calendar = usageCalendar(days);
  return (
    <div style={{ ['--cc-accent' as string]: accent, ['--cc-border' as string]: border, ['--cc-track' as string]: track }}>
      <p className="text-xs mb-2">
        {cohort
          ? 'Hermes cumulative session/date cohort. A filled cell is not exact request-day usage.'
          : 'Observed days only. A gap is missing data, not inactivity.'}
        {' '}Total {calendar.total === null ? 'unavailable' : calendar.total.toLocaleString()}.
        Average observed {calendar.averageObserved === null ? 'unavailable' : calendar.averageObserved.toFixed(0)}.
        Peak {calendar.peak ? `${calendar.peak.day} (${calendar.peak.value.toLocaleString()})` : 'unavailable'}.
        Active observed days {calendar.activeDays}. Missing-data days {calendar.missingDays}.
      </p>
      <div className="command-center-calendar" role="grid" aria-label="Usage activity calendar">
        {calendar.cells.map((cell) => (
          <button
            key={cell.day}
            type="button"
            className="command-center-cell"
            data-state={cell.state}
            data-level={cell.level ?? undefined}
            aria-label={cell.state === 'missing' ? `${cell.day} missing data` : `${cell.day} ${cell.value ?? 0} measured`}
            title={cell.state === 'missing' ? `${cell.day}: missing data` : `${cell.day}: ${cell.value}`}
            onClick={() => cell.state === 'observed' && onSelectDay?.(cell.day)}
          />
        ))}
      </div>
      <div className="text-[10px] mt-2">Legend: empty outline is missing data; filled teal is observed intensity; a flat track is an observed zero.</div>
    </div>
  );
}

export function EffortMatrixView({
  evidenceClass,
  rows,
  populationEfforts,
  border,
  onSelect,
}: {
  readonly evidenceClass: string;
  readonly rows: readonly EffortCellInput[];
  readonly populationEfforts: readonly string[];
  readonly border: string;
  readonly onSelect?: (model: string, effort: string) => void;
}): ReactNode {
  const matrix = effortMatrix({ evidenceClass, rows, populationEfforts });
  return (
    <div className="overflow-x-auto">
      <p className="text-xs mb-2">Evidence class: {matrix.evidenceClass}. Unlabeled rows withheld: {matrix.withheldUnlabeled}. Unsupported efforts are omitted, not shown as zero.</p>
      <table className="command-center-matrix w-full text-xs">
        <thead>
          <tr>
            <th scope="col" className="p-2 text-left">Model</th>
            {matrix.columns.map((column) => <th key={column} scope="col" className="p-2 text-right">{column}</th>)}
          </tr>
        </thead>
        <tbody>
          {matrix.rows.length === 0 ? <tr><td className="p-2" colSpan={matrix.columns.length + 1}>No labeled model in this evidence class.</td></tr> : matrix.rows.map((row) => (
            <tr key={`${row.provider ?? 'unknown'}:${row.model}`} style={{ borderTop: `1px solid ${border}` }}>
              <th scope="row" className="p-2 text-left font-normal">{row.model}{row.provider ? ` · ${row.provider}` : ''}</th>
              {row.cells.map((cell, index) => {
                const column = matrix.columns[index] ?? 'unknown';
                const label = cell.state === 'known' ? String(cell.count) : cell.state === 'known-zero' ? '0 known' : cell.state === 'unknown' ? 'Unknown' : 'Unsupported';
                return (
                  <td key={column} className="p-2 text-right">
                    <button type="button" className="font-mono" aria-label={`${row.model} ${column} ${label}`} onClick={() => onSelect?.(row.model, column)}>
                      {label}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function QuotaTimelineView({ entries, now, border }: { readonly entries: readonly QuotaTimelineInput[]; readonly now: number; readonly border: string }): ReactNode {
  const rows = quotaResetTimeline(entries, now);
  if (rows.length === 0) return <div role="status" className="text-xs">No reported reset timestamp. None invented.</div>;
  return (
    <ol className="grid gap-2">
      {rows.map((row) => (
        <li key={`${row.alias}:${row.windowLabel}:${row.resetAt}`} className="text-xs rounded border p-2" style={{ borderColor: border }}>
          <div>{row.alias} · {row.windowLabel}</div>
          <div className="font-mono">{row.resetAt} · {row.countdown}</div>
          <div>Status {row.status}. Freshness {row.fresh ? 'within 15 minutes' : 'stale or outside the freshness gate'}.</div>
        </li>
      ))}
    </ol>
  );
}

export function LiveMonitor({
  mode,
  onMode,
  onClose,
  agent,
  model,
  effort,
  outputTps,
  freshness,
  quota,
}: {
  readonly mode: MonitorDisplayMode;
  readonly onMode: (mode: MonitorDisplayMode) => void;
  readonly onClose: () => void;
  readonly agent: string;
  readonly model: string;
  readonly effort: string;
  readonly outputTps: string;
  readonly freshness: string;
  readonly quota: string;
}): ReactNode {
  return (
    <div className="command-center-flyout rounded border p-3" role="dialog" aria-label="Live monitor" style={{ background: 'var(--card, #1b1d22)', borderColor: 'var(--border, #2b2e36)' }}>
      <div className="flex gap-1 mb-2" role="tablist" aria-label="Monitor mode">
        {(['compact', 'performance', 'quota'] as const).map((item) => (
          <button key={item} type="button" role="tab" aria-selected={mode === item} className="text-[11px] px-2 py-1 border rounded" onClick={() => onMode(item)}>
            {item}
          </button>
        ))}
      </div>
      {mode === 'compact' && <div className="text-xs"><div>Agent: {agent}</div><div>Model: {model}</div><div>Recorded effort: {effort}</div><div>Output TPS: {outputTps}</div><div>Freshness: {freshness}</div><div>Quota: {quota}</div></div>}
      {mode === 'performance' && <div className="text-xs"><div>Generation: {model}</div><div>Visible output TPS: {outputTps}</div><div>TTFT: Unavailable unless a sample is supplied by the performance workspace.</div><div>Agent: {agent}</div><div>Freshness: {freshness}</div></div>}
      {mode === 'quota' && <div className="text-xs"><div>{quota}</div><div>Freshness: {freshness}</div><div>Routing eligibility is not provider-confirmed quota.</div></div>}
      <div className="flex gap-2 mt-3">
        <button type="button" className="text-xs underline" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

export function widgetOrder(order: readonly WidgetId[], id: WidgetId): number {
  const index = order.indexOf(id);
  return index < 0 ? 0 : index;
}
