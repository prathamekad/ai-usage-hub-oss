import type { BalanceCollector, CollectResult, CollectorContext } from '../types.ts';
import type { BalanceSnapshot } from '../../domain/records.ts';
import { XaiManagementClient, XAI_COLLECTOR_VERSION } from './client.ts';
import { XAI_BALANCE_SOURCE_ID } from './map.ts';

export class XaiBalanceCollector implements BalanceCollector {
  readonly kind = 'balance' as const;
  readonly id = XAI_BALANCE_SOURCE_ID;
  readonly description =
    'xAI Management prepaid ledger balance from GET /v1/billing/teams/{team_id}/prepaid/balance (USD cents, provider-reported, not Grok consumer subscription).';
  readonly version = XAI_COLLECTOR_VERSION;
  readonly #client: XaiManagementClient;

  constructor(client: XaiManagementClient = new XaiManagementClient()) {
    this.#client = client;
  }

  async collect(context: CollectorContext): Promise<CollectResult<BalanceSnapshot>> {
    return this.#client.prepaidBalance(context);
  }
}
