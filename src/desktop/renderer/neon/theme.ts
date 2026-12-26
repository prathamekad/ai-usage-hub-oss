import type { DisplayDensity } from '../../shared/protocol.ts';

export interface NeonTheme {
  readonly name: 'Nocturne' | 'Atelier';
  readonly isDark: boolean;
  readonly canvas: string;
  readonly rail: string;
  readonly surface: string;
  readonly surfaceSubtle: string;
  readonly elevated: string;
  readonly hover: string;
  readonly active: string;
  readonly input: string;
  readonly border: string;
  readonly borderSubtle: string;
  readonly borderStrong: string;
  readonly textPrimary: string;
  readonly textSecondary: string;
  readonly textMuted: string;
  readonly accent: string;
  readonly accentHover: string;
  readonly accentText: string;
  readonly onAccent: string;
  readonly onDanger: string;
  readonly accentSoft: string;
  readonly accentBorder: string;
  readonly positive: string;
  readonly positiveSoft: string;
  readonly warning: string;
  readonly warningSoft: string;
  readonly danger: string;
  readonly dangerSoft: string;
  readonly violet: string;
  readonly violetSoft: string;
  readonly trackBg: string;
  readonly gridStroke: string;
  readonly axisTick: string;
  readonly tooltipBg: string;
  readonly tooltipBorder: string;
  readonly tokens: {
    readonly inputUncached: string;
    readonly cacheRead: string;
    readonly cacheWrite: string;
    readonly outputVisible: string;
    readonly reasoning: string;
  };
  readonly providerColors: Readonly<Record<string, string>>;
}

export const NOCTURNE_DARK: NeonTheme = {
  name: 'Nocturne',
  isDark: true,
  canvas: '#121316',
  rail: '#16171B',
  surface: '#1B1D22',
  surfaceSubtle: '#17191D',
  elevated: '#21242B',
  hover: '#252931',
  active: '#2A2F38',
  input: '#14161A',
  border: '#2B2E36',
  borderSubtle: '#22252C',
  borderStrong: '#383D48',
  textPrimary: '#E7E5DF',
  textSecondary: '#A8A59E',
  textMuted: '#8B8881',
  accent: '#52A898',
  accentHover: '#60B7A7',
  accentText: '#6EC2B2',
  onAccent: '#121316',
  onDanger: '#121316',
  accentSoft: 'rgba(82, 168, 152, 0.13)',
  accentBorder: 'rgba(82, 168, 152, 0.30)',
  positive: '#56B389',
  positiveSoft: 'rgba(86, 179, 137, 0.13)',
  warning: '#D49A52',
  warningSoft: 'rgba(212, 154, 82, 0.13)',
  danger: '#DC7E7E',
  dangerSoft: 'rgba(209, 108, 108, 0.13)',
  violet: '#AA91D4',
  violetSoft: 'rgba(157, 131, 201, 0.14)',
  trackBg: '#252830',
  gridStroke: '#24272F',
  axisTick: '#8A8882',
  tooltipBg: '#191B20',
  tooltipBorder: '#353945',
  tokens: {
    inputUncached: '#648DC4',
    cacheRead: '#4FA88B',
    cacheWrite: '#569EA8',
    outputVisible: '#D49A52',
    reasoning: '#9B80C7',
  },
  providerColors: {
    anthropic: '#D48263',
    openai: '#4EA68B',
    google: '#648FC7',
    gemini: '#648FC7',
    xai: '#868F9E',
    deepseek: '#6F98D9',
    zhipu: '#6BB8A6',
    zai: '#6BB8A6',
    'b-ai': '#52A898',
    unknown: '#8B8881',
  },
};

export const ATELIER_LIGHT: NeonTheme = {
  name: 'Atelier',
  isDark: false,
  canvas: '#ECE9E2',
  rail: '#E5E1D8',
  surface: '#F7F5F0',
  surfaceSubtle: '#F0EDE6',
  elevated: '#EFECE5',
  hover: '#EAE6DD',
  active: '#E2DDD2',
  input: '#FAF8F4',
  border: '#D7D2C7',
  borderSubtle: '#E4E0D7',
  borderStrong: '#C2BCB0',
  textPrimary: '#22211E',
  textSecondary: '#58554E',
  textMuted: '#68645C',
  accent: '#2B7569',
  accentHover: '#236258',
  accentText: '#1F5E54',
  onAccent: '#FAF9F5',
  onDanger: '#FAF9F5',
  accentSoft: 'rgba(43, 117, 105, 0.10)',
  accentBorder: 'rgba(43, 117, 105, 0.28)',
  positive: '#236F50',
  positiveSoft: 'rgba(42, 125, 92, 0.10)',
  warning: '#8F5616',
  warningSoft: 'rgba(174, 113, 34, 0.11)',
  danger: '#A83D3D',
  dangerSoft: 'rgba(182, 75, 75, 0.10)',
  violet: '#7659A3',
  violetSoft: 'rgba(118, 89, 163, 0.10)',
  trackBg: '#DFDAD0',
  gridStroke: '#E0DBD1',
  axisTick: '#6D6961',
  tooltipBg: '#FAF8F4',
  tooltipBorder: '#CCC6B9',
  tokens: {
    inputUncached: '#446FA1',
    cacheRead: '#297355',
    cacheWrite: '#377E8A',
    outputVisible: '#BE7B2E',
    reasoning: '#775AA3',
  },
  providerColors: {
    anthropic: '#C26546',
    openai: '#2A8268',
    google: '#3E6FA8',
    gemini: '#3E6FA8',
    xai: '#646E7D',
    deepseek: '#4A72B8',
    zhipu: '#3A8270',
    zai: '#3A8270',
    'b-ai': '#2B7569',
    unknown: '#68645C',
  },
};

// Native WebView surfaces; keep the existing Electron/web palettes intact.
const NATIVE_DARK: NeonTheme = {
  ...NOCTURNE_DARK,
  canvas: '#131a22',
  rail: '#17202a',
  surface: '#1b242e',
  surfaceSubtle: '#18212b',
  elevated: '#242f3a',
  hover: '#283544',
  active: '#303d4c',
  input: '#141a21',
  border: '#34414e',
  borderSubtle: '#293643',
  borderStrong: '#465565',
  textPrimary: '#edf2f7',
  textSecondary: '#b8c5d4',
  textMuted: '#9aaabd',
  gridStroke: '#34414e',
  axisTick: '#a9b8c9',
  tooltipBg: '#202b36',
  tooltipBorder: '#465565',
};

const NATIVE_LIGHT: NeonTheme = {
  ...ATELIER_LIGHT,
  canvas: '#eef3f8',
  rail: '#e8eef5',
  surface: '#fbfcfe',
  surfaceSubtle: '#f1f5f9',
  elevated: '#f5f8fb',
  hover: '#e4ecf4',
  active: '#dce7f1',
  input: '#ffffff',
  border: '#c7d2df',
  borderSubtle: '#dce5ee',
  borderStrong: '#a9b8ca',
  textPrimary: '#172534',
  textSecondary: '#3d5064',
  textMuted: '#52667a',
  gridStroke: '#dce5ee',
  axisTick: '#52667a',
  tooltipBg: '#ffffff',
  tooltipBorder: '#a9b8ca',
};

export const getTheme = (isDark: boolean): NeonTheme => {
  const native = typeof document !== 'undefined' && document.documentElement.dataset.nativePreview === 'true';
  return isDark ? (native ? NATIVE_DARK : NOCTURNE_DARK) : (native ? NATIVE_LIGHT : ATELIER_LIGHT);
};

export interface DensityConfig {
  readonly isAnalyst: boolean;
  readonly workspacePad: string;
  readonly sectionGap: string;
  readonly gridGap: string;
  readonly panelHeaderPad: string;
  readonly panelBodyPad: string;
  readonly kpiPad: string;
  readonly kpiValueClass: string;
  readonly tableHeadPad: string;
  readonly tableCellPad: string;
  readonly chartHeightPrimary: number;
  readonly chartHeightSecondary: number;
  readonly railWidth: string;
  readonly navItemPad: string;
  readonly titleSize: string;
  readonly cardInsetPad: string;
}

export const getDensity = (densityMode: DisplayDensity): DensityConfig => {
  const isAnalyst = densityMode === 'analyst';
  return {
    isAnalyst,
    workspacePad: isAnalyst ? 'px-4 py-3' : 'px-6 py-5',
    sectionGap: isAnalyst ? 'space-y-3' : 'space-y-5',
    gridGap: isAnalyst ? 'gap-2.5' : 'gap-4',
    panelHeaderPad: isAnalyst ? 'px-3.5 py-2' : 'px-5 py-3.5',
    panelBodyPad: isAnalyst ? 'p-3' : 'p-5',
    kpiPad: isAnalyst ? 'px-3.5 py-2.5' : 'px-5 py-4',
    kpiValueClass: isAnalyst ? 'text-[19px]' : 'text-[24px]',
    tableHeadPad: isAnalyst ? 'px-3 py-1.5 text-[10px]' : 'px-4 py-2.5 text-[10.5px]',
    tableCellPad: isAnalyst ? 'px-3 py-1.5 text-[11.5px]' : 'px-4 py-2.5 text-[12.5px]',
    chartHeightPrimary: isAnalyst ? 220 : 276,
    chartHeightSecondary: isAnalyst ? 205 : 258,
    railWidth: isAnalyst ? 'w-[208px]' : 'w-[228px]',
    navItemPad: isAnalyst ? 'px-2.5 py-1.5 text-[12px]' : 'px-3 py-2 text-[12.5px]',
    titleSize: isAnalyst ? 'text-[11px]' : 'text-[11.5px]',
    cardInsetPad: isAnalyst ? 'p-2.5' : 'p-3.5',
  };
};

export const getProviderColor = (providerKey: string, t: NeonTheme): string =>
  t.providerColors[providerKey] ?? t.accent;
