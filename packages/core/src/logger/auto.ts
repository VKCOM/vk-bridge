import type { VKBridge } from '../types/bridge.ts';
import { isLogEnabled } from './detect.ts';
import { createTap, removeTap } from './tap.ts';

type LoggerModule = typeof import('./index.ts');

/**
 * Auto-attaches the logger when the activation flag is set, using a dynamic
 * import for the heavy logger module (panel UI) so it stays out of the main
 * bundle when logging is disabled.
 *
 * A synchronous tap is installed immediately to buffer messages during the
 * async gap before the logger module finishes loading; the logger drains and
 * replaces it on attach.
 *
 * `loadLogger` is injectable for tests (e.g. to simulate a failed chunk load).
 */
export function autoAttachLogger(
  bridge: VKBridge,
  loadLogger: () => Promise<LoggerModule> = () => import('./index.ts'),
): void {
  if (!isLogEnabled() || typeof window === 'undefined') {
    return;
  }
  const tap = createTap(bridge);
  loadLogger()
    .then((m) => m.attachLogger(bridge, tap))
    .catch(() => {
      // If the logger chunk fails to load, remove the tap (clear the onSend
      // hook, unsubscribe the incoming listener) so the bridge keeps working
      // and nothing keeps accumulating in the tap's buffer.
      removeTap(bridge, tap);
    });
}
