import {recordedEffort, hermesSessionEffort} from './model-intelligence.ts';

export const PROVENANCE_CONTRACT = 'model-provenance-v1' as const;
export type EvidenceClass = 'session_setting' | 'segment_setting' | 'effective_request' | 'model_usage';
export type UsageRole = 'main' | 'delegated' | 'auxiliary';
const evidenceClasses = ['session_setting', 'segment_setting', 'effective_request', 'model_usage'] as const;
const usageRoles = ['main', 'delegated', 'auxiliary'] as const;
const effortWords = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export interface ParserPin { readonly parserId: string; readonly currentVersion: string }
export interface ActualExpenditure {
  readonly rateId: string;
  readonly currency: 'USD' | 'INR';
  readonly numerator: string;
  readonly denominator: string;
}
export interface ProvenanceObservation {
  readonly id: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly recordedEffort: string | null;
  readonly reasoningTokens: number | null;
  readonly tokens: number | null;
  readonly evidenceClass: string;
  readonly role: string | null;
  readonly parserId: string;
  readonly parserVersion: string;
  readonly observedAt: string;
  readonly actualExpenditure?: ActualExpenditure | null;
  readonly billingEvidenceId?: string | null;
  readonly tokenComponents?: TokenVector | null;
  readonly assignedSku?: HistoricalComponentQuote['sku'] | null;
  readonly usageDate?: string | null;
  readonly usageFrom?: string | null;
  readonly usageTo?: string | null;
  readonly sourceId?: string | null;
}
export interface EffortPriceCard {
  readonly rateId: string;
  readonly provider: string;
  readonly model: string;
  readonly effort: string;
  readonly kind: 'api_equivalent' | 'actual_expenditure';
  readonly currency: 'USD' | 'INR';
  readonly usdPerMillion: string;
  readonly billingArrangement?: 'blended_total';
  readonly effectiveFrom: string;
  readonly effectiveTo: string;
}
export interface BillingEvidence {
  readonly id: string;
  readonly currency: 'USD' | 'INR';
  readonly numerator: string;
  readonly denominator: string;
}
export interface ProvenancePopulation {
  readonly rows: number;
  readonly measuredTokens: number | null;
  readonly knownEffortRows: number;
  readonly unknownEffortRows: number;
}
export interface ProvenanceCombination {
  readonly evidenceClass: EvidenceClass;
  readonly provider: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly count: number;
  readonly tokens: number;
}
export interface CostLine {
  readonly id: string;
  readonly kind: 'api_equivalent' | 'actual_expenditure';
  readonly effortSpecific: boolean;
  readonly currency: 'USD' | 'INR';
  readonly numerator: string;
  readonly denominator: string;
  readonly rateId: string;
  readonly evidenceClass: EvidenceClass;
  readonly effort: string | null;
}
export interface TokenVector {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly reasoning: number;
  readonly total: number;
}
export interface HistoricalComponentQuote {
  readonly observationId: string;
  readonly contract?: string;
  readonly sourceId?: string;
  readonly model?: string;
  readonly date?: string;
  readonly tokens?: TokenVector;
  readonly sku?: {readonly provider: string; readonly product: string; readonly model: string; readonly tier: string; readonly region: string; readonly mode: string; readonly contextBand: string; readonly cacheTtl: string};
  readonly effectiveFrom?: string;
  readonly effectiveTo?: string;
  readonly rateId?: string;
  readonly rates?: {readonly input: string; readonly cacheRead: string; readonly cacheWrite: string; readonly output: string; readonly reasoning: string};
  readonly semantic?: 'exclusive_components' | 'reported_total_excludes_reasoning' | null;
  readonly fxId?: string | null;
  readonly fxDate?: string | null;
  readonly inrPerUsd?: string | null;
  readonly usdNumerator?: string;
  readonly usdDenominator?: string;
  readonly inrNumerator?: string | null;
  readonly inrDenominator?: string | null;
}
export interface ProvenanceReport {
  readonly contract: typeof PROVENANCE_CONTRACT;
  readonly current: ProvenancePopulation;
  readonly legacyIsolated: ProvenancePopulation;
  readonly aheadOfPin: ProvenancePopulation;
  readonly unrecognized: ProvenancePopulation;
  readonly rejected: readonly { readonly id: string; readonly reason: string }[];
  readonly evidenceClasses: Readonly<Record<EvidenceClass, ProvenancePopulation>>;
  readonly roles: Readonly<Record<UsageRole | 'unlabeled', ProvenancePopulation>>;
  readonly combinations: readonly ProvenanceCombination[];
  readonly effortSpecificEstimates: readonly CostLine[];
  readonly effortIndependentEstimates: readonly CostLine[];
  readonly historicalEstimates: readonly CostLine[];
  readonly actualExpenditure: readonly CostLine[];
  readonly withheld: readonly { readonly id: string; readonly reason: string }[];
}

const stamp = (s: string) => typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const versionOk = (s: string) => /^\d{1,6}(?:\.\d{1,6}){0,3}$/.test(s);
const compareVersion = (a: string, b: string) => {
  const av = a.split('.').map(Number), bv = b.split('.').map(Number);
  const n = Math.max(av.length, bv.length);
  for (let i = 0; i < n; i++) {
    const d = (av[i] ?? 0) - (bv[i] ?? 0);
    if (d) return d;
  }
  return 0;
};
const safeCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const scaled = (s: string): bigint | null => {
  if (typeof s !== 'string' || !/^(?:0|[1-9]\d{0,3})(?:\.\d{1,6})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const n = BigInt(whole!) * 1000000n + BigInt(frac.padEnd(6, '0'));
  return n > 1000000000n ? null : n;
};
const moneyText = (s: unknown) => typeof s === 'string' && /^(?:0|[1-9]\d{0,18})$/.test(s);
const emptyPopulation = (): ProvenancePopulation => ({rows: 0, measuredTokens: null, knownEffortRows: 0, unknownEffortRows: 0});
const addPopulation = (p: ProvenancePopulation, tokens: number | null, effort: string | null): ProvenancePopulation | null => {
  if (tokens !== null) {
    const base = p.measuredTokens ?? 0;
    if (tokens > Number.MAX_SAFE_INTEGER - base) return null;
  }
  return {
    rows: p.rows + 1,
    measuredTokens: tokens === null ? p.measuredTokens : (p.measuredTokens ?? 0) + tokens,
    knownEffortRows: p.knownEffortRows + (effort === null ? 0 : 1),
    unknownEffortRows: p.unknownEffortRows + (effort === null ? 1 : 0),
  };
};

interface Admitted {
  readonly id: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly tokens: number | null;
  readonly evidenceClass: EvidenceClass;
  readonly role: UsageRole | null;
  readonly status: 'current' | 'legacy' | 'ahead' | 'unrecognized';
  readonly observedAt: string;
  readonly actual: ActualExpenditure | null;
  readonly billingEvidenceId: string | null;
  readonly tokenComponents: TokenVector | null;
  readonly assignedSku: HistoricalComponentQuote['sku'] | null;
  readonly usageDate: string | null;
  readonly usageFrom: string | null;
  readonly usageTo: string | null;
  readonly sourceId: string | null;
  readonly signature: string;
}

const quoteKeys = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning'] as const;
const scaledRate = (value: string): bigint | null => {
  if (!/^(?:0|[1-9]\d{0,3})(?:\.\d{1,6})?$/.test(value)) return null;
  const [whole, frac = ''] = value.split('.');
  const n = BigInt(whole!) * 1000000n + BigInt(frac.padEnd(6, '0'));
  return n > 1000000000n ? null : n;
};
const sameSku = (left: HistoricalComponentQuote['sku'], right: HistoricalComponentQuote['sku']) =>
  !!left && !!right && (['provider', 'product', 'model', 'tier', 'region', 'mode', 'contextBand', 'cacheTtl'] as const).every(key => left[key] === right[key]);
function boundQuoteReason(row: {sourceId: string | null; model: string | null; usageDate: string | null; tokenComponents: TokenVector | null; assignedSku: HistoricalComponentQuote['sku'] | null; usageFrom: string | null; usageTo: string | null}, quote: HistoricalComponentQuote): string {
  if (quote.contract !== 'historical-valuation-evidence-v1' || !row.tokenComponents || !quote.tokens) return 'quote_substitution';
  if ((['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning', 'total'] as const).some(key => quote.tokens![key] !== row.tokenComponents![key])) return 'quote_substitution';
  if (quote.sourceId !== row.sourceId || quote.model !== row.model || quote.date !== row.usageDate) return 'quote_substitution';
  if (!sameSku(quote.sku, row.assignedSku ?? undefined)) return 'wrong_sku';
  if (!row.usageFrom || !row.usageTo || quote.effectiveFrom !== row.usageFrom || quote.effectiveTo !== row.usageTo) return 'wrong_dates';
  if (!quote.rates || !quote.rateId || !/^[a-f0-9]{64}$/.test(quote.rateId)) return 'historical_quote_unbound';
  let units = 0n;
  for (const key of quoteKeys) {
    const rate = scaledRate(quote.rates[key]);
    if (rate === null) return 'fabricated_amount';
    units += BigInt(row.tokenComponents[key]) * rate;
  }
  if (quote.usdNumerator !== units.toString() || quote.usdDenominator !== '1000000000000') return 'fabricated_amount';
  const claimsFx = quote.fxId != null || quote.inrNumerator != null || quote.inrPerUsd != null || quote.fxDate != null;
  if (claimsFx) {
    const fx = quote.inrPerUsd ? scaledRate(quote.inrPerUsd) : null;
    if (!quote.fxId || !/^[a-f0-9]{64}$/.test(quote.fxId) || quote.fxDate !== row.usageDate || fx === null || quote.inrDenominator !== '1000000000000000000') return 'mismatched_fx';
    if (quote.inrNumerator !== (units * fx).toString()) return 'mismatched_fx';
  }
  return '';
}
function usageTokenVector(tokens: {readonly input?: {readonly state?: string; readonly value?: number}; readonly cacheRead?: {readonly state?: string; readonly value?: number}; readonly cacheWrite?: {readonly state?: string; readonly value?: number}; readonly output?: {readonly state?: string; readonly value?: number}; readonly reasoning?: {readonly state?: string; readonly value?: number}; readonly total?: {readonly state?: string; readonly value?: number}} | undefined): TokenVector | null {
  if (!tokens) return null;
  const out = {} as Record<string, number>;
  for (const key of ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning', 'total'] as const) {
    const metric = tokens[key];
    if (metric?.state !== 'known' || !Number.isSafeInteger(metric.value) || (metric.value ?? -1) < 0) return null;
    out[key] = metric.value!;
  }
  return out as unknown as TokenVector;
}
export function attributeProvenance(
  observations: readonly ProvenanceObservation[] = [],
  parsers: readonly ParserPin[] = [],
  cards: readonly EffortPriceCard[] = [],
  billing: readonly BillingEvidence[] = [],
  historicalQuotes: readonly HistoricalComponentQuote[] = [],
): ProvenanceReport {
  const rejected: {id: string; reason: string}[] = [];
  const pinVersions = new Map<string, string>();
  for (const pin of parsers) {
    if (typeof pin.parserId !== 'string' || !versionOk(pin.currentVersion)) continue;
    const previous = pinVersions.get(pin.parserId);
    if (previous !== undefined && previous !== pin.currentVersion) {
      rejected.push({id: pin.parserId, reason: 'conflicting_parser_pin'});
    } else pinVersions.set(pin.parserId, pin.currentVersion);
  }
  if (rejected.some(r => r.reason === 'conflicting_parser_pin')) {
    const empty = emptyPopulation();
    return {
      contract: PROVENANCE_CONTRACT, current: empty, legacyIsolated: empty, aheadOfPin: empty, unrecognized: empty, rejected,
      evidenceClasses: {session_setting: empty, segment_setting: empty, effective_request: empty, model_usage: empty},
      roles: {main: empty, delegated: empty, auxiliary: empty, unlabeled: empty},
      combinations: [], effortSpecificEstimates: [], effortIndependentEstimates: [], historicalEstimates: [], actualExpenditure: [], withheld: [],
    };
  }
  const pins = pinVersions;
  const admitted: Admitted[] = [];
  for (const raw of observations) {
    const id = typeof raw?.id === 'string' && raw.id ? raw.id : 'invalid';
    if (!evidenceClasses.includes(raw.evidenceClass as EvidenceClass)) { rejected.push({id, reason: 'evidence_class_invalid'}); continue; }
    if (raw.role !== null && !usageRoles.includes(raw.role as UsageRole)) { rejected.push({id, reason: 'role_not_explicit'}); continue; }
    if (raw.recordedEffort !== null && (typeof raw.recordedEffort !== 'string' || !effortWords.has(raw.recordedEffort) || recordedEffort(raw.recordedEffort) === null)) {
      rejected.push({id, reason: 'effort_not_recorded'});
      continue;
    }
    if (raw.tokens !== null && !safeCount(raw.tokens)) { rejected.push({id, reason: 'token_invalid'}); continue; }
    if (!stamp(raw.observedAt)) { rejected.push({id, reason: 'observed_at_invalid'}); continue; }
    const pin = pins.get(raw.parserId);
    const status = !pin || !versionOk(raw.parserVersion) ? 'unrecognized'
      : compareVersion(raw.parserVersion, pin) < 0 ? 'legacy'
      : compareVersion(raw.parserVersion, pin) > 0 ? 'ahead'
      : 'current';
    admitted.push({
      id,
      provider: typeof raw.provider === 'string' ? raw.provider : null,
      model: typeof raw.model === 'string' ? raw.model : null,
      effort: raw.recordedEffort === null ? null : recordedEffort(raw.recordedEffort),
      tokens: raw.tokens,
      evidenceClass: raw.evidenceClass as EvidenceClass,
      role: raw.role as UsageRole | null,
      status,
      observedAt: raw.observedAt,
      actual: raw.actualExpenditure ?? null,
      billingEvidenceId: typeof raw.billingEvidenceId === 'string' ? raw.billingEvidenceId : null,
      tokenComponents: raw.tokenComponents ?? null,
      assignedSku: raw.assignedSku ?? null,
      usageDate: raw.usageDate ?? null,
      usageFrom: raw.usageFrom ?? null,
      usageTo: raw.usageTo ?? null,
      sourceId: raw.sourceId ?? null,
      signature: JSON.stringify([raw.provider, raw.model, raw.recordedEffort, raw.tokens, raw.evidenceClass, raw.role, raw.parserId, raw.parserVersion, status, raw.observedAt, raw.billingEvidenceId ?? null, raw.actualExpenditure ?? null, raw.tokenComponents ?? null, raw.assignedSku ?? null, raw.usageDate ?? null]),
    });
  }
  const grouped = new Map<string, Admitted[]>();
  for (const row of admitted) grouped.set(row.id, [...(grouped.get(row.id) ?? []), row]);
  const unique: Admitted[] = [];
  for (const [id, rows] of grouped) {
    if (rows.every(r => r.signature === rows[0]?.signature)) unique.push(rows[0]!);
    else rejected.push({id, reason: 'conflicting_duplicate'});
  }

  let current = emptyPopulation(), legacyIsolated = emptyPopulation(), aheadOfPin = emptyPopulation(), unrecognized = emptyPopulation();
  const byClass = {session_setting: emptyPopulation(), segment_setting: emptyPopulation(), effective_request: emptyPopulation(), model_usage: emptyPopulation()};
  const byRole = {main: emptyPopulation(), delegated: emptyPopulation(), auxiliary: emptyPopulation(), unlabeled: emptyPopulation()};
  const combo = new Map<string, ProvenanceCombination>();
  for (const row of unique) {
    const base = row.status === 'current' ? current : row.status === 'legacy' ? legacyIsolated : row.status === 'ahead' ? aheadOfPin : unrecognized;
    const pop = addPopulation(base, row.tokens, row.effort);
    if (pop === null) { rejected.push({id: row.id, reason: 'token_overflow'}); continue; }
    if (row.status === 'current') current = pop;
    else if (row.status === 'legacy') legacyIsolated = pop;
    else if (row.status === 'ahead') aheadOfPin = pop;
    else unrecognized = pop;
    if (row.status !== 'current') continue;
    const classPop = addPopulation(byClass[row.evidenceClass], row.tokens, row.effort);
    const rolePop = addPopulation(byRole[row.role ?? 'unlabeled'], row.tokens, row.effort);
    if (!classPop || !rolePop) { rejected.push({id: row.id, reason: 'token_overflow'}); continue; }
    byClass[row.evidenceClass] = classPop;
    byRole[row.role ?? 'unlabeled'] = rolePop;
    const key = JSON.stringify([row.evidenceClass, row.provider, row.model, row.effort]);
    const prev = combo.get(key);
    combo.set(key, {
      evidenceClass: row.evidenceClass,
      provider: row.provider,
      model: row.model,
      effort: row.effort,
      count: (prev?.count ?? 0) + 1,
      tokens: (prev?.tokens ?? 0) + (row.tokens ?? 0),
    });
  }
  const occupied = evidenceClasses.filter(c => byClass[c].rows > 0);
  if (occupied.length > 1) current = {...current, measuredTokens: null};

  const withheld: {id: string; reason: string}[] = [];
  const effortSpecificEstimates: CostLine[] = [];
  const effortIndependentEstimates: CostLine[] = [];
  const historicalEstimates: CostLine[] = [];
  const actualExpenditure: CostLine[] = [];
  const usableCards = cards.filter(c => stamp(c.effectiveFrom) && stamp(c.effectiveTo) && c.effectiveFrom < c.effectiveTo && scaled(c.usdPerMillion) !== null);
  for (const row of unique) {
    if (row.status !== 'current') continue;
    if (row.billingEvidenceId) {
      const matches = billing.filter(b => b.id === row.billingEvidenceId);
      const evidence = matches.length === 1 ? matches[0] : null;
      if (evidence && moneyText(evidence.numerator) && moneyText(evidence.denominator) && evidence.denominator !== '0') {
        actualExpenditure.push({
          id: row.id, kind: 'actual_expenditure', effortSpecific: false, currency: evidence.currency,
          numerator: evidence.numerator, denominator: evidence.denominator, rateId: evidence.id,
          evidenceClass: row.evidenceClass, effort: row.effort,
        });
      } else withheld.push({id: row.id, reason: 'actual_unverified'});
    } else if (row.actual) withheld.push({id: row.id, reason: 'actual_not_independent'});
    if (row.evidenceClass === 'model_usage') {
      const quotes = historicalQuotes.filter(q => q.observationId === row.id);
      if (quotes.length !== 1) withheld.push({id: row.id, reason: quotes.length > 1 ? 'historical_rate_not_unique' : 'historical_rate_unpinned'});
      else {
        const reason = boundQuoteReason(row, quotes[0]!);
        if (reason) withheld.push({id: row.id, reason});
        else historicalEstimates.push({
          id: row.id, kind: 'api_equivalent', effortSpecific: false, currency: 'USD',
          numerator: quotes[0]!.usdNumerator!, denominator: quotes[0]!.usdDenominator!, rateId: quotes[0]!.rateId!,
          evidenceClass: row.evidenceClass, effort: null,
        });
      }
      continue;
    }
    if (row.evidenceClass !== 'effective_request') { withheld.push({id: row.id, reason: 'evidence_class_not_effective_request'}); continue; }
    if (row.effort === null) { withheld.push({id: row.id, reason: 'effort_unknown'}); continue; }
    const matches = usableCards.filter(c => c.kind === 'api_equivalent' && c.provider === row.provider && c.model === row.model && c.effort === row.effort && c.effectiveFrom <= row.observedAt && row.observedAt < c.effectiveTo);
    if (matches.length === 0) { withheld.push({id: row.id, reason: 'price_unavailable'}); continue; }
    if (matches.length > 1) { withheld.push({id: row.id, reason: 'price_not_unique'}); continue; }
    const selected = matches[0]!;
    if (selected.billingArrangement !== 'blended_total') { withheld.push({id: row.id, reason: 'blended_rate_not_established'}); continue; }
    const rate = scaled(selected.usdPerMillion);
    if (rate === null || row.tokens === null) { withheld.push({id: row.id, reason: 'price_unavailable'}); continue; }
    effortSpecificEstimates.push({
      id: row.id, kind: 'api_equivalent', effortSpecific: true, currency: selected.currency,
      numerator: (BigInt(row.tokens) * rate).toString(), denominator: '1000000000000', rateId: selected.rateId,
      evidenceClass: row.evidenceClass, effort: row.effort,
    });
  }

  return {
    contract: PROVENANCE_CONTRACT,
    current, legacyIsolated, aheadOfPin, unrecognized, rejected,
    evidenceClasses: byClass,
    roles: byRole,
    combinations: [...combo.values()],
    effortSpecificEstimates,
    effortIndependentEstimates,
    historicalEstimates,
    actualExpenditure,
    withheld,
  };
}

export const COLLECTOR_PARSER_PINS: readonly ParserPin[] = [
  { parserId: 'codex-segment', currentVersion: '2.0.0' },
  { parserId: 'hermes-turn', currentVersion: '1.0.0' },
  { parserId: 'antigravity-stream', currentVersion: '1.0.0' },
  { parserId: 't3code-turn', currentVersion: '1.0.0' },
  { parserId: 'hermes-session', currentVersion: '1.4.0' },
  { parserId: 't3code-grok-usage', currentVersion: '1.2.0' },
];

export function projectSessionCohort(rows: readonly {model:string; effort:string; sessions:number}[] | null | undefined, observedAt: string): ProvenanceObservation[] {
  if (!rows?.length || !stamp(observedAt) || !hermesSessionEffort(rows)) return [];
  return rows.map((r, i) => ({
    id: `hermes-session:${i}:${r.model}:${r.effort}`,
    provider: null,
    model: r.model,
    recordedEffort: r.effort === 'unknown' ? null : r.effort,
    reasoningTokens: null,
    tokens: null,
    evidenceClass: 'session_setting',
    role: null,
    parserId: 'hermes-session',
    parserVersion: '1.4.0',
    observedAt,
  }));
}

export function observationsFromStoredEvent(event: {
  readonly naturalKey: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly reasoningTokens: number | null;
  readonly completedAt: string | null;
  readonly startedAt: string | null;
  readonly billingEvidenceId?: string | null;
  readonly actualExpenditure?: {
    readonly currency: 'USD' | 'INR';
    readonly numerator: string;
    readonly denominator: string;
  } | null;
  readonly attribution?: { readonly parserId: string; readonly parserVersion: string; readonly evidenceClass: string | null; readonly role: string | null } | null;
  readonly conflictPayloads?: readonly string[];
}): ProvenanceObservation[] {
  const primary = observationFromStoredAttribution(event);
  const stamped = primary ? {
    ...primary,
    billingEvidenceId: event.billingEvidenceId ?? null,
    actualExpenditure: event.actualExpenditure && event.billingEvidenceId ? {
      rateId: event.billingEvidenceId,
      currency: event.actualExpenditure.currency,
      numerator: event.actualExpenditure.numerator,
      denominator: event.actualExpenditure.denominator,
    } : null,
  } : null;
  const conflicts = (event.conflictPayloads ?? []).flatMap((payload) => {
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(payload) as Record<string, unknown>; } catch { return []; }
    const attribution = parsed['attribution'] && typeof parsed['attribution'] === 'object' ? parsed['attribution'] as Record<string, unknown> : {};
    const evidenceClass = typeof attribution['evidenceClass'] === 'string' ? attribution['evidenceClass'] : event.attribution?.evidenceClass;
    const observedAt = typeof parsed['completedAt'] === 'string' ? parsed['completedAt'] : typeof parsed['startedAt'] === 'string' ? parsed['startedAt'] : event.completedAt ?? event.startedAt;
    const parserId = typeof attribution['parserId'] === 'string' ? attribution['parserId'] : event.attribution?.parserId;
    const parserVersion = typeof attribution['parserVersion'] === 'string' ? attribution['parserVersion'] : event.attribution?.parserVersion;
    if (!evidenceClass || !observedAt || !parserId || !parserVersion) return [];
    const money = parsed['actualExpenditure'] && typeof parsed['actualExpenditure'] === 'object' ? parsed['actualExpenditure'] as Record<string, unknown> : null;
    const rawCurrency = money?.['currency'];
    const currency: 'USD' | 'INR' | null = rawCurrency === 'USD' || rawCurrency === 'INR' ? rawCurrency : null;
    return [{
      id: event.naturalKey,
      provider: typeof parsed['provider'] === 'string' ? parsed['provider'] : event.provider,
      model: typeof parsed['model'] === 'string' ? parsed['model'] : event.model,
      recordedEffort: typeof parsed['reasoningEffort'] === 'string' ? parsed['reasoningEffort'] : null,
      reasoningTokens: typeof parsed['reasoningTokens'] === 'number' ? parsed['reasoningTokens'] : null,
      tokens: null,
      evidenceClass,
      role: attribution['role'] === 'main' || attribution['role'] === 'delegated' || attribution['role'] === 'auxiliary' ? attribution['role'] : null,
      parserId,
      parserVersion,
      observedAt,
      billingEvidenceId: typeof parsed['billingEvidenceId'] === 'string' ? parsed['billingEvidenceId'] : null,
      actualExpenditure: currency ? {
        rateId: typeof parsed['billingEvidenceId'] === 'string' ? parsed['billingEvidenceId'] : 'conflict',
        currency,
        numerator: String(money!['numerator']),
        denominator: String(money!['denominator']),
      } : null,
    }];
  });
  return [...(stamped ? [stamped] : []), ...conflicts];
}

export function observationFromUsageRecord(record: {
  readonly sourceId?: string;
  readonly collectorId?: string;
  readonly grain?: string;
  readonly periodKey?: string;
  readonly actualCost?: unknown;
  readonly estimatedCost?: unknown;
  readonly model?: { readonly state?: string; readonly value?: string };
  readonly provider?: { readonly state?: string; readonly value?: string };
  readonly tokens?: { readonly total?: { readonly state?: string; readonly value?: number }; readonly reasoning?: { readonly state?: string; readonly value?: number } };
  readonly timestamps?: { readonly recordedAt?: string };
}): ProvenanceObservation | null {
  if (record?.sourceId !== 't3code-grok-usage' || record.collectorId !== 't3code-grok-usage') return null;
  if (record.actualCost || record.estimatedCost) return null;
  if (record.model?.state !== 'known' || typeof record.model.value !== 'string') return null;
  if (!record.periodKey || !record.grain || !stamp(record.timestamps?.recordedAt ?? '')) return null;
  return {
    id: `grok:${record.grain}:${record.periodKey}:${record.model.value}`,
    provider: record.provider?.state === 'known' && typeof record.provider.value === 'string' ? record.provider.value : null,
    model: record.model.value,
    recordedEffort: null,
    reasoningTokens: record.tokens?.reasoning?.state === 'known' && typeof record.tokens.reasoning.value === 'number' ? record.tokens.reasoning.value : null,
    tokens: record.tokens?.total?.state === 'known' && typeof record.tokens.total.value === 'number' ? record.tokens.total.value : null,
    evidenceClass: 'model_usage',
    role: null,
    parserId: 't3code-grok-usage',
    parserVersion: '1.2.0',
    observedAt: record.timestamps!.recordedAt!,
    sourceId: record.sourceId ?? null,
    usageDate: record.grain === 'daily' ? record.periodKey ?? null : null,
    tokenComponents: usageTokenVector(record.tokens),
  };
}

export function observationFromStoredAttribution(event: {
  readonly naturalKey: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly reasoningTokens: number | null;
  readonly completedAt: string | null;
  readonly startedAt: string | null;
  readonly attribution?: { readonly parserId: string; readonly parserVersion: string; readonly evidenceClass: string | null; readonly role: string | null } | null;
}): ProvenanceObservation | null {
  const stamp = event.attribution;
  if (!stamp?.evidenceClass) return null;
  const observedAt = event.completedAt ?? event.startedAt;
  if (!observedAt) return null;
  return {
    id: event.naturalKey,
    provider: event.provider,
    model: event.model,
    recordedEffort: event.reasoningEffort,
    reasoningTokens: event.reasoningTokens,
    tokens: null,
    evidenceClass: stamp.evidenceClass,
    role: stamp.role,
    parserId: stamp.parserId,
    parserVersion: stamp.parserVersion,
    observedAt,
  };
}
