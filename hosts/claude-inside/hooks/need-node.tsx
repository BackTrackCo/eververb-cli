import type { EngineInterface, Register } from 'claude-code';

import { register as mod } from './register';

/**
 * THE MOD'S MODULE IN THE SELF-CONTAINED PLUGIN: the EverVerb mod as written
 * (`./register`), and one plain line when the plugin cannot run.
 *
 * The plugin's server and hooks run `node` from Claude Code's PATH. With no
 * Node, or one older than 22, the server shows as failed and each prompt gives
 * a hook error that names no cause. Claude Code runs this module itself, with
 * no Node, so it is the one part of the plugin that can still say why. It
 * says it once per Claude Code process, when the person sends a prompt: that
 * covers a new session and a plugin installed in a running one.
 *
 * `prompt.submit` and no other event: a module may register an event once
 * without a matcher, and the mod already holds `session.start` and
 * `turn.start`. A second registration stops the whole module from loading.
 *
 * The sentence is `NEED_NODE_SENTENCE` in `src/router/plugin-files.ts`, which
 * the plugin's `bin/eververb` says too; a test keeps the two the same.
 */
const NEED_NODE_SENTENCE =
  'EverVerb needs Node.js 22 or newer. Install it from https://nodejs.org, then quit Claude Code fully and start a new session.';
const MIN_NODE_MAJOR = 22;

type Dollar = EngineInterface;

let checked = false;

/** What is wrong with the `node` Claude Code would start, or null when it will do. */
async function nodeProblem($: Dollar): Promise<string | null> {
  let version: string;
  try {
    const run = await $.process.run(['node', '--version']);
    if (run.exitCode !== 0) return 'the node on PATH did not run';
    version = String(run.stdout).trim();
  } catch {
    // `run` rejects when the program cannot start.
    return 'no node is on PATH';
  }
  const major = Number.parseInt(version.replace(/^v/, ''), 10);
  if (Number.isNaN(major)) return null;
  return major < MIN_NODE_MAJOR ? `found ${version}` : null;
}

async function sayOnce($: Dollar): Promise<void> {
  if (checked) return;
  checked = true;
  try {
    // A DeepSeek worker is its parent's process tree: the parent already said it.
    if ((await $.env.get('TENJIN_MODEL_WORKER').catch(() => undefined)) === '1') return;
    const problem = await nodeProblem($);
    if (problem !== null) await $.ui.log(`${NEED_NODE_SENTENCE} (${problem})`);
  } catch {
    // Never the session's business.
  }
}

export const register: Register = (on, options) => {
  mod(on, options);
  on('prompt.submit', async ($, e, next) => {
    await sayOnce($);
    return next(e);
  });
};
