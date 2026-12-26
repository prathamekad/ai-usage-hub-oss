/**
 * Main-process window factory. Loads only bundled local content.
 */

import { app, BrowserWindow, session } from 'electron';
import { BROWSER_WINDOW_WEB_PREFERENCES, desktopCsp, shouldAllowNavigation, withContentSecurityPolicy } from './security.ts';

declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;

export const createMainWindow = (): BrowserWindow => {
  const window = new BrowserWindow({
    width: 1280,
    height: 840,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      ...BROWSER_WINDOW_WEB_PREFERENCES,
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!shouldAllowNavigation(url, MAIN_WINDOW_WEBPACK_ENTRY)) event.preventDefault();
  });
  window.webContents.on('will-redirect', (event, url) => {
    if (!shouldAllowNavigation(url, MAIN_WINDOW_WEBPACK_ENTRY)) event.preventDefault();
  });

  const csp = desktopCsp({ development: !app.isPackaged });
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: withContentSecurityPolicy(details.responseHeaders, csp),
    });
  });

  void window.loadURL(MAIN_WINDOW_WEBPACK_ENTRY);
  window.once('ready-to-show', () => window.show());
  return window;
};
