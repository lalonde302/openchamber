import React from 'react';

import {
  renderMarkdownBlocks,
  renderMarkdownBlocksSync,
} from '@openchamber/ui/components/chat/markdown/markdownCore';
import { cn } from '@openchamber/ui/lib/utils';
import { parseSessionLink } from '@openchamber/ui/lib/sessionLinks';

/** Where a comment's links may go. Everything else the sanitizer already dropped. */
const handleCommentLink = (event: React.MouseEvent<HTMLDivElement>) => {
  // SAFETY: the click target inside a rendered link is always an element.
  const anchor = (event.target as HTMLElement).closest('a');
  if (!anchor) return;
  const href = anchor.getAttribute('href');
  if (!href) return;
  const session = parseSessionLink(href, []);
  if (session) {
    event.preventDefault();
    window.location.assign(`index.html?session=${encodeURIComponent(session.sessionId)}`);
    return;
  }
  if (anchor.protocol === 'http:' || anchor.protocol === 'https:') {
    event.preventDefault();
    window.open(anchor.href, '_blank', 'noopener,noreferrer');
  }
};

/**
 * One comment's text, rendered by the same markdown engine the chat uses:
 * paragraphs, lists, code blocks and tables, sanitized the same way. Session
 * links the reply carries navigate into that session; external links open in a
 * new tab.
 */
export function FeedMarkdown({ content, className }: { content: string; className?: string }) {
  // First paint: the sync pipeline is final for everything without code to
  // highlight. The async pass only upgrades code-block colors, so comments
  // settle in one pass for all but code-bearing replies.
  const [html, setHtml] = React.useState<string>(() => (
    renderMarkdownBlocksSync(content, false, 'local', 'sanitize').map((block) => block.html).join('')
  ));

  React.useEffect(() => {
    let cancelled = false;
    void renderMarkdownBlocks(content, false, 'local', 'sanitize').then((blocks) => {
      if (!cancelled) setHtml(blocks.map((block) => block.html).join(''));
    });
    return () => {
      cancelled = true;
    };
  }, [content]);

  return (
    <div
      data-markdown-content
      className={cn('markdown-content leading-relaxed break-words w-full min-w-0', className)}
      onClick={handleCommentLink}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}