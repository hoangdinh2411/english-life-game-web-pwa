import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigService } from '@nestjs/config';
import { AI_REPLY_TIMEOUT_MS, AiService } from '../modules/ai/ai.service';
import { AiProvider } from '../modules/ai/ai-provider';
import { nodeIntentPrompt, validateNodeIntentOutput } from '../modules/ai/prompts';
import { ConversationScriptedReplyService } from '../modules/conversations/conversation-scripted-reply.service';
import { DialogueContext, DialogueService } from '../modules/dialogue/dialogue.service';

const NAMES = ['ask_a', 'ask_b'];
const node = (id: string, extra: Record<string, unknown> = {}) =>
  ({ node: { id, text: { default: `text ${id}` }, ...extra }, scope: 'global', version: 1, roleId: null, npcId: null }) as never;
const NODES = [
  node('n_start', {
    fallback: 'global_repeat',
    intents: [
      { name: 'ask_a', keywords: ['zzzkey'], next: 'n_a' },
      { name: 'ask_b', keywords: ['yyykey'], next: 'n_b' },
      { name: 'state_destination_country', keywords: ['xxxkey'], next: 'n_a' },
    ],
  }),
  node('n_a'), node('n_b'), node('global_repeat'),
  node('global_topics', { intents: [{ name: 'ask_a', keywords: ['zzzkey'], next: 'n_a' }] }),
  node('shop_start', { intents: [{ name: 'ask_b', keywords: ['yyykey'], next: 'n_b' }] }),
];
const dialogue = () => new DialogueService({ getNodes: async () => NODES, getCountries: async () => [] } as never);
const ctx = (extra: Partial<DialogueContext> = {}): DialogueContext =>
  ({ npcId: 'npc_x', roleId: 'r', personality: 'default', currentNodeId: 'n_start', ...extra });

function setup(output: unknown, opts: { enabled?: boolean; limited?: boolean; throws?: boolean; hang?: boolean } = {}) {
  let providerCalls = 0;
  const provider: AiProvider = {
    reply: async (_req, signal) => {
      providerCalls++;
      if (opts.throws) throw new Error('boom');
      if (opts.hang) {
        return new Promise<string>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return output as string;
    },
  } as AiProvider;
  const config = new ConfigService({ AI_ENABLED: opts.enabled === false ? 'false' : 'true' });
  const dlg = dialogue();
  const ai = new AiService(provider, dlg, config);
  const service = new ConversationScriptedReplyService(
    dlg,
    { applyReceptionistIntent: async () => undefined } as never,
    { venueOpen: async () => true } as never,
    {} as never,
    {} as never,
    { reply: async () => null } as never,
    ai,
    { limited: async () => opts.limited === true } as never,
  );
  const run = (npc: string, text: string, context = ctx({ npcId: npc })) => service.resolve({
    client: {} as never, userId: 'u', conversation: { npc_id: npc } as never, context,
    request: { text } as never, arrival: {} as never,
  });
  return { run, calls: () => providerCalls, ai, dlg };
}
const answer = (intent: string, confidence = 0.9) => JSON.stringify({ intent, confidence });

test('validateNodeIntentOutput is strict and allowlisted', () => {
  assert.equal(validateNodeIntentOutput(answer('ask_a'), NAMES), 'ask_a');
  assert.equal(validateNodeIntentOutput(answer('unknown'), NAMES), null);
  assert.equal(validateNodeIntentOutput(answer('other'), NAMES), null);
  assert.equal(validateNodeIntentOutput(answer('ask_a', 0.5), NAMES), null);
  assert.equal(validateNodeIntentOutput('not json', NAMES), null);
  assert.equal(validateNodeIntentOutput('{"intent":"ask_a","confidence":0.9,"x":1}', NAMES), null);
  assert.match(nodeIntentPrompt(NAMES).system, /ask_a, ask_b, unknown/);
});

test('valid AI choice follows the authored next node', async () => {
  const { run } = setup(answer('ask_a'));
  const result = await run('npc_x', 'something unmatched');
  assert.equal(result.nodeId, 'n_a');
  assert.equal(result.metadata.intent, 'ask_a');
  assert.equal(result.metadata.misunderstood, false);
});

test('invalid name, low confidence, bad JSON, provider error keep the rule result', async () => {
  for (const setupArgs of [
    [answer('nope')], [answer('ask_a', 0.2)], ['garbage'], [undefined, { throws: true }],
  ] as Array<[unknown, { throws: boolean }?]>) {
    const { run } = setup(...setupArgs);
    const result = await run('npc_x', 'something unmatched');
    assert.equal(result.nodeId, 'global_repeat');
    assert.equal(result.metadata.misunderstood, true);
  }
});

test('state_destination_country is never offered to AI on the airport agent', async () => {
  const { dlg } = setup(answer('ask_a'));
  const airport = await dlg.candidateIntents(ctx({ npcId: 'npc_airport_agent' }), 'x');
  assert.deepEqual(airport, ['ask_a', 'ask_b']);
  const other = await dlg.candidateIntents(ctx(), 'x');
  assert.ok(other.includes('state_destination_country'));
  const { run } = setup(answer('state_destination_country'));
  const result = await run('npc_airport_agent', 'Not Germany');
  assert.equal(result.metadata.misunderstood, true);
});

test('opening node intents are used when the current node has none', async () => {
  const { run } = setup(answer('ask_b'));
  const result = await run('npc_x', 'something unmatched', ctx({ currentNodeId: 'global_repeat' }));
  assert.equal(result.nodeId, 'n_b');
});

test('guards: refusal, chit-chat, tax, shop, no currentNodeId, disabled, limited skip the provider', async () => {
  const cases: Array<[string, string, DialogueContext | undefined, Parameters<typeof setup>[1]?]> = [
    ['npc_x', 'I do not want that', undefined],
    ['npc_x', 'dont need that', undefined],
    ['npc_tax_clerk_marcus', 'something unmatched', undefined],
    ['npc_cafe_customer', 'something unmatched', undefined],
    ['npc_x', 'something unmatched', ctx({ currentNodeId: 'global_topics' })],
    ['npc_x', 'something unmatched', ({ npcId: 'npc_x', roleId: 'r', personality: 'default' })],
    ['npc_x', 'something unmatched', undefined, { enabled: false }],
    ['npc_x', 'something unmatched', undefined, { limited: true }],
  ];
  for (const [npc, text, context, opts] of cases) {
    const { run, calls } = setup(answer('ask_a'), opts);
    const result = await run(npc, text, context ?? ctx({ npcId: npc }));
    assert.equal(calls(), 0, text);
    assert.equal(result.metadata.misunderstood, true);
  }
});

test('timeout/abort errors never leak: classifyNodeIntent returns null when disabled, empty, or timed out', async (t) => {
  const { ai } = setup(answer('ask_a'), { enabled: false });
  assert.equal(await ai.classifyNodeIntent(ctx(), 'hello', NAMES), null);
  const enabled = setup(answer('ask_a')).ai;
  assert.equal(await enabled.classifyNodeIntent(ctx(), 'hello', []), null);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hanging = setup(answer('ask_a'), { hang: true }).ai;
  const pending = hanging.classifyNodeIntent(ctx(), 'hello', NAMES);
  t.mock.timers.tick(AI_REPLY_TIMEOUT_MS);
  assert.equal(await pending, null);
});
