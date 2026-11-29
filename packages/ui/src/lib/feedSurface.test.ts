import { expect, test } from 'bun:test';

import { feedBackTarget, feedSessionHref } from './feedSurface';

test('a session link points at the main app, however the id is spelled', () => {
  expect(feedSessionHref('ses_abc123')).toBe('index.html?session=ses_abc123');
  expect(feedSessionHref('a b/c')).toBe('index.html?session=a%20b%2Fc');
});

test('back uses history only when the feed was opened from another page', () => {
  expect(feedBackTarget(1)).toBe('index');
  expect(feedBackTarget(2)).toBe('back');
  expect(feedBackTarget(7)).toBe('back');
});
