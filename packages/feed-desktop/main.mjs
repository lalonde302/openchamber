import { app, BrowserWindow, ipcMain, protocol, safeStorage, shell } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FEED_ORIGIN, FEED_PROTOCOL } from './app-config.mjs';
import { createConnectionGate, normalizeServerOrigin } from './connection-policy.mjs';
import { createCredentialStore } from './credential-store.mjs';
import { createFeedMediaReader, createFeedRequester } from './feed-request.mjs';
import { redeemPairing } from './pairing.mjs';

const bundleDir = path.dirname(fileURLToPath(import.meta.url));
const resourcesDir = app.isPackaged
  ? path.join(process.resourcesPath, 'feed-dist')
  : path.resolve(bundleDir, '..', 'resources', 'feed-dist');

const gate = createConnectionGate();
const store = createCredentialStore({
  filePath: path.join(app.getPath('userData'), 'feed-servers.bin'),
  safeStorage,
});
let state = await store.load();

const persist = async (next) => {
  await store.save(next);
  state = next;
};

const publicState = () => ({
  servers: state.servers.map((entry) => entry.server),
  activeId: state.activeId,
  canStoreSecrets: store.isAvailable(),
  enterprise: gate.snapshot(),
});

const getActive = () => state.servers.find((entry) => entry.server.id === state.activeId) ?? null;

const requestFeed = createFeedRequester({ getActive, gate });
const readFeedMedia = createFeedMediaReader({ getActive, gate });

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
]);

const serveAsset = async (pathname) => {
  const requested = pathname === '/' ? '/feed-desktop.html' : decodeURIComponent(pathname);
  const filePath = path.resolve(resourcesDir, `.${requested}`);
  if (filePath !== resourcesDir && !filePath.startsWith(`${resourcesDir}${path.sep}`)) {
    return new Response('Not found', { status: 404 });
  }
  try {
    const body = await fs.readFile(filePath);
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': MIME_TYPES.get(path.extname(filePath)) ?? 'application/octet-stream' },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
};

const mediaResponse = (result) => {
  if (!result) return new Response('Not found', { status: 404 });
  const headers = {
    'Content-Type': result.headers.contentType,
    'Cache-Control': 'no-store',
  };
  for (const [header, value] of [
    ['Content-Length', result.headers.contentLength],
    ['Content-Range', result.headers.contentRange],
    ['Accept-Ranges', result.headers.acceptRanges],
    ['ETag', result.headers.etag],
    ['Last-Modified', result.headers.lastModified],
  ]) {
    if (value) headers[header] = value;
  }
  return new Response(result.body, { status: result.status, headers });
};

protocol.handle(FEED_PROTOCOL, async (request) => {
  const url = new URL(request.url);
  if (url.host !== 'app') return new Response('Not found', { status: 404 });
  if (url.pathname.startsWith('/media/')) {
    const rest = decodeURIComponent(url.pathname.slice('/media/'.length));
    const parts = rest.split('/');
    const cardId = parts[0] ?? '';
    const kind = parts.length > 1 ? parts.slice(1).join('/') : 'image';
    if (!['image', 'video', 'poster'].includes(kind)) return new Response('Not found', { status: 404 });
    return mediaResponse(await readFeedMedia(cardId, { kind, range: request.headers.get('range') ?? '' }));
  }
  return serveAsset(url.pathname);
});

/** Open a session on its own server in the user's browser, never with a token. */
const openSessionUrl = (value) => {
  let parsed;
  try {
    parsed = new URL(String(value ?? ''));
  } catch {
    return false;
  }
  if (parsed.pathname !== '/index.html' && parsed.pathname !== '/') return false;

  const savedOrigins = state.servers
    .map((entry) => normalizeServerOrigin(entry.server.url))
    .filter((origin) => origin !== null);
  const active = getActive();
  const candidates = [];
  if (parsed.origin === FEED_ORIGIN && active) {
    const external = new URL(active.server.url);
    external.pathname = '/index.html';
    external.search = parsed.search;
    candidates.push(external);
  }
  if (savedOrigins.includes(parsed.origin)) candidates.push(parsed);
  const target = candidates.find((candidate) => savedOrigins.includes(candidate.origin));
  if (!target) return false;
  void shell.openExternal(target.toString()).catch(() => {});
  return true;
};

const createWindow = () => {
  const window = new BrowserWindow({
    width: 460,
    height: 780,
    minWidth: 360,
    minHeight: 420,
    title: 'OpenChamber Feed',
    webPreferences: {
      preload: path.join(bundleDir, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  window.loadURL(`${FEED_ORIGIN}/feed-desktop.html`);
  window.webContents.setWindowOpenHandler(({ url }) => {
    openSessionUrl(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(FEED_ORIGIN) || new URL(url).pathname === '/index.html') {
      event.preventDefault();
      openSessionUrl(url);
    }
  });
  return window;
};

ipcMain.handle('feed:get-state', () => publicState());

ipcMain.handle('feed:connect', async (_event, link) => {
  if (!store.isAvailable()) return { ok: false, code: 'storage-unavailable' };
  const result = await redeemPairing({
    link,
    installId: state.installId,
    gate,
    appVersion: '0.1.0',
  });
  if (!result.ok) return result;

  const next = {
    ...state,
    servers: [...state.servers, { server: result.server, token: result.token }],
    activeId: result.server.id,
  };
  try {
    await persist(next);
  } catch {
    return { ok: false, code: 'storage-unavailable' };
  }
  return { ok: true, state: publicState() };
});

ipcMain.handle('feed:activate', async (_event, id) => {
  const entry = state.servers.find((server) => server.server.id === String(id ?? ''));
  if (entry && gate.allow(entry.server.url).allowed) {
    await persist({ ...state, activeId: entry.server.id });
  }
  return publicState();
});

ipcMain.handle('feed:forget', async (_event, id) => {
  const removedId = String(id ?? '');
  const servers = state.servers.filter((entry) => entry.server.id !== removedId);
  const activeId = state.activeId === removedId ? null : state.activeId;
  await persist({ ...state, servers, activeId });
  return publicState();
});

ipcMain.handle('feed:disconnect', async () => {
  await persist({ ...state, activeId: null });
  return publicState();
});

ipcMain.handle('feed:request', async (_event, path, method, body) => requestFeed.request(path, method, body));

let mainWindow = null;
app.whenReady().then(() => {
  mainWindow = createWindow();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
