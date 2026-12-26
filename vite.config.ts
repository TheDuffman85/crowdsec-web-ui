import path from 'path';
import { readdir, readFile, writeFile } from 'fs/promises';
import { promisify } from 'util';
import { brotliCompress, constants as zlibConstants, gzip } from 'zlib';
import { execFileSync } from 'child_process';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

function dropFontsourceWoffFallback(): Plugin {
  return {
    name: 'drop-fontsource-woff-fallback',
    enforce: 'pre',
    transform(code, id) {
      if (!id.includes('/@fontsource/') || !/\.css(?:$|\?)/.test(id)) return null;
      return { code: code.replace(/,\s*url\([^)]+\.woff\)\s*format\('woff'\)/g, ''), map: null };
    },
  };
}

const PRECOMPRESSED_FILE = /\.(?:js|css|json|svg)$/;
const PRECOMPRESS_MIN_BYTES = 1024;

/**
 * Writes a Brotli and a gzip copy next to each text asset. The server sends them
 * as they are instead of compressing every response. Browsers only offer Brotli
 * over HTTPS and on localhost, so plain HTTP setups get the gzip copy.
 */
function precompressAssets(): Plugin {
  let outDir = '';
  return {
    name: 'precompress-assets',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const entries = await readdir(outDir, { recursive: true, withFileTypes: true });
      await Promise.all(entries.map(async (entry) => {
        if (!entry.isFile() || !PRECOMPRESSED_FILE.test(entry.name)) return;
        const file = path.join(entry.parentPath, entry.name);
        const content = await readFile(file);
        if (content.length < PRECOMPRESS_MIN_BYTES) return;
        const [brotli, gzipped] = await Promise.all([
          promisify(brotliCompress)(content, {
            params: {
              [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
              [zlibConstants.BROTLI_PARAM_SIZE_HINT]: content.length,
            },
          }),
          promisify(gzip)(content, { level: 9 }),
        ]);
        await Promise.all([writeFile(`${file}.br`, brotli), writeFile(`${file}.gz`, gzipped)]);
      }));
    },
  };
}

function git(...args: string[]): string {
  try {
    return execFileSync('git', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

/** Turns a GitHub remote (HTTPS or SSH) into its web URL. */
function resolveRepoUrl(remote: string): string {
  const trimmed = remote.trim().replace(/\.git$/, '');
  const sshMatch = trimmed.match(/^git@github\.com:(.+\/.+)$/);
  if (sshMatch) return `https://github.com/${sshMatch[1]}`;
  try {
    const url = new URL(trimmed);
    if (url.hostname !== 'github.com') return '';
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

// Build metadata for the UI. CI passes it in; a local build fills in what is missing from git,
// and a build on the dev branch gets a version in the same form as the CI dev builds.
const buildTime = new Date();
const APP_BRANCH = process.env.VITE_BRANCH || git('rev-parse', '--abbrev-ref', 'HEAD');
const APP_VERSION = process.env.VITE_VERSION
  || (APP_BRANCH === 'dev' ? buildTime.toISOString().replace(/[-:T]/g, '').slice(0, 12) : '');
const APP_COMMIT_HASH = process.env.VITE_COMMIT_HASH || git('rev-parse', '--short=8', 'HEAD');
const APP_REPO_URL = process.env.VITE_REPO_URL
  || resolveRepoUrl(git('config', '--get', 'remote.origin.url'))
  || 'https://github.com/TheDuffman85/crowdsec-web-ui';
const APP_BUILD_DATE = process.env.VITE_BUILD_DATE || buildTime.toISOString().slice(0, 10);

export default defineConfig({
  root: 'client',
  base: './',
  define: {
    'import.meta.env.VITE_BRANCH': JSON.stringify(APP_BRANCH),
    'import.meta.env.VITE_VERSION': JSON.stringify(APP_VERSION),
    'import.meta.env.VITE_COMMIT_HASH': JSON.stringify(APP_COMMIT_HASH),
    'import.meta.env.VITE_REPO_URL': JSON.stringify(APP_REPO_URL),
    'import.meta.env.VITE_BUILD_DATE': JSON.stringify(APP_BUILD_DATE),
  },
  plugins: [dropFontsourceWoffFallback(), react(), tailwindcss(), precompressAssets()],
  resolve: {
    alias: {
      '@shared': path.resolve(import.meta.dirname, 'shared'),
    },
  },
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist/client'),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) {
            return 'react-vendor';
          }
          if (id.includes('/i18next/') || id.includes('/react-i18next/')) {
            return 'i18n-vendor';
          }
          if (id.includes('/lucide-react/') || id.includes('/lucide/')) {
            return 'icons-vendor';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': {
        target: process.env.BACKEND_URL || 'http://localhost:3000',
        changeOrigin: true,
        xfwd: true,
        ws: true,
      },
    },
  },
});
