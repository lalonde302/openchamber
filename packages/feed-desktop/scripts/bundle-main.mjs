/**
 * Bundle electron files into dist-bundle/. Electron is external so it resolves
 * from node_modules at runtime. @openchamber/web stays external too: the shared
 * enterprise policy module is loaded from the workspace at runtime, the same
 * way the main OpenChamber desktop shell loads its server dependency.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const result = await Bun.build({
  entrypoints: [
    path.join(packageDir, 'entry.mjs'),
    path.join(packageDir, 'main.mjs'),
    path.join(packageDir, 'preload.mjs'),
  ],
  outdir: path.join(packageDir, 'dist-bundle'),
  target: 'node',
  format: 'esm',
  external: ['electron', '@openchamber/web', '@openchamber/web/*'],
  naming: '[name].mjs',
});

if (!result.success) {
  for (const message of result.logs) console.error(message);
  process.exit(1);
}

console.log('[feed-desktop] main process bundled -> dist-bundle/{entry,main,preload}.mjs');
