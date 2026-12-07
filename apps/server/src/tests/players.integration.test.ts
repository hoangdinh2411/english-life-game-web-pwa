import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { AppModule } from '../app.module';
import { PlayersRepository } from '../modules/players/players.repository';
import { ServiceUnavailableException } from '@nestjs/common';
import { QuestsService } from '../modules/quests/quests.service';
import { ARRIVAL_NPC_ID, arrivalStateSchema, type PlayerState } from '@life-abroad/shared';
import { EconomyService } from '../modules/economy/economy.service';
import { PlayersService } from '../modules/players/players.service';
import { OnboardingService } from '../modules/onboarding/onboarding.service';

// Real Auth, HTTP and SQL catch missing transactions, duplicate creation and balance resets.
test('R4 real onboarding, validation, concurrent creation and account resume', async () => {
  const databaseUrl = process.env.DATABASE_URL ?? '';
  const authUrl = process.env.SUPABASE_URL ?? '';
  assert.equal(new URL(databaseUrl).hostname, '127.0.0.1');
  assert.equal(new URL(databaseUrl).port, '54322');
  assert.equal(new URL(authUrl).hostname, '127.0.0.1');
  const database = new Pool({ connectionString: databaseUrl });
  const auth = createClient(authUrl, process.env.SUPABASE_PUBLISHABLE_KEY ?? '', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const email = `r4-${randomUUID()}@example.com`;
  const password = randomUUID();
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = module.createNestApplication();
  app.setGlobalPrefix('api/v1');
  let userId: string | undefined;
  try {
    await app.listen(0, '127.0.0.1');
    const signed = await auth.auth.signUp({ email, password, options: { data: { display_name: 'R4 learner' } } });
    assert.equal(signed.error, null);
    userId = signed.data.user?.id;
    assert.ok(userId);
    assert.ok(signed.data.session);
    const headers = { Authorization: `Bearer ${signed.data.session.access_token}`, 'Content-Type': 'application/json' };
    const base = await app.getUrl() + '/api/v1';
    const call = (path: string, body?: unknown) => fetch(base + path, {
      headers, method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const initial = await call('/me');
    assert.equal(initial.status, 200);
    const before = await initial.json() as { character: unknown; stats: unknown; user: { id: string } };
    assert.equal(before.character, null);
    assert.deepEqual(before.stats, { xp: 0, coins: 0 });
    assert.equal(before.user.id, userId);
    await database.query('UPDATE player_stats SET xp = 23, coins = 7 WHERE user_id = $1', [userId]);
    const optionsResponse = await call('/onboarding/options');
    const options = await optionsResponse.json() as { countries: Array<{ id: string; name: string }> };
    assert.ok(options.countries[0]);
    const request = { name: '  Replay Learner  ', countryId: options.countries[0].id, gender: 'male' };
    for (const body of [null, {}, { ...request, xp: 999 }, { ...request, userId }, { ...request, name: ' ' },
      { ...request, name: 'a'.repeat(21) }, { ...request, countryId: 'country_unknown' }, { ...request, avatarId: 'avatar_unknown' }]) {
      assert.equal((await call('/characters', body)).status, 400);
    }
    assert.equal((await database.query('SELECT * FROM characters WHERE user_id = $1', [userId])).rowCount, 0);
    // Fail the response read after INSERT: the real transaction must roll back.
    const repository = app.get(PlayersRepository);
    const readPlayer = repository.getPlayer.bind(repository);
    let reads = 0;
    repository.getPlayer = async (...args) => {
      if (++reads === 2) throw new ServiceUnavailableException('Injected read failure');
      return readPlayer(...args);
    };
    try { assert.equal((await call('/characters', request)).status, 503); }
    finally { repository.getPlayer = readPlayer; }
    assert.equal((await database.query('SELECT * FROM characters WHERE user_id = $1', [userId])).rowCount, 0);
    assert.deepEqual(((await (await call('/me')).json()) as { stats: unknown }).stats, { xp: 23, coins: 7 });
    const responses = await Promise.all([call('/characters', request), call('/characters', request)]);
    assert.deepEqual(responses.map(response => response.status).sort(), [201, 201]);
    const created = await responses[0]!.json();
    assert.deepEqual(created, {
      user: { id: userId, email, displayName: 'R4 learner' },
      character: { id: userId, userId, name: 'Replay Learner', gender: 'male', countryId: request.countryId,
        countryName: options.countries.find(country => country.id === request.countryId)!.name,
        avatarId: 'avatar_traveler_01', cityId: 'city_maplewood',
        lastLocation: { mapId: 'loc_airport_departure', placeId: 'loc_airport_departure', x: 768, y: 370 } },
      stats: { xp: 23, coins: 7 }, inventory: [], questProgress: [],
    });
    assert.equal((await call('/characters', request)).status, 201);
    assert.equal((await call('/characters', { ...request, name: 'Other Learner' })).status, 409);
    assert.equal((await database.query('SELECT * FROM characters WHERE user_id = $1', [userId])).rowCount, 1);
    const state = await database.query('SELECT xp, coins, energy, last_energy_update FROM player_stats WHERE user_id = $1', [userId]);
    assert.deepEqual(state.rows[0], { xp: 23, coins: 7, energy: null, last_energy_update: null });
    for (const invalidClaim of [null, {}, { idempotencyKey: 'not-a-uuid' }, { idempotencyKey: randomUUID(), extra: true }]) {
      assert.equal((await call('/players/claim-baggage', invalidClaim)).status, 400);
    }
    const claimKey = randomUUID();
    const claimResponses = await Promise.all([
      call('/players/claim-baggage', { idempotencyKey: claimKey }),
      call('/players/claim-baggage', { idempotencyKey: randomUUID() }),
    ]);
    assert.deepEqual(claimResponses.map(response => response.status), [201, 201]);
    const claimPayloads = await Promise.all(claimResponses.map(response => response.json())) as Array<{ claimed: boolean; coinsGranted: number; coins: number }>;
    assert.deepEqual(claimPayloads.map(payload => payload.coinsGranted).sort((a, b) => a - b), [0, 500]);
    for (const payload of claimPayloads) {
      assert.equal(payload.claimed, true);
      assert.equal(payload.coins, 507);
    }
    assert.deepEqual(await (await call('/players/claim-baggage', { idempotencyKey: randomUUID() })).json(),
      { claimed: true, coinsGranted: 0, coins: 507 });
    created.stats.coins = 507;
    const refresh = await auth.auth.refreshSession();
    assert.equal(refresh.error, null);
    assert.ok(refresh.data.session);
    headers.Authorization = `Bearer ${refresh.data.session.access_token}`;
    const expected = { user: created.user, character: created.character, stats: created.stats };
    assert.deepEqual(await (await call('/me')).json(), expected);
    const economy = app.get(EconomyService);
    await assert.rejects(economy.spend(userId, 508, 'order', 'too-large'), /Insufficient funds/);
    assert.equal(await economy.spend(userId, 7, 'order', 'first'), 500);
    assert.equal(await economy.spend(userId, 7, 'order', 'first'), 500);
    await assert.rejects(economy.spend(userId, 8, 'order', 'first'), /another operation/);
    const concurrent = await Promise.allSettled([
      economy.spend(userId, 300, 'order', 'second'), economy.spend(userId, 300, 'order', 'third'),
    ]);
    assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(concurrent.filter(result => result.status === 'rejected').length, 1);
    const replay = await Promise.all([
      economy.spend(userId, 100, 'order', 'same'), economy.spend(userId, 100, 'order', 'same'),
    ]);
    assert.deepEqual(replay, [100, 100]);
    for (const amount of [0, -1, 0.5, NaN, Infinity]) {
      await assert.rejects(economy.spend(userId, amount, 'order', randomUUID()), /Invalid wallet charge/);
    }
    assert.equal((await database.query('SELECT count(*)::int AS count FROM wallet_ledger WHERE user_id=$1', [userId])).rows[0].count, 4);
    expected.stats.coins = 100;
    await auth.auth.signOut();
    const login = await auth.auth.signInWithPassword({ email, password });
    assert.equal(login.error, null);
    assert.ok(login.data.session);
    headers.Authorization = `Bearer ${login.data.session.access_token}`;
    assert.deepEqual(await (await call('/me')).json(), expected);
    // T5 quest state follows the verified account across refresh and sign-in.
    const quests = app.get(QuestsService);
    await quests.applyReceptionistIntent(userId, ARRIVAL_NPC_ID, 'greet');
    await quests.applyReceptionistIntent(userId, ARRIVAL_NPC_ID, 'request_bus_ticket');
    await quests.issueArrivalTicket(userId);
    const ticket = arrivalStateSchema.parse(await (await call('/quests/arrival')).json());
    assert.equal(ticket.ticket.issued, true);
    assert.equal(ticket.ticket.used, false);
    await auth.auth.signOut();
    const resumed = await auth.auth.signInWithPassword({ email, password });
    assert.equal(resumed.error, null);
    assert.ok(resumed.data.session);
    headers.Authorization = `Bearer ${resumed.data.session.access_token}`;
    assert.deepEqual(await (await call('/quests/arrival')).json(), ticket);
    const exit = await call('/quests/arrival/enter-town-street', {});
    assert.equal(exit.status, 201);
    const arrival = arrivalStateSchema.parse(await exit.json());
    assert.equal(arrival.status, 'done');
    assert.equal(arrival.locationId, 'loc_town_street');
    assert.equal(arrival.rewardsGranted, true);
    assert.deepEqual(await (await call('/quests/arrival/enter-town-street', {})).json(), arrival);
    const earned = await database.query<{ rewards: { xp: number; coins: number } }>('SELECT rewards FROM quests WHERE id=$1', ['q_station_arrival']);
    assert.deepEqual(((await (await call('/me')).json()) as { stats: unknown }).stats,
      { xp: 23 + earned.rows[0]!.rewards.xp, coins: 100 + earned.rows[0]!.rewards.coins });
    for (const path of ['/me', '/characters', '/players/claim-baggage']) {
      const body = path === '/me' ? undefined : path === '/characters' ? request : { idempotencyKey: randomUUID() };
      const response = await fetch(base + path, { method: path === '/me' ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.equal(response.status, 401);
    }
  } finally {
    if (userId) await database.query('DELETE FROM auth.users WHERE id = $1', [userId]);
    await app.close();
    await database.end();
  }
});

// A zero-balance newcomer starts at loc_airport_departure with $0 and receives $500 idempotently upon claiming baggage.
test('T15 new character starts with $0 at airport and idempotent baggage claim grants $500', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '54322');
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  const userId = randomUUID();
  try {
    await database.query('INSERT INTO auth.users (id,email,raw_user_meta_data) VALUES ($1,$2,$3)',
      [userId, `t15-${userId}@example.com`, {}]);
    const options = await module.get(OnboardingService).getOptions();
    const request = { name: 'Wallet Learner', countryId: options.countries[0]!.id, gender: 'male' as const };
    const players = module.get(PlayersService);
    const created = await players.createCharacter(userId, request);
    assert.deepEqual(created.stats, { xp: 0, coins: 0 });
    assert.deepEqual(created.character.lastLocation, { mapId: 'loc_airport_departure', placeId: 'loc_airport_departure', x: 768, y: 370 });
    assert.deepEqual((await players.getPlayer(userId)).stats, { xp: 0, coins: 0 });
    assert.deepEqual((await players.createCharacter(userId, request)).stats, { xp: 0, coins: 0 });
    await assert.rejects(players.createCharacter(userId, { ...request, name: 'Other Wallet' }), /different character/);
    assert.deepEqual(await players.claimStarterBaggage(userId, randomUUID()), { claimed: true, coinsGranted: 500, coins: 500 });
    assert.deepEqual(await players.claimStarterBaggage(userId, randomUUID()), { claimed: true, coinsGranted: 0, coins: 500 });
    assert.deepEqual((await players.getPlayer(userId)).stats, { xp: 0, coins: 500 });
  } finally {
    await database.query('DELETE FROM auth.users WHERE id=$1', [userId]);
    await database.end();
    await module.close();
  }
});

test('T42.e2b airport check-in passport creation and atomic destination country lock', async () => {
  const databaseUrl = process.env.DATABASE_URL ?? '';
  const authUrl = process.env.SUPABASE_URL ?? '';
  assert.equal(new URL(databaseUrl).hostname, '127.0.0.1');
  assert.equal(new URL(databaseUrl).port, '54322');
  assert.equal(new URL(authUrl).hostname, '127.0.0.1');
  const database = new Pool({ connectionString: databaseUrl });
  const auth = createClient(authUrl, process.env.SUPABASE_PUBLISHABLE_KEY ?? '', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const email = `t42-e2b-${randomUUID()}@example.com`;
  const password = randomUUID();
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = module.createNestApplication();
  app.setGlobalPrefix('api/v1');
  let userId: string | undefined;
  try {
    await app.listen(0, '127.0.0.1');
    const signed = await auth.auth.signUp({ email, password, options: { data: { display_name: 'T42 Traveler' } } });
    assert.equal(signed.error, null);
    userId = signed.data.user?.id;
    assert.ok(userId);
    assert.ok(signed.data.session);
    const headers = { Authorization: `Bearer ${signed.data.session.access_token}`, 'Content-Type': 'application/json' };
    const base = await app.getUrl() + '/api/v1';
    const call = (path: string, body?: unknown) => fetch(base + path, {
      headers, method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    assert.equal((await fetch(base + '/players/passport', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Alex', gender: 'male' }),
    })).status, 401);
    assert.equal((await fetch(base + '/players/destination-country', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ countryId: 'country_uk' }),
    })).status, 401);

    const optionsRes = await call('/onboarding/options');
    const options = await optionsRes.json() as { countries: Array<{ id: string; name: string }> };
    assert.ok(options.countries.length >= 2);
    const firstCountry = options.countries[0]!;
    const secondCountry = options.countries[1]!;

    assert.equal((await call('/players/destination-country', { countryId: firstCountry.id })).status, 400);
    for (const invalidPassport of [null, {}, { name: ' ', gender: 'male' }, { name: 'Alex', gender: 'other' }, { name: 'Alex', gender: 'male', countryId: firstCountry.id }]) {
      assert.equal((await call('/players/passport', invalidPassport)).status, 400);
    }

    const passportRes = await call('/players/passport', { name: '  Alex Rivera  ', gender: 'female', avatarId: 'avatar_traveler_02' });
    assert.equal(passportRes.status, 201);
    const passportPayload = await passportRes.json() as PlayerState;
    assert.deepEqual(passportPayload, {
      user: { id: userId, email, displayName: 'T42 Traveler' },
      character: {
        id: userId,
        userId,
        name: 'Alex Rivera',
        gender: 'female',
        cityId: null,
        countryId: null,
        countryName: null,
        avatarId: 'avatar_traveler_02',
        lastLocation: { mapId: 'loc_airport_departure', placeId: 'loc_airport_departure', x: 768, y: 370 },
      },
      stats: { xp: 0, coins: 0 },
      inventory: [],
      questProgress: [],
    });

    const dbChar = await database.query<{ country_id: string | null; world_id: string | null; current_city_id: string | null }>(
      'SELECT country_id, world_id, current_city_id FROM public.characters WHERE user_id = $1',
      [userId],
    );
    assert.deepEqual(dbChar.rows[0], { country_id: null, world_id: null, current_city_id: null });

    const meRes = await call('/me');
    assert.equal(meRes.status, 200);
    assert.deepEqual(await meRes.json(), {
      user: passportPayload.user,
      character: passportPayload.character,
      stats: { xp: 0, coins: 0 },
    });

    assert.equal((await call('/players/passport', { name: 'Alex Rivera', gender: 'female', avatarId: 'avatar_traveler_02' })).status, 201);
    assert.equal((await call('/players/passport', { name: 'Other Name', gender: 'female', avatarId: 'avatar_traveler_02' })).status, 409);

    for (const invalidCountry of [null, {}, { countryId: 'invalid' }, { countryId: 'country_unknown' }]) {
      assert.equal((await call('/players/destination-country', invalidCountry)).status, 400);
    }

    const lockResponses = await Promise.all([
      call('/players/destination-country', { countryId: firstCountry.id }),
      call('/players/destination-country', { countryId: firstCountry.id }),
    ]);
    assert.deepEqual(lockResponses.map(r => r.status).sort(), [201, 201]);
    const locked = await lockResponses[0]!.json() as PlayerState;
    assert.equal(locked.character.countryId, firstCountry.id);
    assert.equal(locked.character.countryName, firstCountry.name);
    assert.ok(locked.character.cityId);

    const dbLocked = await database.query<{ country_id: string | null; world_id: string | null; current_city_id: string | null }>(
      'SELECT country_id, world_id, current_city_id FROM public.characters WHERE user_id = $1',
      [userId],
    );
    assert.equal(dbLocked.rows[0]?.country_id, firstCountry.id);
    assert.ok(dbLocked.rows[0]?.world_id);
    assert.equal(dbLocked.rows[0]?.current_city_id, locked.character.cityId);

    assert.equal((await call('/players/destination-country', { countryId: secondCountry.id })).status, 409);

    const openAgentRes = await call('/conversations', { npcId: 'npc_airport_agent', includeSpeech: false });
    assert.equal(openAgentRes.status, 201);
    const agentConversation = await openAgentRes.json() as { id: string; npcId: string };
    assert.equal(agentConversation.npcId, 'npc_airport_agent');

    const sendAgent = async (text: string) => {
      const response = await call(`/conversations/${agentConversation.id}/messages`, {
        clientMessageId: randomUUID(),
        text,
      });
      assert.equal(response.status, 201, `Expected 201 for "${text}"`);
      return await response.json() as {
        intent: string | null;
        misunderstood: boolean;
        closeConversation?: true;
        npcMessage: { text: string };
      };
    };

    const negatedTurn = await sendAgent(`Not ${firstCountry.name}`);
    assert.equal(negatedTurn.intent, null);
    assert.equal(negatedTurn.misunderstood, true);
    assert.equal(negatedTurn.closeConversation, undefined);

    const helloTurn = await sendAgent('Hello');
    assert.equal(helloTurn.intent, 'greet');
    assert.equal(helloTurn.misunderstood, false);
    assert.equal(helloTurn.closeConversation, undefined);

    const wrongCountryTurn = await sendAgent(secondCountry.name);
    assert.equal(wrongCountryTurn.intent, null);
    assert.equal(wrongCountryTurn.misunderstood, true);
    assert.equal(wrongCountryTurn.closeConversation, undefined);

    const checkedInTurn = await sendAgent(`I will fly to ${firstCountry.name}`);
    assert.equal(checkedInTurn.intent, 'state_destination_country');
    assert.equal(checkedInTurn.misunderstood, false);
    assert.equal(checkedInTurn.closeConversation, true);
    assert.ok(checkedInTurn.npcMessage.text.includes(firstCountry.name));
    assert.ok(!checkedInTurn.npcMessage.text.includes('{countryName}'));

    const firstClaimRes = await call('/players/claim-baggage', { idempotencyKey: randomUUID() });
    assert.equal(firstClaimRes.status, 201);
    assert.deepEqual(await firstClaimRes.json(), { claimed: true, coinsGranted: 500, coins: 500 });

    const replayClaimRes = await call('/players/claim-baggage', { idempotencyKey: randomUUID() });
    assert.equal(replayClaimRes.status, 201);
    assert.deepEqual(await replayClaimRes.json(), { claimed: true, coinsGranted: 0, coins: 500 });

    const afterClaimMe = await (await call('/me')).json() as { stats: { xp: number; coins: number } };
    assert.deepEqual(afterClaimMe.stats, { xp: 0, coins: 500 });
  } finally {
    if (userId) await database.query('DELETE FROM auth.users WHERE id = $1', [userId]);
    await app.close();
    await database.end();
  }
});
