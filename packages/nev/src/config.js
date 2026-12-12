import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const defineConfig = (config) => config;

const DEFAULTS = {
  title: 'Nev App',
  titleTemplate: '%s',
  lang: 'en',
  head: { meta: [], links: [], scripts: [] },
  clientDirs: ['pages', 'components', 'lib', 'shared'],
  browserPackages: ['@adityadevid/nevg'],
  port: 3000,
  setup: null,
  site: null,
  sitemapPaths: null,
  redirects: [],
  headers: [],
  trailingSlash: 'ignore',
  streaming: false,
  csrf: false,
  apiDir: 'api',
  export: {},
};

export async function loadConfig(root, overrides = {}) {
  let user = {};
  for (const name of ['nev.config.js', 'nev.config.mjs']) {
    const file = path.join(root, name);
    if (fs.existsSync(file)) {
      const mod = await import(pathToFileURL(file).href);
      user = mod.default ?? mod;
      break;
    }
  }
  const merged = { ...DEFAULTS, ...user, ...overrides };
  merged.head = { ...DEFAULTS.head, ...(user.head ?? {}), ...(overrides.head ?? {}) };
  const dir = merged.apiDir;
  const reserved = ['pages', 'public', 'node_modules', ...merged.clientDirs];
  if (typeof dir !== 'string' || !/^[A-Za-z0-9_-]+$/.test(dir) || reserved.includes(dir)) {
    throw new Error(`[nev] invalid apiDir \"${dir}\": use a single folder name that is not one of ${reserved.join(', ')}`);
  }
  return merged;
}
