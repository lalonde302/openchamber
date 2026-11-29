/**
 * Electron holds `ready` until this module's import graph has evaluated, so it
 * stays to the configuration that must precede `ready` and the single-instance
 * lock. main.mjs is imported only after ready.
 */

import { app, protocol } from 'electron';
import path from 'node:path';

import { APP_USER_MODEL_ID, FEED_PROTOCOL } from './app-config.mjs';

app.setName('OpenChamber Feed');
app.setAppUserModelId(APP_USER_MODEL_ID);
if (process.platform === 'linux') {
  app.setDesktopName('com.openchamber.feed.desktop');
}
if (!app.isPackaged) {
  app.setPath('userData', path.join(app.getPath('appData'), 'OpenChamber Feed Dev'));
}
const userDataOverride = String(process.env.OPENCHAMBER_FEED_USER_DATA_DIR ?? '').trim();
if (userDataOverride) {
  app.setPath('userData', userDataOverride);
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: FEED_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      codeCache: true,
    },
  },
]);

if (!app.requestSingleInstanceLock()) {
  app.exit(0);
  process.exit(0);
}

app.whenReady().then(() => import('./main.mjs')).catch((error) => {
  console.error('[feed-desktop] startup failed:', error);
  app.exit(1);
});
