import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * IS THIS BUILD THE COPY INSIDE THE CLAUDE CODE PLUGIN? The self-contained
 * plugin holds the CLI in its own `dist/`, and Claude Code installs it from a
 * marketplace with no install script, so nothing under the data dir says how
 * this build got here. The answer comes from the file layout alone:
 *
 *   <plugin>/.claude-plugin/plugin.json   metadata.cli === "dist/index.js"
 *   <plugin>/dist/index.js                this bundle
 *
 * Not from `CLAUDE_PLUGIN_ROOT`: Claude Code sets it for the plugin's server
 * and hook commands, and not for a command its Bash tool runs, which is where
 * the plugin's `bin/eververb` answers (checked on Claude Code 2.1.331).
 *
 * `node:*` only and synchronous: the hand-off in `index.ts`, the `alive` leg
 * and `eververb mcp` read it before anything else loads. The plugin render
 * (`router/plugin-files.ts`) writes the marker this reads.
 */

/** The manifest key that names where the plugin's own CLI is. */
export const CLI_INSIDE_KEY = 'cli';
/** The CLI's entry, relative to the plugin's root. */
export const CLI_INSIDE_ENTRY = 'dist/index.js';
/** The key every manifest this CLI writes carries (`OWNER_MARKER` in the render). */
const OWNER_KEY = 'eververb';

/**
 * The plugin's root when `moduleDir`, the running bundle's own folder, is the
 * `dist` of a self-contained plugin; null for the npm folder, a checkout,
 * EverVerb's runtime, or anything unreadable.
 */
export function pluginCopyRoot(moduleDir: string): string | null {
  try {
    if (basename(moduleDir) !== dirname(CLI_INSIDE_ENTRY)) return null;
    const root = dirname(moduleDir);
    const manifest = join(root, '.claude-plugin', 'plugin.json');
    if (!existsSync(manifest)) return null;
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { metadata?: unknown } | null;
    const metadata = parsed?.metadata;
    if (typeof metadata !== 'object' || metadata === null) return null;
    const record = metadata as Record<string, unknown>;
    if (typeof record[OWNER_KEY] !== 'string') return null;
    return record[CLI_INSIDE_KEY] === CLI_INSIDE_ENTRY ? root : null;
  } catch {
    return null;
  }
}

/** {@link pluginCopyRoot}, as a yes or no. */
export function isPluginCopy(moduleDir: string): boolean {
  return pluginCopyRoot(moduleDir) !== null;
}

/**
 * How a person updates the plugin copy: Claude Code replaces the whole folder,
 * so no `eververb` command does it.
 */
export const PLUGIN_UPDATE_FIX =
  'Claude Code updates it: run /plugin in Claude Code, open Installed, choose EverVerb, then Update now.';
