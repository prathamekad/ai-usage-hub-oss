/**
 * D4 desktop collector context.
 *
 * main.ts hands this factory to the runtime, so every collection resolves the
 * live configuration (the offline flag can change while the app runs) and the
 * live credentials (a value saved a moment ago applies to the next collection).
 * The runtime, the database handle and the refresh authority are untouched: this
 * module only decides what one collection sees.
 */

import type { AppConfig } from '../config.ts';
import { createProductionCollectorContext } from '../application/collector-registry.ts';
import type { CollectorContext, LookupSecret } from '../collectors/types.ts';

export const createDesktopContextProvider = (options: {
  /** The config to use for the next collection — read live, called per collection. */
  readonly config: () => AppConfig;
  /** App-store credential lookup; the named environment fallback stays inside. */
  readonly appSecretLookup: LookupSecret;
}): (() => CollectorContext) => () =>
  createProductionCollectorContext(options.config(), undefined, options.appSecretLookup);
