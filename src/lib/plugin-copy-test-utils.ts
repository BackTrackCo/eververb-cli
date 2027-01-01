import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderPluginManifest } from '../router/plugin-files';

/**
 * A self-contained plugin's folder at `root`, as much of it as the plugin-copy
 * check reads: the manifest the render writes, and a `dist`. Returns that
 * `dist`, the folder the CLI's bundle runs from.
 */
export function placePluginCopy(root: string, version = '1.2.3'): string {
  const dist = join(root, 'dist');
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  mkdirSync(dist, { recursive: true });
  writeFileSync(
    join(root, '.claude-plugin', 'plugin.json'),
    JSON.stringify(renderPluginManifest(version, { inside: true })),
  );
  return dist;
}
