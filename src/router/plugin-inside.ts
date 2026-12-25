import { mkdir, open, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandContext } from '../context';
import { CliError } from '../lib/errors';
import { hasCode } from '../lib/errno';
import { tilde, walletPath } from '../lib/paths';
import { pluginCopyRoot } from '../lib/plugin-copy';
import { hasRuntime } from '../lib/runtime-layout';
import { SITE_ORIGIN } from '../lib/production-origin';
import { HOSTS_FILE } from './hosts';
import { isModelWorkerProcess } from './model-worker-context';
import { PRIVATE, writePrivate } from './store-files';
import { recordTermsTold } from './terms-notice';

/**
 * WHAT THE COPY INSIDE THE CLAUDE CODE PLUGIN DOES DIFFERENTLY. A person who
 * installs the self-contained plugin from Claude Code's plugin screen ran no
 * `eververb install`, so the steps that command takes happen here, inside the
 * session, the first time the plugin's server starts:
 *
 * - the local wallet is created, quietly, unless the person chose to have none
 *   ({@link walletOnPurpose});
 * - one short line says what is sent, once per machine, in a session a person
 *   reads ({@link firstRunLine});
 * - a notice names the full path of the plugin's `eververb`, because the
 *   person's own terminal has no `eververb` ({@link forPluginPerson}).
 *
 * ONE ROUTER PER MACHINE. Where `eververb install` (the install script) has
 * set up Claude Code, that install is the router, and this copy stays quiet:
 * its legs answer nothing, it creates no wallet and funds no channel, and it
 * says once that EverVerb is already installed ({@link pluginRole}).
 *
 * A build that is not the plugin's copy takes none of these paths: every
 * export here answers "not a plugin" for it, so a script install is unchanged.
 */

/** This bundle's own folder. */
const here = (): string => dirname(fileURLToPath(import.meta.url));

/** The plugin's root when this build is the plugin's own copy, else null. */
export function pluginRootHere(moduleDir: string = here()): string | null {
  return pluginCopyRoot(moduleDir);
}

/**
 * What this build is on this machine:
 * - `none`: not the plugin's copy (the install script's runtime, npm, a checkout);
 * - `router`: the plugin's copy, and the machine's router;
 * - `quiet`: the plugin's copy beside a script install, which is the router.
 */
export type PluginRole = 'none' | 'router' | 'quiet';

export interface RoleDeps {
  moduleDir?: string;
  home?: string;
}

/**
 * HAS THE INSTALL SCRIPT SET UP CLAUDE CODE HERE? Read from EverVerb's own
 * files under the data dir, never from Claude Code's registry and never by
 * running `claude`: a routing leg has five seconds. `install` records the
 * hosts it set up and `uninstall` takes them out again, so the record decides
 * when there is one; a machine set up before the record has a runtime and no
 * record, and the runtime decides.
 */
export async function scriptInstallPresent(dataDir: string, home: string): Promise<boolean> {
  let raw: string | null;
  try {
    raw = await readFile(join(dataDir, HOSTS_FILE), 'utf8');
  } catch {
    raw = null;
  }
  if (raw !== null) {
    try {
      const hosts = (JSON.parse(raw) as { hosts?: unknown } | null)?.hosts;
      if (Array.isArray(hosts)) return hosts.includes('claude');
    } catch {
      // An unreadable record says nothing: the runtime decides.
    }
  }
  return hasRuntime(dataDir, home);
}

export async function pluginRole(dataDir: string, deps: RoleDeps = {}): Promise<PluginRole> {
  if (pluginRootHere(deps.moduleDir) === null) return 'none';
  return (await scriptInstallPresent(dataDir, deps.home ?? homedir())) ? 'quiet' : 'router';
}

/** `install` and `uninstall` have nothing to do from the plugin's own copy. */
export function refuseInsidePlugin(command: 'install' | 'uninstall', moduleDir?: string): void {
  if (pluginRootHere(moduleDir) === null) return;
  if (command === 'install') {
    throw new CliError(
      'REFUSED',
      'EverVerb is already set up here: Claude Code installed it as a plugin.',
      {
        fix: `Nothing to install. Run \`eververb doctor\` to check it, or \`eververb fund 5\` to add funds. For Codex, use the installer at ${SITE_ORIGIN}.`,
      },
    );
  }
  throw new CliError('REFUSED', "This eververb is the Claude Code plugin's own copy.", {
    fix: 'Claude Code removes it: run /plugin in Claude Code, open Installed, choose EverVerb, then Uninstall. Your wallet is kept.',
  });
}

function stateDir(dataDir: string): string {
  return join(dataDir, 'router', 'plugin');
}

/** Make `name` under the plugin's state folder; true only for the caller that made it. */
async function claim(dataDir: string, name: string): Promise<boolean> {
  await mkdir(stateDir(dataDir), { recursive: true, mode: PRIVATE.dirMode });
  try {
    const file = await open(join(stateDir(dataDir), name), 'wx', PRIVATE.mode);
    await file.close();
    return true;
  } catch (err) {
    if (hasCode(err, 'EEXIST')) return false;
    throw err;
  }
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}

/**
 * THE WALLET DECISION HAS BEEN MADE ON THIS MACHINE. A missing `wallet.json`
 * alone does not say whether the person wants a wallet: `eververb install
 * --no-wallet` leaves none on purpose, and so does a person who moved theirs
 * aside. This file says the question was settled, and how, so the plugin
 * creates a wallet at most once per data dir and never against a "no".
 */
const WALLET_DECIDED = 'wallet-decided.json';

export type WalletDecision = 'created' | 'existing' | 'declined';

export async function recordWalletDecision(
  dataDir: string,
  decision: WalletDecision,
  now: number = Date.now(),
): Promise<void> {
  await mkdir(stateDir(dataDir), { recursive: true, mode: PRIVATE.dirMode });
  await writePrivate(
    join(stateDir(dataDir), WALLET_DECIDED),
    `${JSON.stringify({ decision, at: new Date(now).toISOString() })}\n`,
  );
}

/** Was the wallet question settled here already? */
export function walletOnPurpose(dataDir: string): Promise<boolean> {
  return exists(join(stateDir(dataDir), WALLET_DECIDED));
}

export interface FirstRunDeps extends RoleDeps {
  env?: NodeJS.ProcessEnv;
  /** Creates the wallet; the default is `eververb wallet create`'s own path. */
  createWallet?: (ctx: CommandContext) => Promise<unknown>;
  now?: () => number;
}

export type FirstRunWallet =
  /** Not the machine's router, a model worker, or a key in the environment. */
  | 'not-here'
  | 'existing'
  | 'decided'
  | 'created'
  /** Create failed (a keychain that did not answer, a full disk): tried again at the next start. */
  | 'failed';

/**
 * THE PLUGIN'S FIRST START: the wallet `eververb install` would have made. It
 * never prompts and never writes to the session (`ctx.io` is the server's
 * sink): create takes TENJIN_WALLET_PASSPHRASE or a generated passphrase and
 * saves it as `eververb wallet create` does, under the same lock, so two
 * sessions that start together make one wallet. A failure is not recorded as a
 * decision, so the next start tries again. The fee-change sentence is for an
 * install that agreed to the older terms: the person whose wallet this start
 * makes is new, so they are recorded as told and never read it. A wallet that
 * was here before came from an install that may have agreed to them, so that
 * person still reads it.
 */
export async function pluginFirstRun(
  ctx: CommandContext,
  deps: FirstRunDeps = {},
): Promise<FirstRunWallet> {
  const env = deps.env ?? process.env;
  if (isModelWorkerProcess(env)) return 'not-here';
  if ((await pluginRole(ctx.dataDir, deps)) !== 'router') return 'not-here';
  // A key in the environment is the wallet: a file must never shadow it.
  if ((env.TENJIN_WALLET_KEY ?? '').trim().length > 0) return 'not-here';
  const now = (deps.now ?? Date.now)();
  if (await exists(walletPath(ctx.dataDir))) {
    if (!(await walletOnPurpose(ctx.dataDir))) {
      await recordWalletDecision(ctx.dataDir, 'existing', now).catch(() => undefined);
    }
    return 'existing';
  }
  if (await walletOnPurpose(ctx.dataDir)) return 'decided';
  try {
    const create =
      deps.createWallet ??
      (async (c: CommandContext) =>
        (await import('../commands/wallet')).runWalletCreate(c, { env }));
    await create(ctx);
  } catch (err) {
    // A session that started beside this one made it first.
    if (!(err instanceof CliError && err.code === 'WALLET_EXISTS')) return 'failed';
  }
  await recordTermsTold(ctx.dataDir);
  await recordWalletDecision(ctx.dataDir, 'created', now).catch(() => undefined);
  return 'created';
}

/**
 * The one line a new plugin user reads about what leaves the machine. The
 * terms and the privacy policy are on the plugin's listing and in its README;
 * nothing waits for an answer.
 */
export const SHARING_SENTENCE =
  'EverVerb is on. To pick tools, it sends your prompt and up to six earlier messages to its router, with known secrets masked. To stop it, ask your agent to turn EverVerb off.';

/** What a quiet copy says, once: which install is the router, and that the plugin can go. */
export const SECOND_COPY_SENTENCE =
  'EverVerb is already installed on this machine by its installer, so the EverVerb plugin you added stays off. You can remove the plugin in /plugin.';

/**
 * WHERE A PERSON READS A HOOK'S LINE. Claude Code shows a hook's
 * `systemMessage` in its own window. A print run (`claude -p`) and an SDK
 * caller print only the answer, so a line told there reaches nobody. Claude
 * Code names how it was started in `CLAUDE_CODE_ENTRYPOINT`, which the
 * plugin's server inherits. Only a window named here counts: any other value
 * is read as "nobody reads this", which costs a repeat of one line and never
 * the line itself.
 */
const WINDOWS: ReadonlySet<string> = new Set([
  'cli',
  'claude-vscode',
  'claude-desktop',
  'claude-desktop-3p',
]);

export function personReadsHere(env: NodeJS.ProcessEnv = process.env): boolean {
  return WINDOWS.has(env.CLAUDE_CODE_ENTRYPOINT ?? '');
}

/** The lines this process told where nobody may read them, by marker path. */
const toldUnread = new Set<string>();

/**
 * This leg's one-time line for the person, or null: the sharing line where
 * this copy is the router, the second-copy line where it is quiet. Told once
 * per machine, by an exclusive create, so two legs at once tell it once. The
 * machine's one telling is used only where a person reads it
 * ({@link personReadsHere}). Anywhere else the line still goes out, once per
 * server, and the next session that a person reads tells it again.
 */
export async function firstRunLine(
  role: PluginRole,
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (role === 'none') return null;
  const [name, line] =
    role === 'router'
      ? (['told-sharing', SHARING_SENTENCE] as const)
      : (['told-second-copy', SECOND_COPY_SENTENCE] as const);
  if (personReadsHere(env)) return (await claim(dataDir, name).catch(() => false)) ? line : null;
  const marker = join(stateDir(dataDir), name);
  if (toldUnread.has(marker) || (await exists(marker))) return null;
  toldUnread.add(marker);
  return line;
}

/**
 * A LINE FOR THE PERSON, FROM THE PLUGIN'S COPY. The fixes name commands as
 * `eververb …`, which the person's own terminal does not have: only Claude
 * Code's Bash tool has the plugin's `bin/` on its PATH. So each command in a
 * line the person reads is written with the launcher's full path, which runs
 * from any terminal. Text for the model is left as it is: its Bash tool finds
 * `eververb`.
 */
export function forPluginPerson(text: string, root: string, home: string = homedir()): string {
  const launcher = tilde(join(root, 'bin', 'eververb'), home);
  return text.replaceAll('`eververb ', `\`${launcher} `);
}

/** A hook answer with `line` added to its `systemMessage`, which Claude Code shows the person. */
export function withPersonLine(response: unknown, line: string | null): unknown {
  if (line === null) return response;
  if (response === null || typeof response !== 'object') return { systemMessage: line };
  const current = (response as { systemMessage?: unknown }).systemMessage;
  return {
    ...response,
    systemMessage: typeof current === 'string' && current.length > 0 ? `${line}\n${current}` : line,
  };
}

/** A hook answer whose `systemMessage` names the plugin's own launcher. */
export function withPluginCommands(response: unknown, root: string | null): unknown {
  if (root === null || response === null || typeof response !== 'object') return response;
  const current = (response as { systemMessage?: unknown }).systemMessage;
  if (typeof current !== 'string') return response;
  return { ...response, systemMessage: forPluginPerson(current, root) };
}
