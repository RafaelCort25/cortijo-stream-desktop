#!/usr/bin/env node
/**
 * Build the sidecar payload for the installer.
 *
 * Produces, under `src-tauri/resources/`:
 *   server.mjs   single-file bundle of the catalogue server (Express inlined)
 *   node.exe     runtime that executes it, so the installer needs no Node install
 *   web/         the UI, including vendor/hls.min.js
 *
 * The bundle keeps `node:*` built-ins external (they ship with the executable) and
 * leaves `hls.js` external because the player loads it as a static file.
 * @module cortijo-desktop/scripts/bundle-server
 */

import { execFileSync } from 'node:child_process';
import { cpSync, copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');
const streamingDir = resolve(process.env.STREAMING_DIR ?? join(projectRoot, '..', 'streaming'));
const resources = join(projectRoot, 'src-tauri', 'resources');

const entry = join(streamingDir, 'src', 'server', 'standalone.js');
// The shipped UI is the React build, not the legacy shell: `cortijo-web/dist`
// holds the hashed bundles the SPA fallback serves. WEB_DIR overrides it so a
// plain `streaming/web` build can still be packaged deliberately.
const reactDist = resolve(process.env.WEB_DIR ?? join(streamingDir, '..', 'cortijo-web', 'dist'));
const legacyWeb = join(streamingDir, 'web');
const webSource = existsSync(join(reactDist, 'index.html')) ? reactDist : legacyWeb;

for (const required of [entry, webSource]) {
  if (!existsSync(required)) {
    console.error(`missing ${required} — set STREAMING_DIR to the streaming checkout`);
    process.exit(1);
  }
}

rmSync(resources, { recursive: true, force: true });
mkdirSync(resources, { recursive: true });

// 1. One-file server bundle.
// Windows cannot execFile a .cmd shim, so the esbuild entry is run through this
// same Node binary.
const esbuildCli = join(projectRoot, 'node_modules', 'esbuild', 'bin', 'esbuild');
if (!existsSync(esbuildCli)) {
  console.error('esbuild is not installed: run `npm install` in cortijo-desktop');
  process.exit(1);
}
// Express and its dependencies are CommonJS and call `require()` at runtime.
// In an ESM bundle esbuild replaces those with a shim that throws, so a real
// `require` is installed from `import.meta.url`.
const ESM_REQUIRE_BANNER =
  "import { createRequire as __cortijoCreateRequire } from 'node:module';\n"
  + 'const require = __cortijoCreateRequire(import.meta.url);\n';

execFileSync(process.execPath, [
  esbuildCli,
  entry,
  '--bundle',
  '--platform=node',
  '--target=node22',
  '--format=esm',
  '--outfile=' + join(resources, 'server.mjs'),
  '--external:node:*',
  '--external:hls.js',
  '--banner:js=' + ESM_REQUIRE_BANNER,
  '--log-level=warning',
], { stdio: 'inherit' });

// 2. UI, plus the player script the page expects at /vendor/hls.min.js.
cpSync(webSource, join(resources, 'web'), { recursive: true });
const hls = join(streamingDir, 'node_modules', 'hls.js', 'dist', 'hls.min.js');
if (existsSync(hls)) {
  mkdirSync(join(resources, 'web', 'vendor'), { recursive: true });
  copyFileSync(hls, join(resources, 'web', 'vendor', 'hls.min.js'));
} else {
  console.warn('hls.js not found: the packaged player will fall back to native HLS only');
}

// 3. Runtime: the exact executable running this script, so no external Node is needed.
copyFileSync(process.execPath, join(resources, 'node.exe'));

const mb = (path) => (statSync(path).size / 1024 / 1024).toFixed(1) + ' MB';
console.log('resources ready:');
console.log(`  server.mjs  ${mb(join(resources, 'server.mjs'))}`);
console.log(`  node.exe    ${mb(join(resources, 'node.exe'))}`);
console.log(`  web/        ${existsSync(join(resources, 'web', 'vendor', 'hls.min.js')) ? 'with hls.js' : 'without hls.js'}`);
