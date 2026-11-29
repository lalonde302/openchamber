import crypto from 'node:crypto';
import fs from 'node:fs/promises';

import { normalizeServerOrigin } from './connection-policy.mjs';

/**
 * Client tokens stay in the main process. safeStorage encrypts each token with
 * OS keychain-backed keys; the file holds only ciphertext, labels, and origins.
 * Renderer state never includes a token. If the platform has no safeStorage,
 * connecting is refused rather than falling back to a plaintext file.
 */

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_.-]{20,4096}$/;
const CIPHERTEXT_PATTERN = /^[A-Za-z0-9+/=]+$/;

export const createCredentialStore = ({ filePath, safeStorage, fsImpl = fs, randomUUID = crypto.randomUUID } = {}) => {
  const emptyState = () => ({ installId: randomUUID(), servers: [], activeId: null });
  const isAvailable = () => safeStorage.isEncryptionAvailable() === true;

  const load = async () => {
    if (!isAvailable()) return emptyState();

    let raw;
    try {
      raw = await fsImpl.readFile(filePath);
    } catch {
      return emptyState();
    }

    let parsed;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      return emptyState();
    }

    const storedInstallId = String(parsed?.installId ?? '');
    const installId = ID_PATTERN.test(storedInstallId) ? storedInstallId : randomUUID();
    const servers = (Array.isArray(parsed?.servers) ? parsed.servers : [])
      .map((entry) => {
        const id = String(entry?.id ?? '');
        const url = normalizeServerOrigin(entry?.url);
        const ciphertext = String(entry?.token ?? '');
        if (!ID_PATTERN.test(id) || url === null || !CIPHERTEXT_PATTERN.test(ciphertext)) return null;
        try {
          const token = safeStorage.decryptString(Buffer.from(ciphertext, 'base64')).toString('utf8');
          if (!TOKEN_PATTERN.test(token)) return null;
          const connectedAt = Number(entry?.connectedAt ?? 0);
          const label = String(entry?.label ?? url).trim().slice(0, 80) || url;
          const fingerprint = String(entry?.fingerprint ?? '').trim().slice(0, 40);
          return {
            server: {
              id,
              label,
              url,
              fingerprint: fingerprint.length > 0 ? fingerprint : null,
              connectedAt: Number.isFinite(connectedAt) ? connectedAt : 0,
            },
            token,
          };
        } catch {
          return null;
        }
      })
      .filter((entry) => entry !== null);

    const storedActiveId = String(parsed?.activeId ?? '');
    const activeId = servers.some((entry) => entry.server.id === storedActiveId) ? storedActiveId : null;
    return { installId, servers, activeId };
  };

  const save = async (state) => {
    if (!isAvailable()) return;
    const payload = {
      version: 1,
      installId: state.installId,
      activeId: state.activeId,
      servers: state.servers.map((entry) => ({
        ...entry.server,
        token: safeStorage.encryptString(entry.token).toString('base64'),
      })),
    };
    const temporaryPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fsImpl.writeFile(temporaryPath, JSON.stringify(payload), { mode: 0o600 });
      await fsImpl.rename(temporaryPath, filePath);
    } catch (error) {
      await fsImpl.unlink(temporaryPath).catch(() => {});
      throw error;
    }
  };

  return { load, save, isAvailable };
};
