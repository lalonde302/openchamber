import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiSrc = path.resolve(here, '../ui/src');

export default defineConfig({
  resolve: {
    alias: [
      { find: '@openchamber/sdk/schemas', replacement: path.resolve(here, '../sdk/src/schemas.ts') },
      { find: '@openchamber/sdk/ui', replacement: path.resolve(here, '../sdk/src/ui/index.ts') },
      { find: '@openchamber/sdk', replacement: path.resolve(here, '../sdk/src/index.ts') },
      { find: '@openchamber/ui', replacement: uiSrc },
      { find: /^@\//, replacement: `${uiSrc}/` },
    ],
  },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      OPENCHAMBER_ENTERPRISE_MODE: '',
      OPENCHAMBER_RELAY_URL: '',
      OPENCHAMBER_JEV_URL: '',
      OPENCHAMBER_JEV_MODEL: '',
      OPENCHAMBER_JEV_API_KEY: '',
    },
  },
});
