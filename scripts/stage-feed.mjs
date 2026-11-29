#!/usr/bin/env node
// Stage `packages/feed/server` into web's runtime tree.
//
// The feed package is private; web publishes alone, so it cannot depend on
// `@openchamber/feed` at runtime. Instead, web builds and npm packs from
// `packages/web/server/feed-generated/`, which this script produces by copying
// the feed server sources there. The copy is an atomic rename, so a crash
// mid-build never leaves a half-staged feed behind. Tests and Markdown stay
// in the source package.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const sourceRoot = path.join(repoRoot, 'packages/feed/server');
const outDir = path.join(repoRoot, 'packages/web/server/feed-generated');

const SKIP = new Set(['.DS_Store']);
const skipFile = (name) => SKIP.has(name) || name.endsWith('.test.js') || name.endsWith('.test.mjs') || name.endsWith('.test.cjs') || name.endsWith('.md');

const copyDir = async (from, to) => {
  const entries = await fs.readdir(from, { withFileTypes: true });
  await fs.mkdir(to, { recursive: true });
  for (const entry of entries) {
    if (skipFile(entry.name)) continue;
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await copyDir(src, dest);
      continue;
    }
    await fs.copyFile(src, dest);
  }
};

const staging = await fs.mkdtemp(path.join(repoRoot, 'packages/web/server/.feed-build-'));
const previous = `${outDir}.previous-${randomUUID()}`;
let movedPrevious = false;

try {
  await copyDir(sourceRoot, staging);
  // mkdtemp creates an owner-only directory; the runtime may use a different UID.
  await fs.chmod(staging, 0o755);
  try { await fs.rename(outDir, previous); movedPrevious = true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { await fs.rename(staging, outDir); }
  catch (error) {
    if (movedPrevious) await fs.rename(previous, outDir);
    throw error;
  }
  if (movedPrevious) await fs.rm(previous, { recursive: true, force: true });
  console.log(`Staged the feed server at ${path.relative(repoRoot, outDir)}.`);
} finally {
  await fs.rm(staging, { recursive: true, force: true });
}
