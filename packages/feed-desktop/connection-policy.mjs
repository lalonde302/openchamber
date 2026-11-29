import { readEnterprisePolicy } from '@openchamber/web/server/lib/enterprise-mode.js';

/**
 * The standalone Feed app reads the same machine policy as the OpenChamber
 * server. A connected server is a egress path for card text and comments, so
 * enterprise mode refuses it unless an administrator pinned its origin in the
 * file. The pin is checked again on every request: a policy changed while the
 * window is open takes effect immediately.
 */

/** Reduce a server URL to its origin so ports count and paths do not. */
export const normalizeServerOrigin = (value) => {
  try {
    const url = new URL(String(value ?? '').trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    url.pathname = '/';
    url.search = '';
    url.hash = '';
    return url.origin;
  } catch {
    return null;
  }
};

export const createConnectionGate = ({ readPolicy = readEnterprisePolicy } = {}) => {
  const snapshot = () => {
    const policy = readPolicy();
    return {
      enterpriseMode: policy.enterpriseMode === true,
      organization: policy.organization ?? null,
      policyError: policy.policyError ?? null,
      allowedFeedServers: policy.allowedFeedServers ?? [],
    };
  };

  const allow = (serverUrl) => {
    const enterprise = snapshot();
    const origin = normalizeServerOrigin(serverUrl);
    if (enterprise.enterpriseMode !== true) {
      return { allowed: origin !== null, origin, enterprise };
    }
    const pinned = enterprise.allowedFeedServers
      .map(normalizeServerOrigin)
      .filter((value) => value !== null);
    if (origin !== null && pinned.includes(origin)) {
      return { allowed: true, origin, enterprise };
    }
    return { allowed: false, origin, enterprise };
  };

  return { snapshot, allow };
};
