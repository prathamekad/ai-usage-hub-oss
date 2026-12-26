import { contextBridge, ipcRenderer } from 'electron';
import { CREDENTIAL_WINDOW_CHANNELS } from './protocol.ts';
import type { CredentialWindowBridge } from './protocol.ts';

const bridge: CredentialWindowBridge = {
  getContext: () => ipcRenderer.invoke(CREDENTIAL_WINDOW_CHANNELS.getContext),
  test: (value) => ipcRenderer.invoke(CREDENTIAL_WINDOW_CHANNELS.test, value),
  useSession: (value) => ipcRenderer.invoke(CREDENTIAL_WINDOW_CHANNELS.useSession, value),
  saveSecurely: (value) => ipcRenderer.invoke(CREDENTIAL_WINDOW_CHANNELS.saveSecurely, value),
  close: () => ipcRenderer.invoke(CREDENTIAL_WINDOW_CHANNELS.close),
};

contextBridge.exposeInMainWorld('aiUsageCredential', bridge);
