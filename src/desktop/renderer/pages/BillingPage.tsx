/**
 * Billing page: provider cost reports and invoices in two permanently separate
 * sections. Amounts are the exact stored provider decimal text — displayed
 * unchanged, never parsed through Number and never totaled.
 */

import { useMemo } from 'react';
import type { ReactElement } from 'react';
import type { DashboardSnapshot } from '../../shared/protocol.ts';
import type { DashboardRange } from '../../shared/ranges.ts';
import { rangeLabel } from '../../shared/ranges.ts';
import { buildBillingModel, groupByProvider } from '../../shared/billing.ts';
import type { BillingRowView } from '../../shared/billing.ts';
import { BILLING_INVOICE_COST_SEPARATE, COST_REPORTS_SECTION_TITLE, INVOICES_SECTION_TITLE } from '../../shared/display.ts';
import { EmptyState, FieldValue, Notice, Panel } from '../components/primitives.tsx';
import { ProviderLogo } from '../components/ProviderLogo.tsx';

const CostReportTable = ({ provider, rows }: { provider: string; rows: readonly BillingRowView[] }): ReactElement => (
  <div className="table-wrap">
    <table>
      <caption>{provider} daily cost reports</caption>
      <thead>
        <tr>
          <th scope="col">Period</th>
          <th scope="col" className="num">Amount (exact text)</th>
          <th scope="col">Currency</th>
          <th scope="col">Provenance</th>
          <th scope="col">Confidence</th>
          <th scope="col">Observed</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key}>
            <th scope="row">{row.periodText}</th>
            <td className="num">
              <FieldValue label="exact provider decimal text, stored unchanged" field={{ state: row.amountState, text: row.amountText }} />
            </td>
            <td>{row.currency}</td>
            <td>{row.provenance}</td>
            <td>{row.confidence}</td>
            <td>{row.observedAtText}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const InvoiceTable = ({ rows }: { rows: readonly BillingRowView[] }): ReactElement => (
  <div className="table-wrap">
    <table>
      <caption>xAI invoices</caption>
      <thead>
        <tr>
          <th scope="col">Invoice</th>
          <th scope="col">Period</th>
          <th scope="col">Status</th>
          <th scope="col" className="num">Amount (exact text)</th>
          <th scope="col">Currency</th>
          <th scope="col">Provenance</th>
          <th scope="col">Confidence</th>
          <th scope="col">Observed</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key}>
            <th scope="row"><FieldValue field={row.invoiceId} /></th>
            <td>{row.periodText}</td>
            <td><FieldValue field={row.invoiceStatus} /></td>
            <td className="num">
              <FieldValue label="exact provider decimal text, stored unchanged" field={{ state: row.amountState, text: row.amountText }} />
            </td>
            <td>{row.currency}</td>
            <td>{row.provenance}</td>
            <td>{row.confidence}</td>
            <td>{row.observedAtText}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

export const BillingPage = ({ snapshot, range }: { snapshot: DashboardSnapshot; range: DashboardRange }): ReactElement => {
  const model = useMemo(() => buildBillingModel(snapshot.billing, range), [snapshot, range]);
  const costReportGroups = useMemo(() => groupByProvider(model.costReports.rows), [model]);

  return (
    <div className="page">
      <Notice tone="warn">{BILLING_INVOICE_COST_SEPARATE}</Notice>
      <Notice tone="neutral">
        Amounts are exact provider decimal text in the provider&apos;s own unit. They are displayed unchanged and never totaled — invoices and cost reports are different
        kinds of record. Range {rangeLabel(range)} applies to records with a known period.
      </Notice>

      <Panel
        title={COST_REPORTS_SECTION_TITLE}
        subtitle={`${model.costReports.rows.length} in range · ${model.costReports.totalRecords} stored`}
      >
        {model.costReports.totalRecords === 0 ? (
          <EmptyState title="No provider cost reports collected">
            OpenAI, Anthropic and xAI cost reports appear here once their collectors have run with usable credentials.
          </EmptyState>
        ) : costReportGroups.length === 0 ? (
          <EmptyState title="No cost reports overlap the selected range">
            {model.costReports.outsideRange} stored record{model.costReports.outsideRange === 1 ? '' : 's'} fall outside {rangeLabel(range)}.
          </EmptyState>
        ) : (
          costReportGroups.map((group) => (
            <section key={group.provider} className="billing-provider">
              <div className="billing-provider-head">
                <ProviderLogo providerName={group.provider} name={group.provider} fallback={group.provider.slice(0, 1)} />
                <div>
                  <h3>{group.provider}</h3>
                  <p>Exact stored cost-report amounts. Not totaled with invoices or other providers.</p>
                </div>
              </div>
              <CostReportTable provider={group.provider} rows={group.rows} />
            </section>
          ))
        )}
        {model.costReports.outsideRange > 0 && costReportGroups.length > 0 ? (
          <p className="panel-foot">{model.costReports.outsideRange} stored cost report(s) outside the selected range.</p>
        ) : null}
        {model.costReports.unknownPeriod.length > 0 ? (
          <div className="unknown-period">
            <h3>Period not provided (shown regardless of range)</h3>
            <ul>
              {model.costReports.unknownPeriod.map((row) => (
                <li key={row.key}>
                  {row.provider} · {row.periodText} ·{' '}
                  <FieldValue field={{ state: row.amountState, text: row.amountText }} /> {row.currency}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Panel>

      <Panel title={INVOICES_SECTION_TITLE} subtitle={`${model.invoices.rows.length} in range · ${model.invoices.totalRecords} stored`}>
        {model.invoices.totalRecords === 0 ? (
          <EmptyState title="No invoices collected">xAI Management invoices appear here once the billing collector has run.</EmptyState>
        ) : model.invoices.rows.length === 0 ? (
          <EmptyState title="No invoices overlap the selected range">
            {model.invoices.outsideRange} stored record{model.invoices.outsideRange === 1 ? '' : 's'} fall outside {rangeLabel(range)}.
          </EmptyState>
        ) : (
          <InvoiceTable rows={model.invoices.rows} />
        )}
        {model.invoices.outsideRange > 0 && model.invoices.rows.length > 0 ? (
          <p className="panel-foot">{model.invoices.outsideRange} stored invoice(s) outside the selected range.</p>
        ) : null}
        {model.invoices.unknownPeriod.length > 0 ? (
          <div className="unknown-period">
            <h3>Period not provided (shown regardless of range)</h3>
            <ul>
              {model.invoices.unknownPeriod.map((row) => (
                <li key={row.key}>
                  {row.provider} · {row.periodText} ·{' '}
                  <FieldValue field={{ state: row.amountState, text: row.amountText }} /> {row.currency}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Panel>
    </div>
  );
};
