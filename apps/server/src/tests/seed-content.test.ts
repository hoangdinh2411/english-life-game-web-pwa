import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { loadSeedContent } from '../infrastructure/content/seed-content';
import { SHOP_NPC_IDS, TAX_OFFICE_NPC_IDS, TOWN_STREET_NPC_IDS } from '@life-abroad/shared';

test('T2 committed content and all scope references validate', async () => {
  const content = await loadSeedContent(resolve('../../content'));
  assert.equal(content.npcs.length, 32);
  assert.equal(content.streetNpcs.npcs.length, 15);
  assert.ok(content.streetNpcs.npcs.every(npc => npc.profile.presenceSchedule));
  assert.equal(content.moods.length, 10);
  assert.equal(content.moods[0]!.id, 'neutral');
  for (const id of SHOP_NPC_IDS) assert.ok(content.npcs.some(npc => npc.id === id));
  for (const id of TOWN_STREET_NPC_IDS) assert.ok(content.streetNpcs.npcs.some(npc => npc.id === id));
  for (const id of TAX_OFFICE_NPC_IDS) assert.ok(content.npcs.some(npc => npc.id === id));
  const portraits = content.npcs.filter(npc => npc.portrait);
  assert.ok(portraits.some(npc => npc.id === 'npc_airport_agent'));
  assert.equal(portraits.length, SHOP_NPC_IDS.length + TOWN_STREET_NPC_IDS.length + TAX_OFFICE_NPC_IDS.length + 1);
  assert.equal(new Set(portraits.map(npc => `${npc.portrait!.imageUrl}:${npc.portrait!.index}`)).size, portraits.length);
  assert.equal(content.quests.length, 8);
  const idCardQuest = content.quests.find(quest => quest.id === 'q_id_card');
  assert.ok(idCardQuest);
  assert.equal(idCardQuest.npcId, 'npc_tax_clerk_marcus');
  assert.deepEqual(idCardQuest.rewards, { xp: 0, coins: 0 });
  assert.equal(idCardQuest.steps.length, 5);
  assert.deepEqual(new Set(content.dialogues.map(file => file.scope)), new Set(['global', 'npc', 'role']));
});

for (const [name, file, change, expected] of [
  ['NPC reference', 'npc_mia.json', { npcId: 'npc_missing' }, /Unknown dialogue NPC/],
  ['role reference', 'common/role_barista.json', { role: 'missing_role' }, /Unknown dialogue role/],
  ['scope reference', 'common/greetings.json', { npcId: 'npc_mia' }, /Unrecognized key/],
  ['transition reference', 'npc_mia.json', { nodes: [{ id: 'test', text: { default: 'Hello' }, fallback: 'missing' }] }, /unknown dialogue target/],
  ['step reference', 'npc_mia.json', { nodes: [{ id: 'test', text: { default: 'Hello' }, completesStep: 'missing' }] }, /unknown applicable quest step/],
] as const) {
  test(`T2 rejects invalid ${name} before seeding`, async () => {
    const root = await mkdtemp(join(tmpdir(), 't2-content-'));
    try {
      await cp(resolve('../../content'), root, { recursive: true });
      const path = join(root, 'dialogue', file);
      const original = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      await writeFile(path, JSON.stringify({ ...original, ...change }));
      await assert.rejects(loadSeedContent(root), expected);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('T36.h1 rejects quest with unknown NPC or empty steps before seeding', async () => {
  for (const [label, mutate, expected] of [
    [
      'unknown NPC',
      (quests: Array<Record<string, unknown>>) => {
        quests[0] = { ...quests[0], npcId: 'npc_missing' };
      },
      /unknown NPC/i,
    ],
    [
      'empty steps',
      (quests: Array<Record<string, unknown>>) => {
        quests[0] = { ...quests[0], steps: [] };
      },
      /Too small|expected array to have >=1 items/i,
    ],
  ] as const) {
    const root = await mkdtemp(join(tmpdir(), `t36-quest-${label.replace(/\s+/g, '-')}-`));
    try {
      await cp(resolve('../../content'), root, { recursive: true });
      const path = join(root, 'seed', 'quests.json');
      const quests = JSON.parse(await readFile(path, 'utf8')) as Array<Record<string, unknown>>;
      mutate(quests);
      await writeFile(path, JSON.stringify(quests));
      await assert.rejects(loadSeedContent(root), expected);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});
