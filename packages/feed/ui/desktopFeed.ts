// Contract between the standalone Feed desktop window and its main process.
// The renderer never holds a client token: main keeps it in OS-encrypted
// storage, forwards feed requests, and serves card pictures through its own
// protocol. Everything crossing the bridge is parsed here before React sees it.

import { z } from 'zod';

const feedServerSchema = z.object({
  id: z.string(),
  label: z.string(),
  url: z.string(),
  fingerprint: z.string().nullable(),
  connectedAt: z.number(),
});

const feedEnterpriseSchema = z.object({
  enterpriseMode: z.boolean(),
  organization: z.string().nullable(),
  policyError: z.string().nullable(),
  allowedFeedServers: z.array(z.string()),
});

export const feedConnectionStateSchema = z.object({
  servers: z.array(feedServerSchema),
  activeId: z.string().nullable(),
  canStoreSecrets: z.boolean(),
  enterprise: feedEnterpriseSchema,
});

export type FeedConnectionState = z.infer<typeof feedConnectionStateSchema>;

const FEED_CONNECT_CODES = [
  'invalid-link',
  'direct-address-required',
  'enterprise-mode',
  'storage-unavailable',
  'pairing-failed',
  'network-failed',
] as const;

export const feedConnectResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), state: feedConnectionStateSchema }),
  z.object({ ok: z.literal(false), code: z.enum(FEED_CONNECT_CODES) }),
]);

export type FeedConnectResult = z.infer<typeof feedConnectResultSchema>;
export type FeedConnectCode = (typeof FEED_CONNECT_CODES)[number];

const feedHttpResponseSchema = z.object({
  status: z.number().int(),
  body: z.string(),
  contentType: z.string(),
});

export type FeedHttpResponse = z.infer<typeof feedHttpResponseSchema>;

export type DesktopFeedBridge = {
  getState: () => Promise<FeedConnectionState>;
  connect: (link: string) => Promise<FeedConnectResult>;
  activate: (id: string) => Promise<FeedConnectionState>;
  forget: (id: string) => Promise<FeedConnectionState>;
  disconnect: () => Promise<FeedConnectionState>;
  request: (path: string, method: string, body: string) => Promise<FeedHttpResponse>;
};

declare global {
  interface Window {
    __OPENCHAMBER_FEED_DESKTOP__?: DesktopFeedBridge;
  }
}

/** Adapt the bridge to the fetcher shape the shared feed surface already uses. */
export const desktopFeedFetcher = (bridge: DesktopFeedBridge) => async (
  path: string,
  init?: RequestInit,
): Promise<Response> => {
  const method = init?.method ?? 'GET';
  const parsedBody = z.string().safeParse(init?.body);
  const body = parsedBody.success ? parsedBody.data : '';
  const result = feedHttpResponseSchema.parse(await bridge.request(path, method, body));
  return new Response(result.body, {
    status: result.status,
    headers: { 'Content-Type': result.contentType },
  });
};
