import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { loadRawConfig } from '../lib/config';
import { hasCode } from '../lib/errno';
import { ROUTING_FEE_PERCENT } from './fee';
import { PRIVATE } from './store-files';

/**
 * The first routing call after an upgrade tells the person the new fee terms
 * in the hook's `systemMessage` or the request tool's summary. The limits
 * stay as the person set them; what counts toward them changed. Install
 * records anyone who approved limits on the new terms as told.
 *
 * One file per terms id under `<dataDir>/router/terms`, made with an exclusive
 * create, so two legs at once tell it once between them.
 */

/** The terms this build states; new terms get a new id. */
const TERMS_ID = 'routing-fee-in-limits';

/** What the person is told once about the changed routing terms. */
export const TERMS_CHANGED_SENTENCE = `The routing fee is ${ROUTING_FEE_PERCENT}% of the estimated tool cost. It counts toward your spend limits together with the tool price.`;

/** A config file can still hold the list of hosts payments were limited to.
 *  Nothing reads it, so the person is told what limits payments instead. */
const ALLOWLIST_ID = 'allowlist-without-effect';

export const ALLOWLIST_SENTENCE =
  'Your config file holds `allowlistCreators`, a list of the hosts payments were limited to. It has no effect any more: any host can be paid. The per-call limit, the daily budget and your approval of a call over them are what limit payments.';

function marker(dataDir: string, id: string): string {
  return join(dataDir, 'router', 'terms', id);
}

/** Record a notice as told; true only for the caller that recorded it first. */
async function record(dataDir: string, id: string): Promise<boolean> {
  const path = marker(dataDir, id);
  await mkdir(join(dataDir, 'router', 'terms'), { recursive: true, mode: PRIVATE.dirMode });
  try {
    const file = await open(path, 'wx', PRIVATE.mode);
    await file.close();
    return true;
  } catch (err) {
    if (hasCode(err, 'EEXIST')) return false;
    throw err;
  }
}

/** Whether the config file still holds the list. A file that cannot be read
 *  says nothing. */
export async function holdsAllowlist(dataDir: string): Promise<boolean> {
  const config = await loadRawConfig(dataDir).catch(() => null);
  return config !== null && 'allowlistCreators' in config;
}

/** The list's sentence, for the first caller that has not told it, else null. */
export async function allowlistNotice(dataDir: string): Promise<string | null> {
  if (!(await holdsAllowlist(dataDir))) return null;
  return (await record(dataDir, ALLOWLIST_ID).catch(() => false)) ? ALLOWLIST_SENTENCE : null;
}

/** What the first routing call that has not told them says, else null: the
 *  terms, and a config list with no effect. A store that cannot be written
 *  tells nothing. */
export async function termsNotice(dataDir: string): Promise<string | null> {
  const terms = (await record(dataDir, TERMS_ID).catch(() => false))
    ? TERMS_CHANGED_SENTENCE
    : null;
  const said = [terms, await allowlistNotice(dataDir)].filter((line) => line !== null);
  return said.length > 0 ? said.join(' ') : null;
}

/** Install, once the person approved limits on these terms. Never throws. */
export async function recordTermsTold(dataDir: string): Promise<void> {
  await record(dataDir, TERMS_ID).catch(() => undefined);
}
