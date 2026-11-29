import { describe, expect, it } from 'bun:test';

import { createCredentialStore } from './credential-store.mjs';

const fakeSafeStorage = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (value) => Buffer.from(value, 'utf8'),
  decryptString: (buffer) => Buffer.from(buffer).toString('utf8'),
});

const fakeFs = () => {
  const files = new Map();
  return {
    files,
    readFile: async (filePath) => {
      if (!files.has(filePath)) throw new Error('missing');
      return Buffer.from(files.get(filePath), 'utf8');
    },
    writeFile: async (filePath, data) => { files.set(filePath, data.toString()); },
    rename: async (from, to) => {
      files.set(to, files.get(from));
      files.delete(from);
    },
    unlink: async (filePath) => { files.delete(filePath); },
  };
};

describe('feed credential store', () => {
  it('round-trips servers with encrypted tokens and a stable install id', async () => {
    const fsImpl = fakeFs();
    const store = createCredentialStore({
      filePath: '/state/feed-servers.bin',
      safeStorage: fakeSafeStorage(),
      fsImpl,
      randomUUID: () => 'fixed-install-id',
    });
    const initial = await store.load();
    expect(initial.installId).toBe('fixed-install-id');
    expect(initial.servers).toEqual([]);

    const server = { id: 'server-1', label: 'Workstation', url: 'http://127.0.0.1:3210', fingerprint: null, connectedAt: 123 };
    await store.save({
      installId: initial.installId,
      servers: [{ server, token: 'oc_client_1234567890abcdefghijklmnopqrstuvwxyz' }],
      activeId: server.id,
    });

    const stored = fsImpl.files.get('/state/feed-servers.bin');
    expect(stored).not.toContain('oc_client_');
    const loaded = await store.load();
    expect(loaded.installId).toBe('fixed-install-id');
    expect(loaded.activeId).toBe('server-1');
    expect(loaded.servers[0].server).toEqual(server);
    expect(loaded.servers[0].token).toBe('oc_client_1234567890abcdefghijklmnopqrstuvwxyz');
  });

  it('refuses to load when the platform cannot protect credentials', async () => {
    const fsImpl = fakeFs();
    const store = createCredentialStore({
      filePath: '/state/feed-servers.bin',
      safeStorage: fakeSafeStorage(false),
      fsImpl,
      randomUUID: () => 'another-install-id',
    });
    expect(store.isAvailable()).toBe(false);
    expect((await store.load()).servers).toEqual([]);
    expect(fsImpl.files.size).toBe(0);
  });

  it('starts fresh on a corrupt file', async () => {
    const fsImpl = fakeFs();
    fsImpl.files.set('/state/feed-servers.bin', 'not json');
    const store = createCredentialStore({
      filePath: '/state/feed-servers.bin',
      safeStorage: fakeSafeStorage(),
      fsImpl,
      randomUUID: () => 'fresh-install-id',
    });
    const loaded = await store.load();
    expect(loaded.installId).toBe('fresh-install-id');
    expect(loaded.activeId).toBeNull();
  });
});
