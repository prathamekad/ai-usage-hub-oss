import type { CollectResult, CollectorContext, QuotaCollector } from '../types.ts';
import type { QuotaSnapshot } from '../../domain/records.ts';
import { BaiStateProbe, BAI_COLLECTOR_VERSION, outcomeToCollectResult } from './client.ts';
import { BAI_QUOTA_SOURCE_ID } from './map.ts';

export class BaiQuotaCollector implements QuotaCollector {
  readonly kind = 'quota' as const;
  readonly id = BAI_QUOTA_SOURCE_ID;
  readonly description = 'B.AI member quota from GET /v1/balance (provider-reported Credits).';
  readonly version = BAI_COLLECTOR_VERSION;
  readonly #probe: BaiStateProbe;

  constructor(probe: BaiStateProbe = new BaiStateProbe()) {
    this.#probe = probe;
  }

  async collect(context: CollectorContext): Promise<CollectResult<QuotaSnapshot>> {
    const outcome = await this.#probe.fetch(context);
    return outcomeToCollectResult(outcome, (state) => state.quotas);
  }
}
