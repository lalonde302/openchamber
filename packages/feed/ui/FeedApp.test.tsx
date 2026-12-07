import { expect, test, mock } from 'bun:test';
import { Window } from 'happy-dom';

import type { FeedCard, FeedFetcher, FeedPost } from './feedData';

// The comment sheet renders through the chat markdown engine, whose worker
// import bun's test runner cannot resolve; the render itself is not what these
// tests cover, so the engine is stubbed to its plain text.
mock.module('@openchamber/ui/components/chat/markdown/markdownCore', () => ({
  renderMarkdownBlocksSync: (text: string) => [{ id: 'feed-comment', html: `<p>${text}</p>` }],
  renderMarkdownBlocks: async (text: string) => [{ id: 'feed-comment', html: `<p>${text}</p>` }],
}));

const domGlobals = (dom: Window) => ({
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  localStorage: dom.localStorage,
  Element: dom.Element,
  HTMLElement: dom.HTMLElement,
  HTMLTextAreaElement: dom.HTMLTextAreaElement,
  HTMLMediaElement: dom.HTMLMediaElement,
  Node: dom.Node,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MutationObserver: dom.MutationObserver,
  ResizeObserver: dom.ResizeObserver,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  IS_REACT_ACT_ENVIRONMENT: true,
});

// React detects the input-event support it needs for controlled text fields
// when react-dom loads, so the DOM globals must exist before that import runs.
Object.assign(globalThis, domGlobals(new Window({ url: 'http://localhost/feed.html' })));

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('@openchamber/ui/lib/i18n');
const { FeedApp } = await import('./FeedApp');

const JSON_HEADERS = { 'content-type': 'application/json' };

const POST = (id: string, text: string, generatedAt: number): FeedPost => ({ id, text, generatedAt, parentId: null });

const CARD = (overrides: Partial<FeedCard> = {}) => ({
  id: 'ses_goal',
  sessionId: 'ses_goal',
  sessionTitle: 'Ship the feed',
  labelKey: null,
  title: 'Ship the feed',
  directoryLabel: 'openchamber',
  updatedAt: 1000,
  body: null,
  answeredComment: null,
  goal: null,
  posts: [],
  latestFresh: false,
  issue: null,
  formId: null,
  canPost: true,
  canShowMedia: true,
  commentCount: 0,
  ...overrides,
});

const CARDS_BODY = {
  cards: [
    CARD({ id: 'ses_goal', sessionId: 'ses_goal', commentCount: 1, goal: { status: 'active', objectiveExcerpt: 'Build the vertical feed' } }),
    CARD({ id: 'ses_plain', sessionId: 'ses_plain', title: 'Fix the sidebar' }),
  ],
};

type RecordedRequest = { path: string; method: string };

function installDom() {
  const dom = new Window({ url: 'http://localhost/feed.html' });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const globals = domGlobals(dom);
  for (const [name, value] of Object.entries(globals)) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return {
    dom,
    restore: async () => {      await dom.happyDOM.close();
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

/** Opens the pull-up sheet that holds every action for the card in view. */
async function openCardActions(container: HTMLElement) {
  const open = container.querySelector<HTMLButtonElement>('button[aria-label="Card actions"]');
  if (!open) throw new Error('the card actions button is missing');
  await act(async () => open.click());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

/** A control inside the actions sheet, which renders outside the feed container. */
function sheetButton(label: string) {
  const button = document.body.querySelector<HTMLButtonElement>(`#mobile-overlay-root button[aria-label="${label}"]`);
  if (!button) throw new Error(`the ${label} action is missing`);
  return button;
}

async function mountFeed(fetcher: FeedFetcher) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<I18nProvider><FeedApp fetcher={fetcher} /></I18nProvider>);
  });
  // Two ticks: the card list settles, then the visible card's update.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return { container, root };
}

test('cards stay in one portrait column and cannot pan sideways', async () => {
  const { restore } = installDom();
  const fetcher: FeedFetcher = async (path) => {
    if (path === '/api/feed/cards') return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    if (path === '/api/feed/cards/ses_goal/media') return new Response(JSON.stringify({ media: { path: '/tmp/frame.png' } }), { headers: JSON_HEADERS });
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const frame = container.firstElementChild?.firstElementChild;
    expect(frame?.className).toContain('max-w-[56.25dvh]');
    expect(frame?.className).toContain('overflow-hidden');

    const scroller = container.querySelector('[class*="snap-y"]');
    expect(scroller?.className).toContain('overflow-x-hidden');
    for (const card of container.querySelectorAll('[data-feed-card]')) {
      expect(card.className).toContain('w-full');
    }
    // A media card carries no text over the picture; its text runs in the ticker.
    expect(container.querySelector('[data-feed-card="ses_goal"]')).not.toBeNull();
    expect(container.querySelector('button[title*="Ship the feed"]')).not.toBeNull();

    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('a card opens its comments, and its sessions live on a separate affordance', async () => {
  const { restore } = installDom();
  const recorded: RecordedRequest[] = [];
  const fetcher: FeedFetcher = async (path, init) => {
    recorded.push({ path, method: init?.method ?? 'GET' });
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/update') {
      return new Response(JSON.stringify({ posts: [POST('post-1', 'The feed now lists goals.', 5)] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/media') {
      return new Response(JSON.stringify({ media: { path: '/tmp/frame.png' } }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/comments') {
      return new Response(
        JSON.stringify({
          running: false,
          messages: [
            { id: 'cmt-1', role: 'user', text: 'Why is the feed empty?', at: 4, askedIn: { sessionId: 'ses_goal', title: 'Ship the feed' } },
            { id: 'cmt-2', role: 'assistant', text: 'It lists your active goals.', at: 5 },
          ],
        }),
        { headers: JSON_HEADERS },
      );
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    expect(container.textContent).toContain('Ship the feed');
    expect(container.textContent).toContain('The feed now lists goals.');
    // The picture is the card: absolute, covering it; the caption is the ticker.
    const hero = container.querySelector<HTMLImageElement>('img[alt="Screenshot from Ship the feed"]');
    expect(hero).not.toBeNull();
    expect(hero?.className).toContain('absolute');
    expect(hero?.className).toContain('inset-0');
    expect(hero?.className).toContain('object-cover');
    // Only the card in front generates; the second card waits until it is scrolled to.
    expect(recorded.some((entry) => entry.path === '/api/feed/cards/ses_plain/update')).toBe(false);
    expect(container.textContent).not.toContain('Writing an update');

    await openCardActions(container);
    expect(document.body.querySelector('#mobile-overlay-root a[href="index.html?session=ses_goal"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Why is the feed empty?');
    expect(document.body.textContent).toContain('It lists your active goals.');
    expect(document.body.textContent).toContain('Asked in Ship the feed');

    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('activity shows stored processing summaries above expandable trace details', async () => {
  const { restore } = installDom();
  const requests: string[] = [];
  const fetcher: FeedFetcher = async (path) => {
    requests.push(path);
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify({ cards: [CARD()], nextCursor: null }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/update') {
      return new Response(JSON.stringify({ posts: [] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/media') {
      return new Response(JSON.stringify({ media: null }), { headers: JSON_HEADERS });
    }
    if (path.startsWith('/api/feed/activity?')) {
      return new Response(JSON.stringify({
        groups: [{
          id: 8,
          groupId: 'cmt-1',
          summaryKey: 'feed.activity.summary.commentAnswered',
          kinds: ['intent', 'answer'],
          label: 'Ship the feed',
          subject: 'Can you check the feed?',
          detail: 'Yes, the feed is fine.',
          startedAt: 8,
          durationMs: 20,
          callCount: 2,
          status: 'ok',
          errorCode: '',
        }],
        nextCursor: null,
      }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/activity/cmt-1') {
      return new Response(JSON.stringify({
        group: {
          id: 'cmt-1',
          summaryKey: 'feed.activity.summary.commentAnswered',
          label: 'Ship the feed',
          subject: 'Can you check the feed?',
          detail: 'Yes, the feed is fine.',
          cardId: 'ses_goal',
          sessionId: 'ses_goal',
          commentId: 'cmt-1',
          startedAt: 8,
        },
        calls: [{
          id: 8,
          groupId: 'cmt-1',
          kind: 'intent',
          cardId: 'ses_goal',
          sessionId: 'ses_goal',
          commentId: 'cmt-1',
          label: 'Ship the feed',
          startedAt: 8,
          durationMs: 20,
          providerID: 'provider',
          modelID: 'model',
          source: 'default',
          status: 'ok',
          errorCode: '',
          inputTruncated: false,
          errorMessage: '',
          requestText: 'the stored request',
          responseText: 'the stored response',
        }],
      }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify({ cards: CARDS_BODY.cards, nextCursor: null }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    await openCardActions(container);
    const openActivity = sheetButton('Feed activity');
    await act(async () => openActivity.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(document.body.textContent).toContain('Can you check the feed?');
    expect(document.body.textContent).toContain('Yes, the feed is fine.');
    expect(document.body.textContent).toContain('Read the comment and wrote a reply.');
    expect(requests.some((path) => path === '/api/feed/activity?limit=50&cardId=ses_goal')).toBe(true);
    expect(requests).not.toContain('/api/feed/activity/cmt-1');

    const timeline = document.body.querySelector('[data-feed-activity-timeline]');
    if (!timeline) throw new Error('the activity timeline is missing');
    expect(timeline.className).toContain('overflow-x-auto');
    expect(timeline.className).toContain('snap-x');
    expect(timeline.querySelectorAll('li')).toHaveLength(1);
    expect(timeline.querySelector('time')?.getAttribute('datetime')).toBe(new Date(8).toISOString());

    const summary = Array.from(document.body.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Read the comment and wrote a reply.'));
    if (!summary) throw new Error('the activity summary is missing');
    await act(async () => summary.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(requests).toContain('/api/feed/activity/cmt-1');
    expect(document.body.textContent).toContain('Can you check the feed?');
    expect(document.body.textContent).toContain('Yes, the feed is fine.');
    expect(document.body.textContent).not.toContain('the stored request');
    expect(document.body.textContent).not.toContain('the stored response');

    const requestToggle = Array.from(document.body.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === 'Request');
    if (!requestToggle) throw new Error('the request details toggle is missing');
    await act(async () => requestToggle.click());
    expect(document.body.textContent).toContain('the stored request');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('the activity panel follows the card in view', async () => {
  const { restore } = installDom();
  const requests: string[] = [];
  const fetcher: FeedFetcher = async (path) => {
    requests.push(path);
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (/^\/api\/feed\/cards\/[^/]+\/(update|media)$/.test(path)) {
      return new Response(JSON.stringify(path.endsWith('/media') ? { media: null } : { posts: [] }), { headers: JSON_HEADERS });
    }
    if (path.startsWith('/api/feed/activity?')) {
      const cardId = new URL(path, 'http://localhost').searchParams.get('cardId');
      return new Response(JSON.stringify({
        groups: [{
          id: 1,
          groupId: `group-${cardId}`,
          summaryKey: 'feed.activity.summary.genericSuccess',
          kinds: ['update'],
          label: cardId ?? '',
          subject: '',
          detail: '',
          startedAt: 8,
          durationMs: 20,
          callCount: 1,
          status: 'ok',
          errorCode: '',
        }],
        nextCursor: null,
      }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify({ cards: CARDS_BODY.cards, nextCursor: null }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    await openCardActions(container);
    const openActivity = sheetButton('Feed activity');
    await act(async () => openActivity.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(requests).toContain('/api/feed/activity?limit=50&cardId=ses_goal');
    expect(document.body.textContent).toContain('ses_goal');

    const scroller = container.querySelector('[class*="snap-y"]');
    if (!scroller) throw new Error('feed scroller is missing');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 900 });
    scroller.scrollTop = 900;
    await act(async () => { scroller.dispatchEvent(new Event('scroll')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(requests).toContain('/api/feed/activity?limit=50&cardId=ses_plain');
    expect(document.body.textContent).toContain('ses_plain');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('thumbs-down records one skip and leaves the card visible', async () => {
  const { restore } = installDom();
  const engagementBatches: Array<Array<{ sessionId: string; kind: string }>> = [];
  const fetcher: FeedFetcher = async (path, init) => {
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify({ cards: [CARD()], nextCursor: null }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/update') {
      return new Response(JSON.stringify({ posts: [] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/media') {
      return new Response(JSON.stringify({ media: null }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify({ cards: [CARD()] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/engagement') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      engagementBatches.push(body.events);
      return new Response(JSON.stringify({ accepted: true }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    await openCardActions(container);
    const downvote = sheetButton('Show me less like this');
    const activity = sheetButton('Feed activity');
    const cardActions = Array.from(document.body.querySelectorAll('button'));
    expect(cardActions.indexOf(downvote)).toBeLessThan(cardActions.indexOf(activity));
    expect(downvote.getAttribute('aria-pressed')).toBe('false');

    await act(async () => downvote.click());
    expect(downvote.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-feed-card="ses_goal"]')).not.toBeNull();
    expect(engagementBatches).toEqual([[{ sessionId: 'ses_goal', kind: 'skip' }]]);

    await act(async () => downvote.click());
    await act(async () => root.unmount());
    expect(engagementBatches).toEqual([[{ sessionId: 'ses_goal', kind: 'skip' }]]);
  } finally {
    await restore();
  }
});

test('every session a card names is linked, and a work card shows an explicit link', async () => {
  const { restore } = installDom();
  const cards = {
    cards: [
      CARD(),
      CARD({
        id: 'delegated-1',
        sessionId: 'ses_a',
        sessionTitle: '',
        title: 'Try a calmer feed header',
        labelKey: 'feed.delegated.kicker',
        sources: [
          { sessionId: 'ses_a', title: 'Ship the feed' },
          { sessionId: 'ses_b', title: 'Fix the sidebar' },
        ],
        canPost: false,
        canShowMedia: false,
      }),
    ],
  };
  const fetcher: FeedFetcher = async (path) => {
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(cards), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/update') {
      return new Response(JSON.stringify({ posts: [] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/media') {
      return new Response(JSON.stringify({ media: null }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify({ error: 'the small model is busy', code: 'feed-deferred' }), { status: 503, headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const workCard = container.querySelector('[data-feed-card="ses_goal"]');
    const openLinks = Array.from(workCard?.querySelectorAll<HTMLAnchorElement>('a[href="index.html?session=ses_goal"]') ?? []);
    expect(openLinks.some((link) => link.textContent === 'Open session')).toBe(true);
    // The card reads as one prose block, with no separate title heading.
    expect(workCard?.querySelector('h1')).toBeNull();
    expect(container.querySelector('[data-feed-card="delegated-1"] h1')).toBeNull();

    // A delegated card's sources each lead to their own session.
    const delegated = container.querySelector('[data-feed-card="delegated-1"]');
    expect(delegated?.textContent).toContain('From Ship the feed');
    expect(delegated?.textContent).toContain('From Fix the sidebar');
    expect(delegated?.querySelector('a[href="index.html?session=ses_a"]')).not.toBeNull();
    expect(delegated?.querySelector('a[href="index.html?session=ses_b"]')).not.toBeNull();

    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('a deferred update is shown quietly while the session keeps its model', async () => {
  const { restore } = installDom();
  const fetcher: FeedFetcher = async (path) => {
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/update') {
      return new Response(JSON.stringify({ error: 'the small model is in use', code: 'feed-deferred' }), { status: 409, headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    expect(container.textContent).toContain("Waiting for this session's model to be free.");
    expect(container.textContent).not.toContain('Could not write an update.');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('scrolling to the next card starts that card, and only that card', async () => {
  const { restore } = installDom();
  const recorded: RecordedRequest[] = [];
  const fetcher: FeedFetcher = async (path, init) => {
    recorded.push({ path, method: init?.method ?? 'GET' });
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/update') {
      return new Response(JSON.stringify({ posts: [POST('post-1', 'Goal card', 5)] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_plain/update') {
      return new Response(JSON.stringify({ posts: [POST('post-1', 'Plain card', 6)] }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const scroller = container.querySelector('[class*="snap-y"]');
    if (!scroller) throw new Error('feed scroller is missing');
    // happy-dom has no layout: give the scroller the height a card would fill.
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 900 });

    recorded.length = 0;
    scroller.scrollTop = 900;
    await act(async () => { scroller.dispatchEvent(new Event('scroll')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(recorded.map((entry) => entry.path).filter((path) => path !== '/api/feed/engagement')).toEqual([
      '/api/feed/cards/ses_plain/update',
      '/api/feed/cards/ses_plain/media',
    ]);
    expect(container.textContent).toContain('Plain card');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('reaching the end asks for the next page and appends it', async () => {
  const { restore } = installDom();
  const recorded: string[] = [];
  const firstPage = {
    cards: [
      CARD({ id: 'ses_a', sessionId: 'ses_a', title: 'Card A' }),
      CARD({ id: 'ses_b', sessionId: 'ses_b', title: 'Card B' }),
      CARD({ id: 'ses_c', sessionId: 'ses_c', title: 'Card C' }),
      CARD({ id: 'ses_d', sessionId: 'ses_d', title: 'Card D' }),
    ],
    nextCursor: 'page-2',
  };
  const fetcher: FeedFetcher = async (path) => {
    recorded.push(path);
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(firstPage), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify(firstPage), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards?cursor=page-2') {
      return new Response(JSON.stringify({
        cards: [CARD({ id: 'ses_later', sessionId: 'ses_later', title: 'Later card' })],
        nextCursor: 'page-3',
      }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const scroller = container.querySelector('[class*="snap-y"]');
    if (!scroller) throw new Error('feed scroller is missing');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 900 });

    scroller.scrollTop = 1800;
    await act(async () => { scroller.dispatchEvent(new Event('scroll')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(recorded).toContain('/api/feed/cards?cursor=page-2');
    expect(container.textContent).toContain('Later card');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('a failed page keeps the loaded cards and offers a retry', async () => {
  const { restore } = installDom();
  let pageAttempts = 0;
  const firstPage = {
    cards: [
      CARD({ id: 'ses_a', sessionId: 'ses_a', title: 'Card A' }),
      CARD({ id: 'ses_b', sessionId: 'ses_b', title: 'Card B' }),
      CARD({ id: 'ses_c', sessionId: 'ses_c', title: 'Card C' }),
      CARD({ id: 'ses_d', sessionId: 'ses_d', title: 'Card D' }),
    ],
    nextCursor: 'page-2',
  };
  const fetcher: FeedFetcher = async (path) => {
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(firstPage), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify(firstPage), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards?cursor=page-2') {
      pageAttempts += 1;
      if (pageAttempts === 1) {
        return new Response(JSON.stringify({ error: 'page failed' }), { status: 500, headers: JSON_HEADERS });
      }
      return new Response(JSON.stringify({
        cards: [CARD({ id: 'ses_later', sessionId: 'ses_later', title: 'Later card' })],
        nextCursor: null,
      }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const scroller = container.querySelector('[class*="snap-y"]');
    if (!scroller) throw new Error('feed scroller is missing');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 900 });

    scroller.scrollTop = 1800;
    await act(async () => { scroller.dispatchEvent(new Event('scroll')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(pageAttempts).toBe(1);
    expect(container.textContent).toContain('Card A');
    const retry = container.querySelector<HTMLButtonElement>('div.pointer-events-none.absolute.inset-x-0.bottom-0 button');
    if (!retry) throw new Error('the page retry is missing');
    await act(async () => retry.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(pageAttempts).toBe(2);
    expect(container.textContent).toContain('Later card');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('a project without a small model says why and still lets the card retry', async () => {
  const { restore } = installDom();
  const fetcher: FeedFetcher = async (path) => {
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/update')) {
      return new Response(
        JSON.stringify({ error: 'no small model is configured', code: 'small-model-unavailable' }),
        { status: 404, headers: JSON_HEADERS },
      );
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    expect(container.textContent).toContain('This project has no small model set up');
    // The answer can be transient while a fresh instance is still loading its
    // model list, so the card must stay retryable.
    expect(container.textContent).toContain('Try again');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('a long caption runs in the one-line ticker and reads in full in the actions sheet', async () => {
  const { restore } = installDom();
  const longCaption = 'Building the media card feed so images fill the frame edge to edge with a localized shadow behind the caption, while text-only cards keep their centered layout and the caption collapses to two lines until it is expanded.';
  const fetcher: FeedFetcher = async (path) => {
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify({ cards: [CARDS_BODY.cards[0]] }), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/update')) {
      return new Response(JSON.stringify({ posts: [POST('post-1', longCaption, 5)] }), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/media')) {
      return new Response(JSON.stringify({ media: { path: '/tmp/frame.png' } }), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/threads')) {
      return new Response(JSON.stringify({ threads: [] }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    // Nothing is written over the picture: the caption is the ticker line.
    expect(container.querySelector('[data-feed-card] p')).toBeNull();
    const ticker = container.querySelector<HTMLButtonElement>('button[title]');
    expect(ticker?.getAttribute('title')).toContain(longCaption);
    expect(ticker?.querySelector('.whitespace-nowrap')).not.toBeNull();

    await openCardActions(container);
    expect(document.body.querySelector('#mobile-overlay-root')?.textContent).toContain(longCaption);

    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('a pending question and a generated suggestion sit beside the work', async () => {
  const { restore } = installDom();
  const recorded: RecordedRequest[] = [];
  const cards = {
    cards: [
      CARD({
        id: 'question-form_1',
        sessionId: 'ses_goal',
        title: 'Pick a branch name',
        labelKey: 'feed.question.kicker',
        formId: 'form_1',
        canPost: false,
        canShowMedia: false,
      }),
      CARD(),
    ],
  };
  const ideas = {
    cards: [
      CARD({
        id: 'question-form_1',
        sessionId: 'ses_goal',
        title: 'Pick a branch name',
        labelKey: 'feed.question.kicker',
        formId: 'form_1',
        canPost: false,
        canShowMedia: false,
      }),
      CARD(),
      CARD({
        id: 'idea-abc',
        sessionId: 'ses_goal',
        title: 'Decide the empty state',
        body: 'Pick the words the feed shows when there is nothing yet.',
        labelKey: 'feed.idea.kicker',
        issue: { identifier: '#12', title: 'Empty feed', url: 'https://example.test/12' },
        canPost: false,
        canShowMedia: false,
      }),
    ],
  };
  const fetcher: FeedFetcher = async (path, init) => {
    recorded.push({ path, method: init?.method ?? 'GET' });
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(cards), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify(ideas), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/update') {
      return new Response(JSON.stringify({ posts: [POST('post-1', 'The feed now lists goals.', 5)] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/media') {
      return new Response(JSON.stringify({ media: null }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    expect(container.textContent).toContain('Pick a branch name');
    expect(recorded.map((entry) => entry.path)).toContain('/api/feed/ideas');
    expect(container.textContent).toContain('Decide the empty state');
    expect(container.querySelector('a[href="index.html?session=ses_goal"]')).not.toBeNull();
    // The idea's headline is its session link; the comment icon follows.
    const ideaHeadline = container.querySelector('[data-feed-card="idea-abc"] a');
    expect(ideaHeadline?.textContent).toBe('Decide the empty state');
    expect(ideaHeadline?.getAttribute('href')).toBe('index.html?session=ses_goal');

    const order = Array.from(container.querySelectorAll('[data-feed-card]')).map((node) => node.getAttribute('data-feed-card'));
    expect(order).toEqual(['question-form_1', 'ses_goal', 'idea-abc']);

    expect(container.querySelector('button[aria-label="Dismiss this idea"]')).toBeNull();
    expect(container.textContent).toContain('Decide the empty state');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('an idea card is commentable in its own right', async () => {
  const { restore } = installDom();
  const recorded: Array<RecordedRequest & { body?: unknown }> = [];
  const cards = { cards: [CARD()] };
  const ideas = {
    cards: [
      CARD(),
      CARD({
        id: 'idea-abc',
        sessionId: 'ses_goal',
        title: 'Decide the empty state',
        body: 'Pick the words the feed shows when there is nothing yet.',
        labelKey: 'feed.idea.kicker',
        canPost: false,
        canShowMedia: false,
      }),
    ],
  };
  const log: Array<{ id: string; role: string; text: string; at: number }> = [
    { id: 'cmt-1', role: 'user', text: 'Why this one?', at: 5 },
  ];
  const fetcher: FeedFetcher = async (path, init) => {
    recorded.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(cards), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify(ideas), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/ses_goal/update') {
      return new Response(JSON.stringify({ posts: [POST('post-1', 'The feed now lists goals.', 5)] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/idea-abc/comments' && (init?.method ?? 'GET') === 'GET') {
      return new Response(
        JSON.stringify({ running: false, messages: [...log], sessionId: 'ses_goal' }),
        { headers: JSON_HEADERS },
      );
    }
    if (path === '/api/feed/cards/idea-abc/comments') {
      // SAFETY: the test wrote this body itself; the shape is known.
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
      log.push({ id: `cmt-${log.length + 1}`, role: 'user', text: body.text ?? '', at: 5 + log.length });
      return new Response(JSON.stringify({ action: 'answer' }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(container.textContent).toContain('Decide the empty state');

    // The idea's own comment section opens on the idea id, and no thread or
    // recap work is requested for a card that has no threads.
    recorded.length = 0;
    const scroller = container.querySelector('[class*="snap-y"]');
    if (!scroller) throw new Error('feed scroller is missing');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 900 });
    scroller.scrollTop = 900;
    await act(async () => { scroller.dispatchEvent(new Event('scroll')); });
    recorded.length = 0;
    await openCardActions(container);

    expect(recorded.map((entry) => entry.path)).toContain('/api/feed/cards/idea-abc/comments');
    expect(recorded.some((entry) => entry.path.endsWith('/threads'))).toBe(false);
    expect(recorded.some((entry) => entry.path.endsWith('/threads/replies'))).toBe(false);
    expect(document.body.textContent).toContain('Why this one?');

    // A comment on the idea posts to the idea id and the exchange stays there.
    const field = document.querySelector('textarea');
    if (!field) throw new Error('the comment composer is missing');
    const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set;
    await act(async () => {
      setValue?.call(field, 'Because the feed needs it');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Send');
    if (!send) throw new Error('the send control is missing');
    await act(async () => send.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const posted = recorded.find((entry) => entry.path === '/api/feed/cards/idea-abc/comments' && entry.method === 'POST');
    expect(posted?.body).toEqual({ text: 'Because the feed needs it', mode: 'chat' });
    expect(document.body.textContent).toContain('Because the feed needs it');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('an empty feed reads as empty, a failed one offers a retry', async () => {  const { restore } = installDom();
  const emptyFetcher: FeedFetcher = async (path) => {
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify({ cards: [] }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };
  const failedFetcher: FeedFetcher = async (path) => {
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify({ error: 'the database is busy' }), { status: 502, headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const first = await mountFeed(emptyFetcher);
    expect(first.container.textContent).toContain('Nothing to show yet');
    await act(async () => first.root.unmount());

    const second = await mountFeed(failedFetcher);
    expect(second.container.textContent).toContain('The feed could not load');
    expect(second.container.textContent).toContain('Try again');
    await act(async () => second.root.unmount());
  } finally {
    await restore();
  }
});

const AUTHORED_CARD = CARD({
  id: 'authored-abc',
  sessionId: '',
  labelKey: 'feed.authored.kicker',
  title: 'The note becomes a card',
  body: 'What the reader typed now stands on its own.',
  canPost: false,
  canShowMedia: false,
});

test('the bottom bar opens the card creator, and a created card joins the feed', async () => {
  const { restore } = installDom();
  const recorded: Array<RecordedRequest & { body?: unknown }> = [];
  const fetcher: FeedFetcher = async (path, init) => {
    recorded.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === '/api/feed/cards' && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ cards: [] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards' && init?.method === 'POST') {
      return new Response(JSON.stringify({ card: AUTHORED_CARD, cards: [AUTHORED_CARD] }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    expect(container.textContent).toContain('Nothing to show yet');
    // The bar is present in the empty state: creation does not wait for cards.
    const open = container.querySelector<HTMLButtonElement>('[aria-label="Create a card"]');
    if (!open) throw new Error('the create control is missing');
    await act(async () => open.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(document.body.textContent).toContain('New card');

    const field = document.querySelector('textarea');
    if (!(field instanceof HTMLTextAreaElement)) throw new Error('the note field is missing');
    const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set;
    await act(async () => {
      setValue?.call(field, 'Remember the composer idea');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Create card');
    if (!send) throw new Error('the create control is missing');
    await act(async () => send.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const posted = recorded.find((entry) => entry.path === '/api/feed/cards' && entry.method === 'POST');
    expect(posted?.body).toEqual({ context: 'Remember the composer idea' });
    // The sheet closed and the card it wrote is in front of the reader.
    expect(document.body.textContent).not.toContain('Write anything. The feed turns it into a card');
    expect(container.textContent).toContain('The note becomes a card');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

const dispatchTouch = (type: string, y: number, target: HTMLElement) => {
  const point = { clientX: 100, clientY: y };
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    touches: type === 'touchend' || type === 'touchcancel' ? [] : [point],
    changedTouches: [point],
  });
  target.dispatchEvent(event);
};

const pull = async (target: HTMLElement) => {
  await act(async () => {
    dispatchTouch('touchstart', 120, target);
    dispatchTouch('touchmove', 340, target);
    dispatchTouch('touchend', 340, target);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

test('pulling down from the first card refreshes the feed', async () => {
  const { restore } = installDom();
  const recorded: string[] = [];
  const fetcher: FeedFetcher = async (path) => {
    recorded.push(path);
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/update')) {
      return new Response(JSON.stringify({ posts: [] }), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/media')) {
      return new Response(JSON.stringify({ media: null }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const card = container.querySelector<HTMLElement>('[data-feed-card="ses_goal"]');
    if (!card) throw new Error('the first card is missing');

    recorded.length = 0;
    await pull(card);

    expect(recorded.filter((path) => path === '/api/feed/cards')).toHaveLength(1);
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('a pull while a card is not the first one stays with the feed', async () => {
  const { restore } = installDom();
  const recorded: string[] = [];
  const fetcher: FeedFetcher = async (path) => {
    recorded.push(path);
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/update')) {
      return new Response(JSON.stringify({ posts: [] }), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/media')) {
      return new Response(JSON.stringify({ media: null }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const scroller = container.querySelector<HTMLElement>('[class*="snap-y"]');
    const secondCard = container.querySelector<HTMLElement>('[data-feed-card="ses_plain"]');
    if (!scroller || !secondCard) throw new Error('the feed scroller is missing');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 900 });
    scroller.scrollTop = 900;
    await act(async () => { scroller.dispatchEvent(new Event('scroll')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    recorded.length = 0;
    await pull(secondCard);

    expect(recorded).not.toContain('/api/feed/cards');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('a pull while the first card content is scrolled stays with the content', async () => {
  const { restore } = installDom();
  const recorded: string[] = [];
  const fetcher: FeedFetcher = async (path) => {
    recorded.push(path);
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/ideas') {
      return new Response(JSON.stringify(CARDS_BODY), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/update')) {
      return new Response(JSON.stringify({ posts: [] }), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/media')) {
      return new Response(JSON.stringify({ media: null }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const card = container.querySelector<HTMLElement>('[data-feed-card="ses_goal"]');
    const content = card?.querySelector<HTMLElement>('[class*="overflow-y-auto"]');
    const text = content?.querySelector<HTMLElement>('p');
    if (!content || !text) throw new Error('the card content is missing');
    Object.defineProperty(content, 'scrollTop', { configurable: true, value: 40 });

    recorded.length = 0;
    await pull(text);

    expect(recorded).not.toContain('/api/feed/cards');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('a failed creation keeps the note and names the missing model', async () => {
  const { restore } = installDom();
  const fetcher: FeedFetcher = async (path, init) => {
    if (path === '/api/feed/cards' && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ cards: [] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards' && init?.method === 'POST') {
      return new Response(
        JSON.stringify({ error: 'no small model is configured', code: 'small-model-unavailable' }),
        { status: 404, headers: JSON_HEADERS },
      );
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const open = container.querySelector<HTMLButtonElement>('[aria-label="Create a card"]');
    if (!open) throw new Error('the create control is missing');
    await act(async () => open.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const field = document.querySelector('textarea');
    if (!(field instanceof HTMLTextAreaElement)) throw new Error('the note field is missing');
    const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set;
    await act(async () => {
      setValue?.call(field, 'Remember the composer idea');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Create card');
    if (!send) throw new Error('the create control is missing');
    await act(async () => send.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // The note survives the failure, so a retry does not need it retyped.
    expect(field.value).toBe('Remember the composer idea');
    expect(document.body.textContent).toContain('No small model is set up');
    expect(container.textContent).not.toContain('The note becomes a card');
    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});

test('a recording plays inline muted, and its sound control unmutes it', async () => {
  const { restore } = installDom();
  const mediaPrototype = globalThis.HTMLMediaElement?.prototype;
  const originalPlay = mediaPrototype?.play;
  const originalPause = mediaPrototype?.pause;
  let playCalls = 0;
  if (mediaPrototype) {
    mediaPrototype.play = () => {
      playCalls += 1;
      return Promise.resolve();
    };
    mediaPrototype.pause = () => {};
  }
  const recording = CARD({
    id: 'recording-abc',
    sessionId: '',
    sessionTitle: '',
    title: 'Spot and chase',
    labelKey: 'feed.recording.kicker',
    canPost: false,
    canShowMedia: false,
    canPlayVideo: true,
  });
  const fetcher: FeedFetcher = async (path) => {
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify({ cards: [recording] }), { headers: JSON_HEADERS });
    }
    if (path.endsWith('/update')) {
      return new Response(JSON.stringify({ posts: [] }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const video = container.querySelector<HTMLVideoElement>('video');
    if (!video) throw new Error('the video is missing');
    expect(video.getAttribute('src')).toContain('/api/feed/cards/recording-abc/media/video');
    expect(video.getAttribute('aria-label')).toBe('Video from Spot and chase');
    expect(video.muted).toBe(true);
    expect(video.hasAttribute('loop')).toBe(true);
    expect(video.hasAttribute('playsinline')).toBe(true);
    expect(playCalls).toBeGreaterThan(0);

    await openCardActions(container);
    const sound = sheetButton('Turn sound on');
    await act(async () => sound.click());
    expect(video.muted).toBe(false);
    expect(sound.getAttribute('aria-label')).toBe('Turn sound off');
    expect(sound.getAttribute('aria-pressed')).toBe('true');
    expect(playCalls).toBeGreaterThan(1);

    await act(async () => root.unmount());
  } finally {
    if (mediaPrototype && originalPlay && originalPause) {
      mediaPrototype.play = originalPlay;
      mediaPrototype.pause = originalPause;
    }
    await restore();
  }
});

test('the center chat button opens contextual card chat and can spin up an agent', async () => {
  const { restore } = installDom();
  const recorded: Array<RecordedRequest & { body?: unknown }> = [];
  const log: Array<{ id: string; role: string; text: string; at: number; askedIn?: { sessionId: string; title: string } | null }> = [];
  const previewCard = CARD({
    id: 'preview-tpg',
    sessionId: '',
    sessionTitle: '',
    title: 'TPG preview: preview-tpg',
    body: 'Playable preview build for testing the joystick controls.',
    directoryLabel: 'lalonde302/abuncha-games-website',
    canPost: false,
    canShowMedia: false,
    preview: {
      url: 'https://abuncha-games--preview-tpg.web.app/tpg/',
      provider: 'firebase-hosting',
      branch: 'preview-tpg',
      commitSha: 'abc123def456',
    },
  });

  const fetcher: FeedFetcher = async (path, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    recorded.push({ path, method, body });
    if (path === '/api/feed/cards') {
      return new Response(JSON.stringify({ cards: [previewCard] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/preview-tpg/like' && method === 'POST') {
      return new Response(JSON.stringify({ liked: true }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/preview-tpg/comments' && method === 'GET') {
      return new Response(JSON.stringify({ running: false, messages: [...log] }), { headers: JSON_HEADERS });
    }
    if (path === '/api/feed/cards/preview-tpg/comments' && method === 'POST') {
      const typed = body as { text: string; mode?: string };
      if (typed.mode === 'agent') {
        log.push({
          id: `cmt-${log.length + 1}`,
          role: 'user',
          text: typed.text,
          at: 20,
          askedIn: { sessionId: 'ses_new_agent', title: typed.text },
        });
        return new Response(JSON.stringify({ ok: true, action: 'ask', sessionId: 'ses_new_agent', title: typed.text }), { headers: JSON_HEADERS });
      }
      log.push({ id: `cmt-${log.length + 1}`, role: 'user', text: typed.text, at: 10 });
      log.push({ id: `cmt-${log.length + 2}`, role: 'assistant', text: 'Branch preview-tpg is live.', at: 11 });
      return new Response(JSON.stringify({ action: 'answer' }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500, headers: JSON_HEADERS });
  };

  try {
    const { container, root } = await mountFeed(fetcher);
    const openChat = container.querySelector<HTMLButtonElement>('button[aria-label="Chat about this card"]');
    if (!openChat) throw new Error('the chat button is missing');
    await act(async () => openChat.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(document.body.textContent).toContain('TPG preview: preview-tpg');
    expect(document.body.textContent).toContain('preview-tpg · abc123d');
    expect(document.body.textContent).toContain('Playable preview build for testing the joystick controls.');
    expect(document.body.querySelector('#mobile-overlay-root a[href="https://abuncha-games--preview-tpg.web.app/tpg/"]')).not.toBeNull();

    const like = sheetButton('Like this card');
    expect(like.getAttribute('aria-pressed')).toBe('false');
    await act(async () => like.click());
    expect(like.getAttribute('aria-pressed')).toBe('true');

    const detailsToggle = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent === 'Details');
    if (!detailsToggle) throw new Error('the details toggle is missing');
    expect(detailsToggle.getAttribute('aria-expanded')).toBe('true');
    const sheet = document.body.querySelector('#mobile-overlay-root');
    expect(sheet?.textContent).toContain('Playable preview build for testing the joystick controls.');
    await act(async () => detailsToggle.click());
    expect(detailsToggle.getAttribute('aria-expanded')).toBe('false');
    expect(sheet?.textContent).not.toContain('Playable preview build for testing the joystick controls.');
    await act(async () => detailsToggle.click());
    expect(detailsToggle.getAttribute('aria-expanded')).toBe('true');
    expect(sheet?.textContent).toContain('Playable preview build for testing the joystick controls.');

    const field = document.querySelector('textarea');
    if (!(field instanceof HTMLTextAreaElement)) throw new Error('the chat input is missing');
    const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set;
    await act(async () => {
      setValue?.call(field, 'What branch is this?');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Send');
    if (!send) throw new Error('the send control is missing');
    await act(async () => send.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(recorded.some((entry) => entry.path === '/api/feed/cards/preview-tpg/comments'
      && entry.method === 'POST'
      && (entry.body as { mode?: string })?.mode === 'chat')).toBe(true);
    expect(document.body.textContent).toContain('Branch preview-tpg is live.');

    await act(async () => {
      setValue?.call(field, 'Fix the joystick deadzone');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const runAgent = Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Run agent');
    if (!runAgent) throw new Error('the run agent control is missing');
    await act(async () => runAgent.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(recorded.some((entry) => entry.path === '/api/feed/cards/preview-tpg/comments'
      && entry.method === 'POST'
      && (entry.body as { mode?: string })?.mode === 'agent')).toBe(true);
    expect(document.body.textContent).toContain('Asked in Fix the joystick deadzone');

    await act(async () => root.unmount());
  } finally {
    await restore();
  }
});
