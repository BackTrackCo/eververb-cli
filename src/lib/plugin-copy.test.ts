import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderPluginManifest } from '../router/plugin-files';
import { isPluginCopy, pluginCopyRoot } from './plugin-copy';
import { placePluginCopy } from './plugin-copy-test-utils';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plugin-copy-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A folder with `manifest` as its plugin manifest and a `dist` beside it; returns the `dist`. */
function folder(name: string, manifest: string): string {
  const root = join(dir, name);
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), manifest);
  return join(root, 'dist');
}

describe('pluginCopyRoot', () => {
  it("names the plugin's root for the dist of a folder the self-contained render wrote", () => {
    // Caught: a render that stops writing the marker, or a check that reads
    // another key, and the plugin's CLI hands off to a runtime and self-updates.
    const root = join(dir, 'eververb');
    expect(pluginCopyRoot(placePluginCopy(root))).toBe(root);
  });

  it('is null for every other place the CLI runs from', () => {
    // The package render's manifest carries the owner marker and no `cli` key:
    // a script install's plugin folder is never mistaken for a plugin copy.
    const packaged = folder('packaged', JSON.stringify(renderPluginManifest('1.2.3')));
    // Another vendor's plugin that happens to keep its CLI in `dist/index.js`.
    const foreign = folder(
      'foreign',
      JSON.stringify({ name: 'other', metadata: { cli: 'dist/index.js' } }),
    );
    const junk = folder('junk', '{not json');
    // npm's folder and a checkout: a `dist` with no manifest above it.
    const npm = join(dir, 'lib', 'node_modules', 'eververb', 'dist');
    mkdirSync(npm, { recursive: true });
    // The runtime: the bundle's folder is not named `dist` under a manifest.
    const runtime = join(placePluginCopy(join(dir, 'moved')), 'nested');
    mkdirSync(runtime);
    for (const moduleDir of [packaged, foreign, junk, npm, runtime, join(dir, 'missing', 'dist')]) {
      expect(isPluginCopy(moduleDir)).toBe(false);
    }
  });
});
