import { createContext, useContext } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { setCurrencyPrivacyMask } from '../shared/currency.ts';

export interface AppearanceState {
  readonly privacyRedaction: boolean;
}

const AppearanceContext = createContext<AppearanceState>({ privacyRedaction: false });

export const AppearanceProvider = ({
  privacyRedaction,
  children,
}: {
  readonly privacyRedaction: boolean;
  readonly children: ReactNode;
}): ReactElement => {
  // Fill the shared money formatter before its consumers paint. This is a
  // display mask only; stored observations are not modified.
  setCurrencyPrivacyMask(privacyRedaction);
  return <AppearanceContext.Provider value={{ privacyRedaction }}>{children}</AppearanceContext.Provider>;
};

export const useAppearance = (): AppearanceState => useContext(AppearanceContext);

/** Mask a path or session label. The underlying record is unchanged. */
export const redactLabel = (value: string, enabled: boolean): string => (enabled ? 'Redacted' : value);
