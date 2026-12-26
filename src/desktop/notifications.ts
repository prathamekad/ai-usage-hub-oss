/**
 * Native notification sink (main process only).
 *
 * Wraps the injected Electron Notification surface behind the alert controller's
 * sink interface. Notifications are informational: an unsupported platform or a
 * failing notification call is swallowed here, so a refresh or an app start-up
 * can never fail because a notification could not be shown.
 */

import type { AlertNotificationSink } from './alerts.ts';

export interface NativeNotificationApi {
  isSupported(): boolean;
  show(input: { readonly title: string; readonly body: string }): void;
}

export const createNativeAlertSink = (api: NativeNotificationApi): AlertNotificationSink => ({
  notify(notification): void {
    try {
      if (!api.isSupported()) return;
      api.show({ title: notification.title, body: notification.body });
    } catch {
      // Informational only.
    }
  },
});
