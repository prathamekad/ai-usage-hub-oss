/** Calendar-local automatic dashboard color choice. Manual and OS modes pass through. */
import type { DesktopTheme } from './settings.ts';

export const resolveNativeTheme = (
  preference: DesktopTheme,
  localHour: number,
): 'system' | 'light' | 'dark' => {
  if (preference !== 'auto') return preference;
  return localHour >= 7 && localHour < 19 ? 'light' : 'dark';
};
