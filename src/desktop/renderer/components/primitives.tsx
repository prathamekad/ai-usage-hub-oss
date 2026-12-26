/**
 * Shared presentation primitives for the D2 dashboard.
 *
 * Renderer-only: React plus the bridge-safe modules under ../shared. No Node,
 * storage, collector or Electron imports are reachable from here.
 */

import type { ReactElement, ReactNode } from 'react';
import type { FieldText, Tone } from '../../shared/common.ts';
import { fieldTone, refreshTone } from '../../shared/common.ts';

export const Panel = ({
  title,
  subtitle,
  actions,
  children,
  id,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
  id?: string;
}): ReactElement => (
  <section className="panel" id={id}>
    <header className="panel-head">
      <div>
        <h2>{title}</h2>
        {subtitle === undefined ? null : <p className="panel-sub">{subtitle}</p>}
      </div>
      {actions === undefined ? null : <div className="panel-actions">{actions}</div>}
    </header>
    <div className="panel-body">{children}</div>
  </section>
);

/** Status text plus tone; the label always says what the state is. */
export const StatusChip = ({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }): ReactElement => (
  <span className="chip" data-tone={tone} title={title}>
    {children}
  </span>
);

/**
 * Exact-value tooltip text: an explicit label wins as-is, and a compacted
 * count keeps its exact integer alongside the label when both exist.
 */
const fieldTitle = (field: FieldText, label: string | undefined): string => {
  if (label === undefined) return field.title ?? field.text;
  if (field.title === undefined || field.title === field.text) return label;
  return `${label} (${field.title})`;
};

export const FieldValue = ({ field, label }: { field: FieldText; label?: string }): ReactElement => (
  <span className="field" data-state={field.state} data-tone={fieldTone(field.state)} title={fieldTitle(field, label)}>
    {field.text}
  </span>
);

export const RefreshChip = ({ status }: { status: string }): ReactElement => (
  <StatusChip tone={refreshTone(status)}>refresh: {status}</StatusChip>
);

export const EmptyState = ({ title, children }: { title: string; children?: ReactNode }): ReactElement => (
  <div className="empty">
    <p className="empty-title">{title}</p>
    {children === undefined ? null : <p className="empty-body">{children}</p>}
  </div>
);

export const Notice = ({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }): ReactElement => (
  <div className="notice" data-tone={tone}>
    {children}
  </div>
);

export interface Column {
  readonly id: string;
  readonly label: string;
  readonly align?: 'left' | 'right';
  /** Full header text for abbreviations; also the column tooltip. */
  readonly title?: string;
}

export interface TableRow {
  readonly key: string;
  readonly cells: readonly ReactNode[];
}

export const DataTable = ({
  caption,
  columns,
  rows,
  empty,
  compact = false,
}: {
  caption: string;
  columns: readonly Column[];
  rows: readonly TableRow[];
  empty?: ReactNode;
  compact?: boolean;
}): ReactElement => {
  if (rows.length === 0) {
    return <EmptyState title="No rows">{empty ?? 'Nothing was recorded for this table in the selected range.'}</EmptyState>;
  }
  return (
    <div className={compact ? 'table-wrap compact' : 'table-wrap'}>
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.id} scope="col" className={column.align === 'right' ? 'num' : undefined} title={column.title ?? column.label}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              {row.cells.map((cell, index) => (
                <td key={columns[index]?.id ?? String(index)} className={columns[index]?.align === 'right' ? 'num' : undefined}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

export const DefinitionRow = ({ label, children }: { label: string; children: ReactNode }): ReactElement => (
  <div className="def-row">
    <dt>{label}</dt>
    <dd>{children}</dd>
  </div>
);
