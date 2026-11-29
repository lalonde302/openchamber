import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(packageDir, '..', '..');
const webDir = path.join(repoRoot, 'packages', 'web');
const webDist = path.join(webDir, 'dist');
const resourcesDir = path.join(packageDir, 'resources', 'feed-dist');

const bun = String(process.env.BUN ?? '') || 'bun';
const result = spawnSync(bun, ['run', '--cwd', webDir, 'build'], { cwd: repoRoot, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error('Web build failed before staging feed assets');

await fs.rm(resourcesDir, { recursive: true, force: true });
await fs.mkdir(resourcesDir, { recursive: true });
await fs.cp(webDist, resourcesDir, { recursive: true });
console.log(`[feed-desktop] staged web assets into ${path.relative(packageDir, resourcesDir)}`);
