// Where the feed surface lives and how it is reached. The feed is its own
// html entry beside the main app's `index.html`; its links are plain relative
// urls that hold in dev, in the packaged desktop build and under a sub-path.

/** The main app, opened on the given session. */
export const feedSessionHref = (sessionId: string): string =>
  `index.html?session=${encodeURIComponent(sessionId)}`;

/**
 * Where the feed's back control goes: history when the feed was opened from
 * somewhere, the main app's entry when it is the first page (a feed opened in
 * its own tab has no earlier page to return to).
 */
export const feedBackTarget = (historyLength: number): 'back' | 'index' =>
  historyLength > 1 ? 'back' : 'index';
