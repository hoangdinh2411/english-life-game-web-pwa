import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { TAX_OFFICE_NPC_IDS } from '@life-abroad/shared';
import type { DatabaseService } from '../infrastructure/database/database.service';
import { QuestsRepository } from '../modules/quests/quests.repository';
import { ID_CARD_QUEST_ID, ID_CARD_QUEST_STEPS, IdCardQuestService } from '../modules/quests/id-card-quest.service';
import { IdCardService } from '../modules/id-card/id-card.service';

interface ProgressRow {
  status: 'not_started' | 'active' | 'done';
  current_step_id: string | null;
  rewards_granted_at: Date | null;
}

function createFixture() {
  const progress = new Map<string, ProgressRow>();
  let writes = 0;
  let lockChain = Promise.resolve();

  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('pg_advisory_xact_lock')) {
        return { rows: [] };
      }
      if (sql.includes('FROM public.quests')) {
        return {
          rows: [{
            id: ID_CARD_QUEST_ID,
            title: 'Get Your ID Card',
            required_level: 'A1',
            npc_id: TAX_OFFICE_NPC_IDS[0],
            rewards: { xp: 0, coins: 0 },
          }],
        };
      }
      if (sql.includes('FROM public.quest_steps')) {
        return {
          rows: ID_CARD_QUEST_STEPS.map((id, index) => ({
            id,
            description: `Step ${index + 1}: ${id}`,
            done_when: { intent: id },
          })),
        };
      }
      if (sql.includes('FROM public.player_quests')) {
        const key = `${String(params[0])}:${String(params[1])}`;
        const row = progress.get(key);
        return { rows: row ? [{ ...row }] : [] };
      }
      if (sql.includes('INSERT INTO public.player_quests')) {
        writes += 1;
        const key = `${String(params[0])}:${String(params[1])}`;
        progress.set(key, {
          status: params[2] as ProgressRow['status'],
          current_step_id: (params[3] as string | null) ?? null,
          rewards_granted_at: (params[4] as Date | null) ?? null,
        });
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as PoolClient;

  const database = {
    transaction: <T>(work: (connection: PoolClient) => Promise<T>): Promise<T> => {
      const next = lockChain.then(() => work(client));
      lockChain = next.then(() => undefined, () => undefined);
      return next;
    },
  } as DatabaseService;

  const repository = new QuestsRepository(database);
  const service = new IdCardQuestService(repository);
  return {
    service,
    repository,
    client,
    database,
    getWrites: () => writes,
    getRow: (userId: string) => progress.get(`${userId}:${ID_CARD_QUEST_ID}`),
  };
}

test('IdCardQuestService advances through all 5 steps and persists across reload', async () => {
  const fixture = createFixture();
  const initial = await fixture.service.get('user-1');
  assert.equal(initial.status, 'not_started');
  assert.equal(initial.currentStepId, 'id_card_visit');
  assert.deepEqual(initial.rewards, { xp: 0, coins: 0 });
  assert.equal(fixture.getWrites(), 0);

  await fixture.database.transaction(c => fixture.service.apply(c, 'user-1', 'visit', TAX_OFFICE_NPC_IDS[0]));
  await fixture.database.transaction(c => fixture.service.apply(c, 'user-1', 'ask', TAX_OFFICE_NPC_IDS[1]));
  await fixture.database.transaction(c => fixture.service.apply(c, 'user-1', 'apply', TAX_OFFICE_NPC_IDS[0]));
  await fixture.database.transaction(c => fixture.service.apply(c, 'user-1', 'confirm', TAX_OFFICE_NPC_IDS[1]));
  const done = await fixture.database.transaction(c => fixture.service.apply(c, 'user-1', 'receive', TAX_OFFICE_NPC_IDS[0]));

  assert.equal(done.status, 'done');
  assert.equal(done.currentStepId, null);
  assert.equal(done.rewardsGranted, true);
  assert.equal(fixture.getWrites(), 5);

  const reloaded = await fixture.service.get('user-1');
  assert.equal(reloaded.status, 'done');
  assert.equal(reloaded.currentStepId, null);
  assert.equal(reloaded.rewardsGranted, true);
});

for (const npcId of TAX_OFFICE_NPC_IDS) {
  test(`IdCardQuestService completeIssue completes quest idempotently for ${npcId}`, async () => {
    const fixture = createFixture();
    const first = await fixture.database.transaction(c => fixture.service.completeIssue(c, 'user-npc', npcId));
    assert.equal(first.status, 'done');
    assert.equal(first.currentStepId, null);
    assert.equal(first.rewardsGranted, true);
    assert.equal(first.hint, null);
    assert.equal(fixture.getWrites(), 1);

    const replay = await fixture.database.transaction(c => fixture.service.completeIssue(c, 'user-npc', npcId));
    assert.equal(replay.status, 'done');
    assert.equal(fixture.getWrites(), 1);
  });
}

test('IdCardQuestService handles concurrent completeIssue requests with a single write', async () => {
  const fixture = createFixture();
  const results = await Promise.all([
    fixture.database.transaction(c => fixture.service.completeIssue(c, 'user-concurrent', TAX_OFFICE_NPC_IDS[0])),
    fixture.database.transaction(c => fixture.service.completeIssue(c, 'user-concurrent', TAX_OFFICE_NPC_IDS[1])),
    fixture.database.transaction(c => fixture.service.completeIssue(c, 'user-concurrent', TAX_OFFICE_NPC_IDS[0])),
  ]);

  assert.ok(results.every(result => result.status === 'done' && result.rewardsGranted));
  assert.equal(fixture.getWrites(), 1);
});

test('IdCardQuestService returns friendly hint without side effects on out-of-order or non-tax NPC', async () => {
  const fixture = createFixture();

  const outOfOrder = await fixture.database.transaction(c =>
    fixture.service.apply(c, 'user-hint', 'confirm', TAX_OFFICE_NPC_IDS[0]),
  );
  assert.equal(outOfOrder.status, 'not_started');
  assert.equal(outOfOrder.currentStepId, 'id_card_visit');
  assert.ok(outOfOrder.hint && outOfOrder.hint.length > 0);
  assert.equal(fixture.getWrites(), 0);
  assert.equal(fixture.getRow('user-hint'), undefined);

  const wrongNpc = await fixture.database.transaction(c =>
    fixture.service.completeIssue(c, 'user-hint', 'npc_mia'),
  );
  assert.equal(wrongNpc.status, 'not_started');
  assert.ok(wrongNpc.hint && wrongNpc.hint.includes('Tax Office'));
  assert.equal(fixture.getWrites(), 0);
  assert.equal(fixture.getRow('user-hint'), undefined);
});

test('IdCardService.issue calls IdCardQuestService.completeIssue inside the issuance transaction', async () => {
  const completedCalls: Array<{ userId: string; npcId: string }> = [];
  const fakeClient = {
    query: async (sql: string) => {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('SELECT npc_id FROM public.conversations')) return { rows: [{ npc_id: 'npc_tax_clerk_nadia' }] };
      if (sql.includes('FROM public.id_card_issue_requests')) return { rows: [] };
      if (sql.includes('FROM public.player_id_card WHERE user_id')) return { rows: [] };
      if (sql.includes('AS confirmed')) return { rows: [{ confirmed: true }] };
      if (sql.includes('FROM public.id_card_applications')) {
        return {
          rows: [{
            current_field: 'photo',
            name: 'Test Learner',
            date_of_birth: new Date('1995-02-28'),
            address: null,
            gender: 'female',
            origin: 'Vietnam',
          }],
        };
      }
      if (sql.includes('FROM public.player_id_card WHERE number')) return { rows: [] };
      if (sql.includes('INSERT INTO public.messages')) {
        return { rows: [{ id: 'msg-1', sender: 'npc', text: 'Issued!', created_at: new Date('2026-01-01T00:00:00Z') }] };
      }
      if (sql.includes('INSERT INTO public.player_id_card') || sql.includes('INSERT INTO public.id_card_issue_requests') || sql.includes('DELETE FROM public.id_card_applications')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as PoolClient;

  const database = {
    transaction: <T>(work: (client: PoolClient) => Promise<T>) => work(fakeClient),
  } as DatabaseService;

  const idCardService = new IdCardService(
    database,
    { process: async () => null } as never,
    { signedUrl: async () => null, upload: async () => undefined, remove: async () => undefined } as never,
    { get: async () => ({ prompts: { issued: 'Issued!', updated: 'Updated!' } }) } as never,
    { message: async (_userId: string, _npcId: string, message: object) => message } as never,
    {
      completeIssue: async (_client: PoolClient, userId: string, npcId: string) => {
        completedCalls.push({ userId, npcId });
        return {} as never;
      },
    } as never,
  );

  const response = await idCardService.issue(
    'user-123',
    { conversationId: '00000000-0000-4000-8000-000000000001', idempotencyKey: '00000000-0000-4000-8000-000000000002' },
    undefined,
  );

  assert.equal(response.issued, true);
  assert.deepEqual(completedCalls, [{ userId: 'user-123', npcId: 'npc_tax_clerk_nadia' }]);
});
