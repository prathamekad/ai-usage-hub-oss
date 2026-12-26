/** Pure pricing read-model bridge; renderer never imports backend services. */
export {
  installExternalModelRates,
  installManualModelRates,
  isPricingDateStale,
  listModelPricingCatalog,
} from '../../metrics/api-equivalent-cost.ts';
export type { ManualModelRate, ModelPricingCatalogEntry } from '../../metrics/api-equivalent-cost.ts';
