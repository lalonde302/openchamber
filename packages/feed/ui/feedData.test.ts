import { expect, test } from 'bun:test';

import {
  clearFeedActivity,
  createFeedCard,
  FeedRequestError,
  generateFeedIdeas,
  postFeedComment,
  readFeedActivity,
  readFeedActivityGroup,
  readFeedCards,
  readFeedComments,
  readFeedMedia,
  readFeedPosts,
  type FeedCard,
} from './feedData';

const headers = { 'content-type': 'application/json' };

const card = (overrides: Partial<FeedCard> = {}): FeedCard => ({
  id: 'ses_card',
  sessionId: 'ses_card',
  sessionTitle: 'Ship the feed',
  labelKey: null,
  title: 'Ship the feed',
  directoryLabel: 'openchamber',
  createdAt: 1,
  updatedAt: 1,
  body: null,
  answeredComment: null,
  goal: null,
  posts: [],
  latestFresh: false,
  issue: null,
  formId: null,
  canPost: true,
  canShowMedia: true,
  canPlayVideo: false,
  commentCount: 0,
  liked: false,
  ...overrides,
});

test('a comment carries its text', async () => {
  const requests: { path: string; init?: RequestInit }[] = [];
  const fetcher = async (path: string, init?: RequestInit) => {
    requests.push({ path, init });
    return new Response(JSON.stringify({ ok: true }), { headers });
  };

  await postFeedComment(fetcher, 'ses_card', { text: 'Pick this up' });

  expect(requests[0]?.path).toBe('/api/feed/cards/ses_card/comments');
  expect(requests[0]?.init?.method).toBe('POST');
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ text: 'Pick this up' });
});

test('reading a card log carries the running state', async () => {
  const fetcher = async () => new Response(
    JSON.stringify({ running: true, messages: [{ id: 'm1', role: 'assistant', text: 'On it', at: 1 }] }),
    { headers },
  );

  const result = await readFeedComments(fetcher, 'ses_card');
  expect(result.running).toBe(true);
  expect(result.messages).toHaveLength(1);
});

test('reading a feed page carries the cursor', async () => {
  const requests: string[] = [];
  const fetcher = async (path: string) => {
    requests.push(path);
    return new Response(JSON.stringify({
      cards: [card()],
      nextCursor: 'next-page',
      reset: true,
    }), { headers });
  };

  const page = await readFeedCards(fetcher, 'page one');
  expect(page.cards.map((entry) => entry.id)).toEqual(['ses_card']);
  expect(page.nextCursor).toBe('next-page');
  expect(page.reset).toBe(true);
  expect(requests).toEqual(['/api/feed/cards?cursor=page%20one']);
});

test('a suggestion request is a POST and answers with the refreshed page', async () => {
  const requests: { path: string; init?: RequestInit }[] = [];
  const success = async (path: string, init?: RequestInit) => {
    requests.push({ path, init });
    return new Response(JSON.stringify({
      cards: [card(), card({ id: 'idea-abc', labelKey: 'feed.idea.kicker' })],
      nextCursor: 'next-page',
    }), { headers });
  };
  const page = await generateFeedIdeas(success);
  expect(page.cards.map((entry) => entry.id)).toEqual(['ses_card', 'idea-abc']);
  expect(page.nextCursor).toBe('next-page');
  expect(requests[0]?.path).toBe('/api/feed/ideas');
  expect(requests[0]?.init?.method).toBe('POST');

  const failing = async () => new Response(
    JSON.stringify({ error: 'the model is busy', code: 'feed-deferred' }),
    { status: 409, headers },
  );
  try {
    await generateFeedIdeas(failing);
    throw new Error('the request should have failed');
  } catch (error) {
    expect(error).toMatchObject({ code: 'feed-deferred' });
  }
});

test('a created card carries the note and answers with the card and refreshed list', async () => {
  const requests: { path: string; init?: RequestInit }[] = [];
  const fetcher = async (path: string, init?: RequestInit) => {
    requests.push({ path, init });
    return new Response(
      JSON.stringify({
        card: card({ id: 'authored-abc', labelKey: 'feed.authored.kicker', body: 'From the note.' }),
        cards: [card({ id: 'authored-abc', labelKey: 'feed.authored.kicker', body: 'From the note.' })],
      }),
      { headers },
    );
  };

  const result = await createFeedCard(fetcher, 'A note to keep');
  expect(requests[0]?.path).toBe('/api/feed/cards');
  expect(requests[0]?.init?.method).toBe('POST');
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ context: 'A note to keep' });
  expect(result.card).toMatchObject({ id: 'authored-abc', labelKey: 'feed.authored.kicker' });
  expect(result.cards?.map((entry) => entry.id)).toEqual(['authored-abc']);
});

test('a created card without a refreshed list still answers with the card', async () => {
  const fetcher = async () => new Response(
    JSON.stringify({ card: card({ id: 'authored-abc', labelKey: 'feed.authored.kicker' }) }),
    { headers },
  );
  const result = await createFeedCard(fetcher, 'A note');
  expect(result.card.id).toBe('authored-abc');
  expect(result.cards).toBeUndefined();
});

test('a failed creation keeps the server code', async () => {
  const fetcher = async () => new Response(
    JSON.stringify({ error: 'no small model is configured', code: 'small-model-unavailable' }),
    { status: 404, headers },
  );
  try {
    await createFeedCard(fetcher, 'A note');
    throw new Error('the request should have failed');
  } catch (error) {
    expect(error).toMatchObject({ code: 'small-model-unavailable' });
  }
});

test('the post, media and reply reads address the card by its own id', async () => {
  const paths: string[] = [];
  const fetcher = async (path: string) => {
    paths.push(path);
    if (path.endsWith('/update?force=1')) {
      return new Response(JSON.stringify({ posts: [{ id: 'post-1', text: 'Done', generatedAt: 1, parentId: null }] }), { headers });
    }
    if (path.endsWith('/media')) {
      return new Response(JSON.stringify({ media: { path: '/tmp/shot.png' } }), { headers });
    }
    return new Response(JSON.stringify({ posts: [] }), { headers });
  };

  expect((await readFeedPosts(fetcher, 'ses_card', { force: true }))[0]?.text).toBe('Done');
  expect(await readFeedMedia(fetcher, 'ses_card')).toBe('/tmp/shot.png');
  expect(paths).toEqual([
    '/api/feed/cards/ses_card/update?force=1',
    '/api/feed/cards/ses_card/media',
  ]);
});

test('an answered comment comes back with the refreshed list, or without one for a sheet reply', async () => {
  const requests: { path: string; init?: RequestInit }[] = [];
  const answered = async (path: string, init?: RequestInit) => {
    requests.push({ path, init });
    return new Response(
      JSON.stringify({
        action: 'answer',
        cards: [card(), card({ id: 'answer-abc', labelKey: 'feed.answer.kicker', body: 'It lists goals.' })],
      }),
      { headers },
    );
  };

  const result = await postFeedComment(answered, 'ses_card', { text: 'What does the feed show now?' });
  expect(requests[0]?.path).toBe('/api/feed/cards/ses_card/comments');
  expect(requests[0]?.init?.method).toBe('POST');
  expect(result).toMatchObject({ action: 'answer' });
  expect(result.action === 'answer' ? result.cards?.[1]?.id : null).toBe('answer-abc');

  // A suggestion or question reply stays in its sheet, so no list comes back.
  const inSheet = async () => new Response(JSON.stringify({ action: 'answer' }), { headers });
  expect(await postFeedComment(inSheet, 'idea-abc', { text: 'Why this idea?' })).toEqual({ action: 'answer' });

  const asked = async () => new Response(
    JSON.stringify({ ok: true, action: 'ask', sessionId: 'ses_card' }),
    { headers },
  );
  const askedResult = await postFeedComment(asked, 'ses_card', { text: 'Add a header' });
  expect(askedResult).toEqual({ action: 'ask' });
});

test('the activity log carries its filters and paging cursor', async () => {
  const paths: string[] = [];
  const fetcher = async (path: string) => {
    paths.push(path);
    return new Response(
      JSON.stringify({
        groups: [{
          id: 7,
          groupId: 'cmt-1',
          summaryKey: 'feed.activity.summary.commentAnswered',
          kinds: ['intent', 'answer'],
          label: 'Ship the feed',
          subject: 'Can you check the feed?',
          detail: 'Yes, the feed is fine.',
        }],
        nextCursor: '7',
      }),
      { headers },
    );
  };

  const page = await readFeedActivity(fetcher, {
    limit: 50,
    before: '99',
    kinds: ['intent', 'answer'],
    cardId: 'ses_card',
  });

  expect(paths).toEqual(['/api/feed/activity?limit=50&before=99&cardId=ses_card&kind=intent%2Canswer']);
  expect(page.groups[0]?.summaryKey).toBe('feed.activity.summary.commentAnswered');
  expect(page.groups[0]?.subject).toBe('Can you check the feed?');
  expect(page.groups[0]?.detail).toBe('Yes, the feed is fine.');
  expect(page.nextCursor).toBe('7');
});

test('a processing reads whole and a missing one keeps its code', async () => {
  const requests: string[] = [];
  const found = async (path: string) => {
    requests.push(path);
    return new Response(
      JSON.stringify({
        group: { id: 'cmt-1', summaryKey: 'feed.activity.summary.intent.success', label: 'Ship the feed', subject: 'Can you check the feed?', detail: 'Yes, the feed is fine.', cardId: 'ses_card', sessionId: 'ses_card', commentId: 'cmt-1', startedAt: 1 },
        calls: [{ id: 1, groupId: 'cmt-1', kind: 'intent', requestText: 'the prompt', responseText: 'the reply' }],
      }),
      { headers },
    );
  };

  const trace = await readFeedActivityGroup(found, 'cmt-1');
  expect(requests).toEqual(['/api/feed/activity/cmt-1']);
  expect(trace.group.label).toBe('Ship the feed');
  expect(trace.group.subject).toBe('Can you check the feed?');
  expect(trace.group.detail).toBe('Yes, the feed is fine.');
  expect(trace.calls[0]?.requestText).toBe('the prompt');

  const missing = async () => new Response(
    JSON.stringify({ error: 'that activity was not found', code: 'trace-not-found' }),
    { status: 404, headers },
  );
  let failed: FeedRequestError | null = null;
  try {
    await readFeedActivityGroup(missing, 'cmt-missing');
  } catch (error) {
    failed = error instanceof FeedRequestError ? error : null;
  }
  expect(failed).not.toBeNull();
  expect(failed?.code).toBe('trace-not-found');
});

test('clearing activity reports how many calls left and names the card', async () => {
  const requests: string[] = [];
  const fetcher = async (path: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? 'GET'} ${path}`);
    return new Response(JSON.stringify({ cleared: 3 }), { headers });
  };

  expect(await clearFeedActivity(fetcher, 'ses_card')).toBe(3);
  expect(await clearFeedActivity(fetcher)).toBe(3);
  expect(requests).toEqual([
    'POST /api/feed/activity/clear?cardId=ses_card',
    'POST /api/feed/activity/clear',
  ]);
});
