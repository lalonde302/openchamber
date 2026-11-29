import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import '@openchamber/ui/styles/fonts';
import '@openchamber/ui/styles/katex-css';
import '@openchamber/ui/index.css';
import '@openchamber/ui/lib/debug';
import { ThemeProvider } from '@openchamber/ui/components/providers/ThemeProvider';
import { ThemeSystemProvider } from '@openchamber/ui/contexts/ThemeSystemContext';
import { I18nProvider } from '@openchamber/ui/lib/i18n';
import { initializeSharedPreferences } from '@openchamber/ui/apps/initializeSharedPreferences';
import { DesktopFeedRoot, DesktopOnly } from './DesktopFeedApp';

/** Mounted by `feed-desktop.html` in the standalone Electron shell. */
export function renderFeedDesktopApp() {
  initializeSharedPreferences({ logLabel: '[feed-desktop-main]' });

  const rootElement = document.getElementById('root');
  if (!rootElement) {
    throw new Error('Root element not found');
  }

  const bridge = window.__OPENCHAMBER_FEED_DESKTOP__;
  createRoot(rootElement).render(
    <StrictMode>
      <I18nProvider>
        <ThemeSystemProvider>
          <ThemeProvider>
            {bridge ? <DesktopFeedRoot bridge={bridge} /> : <DesktopOnly />}
          </ThemeProvider>
        </ThemeSystemProvider>
      </I18nProvider>
    </StrictMode>,
  );
}
