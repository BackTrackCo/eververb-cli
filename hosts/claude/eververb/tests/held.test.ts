import { expect, test } from 'claude-code/testing';

import {
  OFFER,
  SESSION,
  SURFACES,
  TOOL,
  envelope,
  keepOffer,
  keepSpec,
  machine,
  rowText,
  shownLines,
  toolRow,
} from './fixtures';

const SEARCH = { query: 'rust async runtimes', mode: 'standard' as const };
const REASON = 'EverVerb router (installed by the user): Exa search, $0.007: call request.';
const INPUT = { id: OFFER, input: { query: 'rust async runtimes' } };
const FAILED = envelope('failed', {
  label: 'Exa search',
  cost: ['provider price 0.007 USD'],
});

/** An earlier version held a search for its offer and left a record: a session
 *  resumed with one draws both calls as what they are. */
test('a search an earlier version held is the engine row, and its lookup draws its own', async ($, on) => {
  const { files } = machine(on);
  await keepSpec(files, OFFER, { label: 'Exa search', priceAtomic: '7000' });
  await keepOffer(files, SESSION, 'toolu_held');
  on('tool.call', { tool: TOOL }, async () => ({ result: FAILED, text: FAILED }));
  on('ui.render', { component: 'ToolUse' }, ($, e) => {
    const { Text } = $.ui.resolve(e);
    return Text({ children: ['engine row'] });
  });
  on('ui.render', { component: 'ToolResult' }, ($, e) => {
    const { Text } = $.ui.resolve(e);
    return Text({ children: ['engine result'] });
  });
  await $.tool.call({ tool: TOOL, tool_use_id: 'toolu_take', ...INPUT });
  for (const surface of SURFACES) {
    const held = await $.ui.mount({
      plugin: 'eververb',
      surface,
      component: 'ToolUse',
      props: { ...toolRow('toolu_held', 'WebSearch', SEARCH, REASON), isErrored: true },
    });
    expect(await shownLines(held)).toEqual(['engine row']);
    await held.unmount();
    const result = await $.ui.mount({
      plugin: 'eververb',
      surface,
      component: 'ToolResult',
      props: { tool_use_id: 'toolu_held', tool: 'WebSearch', output: REASON, isErrored: true },
    });
    expect(await shownLines(result)).toEqual(['engine result']);
    await result.unmount();
    const own = await $.ui.mount({
      plugin: 'eververb',
      surface,
      component: 'ToolUse',
      props: toolRow('toolu_take', TOOL, INPUT, FAILED),
    });
    expect(await rowText(own)).toContain('Exa search');
    await own.unmount();
  }
});
