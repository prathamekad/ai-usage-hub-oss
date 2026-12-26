import type { BillingCollector, CollectResult, CollectorContext } from '../types.ts';
import type { BillingRecord } from '../../domain/records.ts';
import { XaiManagementClient, XAI_COLLECTOR_VERSION } from './client.ts';
import { XAI_BILLING_SOURCE_ID } from './map.ts';

export class XaiBillingCollector implements BillingCollector {
  readonly kind = 'billing' as const;
  readonly id = XAI_BILLING_SOURCE_ID;
  readonly description =
    'xAI Management invoices from GET /v1/billing/teams/{team_id}/invoices; PAID rows are provider-billed (xAI API team billing, not Grok consumer subscription).';
  readonly version = XAI_COLLECTOR_VERSION;
  readonly #client: XaiManagementClient;

  constructor(client: XaiManagementClient = new XaiManagementClient()) {
    this.#client = client;
  }

  async collect(context: CollectorContext): Promise<CollectResult<BillingRecord>> {
    return this.#client.invoices(context);
  }
}
