import { randomUUID } from 'node:crypto';
import { BrowserWindow } from 'electron';
import { BROWSER_WINDOW_WEB_PREFERENCES } from '../security.ts';

declare const CREDENTIAL_WINDOW_WEBPACK_ENTRY: string;
declare const CREDENTIAL_WINDOW_PRELOAD_WEBPACK_ENTRY: string;

export const credentialWindowEntry = (): string => CREDENTIAL_WINDOW_WEBPACK_ENTRY;

export const createCredentialWindow = (parent?: BrowserWindow): BrowserWindow => {
  const window = new BrowserWindow({
    width: 540,
    height: 620,
    minWidth: 500,
    minHeight: 560,
    resizable: false,
    maximizable: false,
    minimizable: false,
    show: false,
    autoHideMenuBar: true,
    title: 'Secure Provider Connection',
    ...(parent === undefined ? {} : { parent, modal: true }),
    webPreferences: {
      ...BROWSER_WINDOW_WEB_PREFERENCES,
      preload: CREDENTIAL_WINDOW_PRELOAD_WEBPACK_ENTRY,
      devTools: false,
      spellcheck: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      partition: 'aiuh-secure-credential-' + randomUUID(),
    },
  });

  window.setContentProtection(true);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== CREDENTIAL_WINDOW_WEBPACK_ENTRY) event.preventDefault();
  });
  window.webContents.on('will-redirect', (event, url) => {
    if (url !== CREDENTIAL_WINDOW_WEBPACK_ENTRY) event.preventDefault();
  });

  void window.loadURL(CREDENTIAL_WINDOW_WEBPACK_ENTRY);
  window.once('ready-to-show', () => window.show());
  return window;
};
