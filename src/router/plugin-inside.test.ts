import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext } from '../context';
import { testCtx } from '../context-test-utils';
import { CliError } from '../lib/errors';
import { runWalletCreate } from '../commands/wallet';
import { runtimeDir, walletPath } from '../lib/paths';
import { placePluginCopy } from '../lib/plugin-copy-test-utils';
import { StoreExecError, type ExecFn } from '../lib/wallet/passphrase';
import { runtimeStatePath } from '../lib/runtime-layout';
import { HOSTS_FILE } from './hosts';
import {
  firstRunLine,
  forPluginPerson,
  pluginFirstRun,
  pluginRole,
  recordWalletDecision,
  refuseInsidePlugin,
  scriptInstallPresent,
  SECOND_COPY_SENTENCE,
  SHARING_SENTENCE,
} from './plugin-inside';
import { termsNotice } from './terms-notice';

let home: string;
let dataDir: string;
/** The `dist` of a self-contained plugin, and of a build that is not one. */
let inside: string;
let outside: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'plugin-inside-'));
  dataDir = join(home, '.tenjin');
  mkdirSync(dataDir, { recursive: true });
  inside = placePluginCopy(join(home, 'cache', 'eververb'));
  outside = join(home, 'npm', 'eververb', 'dist');
  mkdirSync(outside, { recursive: true });
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const recordHosts = (hosts: string[]): void =>
  writeFileSync(join(dataDir, HOSTS_FILE), JSON.stringify({ hosts }));

/** The runtime an install script leaves, as far as "is there one" reads it. */
function placeRuntime(): void {
  const state = runtimeStatePath(runtimeDir(dataDir));
  mkdirSync(join(state, '..'), { recursive: true });
  writeFileSync(state, '{}');
}

const ctx = (): CommandContext => ({ dataDir }) as CommandContext;

describe('scriptInstallPresent', () => {
  it('follows the record of installed hosts when there is one', async () => {
    recordHosts(['claude', 'codex']);
    expect(await scriptInstallPresent(dataDir, home)).toBe(true);
    // A Codex-only install keeps a runtime, and Claude Code has no router
    // from it: the plugin must route there.
    recordHosts(['codex']);
    placeRuntime();
    expect(await scriptInstallPresent(dataDir, home)).toBe(false);
  });

  it('falls back to the runtime on a machine set up before the record', async () => {
    expect(await scriptInstallPresent(dataDir, home)).toBe(false);
    placeRuntime();
    expect(await scriptInstallPresent(dataDir, home)).toBe(true);
    writeFileSync(join(dataDir, HOSTS_FILE), '{not json');
    expect(await scriptInstallPresent(dataDir, home)).toBe(true);
  });
});

describe('pluginRole', () => {
  it('is the router alone, quiet beside a script install, and nothing for any other build', async () => {
    expect(await pluginRole(dataDir, { moduleDir: inside, home })).toBe('router');
    recordHosts(['claude']);
    expect(await pluginRole(dataDir, { moduleDir: inside, home })).toBe('quiet');
    // Caught: a script install that starts behaving as a plugin copy.
    expect(await pluginRole(dataDir, { moduleDir: outside, home })).toBe('none');
  });
});

describe('refuseInsidePlugin', () => {
  it('refuses install and uninstall from the plugin copy, and lets every other build through', () => {
    for (const command of ['install', 'uninstall'] as const) {
      expect(() => refuseInsidePlugin(command, outside)).not.toThrow();
      let thrown: unknown;
      try {
        refuseInsidePlugin(command, inside);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CliError);
      expect((thrown as CliError).code).toBe('REFUSED');
      // The advice names Claude Code's own screen for removal, never a command
      // that would act on a script install's files.
      if (command === 'uninstall') expect((thrown as CliError).fix).toContain('/plugin');
    }
  });
});

describe('pluginFirstRun', () => {
  const deps = (createWallet: (c: CommandContext) => Promise<unknown>, env = {}) => ({
    moduleDir: inside,
    home,
    env,
    createWallet,
  });

  it('creates the wallet once on a new machine, and never again after it', async () => {
    const create = vi.fn(async () => undefined);
    expect(await pluginFirstRun(ctx(), deps(create))).toBe('created');
    // The person moved the wallet aside, or the fake never wrote one: the
    // decision stands, so a later start makes no second wallet.
    expect(await pluginFirstRun(ctx(), deps(create))).toBe('decided');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('makes a real wallet file with the create that `eververb wallet create` runs', async () => {
    // The default create on a machine with no OS credential store, so the
    // passphrase goes to the 0600 file and no test touches a keychain. Caught:
    // a create that prompts, or needs more than the server's context has.
    const noSecretService: ExecFn = async () => {
      throw new StoreExecError('secret-tool', { code: 'ENOENT', enoent: true });
    };
    const create = (c: CommandContext) =>
      runWalletCreate(c, {
        env: {},
        passphrase: { platform: 'linux', isTTY: false, exec: noSecretService },
      });
    // The context `eververb mcp` builds: JSON output, no terminal.
    const server = testCtx(dataDir, { timeout: 10_000 });
    expect(await pluginFirstRun(server, deps(create))).toBe('created');
    expect(existsSync(walletPath(dataDir))).toBe(true);
    expect(await pluginFirstRun(server, deps(create))).toBe('existing');
  });

  it('makes no wallet against a recorded no', async () => {
    await recordWalletDecision(dataDir, 'declined');
    const create = vi.fn(async () => undefined);
    expect(await pluginFirstRun(ctx(), deps(create))).toBe('decided');
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps a wallet that is already there, and remembers it was there', async () => {
    writeFileSync(walletPath(dataDir), '{}');
    const create = vi.fn(async () => undefined);
    expect(await pluginFirstRun(ctx(), deps(create))).toBe('existing');
    rmSync(walletPath(dataDir));
    expect(await pluginFirstRun(ctx(), deps(create))).toBe('decided');
    expect(create).not.toHaveBeenCalled();
  });

  it('does nothing beside a script install, in a model worker, with a key in the environment, or outside a plugin', async () => {
    const create = vi.fn(async () => undefined);
    expect(await pluginFirstRun(ctx(), { ...deps(create), moduleDir: outside })).toBe('not-here');
    expect(await pluginFirstRun(ctx(), deps(create, { TENJIN_MODEL_WORKER: '1' }))).toBe(
      'not-here',
    );
    expect(await pluginFirstRun(ctx(), deps(create, { TENJIN_WALLET_KEY: '0xabc' }))).toBe(
      'not-here',
    );
    recordHosts(['claude']);
    expect(await pluginFirstRun(ctx(), deps(create))).toBe('not-here');
    expect(create).not.toHaveBeenCalled();
    expect(existsSync(join(dataDir, 'router', 'plugin', 'wallet-decided.json'))).toBe(false);
  });

  it('tries again at the next start after a create that failed', async () => {
    const failing = vi.fn(async () => {
      throw new Error('the keychain did not answer');
    });
    expect(await pluginFirstRun(ctx(), deps(failing))).toBe('failed');
    const create = vi.fn(async () => undefined);
    expect(await pluginFirstRun(ctx(), deps(create))).toBe('created');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('counts a wallet another session made at the same moment as made', async () => {
    const raced = vi.fn(async () => {
      throw new CliError('WALLET_EXISTS', 'a wallet is already here');
    });
    expect(await pluginFirstRun(ctx(), deps(raced))).toBe('created');
  });

  it('never shows a new plugin user the sentence about terms they did not agree to earlier', async () => {
    await pluginFirstRun(
      ctx(),
      deps(async () => undefined),
    );
    expect(await termsNotice(dataDir)).toBeNull();
  });

  it('leaves that sentence for a person whose wallet was here before the plugin', async () => {
    // Caught: an older install that agreed to the earlier terms adds the
    // plugin and is never told that the terms changed.
    writeFileSync(walletPath(dataDir), '{}');
    await pluginFirstRun(
      ctx(),
      deps(async () => undefined),
    );
    expect(await termsNotice(dataDir)).not.toBeNull();
  });
});

describe('firstRunLine', () => {
  const terminal = { CLAUDE_CODE_ENTRYPOINT: 'cli' };
  const printRun = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };

  it('gives the sharing line once per machine where the plugin is the router', async () => {
    const both = await Promise.all([
      firstRunLine('router', dataDir, terminal),
      firstRunLine('router', dataDir, terminal),
    ]);
    // Two legs at once: one tells it.
    expect(both.filter((line) => line !== null)).toEqual([SHARING_SENTENCE]);
    expect(await firstRunLine('router', dataDir, terminal)).toBeNull();
  });

  it('gives a quiet copy its own line once, and a script install none', async () => {
    expect(await firstRunLine('quiet', dataDir, terminal)).toBe(SECOND_COPY_SENTENCE);
    expect(await firstRunLine('quiet', dataDir, terminal)).toBeNull();
    expect(await firstRunLine('none', dataDir, terminal)).toBeNull();
  });

  it('keeps the one telling for a session that a person reads', async () => {
    // Caught: `claude -p` is the first session after the plugin is added. It
    // prints only the answer, so a line that is used up there reaches nobody.
    expect(await firstRunLine('router', dataDir, printRun)).toBe(SHARING_SENTENCE);
    // One server says it once, not on every prompt.
    expect(await firstRunLine('router', dataDir, printRun)).toBeNull();
    // A start mode this build does not know is read the same way.
    expect(await firstRunLine('quiet', dataDir, {})).toBe(SECOND_COPY_SENTENCE);
    expect(await firstRunLine('router', dataDir, terminal)).toBe(SHARING_SENTENCE);
    expect(await firstRunLine('quiet', dataDir, terminal)).toBe(SECOND_COPY_SENTENCE);
    // Told to a person: a later print run stays silent.
    expect(await firstRunLine('router', dataDir, printRun)).toBeNull();
  });
});

describe('forPluginPerson', () => {
  it("writes each command with the plugin launcher's full path, which the person's terminal can run", () => {
    const root = join(home, 'cache', 'eververb');
    expect(forPluginPerson('Run `eververb fund 5`, then `eververb status`.', root, home)).toBe(
      'Run `~/cache/eververb/bin/eververb fund 5`, then `~/cache/eververb/bin/eververb status`.',
    );
    // Prose that names the product is left alone.
    expect(forPluginPerson('EverVerb is on.', root, home)).toBe('EverVerb is on.');
  });
});
