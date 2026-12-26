import type { BillingCollector, CollectResult, CollectorContext } from '../types.ts';
import type { BillingRecord } from '../../domain/records.ts';
import { XaiManagementClient, XAI_COLLECTOR_VERSION } from './client.ts';
import { XAI_HISTORICAL_COST_SOURCE_ID } from './historical-map.ts';

export class XaiHistoricalCostCollector implements BillingCollector {
  readonly kind = 'billing' as const;
  readonly id = XAI_HISTORICAL_COST_SOURCE_ID;
  readonly description =
    'xAI API team historical usage cost from POST /v1/billing/teams/{team_id}/usage (provider-reported daily USD analytics grouped by description upstream then aggregated per team/day; not Grok consumer subscription usage and not an invoice).';
  readonly version = XAI_COLLECTOR_VERSION;
  readonly #client: XaiManagementClient;
  readonly #now: () => Date;

  constructor(client: XaiManagementClient = new XaiManagementClient(), now: () => Date = () => new Date()) {
    this.#client = client;
    this.#now = now;
  }

  async collect(context: CollectorContext): Promise<CollectResult<BillingRecord>> {
    return this.#client.historicalUsage(context, this.#now());
  }
}
