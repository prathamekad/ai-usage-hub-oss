import type { BalanceCollector, CollectResult, CollectorContext } from '../types.ts';
import type { BalanceSnapshot } from '../../domain/records.ts';
import { BaiStateProbe, BAI_COLLECTOR_VERSION, outcomeToCollectResult } from './client.ts';
import { BAI_BALANCE_SOURCE_ID } from './map.ts';

export class BaiBalanceCollector implements BalanceCollector {
  readonly kind = 'balance' as const;
  readonly id = BAI_BALANCE_SOURCE_ID;
  readonly description = 'B.AI personal or team credit balance from GET /v1/balance.';
  readonly version = BAI_COLLECTOR_VERSION;
  readonly #probe: BaiStateProbe;

  constructor(probe: BaiStateProbe = new BaiStateProbe()) {
    this.#probe = probe;
  }

  async collect(context: CollectorContext): Promise<CollectResult<BalanceSnapshot>> {
    const outcome = await this.#probe.fetch(context);
    return outcomeToCollectResult(outcome, (state) => state.balances);
  }
}
