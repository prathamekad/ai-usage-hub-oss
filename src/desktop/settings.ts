/**
 * D4 desktop settings schema (v1).
 *
 * Pure: no Node, no Electron, no filesystem. The versioned shape, the strict
 * parsing of the stored file, the strict patch validation and the threshold rules
 * are decided here and proven by tests; the store that touches disk and the
 * Electron main process only carry these values around.
 *
 * Nothing in this schema is a credential, a path or a raw diagnostic: settings
 * hold user preferences only. Unknown versions, malformed content and rejected
 * patches fall back to documented defaults or fail closed instead of crashing a
 * start-up or writing a half-valid file.
 */

import {
  DEFAULT_KIRO_CREDIT_ESTIMATION,
  isKiroCreditEstimationMode,
  isValidKiroCacheHitRate,
  isValidKiroUsdPerCredit,
} from '../metrics/kiro-credit-estimate.ts';
import type { KiroCreditEstimationSettings } from '../metrics/kiro-credit-estimate.ts';

export const DESKTOP_SETTINGS_VERSION = 1;

/** The whole v1 cadence set. Anything else is not a v1 setting. */
export const REFRESH_INTERVAL_OPTIONS = [5, 15, 30, 60] as const;
export type DesktopRefreshIntervalMinutes = (typeof REFRESH_INTERVAL_OPTIONS)[number];

export const THEME_OPTIONS = ['auto', 'system', 'light', 'dark'] as const;
export type DesktopTheme = (typeof THEME_OPTIONS)[number];

/** Renderer density. Optional on disk so an older v1 file still loads. */
export const DISPLAY_DENSITY_OPTIONS = ['comfortable', 'analyst'] as const;
export type DisplayDensity = (typeof DISPLAY_DENSITY_OPTIONS)[number];

/** Display currency preference. Optional on disk so an older v1 file still loads. */
export const CURRENCY_OPTIONS = ['USD', 'INR'] as const;
export type DesktopCurrency = (typeof CURRENCY_OPTIONS)[number];

export const QUOTA_ALERT_THRESHOLD_MIN = 50;
export const QUOTA_ALERT_THRESHOLD_MAX = 95;
export const MAX_MANUAL_MODEL_PRICES = 64;
export const MANUAL_FX_RATE_MIN = 1;
export const MANUAL_FX_RATE_MAX = 1000;

export interface ManualModelPriceOverride {
  readonly inputUsdPer1M: number;
  readonly cacheReadUsdPer1M: number;
  readonly cacheWriteUsdPer1M?: number;
  readonly outputUsdPer1M: number;
  readonly reasoningUsdPer1M?: number;
  readonly effectiveDate: string;
  readonly note?: string;
}

const isDisplayDensity = (value: unknown): value is DisplayDensity =>
  (DISPLAY_DENSITY_OPTIONS as readonly string[]).includes(value as string);

const isCurrency = (value: unknown): value is DesktopCurrency =>
  (CURRENCY_OPTIONS as readonly string[]).includes(value as string);

const isQuotaAlertThreshold = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= QUOTA_ALERT_THRESHOLD_MIN &&
  value <= QUOTA_ALERT_THRESHOLD_MAX;

export const isValidManualExchangeRate = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= MANUAL_FX_RATE_MIN &&
  value <= MANUAL_FX_RATE_MAX;

const isValidModelRate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000;

const isValidModelKey = (key: unknown): key is string =>
  typeof key === 'string' &&
  key.length >= 2 &&
  key.length <= 100 &&
  key === key.trim() &&
  /^[a-z0-9][a-z0-9._:/+-]{1,99}$/i.test(key);

const parseManualModelOverride = (value: unknown): ManualModelPriceOverride | undefined => {
  if (!isPlainObject(value)) return undefined;
  if (
    !hasOnlyKeys(value, [
      'inputUsdPer1M',
      'cacheReadUsdPer1M',
      'cacheWriteUsdPer1M',
      'outputUsdPer1M',
      'reasoningUsdPer1M',
      'effectiveDate',
      'note',
    ])
  ) {
    return undefined;
  }
  if (
    !isValidModelRate(value['inputUsdPer1M']) ||
    !isValidModelRate(value['cacheReadUsdPer1M']) ||
    !isValidModelRate(value['outputUsdPer1M']) ||
    (value['cacheWriteUsdPer1M'] !== undefined && !isValidModelRate(value['cacheWriteUsdPer1M'])) ||
    (value['reasoningUsdPer1M'] !== undefined && !isValidModelRate(value['reasoningUsdPer1M'])) ||
    typeof value['effectiveDate'] !== 'string' ||
    !/^20\d\d-\d\d-\d\d$/.test(value['effectiveDate']) ||
    (value['note'] !== undefined &&
      (typeof value['note'] !== 'string' ||
        value['note'].length > 80 ||
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u001f\u007f]/.test(value['note'])))
  ) {
    return undefined;
  }
  return {
    inputUsdPer1M: value['inputUsdPer1M'],
    cacheReadUsdPer1M: value['cacheReadUsdPer1M'],
    ...(value['cacheWriteUsdPer1M'] === undefined ? {} : { cacheWriteUsdPer1M: value['cacheWriteUsdPer1M'] }),
    outputUsdPer1M: value['outputUsdPer1M'],
    ...(value['reasoningUsdPer1M'] === undefined ? {} : { reasoningUsdPer1M: value['reasoningUsdPer1M'] }),
    effectiveDate: value['effectiveDate'],
    ...(value['note'] === undefined ? {} : { note: value['note'] }),
  };
};

const parseManualModelPrices = (
  value: unknown,
  allowDeletes: boolean,
): Record<string, ManualModelPriceOverride | null> | undefined => {
  if (!isPlainObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length > MAX_MANUAL_MODEL_PRICES) return undefined;
  const out: Record<string, ManualModelPriceOverride | null> = {};
  for (const key of keys) {
    if (!isValidModelKey(key)) return undefined;
    const item = value[key];
    if (item === null && allowDeletes) {
      out[key] = null;
      continue;
    }
    const parsed = parseManualModelOverride(item);
    if (!parsed) return undefined;
    out[key] = parsed;
  }
  return out;
};

const KIRO_CREDIT_ESTIMATION_KEYS = ['enabled', 'mode', 'usdPerCredit', 'cacheHitRate'] as const;

/**
 * A stored object must carry every key; a patch (`base` given) may carry any
 * subset, merged over `base`. Unknown keys or any out-of-range value reject it.
 */
const parseKiroCreditEstimation = (
  value: unknown,
  base?: KiroCreditEstimationSettings,
): KiroCreditEstimationSettings | undefined => {
  if (!isPlainObject(value) || !hasOnlyKeys(value, KIRO_CREDIT_ESTIMATION_KEYS)) return undefined;
  if (base === undefined && KIRO_CREDIT_ESTIMATION_KEYS.some((key) => value[key] === undefined)) return undefined;
  const pick = (key: (typeof KIRO_CREDIT_ESTIMATION_KEYS)[number]): unknown => value[key] ?? base?.[key];
  const enabled = pick('enabled');
  const mode = pick('mode');
  const usdPerCredit = pick('usdPerCredit');
  const cacheHitRate = pick('cacheHitRate');
  if (!isBoolean(enabled) || !isKiroCreditEstimationMode(mode) || !isValidKiroUsdPerCredit(usdPerCredit) || !isValidKiroCacheHitRate(cacheHitRate)) {
    return undefined;
  }
  return { enabled, mode, usdPerCredit, cacheHitRate };
};

/** The effective Kiro credit estimation settings; absent on disk means the documented off-by-default values. */
export const kiroCreditEstimationSettings = (settings: Pick<DesktopSettingsV1, 'kiroCreditEstimation'>): KiroCreditEstimationSettings =>
  settings.kiroCreditEstimation ?? DEFAULT_KIRO_CREDIT_ESTIMATION;

/** Bounds keep one file from growing without limit; both are generous for D4. */
export const MAX_LOW_BALANCE_THRESHOLDS = 64;
export const MAX_THRESHOLD_KEY_LENGTH = 200;
export const MAX_THRESHOLD_VALUE_LENGTH = 16;

export interface DesktopAlertSettings {
  readonly collectionFailure: boolean;
  readonly lowBalance: boolean;
  /** Keyed by StoredBalanceSnapshot.naturalKey; values are decimal integer strings. */
  readonly lowBalanceThresholds: Readonly<Record<string, string>>;
}

export interface DesktopSettingsV1 {
  readonly version: 1;
  readonly refreshIntervalMinutes: DesktopRefreshIntervalMinutes;
  readonly refreshOnLaunch: boolean;
  readonly runInBackground: boolean;
  readonly startAtLogin: boolean;
  readonly offline: boolean;
  readonly minimizeToTray: boolean;
  readonly theme: DesktopTheme;
  readonly displayDensity: DisplayDensity;
  readonly privacyRedaction: boolean;
  readonly navigationCollapsed: boolean;
  readonly currency: DesktopCurrency;
  readonly quotaAlertThreshold: number;
  readonly includeLocalElectricity: boolean;
  readonly manualExchangeRateInrPerUsd?: number;
  readonly manualModelPrices?: Readonly<Record<string, ManualModelPriceOverride>>;
  /** Opt-in Kiro credit -> USD estimate; absent means off (see kiroCreditEstimationSettings). */
  readonly kiroCreditEstimation?: KiroCreditEstimationSettings;
  readonly alerts: DesktopAlertSettings;
}

/**
 * The one value that cannot be a fixed default: when no valid desktop setting
 * exists, offline inherits the existing configuration (environment) value, so a
 * user who runs offline stays offline until they say otherwise in Settings.
 */
export interface DesktopSettingsDefaults {
  readonly offline: boolean;
}

export const defaultDesktopSettings = (defaults: DesktopSettingsDefaults): DesktopSettingsV1 => ({
  version: 1,
  refreshIntervalMinutes: 15,
  refreshOnLaunch: true,
  runInBackground: true,
  startAtLogin: false,
  offline: defaults.offline,
  minimizeToTray: true,
  theme: 'auto',
  displayDensity: 'comfortable',
  privacyRedaction: false,
  navigationCollapsed: false,
  currency: 'USD',
  quotaAlertThreshold: 80,
  includeLocalElectricity: false,
  alerts: {
    collectionFailure: true,
    lowBalance: false,
    lowBalanceThresholds: {},
  },
});

/** A threshold is a non-negative safe-integer decimal string. `0` is valid. */
export const isValidThresholdValue = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_THRESHOLD_VALUE_LENGTH &&
  /^(0|[1-9][0-9]*)$/.test(value) &&
  Number.isSafeInteger(Number(value));

/**
 * Threshold keys are balance natural keys (source|provider|account|kind): a
 * bounded, non-empty, printable string. NUL and control characters cannot come
 * out of a natural key and are rejected here too.
 */
export const isValidThresholdKey = (key: unknown): key is string =>
  typeof key === 'string' &&
  key.length > 0 &&
  key.length <= MAX_THRESHOLD_KEY_LENGTH &&
  key.trim() === key &&
  // eslint-disable-next-line no-control-regex
  !/[\u0000-\u001f\u007f]/.test(key);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOnlyKeys = (record: Record<string, unknown>, allowed: readonly string[]): boolean => {
  const allowedSet = new Set(allowed);
  return Object.keys(record).every((key) => allowedSet.has(key));
};

const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

const asBoolean = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

const isRefreshInterval = (value: unknown): value is DesktopRefreshIntervalMinutes =>
  (REFRESH_INTERVAL_OPTIONS as readonly number[]).includes(value as number);

const isTheme = (value: unknown): value is DesktopTheme => (THEME_OPTIONS as readonly string[]).includes(value as string);

const parseThresholdEntries = (
  value: unknown,
  allowDeletes: boolean,
): Record<string, string | null> | undefined => {
  if (!isPlainObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length > MAX_LOW_BALANCE_THRESHOLDS) return undefined;
  const parsed: Record<string, string | null> = {};
  for (const key of keys) {
    if (!isValidThresholdKey(key)) return undefined;
    const threshold = value[key];
    if (threshold === null && allowDeletes) {
      parsed[key] = null;
      continue;
    }
    if (!isValidThresholdValue(threshold)) return undefined;
    parsed[key] = threshold;
  }
  return parsed;
};

const parseAlertsFile = (value: unknown): DesktopAlertSettings | undefined => {
  if (!isPlainObject(value)) return undefined;
  if (!hasOnlyKeys(value, ['collectionFailure', 'lowBalance', 'lowBalanceThresholds'])) return undefined;
  const { collectionFailure, lowBalance } = value;
  if (!isBoolean(collectionFailure) || !isBoolean(lowBalance)) return undefined;
  const entries = parseThresholdEntries(value['lowBalanceThresholds'], false);
  if (entries === undefined) return undefined;
  const lowBalanceThresholds: Record<string, string> = {};
  for (const [key, entry] of Object.entries(entries)) {
    if (entry === null) return undefined;
    lowBalanceThresholds[key] = entry;
  }
  return { collectionFailure, lowBalance, lowBalanceThresholds };
};

export interface DesktopSettingsFileResult {
  readonly settings: DesktopSettingsV1;
  /** True when the stored file was missing, unreadable or invalid. */
  readonly usedDefaults: boolean;
  /** Fixed, sanitized text; never raw file content. */
  readonly diagnostic?: string;
}

export const DESKTOP_SETTINGS_INVALID_DIAGNOSTIC =
  'The desktop settings file was invalid; documented defaults are in use.';

export const DESKTOP_SETTINGS_UNREADABLE_DIAGNOSTIC =
  'The desktop settings file could not be read; documented defaults are in use.';

/**
 * Strict file validation: the whole object or nothing. A partial or malformed
 * file never half-applies; the caller gets documented defaults instead.
 */
export const parseDesktopSettingsFile = (input: unknown, defaults: DesktopSettingsDefaults): DesktopSettingsFileResult => {
  const fallback = (diagnostic: string): DesktopSettingsFileResult => ({
    settings: defaultDesktopSettings(defaults),
    usedDefaults: true,
    diagnostic,
  });

  if (!isPlainObject(input)) return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
  if (
    !hasOnlyKeys(input, [
      'version',
      'refreshIntervalMinutes',
      'refreshOnLaunch',
      'runInBackground',
      'startAtLogin',
      'offline',
      'minimizeToTray',
      'theme',
      'displayDensity',
      'privacyRedaction',
      'navigationCollapsed',
      'currency',
      'quotaAlertThreshold',
      'includeLocalElectricity',
      'manualExchangeRateInrPerUsd',
      'manualModelPrices',
      'kiroCreditEstimation',
      'alerts',
    ])
  ) {
    return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
  }
  if (input['version'] !== DESKTOP_SETTINGS_VERSION) return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
  if (!isRefreshInterval(input['refreshIntervalMinutes'])) return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
  const refreshOnLaunch = asBoolean(input['refreshOnLaunch']);
  const runInBackground = asBoolean(input['runInBackground']);
  const startAtLogin = asBoolean(input['startAtLogin']);
  const offline = asBoolean(input['offline']);
  const minimizeToTray = asBoolean(input['minimizeToTray']);
  if (
    refreshOnLaunch === undefined ||
    runInBackground === undefined ||
    startAtLogin === undefined ||
    offline === undefined ||
    minimizeToTray === undefined
  ) {
    return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
  }
  if (!isTheme(input['theme'])) return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
  const displayDensity = input['displayDensity'] === undefined ? 'comfortable' : input['displayDensity'];
  const privacyRedaction = input['privacyRedaction'] === undefined ? false : input['privacyRedaction'];
  const navigationCollapsed = input['navigationCollapsed'] === undefined ? false : input['navigationCollapsed'];
  const currency = input['currency'] === undefined ? 'USD' : input['currency'];
  const quotaAlertThreshold = input['quotaAlertThreshold'] === undefined ? 80 : input['quotaAlertThreshold'];
  const includeLocalElectricity = input['includeLocalElectricity'] === undefined ? false : input['includeLocalElectricity'];
  const rawManualFx = input['manualExchangeRateInrPerUsd'];
  if (rawManualFx !== undefined && !isValidManualExchangeRate(rawManualFx)) {
    return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
  }
  const rawManualPrices = input['manualModelPrices'];
  let parsedManualPrices: Record<string, ManualModelPriceOverride> | undefined;
  if (rawManualPrices !== undefined) {
    const entries = parseManualModelPrices(rawManualPrices, false);
    if (entries === undefined) return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
    parsedManualPrices = {};
    for (const [k, v] of Object.entries(entries)) {
      if (v === null) return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
      parsedManualPrices[k] = v;
    }
  }
  const rawKiroEstimation = input['kiroCreditEstimation'];
  const kiroCreditEstimation = rawKiroEstimation === undefined ? undefined : parseKiroCreditEstimation(rawKiroEstimation);
  if (rawKiroEstimation !== undefined && kiroCreditEstimation === undefined) return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
  if (
    !isDisplayDensity(displayDensity) ||
    !isBoolean(privacyRedaction) ||
    !isBoolean(navigationCollapsed) ||
    !isCurrency(currency) ||
    !isQuotaAlertThreshold(quotaAlertThreshold) ||
    !isBoolean(includeLocalElectricity)
  ) {
    return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
  }
  const alerts = parseAlertsFile(input['alerts']);
  if (alerts === undefined) return fallback(DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);

  return {
    settings: {
      version: 1,
      refreshIntervalMinutes: input['refreshIntervalMinutes'],
      refreshOnLaunch,
      runInBackground,
      startAtLogin,
      offline,
      minimizeToTray,
      theme: input['theme'],
      displayDensity,
      privacyRedaction,
      navigationCollapsed,
      currency,
      quotaAlertThreshold,
      includeLocalElectricity,
      ...(rawManualFx === undefined ? {} : { manualExchangeRateInrPerUsd: rawManualFx }),
      ...(parsedManualPrices === undefined ? {} : { manualModelPrices: parsedManualPrices }),
      ...(kiroCreditEstimation === undefined ? {} : { kiroCreditEstimation }),
      alerts,
    },
    usedDefaults: false,
  };
};

/** Parses stored text; a JSON syntax error is the same as an invalid file. */
export const parseDesktopSettingsText = (
  text: string,
  defaults: DesktopSettingsDefaults,
): DesktopSettingsFileResult => {
  try {
    return parseDesktopSettingsFile(JSON.parse(text) as unknown, defaults);
  } catch {
    return {
      settings: defaultDesktopSettings(defaults),
      usedDefaults: true,
      diagnostic: DESKTOP_SETTINGS_INVALID_DIAGNOSTIC,
    };
  }
};

export const INVALID_SETTINGS_PATCH = 'invalid settings patch';

export interface DesktopSettingsPatch {
  readonly refreshIntervalMinutes?: DesktopRefreshIntervalMinutes;
  readonly refreshOnLaunch?: boolean;
  readonly runInBackground?: boolean;
  readonly startAtLogin?: boolean;
  readonly offline?: boolean;
  readonly minimizeToTray?: boolean;
  readonly theme?: DesktopTheme;
  readonly displayDensity?: DisplayDensity;
  readonly privacyRedaction?: boolean;
  readonly navigationCollapsed?: boolean;
  readonly currency?: DesktopCurrency;
  readonly quotaAlertThreshold?: number;
  readonly includeLocalElectricity?: boolean;
  readonly manualExchangeRateInrPerUsd?: number | null;
  readonly manualModelPrices?: Readonly<Record<string, ManualModelPriceOverride | null>>;
  /** Any subset; merged over the current (or default) values and stored complete. */
  readonly kiroCreditEstimation?: Partial<KiroCreditEstimationSettings>;
  readonly alerts?: {
    readonly collectionFailure?: boolean;
    readonly lowBalance?: boolean;
    /** A string sets or replaces one threshold; `null` deletes it. */
    readonly lowBalanceThresholds?: Readonly<Record<string, string | null>>;
  };
}

/**
 * Strict patch validation. Unknown keys, wrong types, oversized maps and invalid
 * threshold values all throw the same fixed error, so an invalid patch can never
 * be half-applied: the caller either gets a complete valid v1 object back or
 * nothing at all.
 */
export const parseDesktopSettingsPatch = (input: unknown, current: DesktopSettingsV1): DesktopSettingsV1 => {
  const invalid = (): never => {
    throw new Error(INVALID_SETTINGS_PATCH);
  };

  if (!isPlainObject(input)) return invalid();
  const record = input as Record<string, unknown>;
  if (
    !hasOnlyKeys(record, [
      'refreshIntervalMinutes',
      'refreshOnLaunch',
      'runInBackground',
      'startAtLogin',
      'offline',
      'minimizeToTray',
      'theme',
      'displayDensity',
      'privacyRedaction',
      'navigationCollapsed',
      'currency',
      'quotaAlertThreshold',
      'includeLocalElectricity',
      'manualExchangeRateInrPerUsd',
      'manualModelPrices',
      'kiroCreditEstimation',
      'alerts',
    ])
  ) {
    return invalid();
  }

  const pickBoolean = (source: Record<string, unknown>, key: string): boolean | undefined => {
    const value = source[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'boolean') return invalid();
    return value;
  };
  const pickRefreshInterval = (key: string): DesktopRefreshIntervalMinutes | undefined => {
    const value = record[key];
    if (value === undefined) return undefined;
    if (!isRefreshInterval(value)) return invalid();
    return value;
  };
  const pickTheme = (key: string): DesktopTheme | undefined => {
    const value = record[key];
    if (value === undefined) return undefined;
    if (!isTheme(value)) return invalid();
    return value;
  };

  const refreshIntervalMinutes = pickRefreshInterval('refreshIntervalMinutes');
  const refreshOnLaunch = pickBoolean(record, 'refreshOnLaunch');
  const runInBackground = pickBoolean(record, 'runInBackground');
  const startAtLogin = pickBoolean(record, 'startAtLogin');
  const offline = pickBoolean(record, 'offline');
  const minimizeToTray = pickBoolean(record, 'minimizeToTray');
  const theme = pickTheme('theme');
  const displayDensityValue = record['displayDensity'];
  const displayDensity = displayDensityValue === undefined
    ? undefined
    : isDisplayDensity(displayDensityValue) ? displayDensityValue : invalid();
  const privacyRedaction = pickBoolean(record, 'privacyRedaction');
  const navigationCollapsed = pickBoolean(record, 'navigationCollapsed');
  const currencyValue = record['currency'];
  const currency = currencyValue === undefined
    ? undefined
    : isCurrency(currencyValue) ? currencyValue : invalid();
  const quotaAlertThresholdValue = record['quotaAlertThreshold'];
  const quotaAlertThreshold = quotaAlertThresholdValue === undefined
    ? undefined
    : isQuotaAlertThreshold(quotaAlertThresholdValue) ? quotaAlertThresholdValue : invalid();
  const includeLocalElectricity = pickBoolean(record, 'includeLocalElectricity');
  let nextManualFx: number | undefined = current.manualExchangeRateInrPerUsd;
  if ('manualExchangeRateInrPerUsd' in record) {
    const fxVal = record['manualExchangeRateInrPerUsd'];
    if (fxVal === null) {
      nextManualFx = undefined;
    } else if (isValidManualExchangeRate(fxVal)) {
      nextManualFx = fxVal;
    } else {
      return invalid();
    }
  }
  let nextManualModelPrices: Record<string, ManualModelPriceOverride> | undefined =
    current.manualModelPrices ? { ...current.manualModelPrices } : undefined;
  if ('manualModelPrices' in record && record['manualModelPrices'] !== undefined) {
    const entries = parseManualModelPrices(record['manualModelPrices'], true);
    if (entries === undefined) return invalid();
    const map: Record<string, ManualModelPriceOverride> = { ...(current.manualModelPrices ?? {}) };
    for (const [k, v] of Object.entries(entries)) {
      if (v === null) {
        delete map[k];
      } else {
        map[k] = v;
      }
    }
    if (Object.keys(map).length > MAX_MANUAL_MODEL_PRICES) return invalid();
    nextManualModelPrices = Object.keys(map).length > 0 ? map : undefined;
  }

  const kiroPatch = record['kiroCreditEstimation'];
  const kiroCreditEstimation = kiroPatch === undefined
    ? current.kiroCreditEstimation
    : parseKiroCreditEstimation(kiroPatch, kiroCreditEstimationSettings(current)) ?? invalid();

  let alerts = current.alerts;
  const alertsPatch = record['alerts'];
  if (alertsPatch !== undefined) {
    if (!isPlainObject(alertsPatch)) return invalid();
    const alertsRecord = alertsPatch as Record<string, unknown>;
    if (!hasOnlyKeys(alertsRecord, ['collectionFailure', 'lowBalance', 'lowBalanceThresholds'])) return invalid();
    const collectionFailure = pickBoolean(alertsRecord, 'collectionFailure');
    const lowBalance = pickBoolean(alertsRecord, 'lowBalance');

    const thresholds: Record<string, string> = { ...current.alerts.lowBalanceThresholds };
    const thresholdsPatch = alertsRecord['lowBalanceThresholds'];
    if (thresholdsPatch !== undefined) {
      const entries = parseThresholdEntries(thresholdsPatch, true);
      if (entries === undefined) return invalid();
      for (const [key, value] of Object.entries(entries)) {
        if (value === null) {
          delete thresholds[key];
          continue;
        }
        thresholds[key] = value;
      }
      if (Object.keys(thresholds).length > MAX_LOW_BALANCE_THRESHOLDS) return invalid();
    }

    alerts = {
      collectionFailure: collectionFailure ?? current.alerts.collectionFailure,
      lowBalance: lowBalance ?? current.alerts.lowBalance,
      lowBalanceThresholds: thresholds,
    };
  }

  return {
    version: 1,
    refreshIntervalMinutes: refreshIntervalMinutes ?? current.refreshIntervalMinutes,
    refreshOnLaunch: refreshOnLaunch ?? current.refreshOnLaunch,
    runInBackground: runInBackground ?? current.runInBackground,
    startAtLogin: startAtLogin ?? current.startAtLogin,
    offline: offline ?? current.offline,
    minimizeToTray: minimizeToTray ?? current.minimizeToTray,
    theme: theme ?? current.theme,
    displayDensity: displayDensity ?? current.displayDensity,
    privacyRedaction: privacyRedaction ?? current.privacyRedaction,
    navigationCollapsed: navigationCollapsed ?? current.navigationCollapsed,
    currency: currency ?? current.currency,
    quotaAlertThreshold: quotaAlertThreshold ?? current.quotaAlertThreshold,
    includeLocalElectricity: includeLocalElectricity ?? current.includeLocalElectricity,
    ...(nextManualFx === undefined ? {} : { manualExchangeRateInrPerUsd: nextManualFx }),
    ...(nextManualModelPrices === undefined ? {} : { manualModelPrices: nextManualModelPrices }),
    ...(kiroCreditEstimation === undefined ? {} : { kiroCreditEstimation }),
    alerts,
  };
};

/** A fresh copy for the renderer: exactly the v1 schema, no shared references. */
export const publicDesktopSettings = (settings: DesktopSettingsV1): DesktopSettingsV1 => ({
  version: 1,
  refreshIntervalMinutes: settings.refreshIntervalMinutes,
  refreshOnLaunch: settings.refreshOnLaunch,
  runInBackground: settings.runInBackground,
  startAtLogin: settings.startAtLogin,
  offline: settings.offline,
  minimizeToTray: settings.minimizeToTray,
  theme: settings.theme,
  displayDensity: settings.displayDensity,
  privacyRedaction: settings.privacyRedaction,
  navigationCollapsed: settings.navigationCollapsed,
  currency: settings.currency,
  quotaAlertThreshold: settings.quotaAlertThreshold,
  includeLocalElectricity: settings.includeLocalElectricity,
  ...(settings.manualExchangeRateInrPerUsd === undefined
    ? {}
    : { manualExchangeRateInrPerUsd: settings.manualExchangeRateInrPerUsd }),
  ...(settings.manualModelPrices === undefined
    ? {}
    : { manualModelPrices: Object.fromEntries(Object.entries(settings.manualModelPrices).map(([k, v]) => [k, { ...v }])) }),
  ...(settings.kiroCreditEstimation === undefined ? {} : { kiroCreditEstimation: { ...settings.kiroCreditEstimation } }),
  alerts: {
    collectionFailure: settings.alerts.collectionFailure,
    lowBalance: settings.alerts.lowBalance,
    lowBalanceThresholds: { ...settings.alerts.lowBalanceThresholds },
  },
});
