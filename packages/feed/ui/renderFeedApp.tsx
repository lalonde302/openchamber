import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@openchamber/ui/styles/fonts';
import '@openchamber/ui/styles/katex-css';
import '@openchamber/ui/index.css';
import '@openchamber/ui/lib/debug';
import { SessionAuthGate } from '@openchamber/ui/components/auth/SessionAuthGate';
import { ThemeProvider } from '@openchamber/ui/components/providers/ThemeProvider';
import { ThemeSystemProvider } from '@openchamber/ui/contexts/ThemeSystemContext';
import { I18nProvider } from '@openchamber/ui/lib/i18n';
import { FeedApp } from './FeedApp';
import { initializeSharedPreferences } from '@openchamber/ui/apps/initializeSharedPreferences';

export function renderFeedApp() {
  initializeSharedPreferences({ logLabel: '[feed-main]' });

  const rootElement = document.getElementById('root');
  if (!rootElement) {
    throw new Error('Root element not found');
  }

  createRoot(rootElement).render(
    <StrictMode>
      <I18nProvider>
        <ThemeSystemProvider>
          <ThemeProvider>
            <SessionAuthGate>
              <FeedApp />
            </SessionAuthGate>
          </ThemeProvider>
        </ThemeSystemProvider>
      </I18nProvider>
    </StrictMode>,
  );
}
