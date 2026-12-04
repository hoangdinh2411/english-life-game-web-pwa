import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException } from '@nestjs/common';
import { CachedDialogueNode, DialogueCacheService } from '../infrastructure/content/dialogue-cache.service';
import { DatabaseService } from '../infrastructure/database/database.service';
import { loadSeedContent } from '../infrastructure/content/seed-content';
import { DialogueService } from '../modules/dialogue/dialogue.service';

const receptionist = { npcId: 'npc_receptionist', roleId: 'station_receptionist', personality: 'cheerful',
  profile: { profileVersion: 1 as const }, locationName: 'Central Station', cityName: 'Test City',
  countryName: 'Test Country', townLocationName: 'Market Street' };

test('T19 waiter small-talk topics support personality replies and at least five understood turns', async () => {
  const { engine } = await fixture();
  const context = { npcId: 'npc_cafe_waiter', roleId: 'shop_companion', personality: 'cheerful', store: true,
    profile: { profileVersion: 1 as const, hometown: 'Uppsala' }, locationName: 'Test Café', cityName: 'Test City' };
  const topics = [
    ['How are you?', 'global_wellbeing'],
    ['How is the weather?', 'global_weather'],
    ['I feel tired.', 'global_tired'],
    ['I feel fine.', 'global_fine'],
    ['I feel sick.', 'global_health'],
    ['Do you like the station?', 'global_station'],
    ['Where are you from?', 'global_origin'],
  ] as const;
  for (const [input, expectedNode] of topics) {
    const replies = await Promise.all(['cheerful', 'shy', 'serious'].map(personality =>
      engine.reply({ ...context, personality }, input)));
    assert.ok(replies.every(reply => reply.node.id === expectedNode && !reply.misunderstood), input);
    assert.equal(new Set(replies.map(reply => reply.text)).size, 3, input);
    if (input === 'I feel sick.') {
      assert.ok(replies.every(reply => !/doctor|medicine|treatment|diagnos/i.test(reply.text)));
    }
  }

  let currentNodeId = 'shop_start';
  for (const [input] of topics.slice(0, 6)) {
    const reply = await engine.reply({ ...context, currentNodeId }, input);
    assert.notEqual(reply.node.id, 'global_repeat', input);
    assert.equal(reply.misunderstood, false, input);
    currentNodeId = reply.node.id;
  }
  const unknown = await engine.reply({ ...context, currentNodeId }, 'purple flying sandwich');
  assert.equal(unknown.node.id, 'global_repeat');
  assert.equal(unknown.misunderstood, true);

  const openings = await Promise.all(Array.from({ length: 5 }, (_, variationIndex) => engine.node({ ...context, variationIndex }, 'shop_start')));
  assert.equal(new Set(openings.map(reply => reply.text)).size, 5);
});

test('Town Street residents open casual conversations and understand common topics', async () => {
  const { engine } = await fixture();
  const context = { npcId: 'npc_mila_florist', roleId: 'townsperson', personality: 'cheerful',
    profile: { profileVersion: 1 as const, job: 'Florist', hobbies: ['arranging flowers'], favouriteFood: 'soup',
      conversationTopics: ['flowers'] }, locationName: 'Test Street', cityName: 'Test City' };
  const opening = await engine.node(context, 'townsperson_start');
  assert.match(opening.text, /Test City/);
  const topics = [
    ['How are you?', 'global_wellbeing'],
    ['How is the weather?', 'global_weather'],
    ['What are your hobbies?', 'global_hobbies'],
    ['What food you like?', 'global_food'],
    ['What do you do for work?', 'global_job'],
    ['What places are near here?', 'global_local_places'],
  ] as const;
  for (const [input, expectedNode] of topics) {
    const reply = await engine.reply(context, input, false);
    assert.equal(reply.node.id, expectedNode, input);
    assert.equal(reply.misunderstood, false, input);
  }
  const personalities = await Promise.all(['cheerful', 'shy', 'serious'].map(personality =>
    engine.reply({ ...context, personality }, 'What are your hobbies?', false)));
  assert.ok(personalities.every(reply => /arranging flowers/.test(reply.text)));
});

test('T36.b both Tax Office staff answer service questions from scripts without AI fallback', async () => {
  const { engine } = await fixture();
  const cases = [
    ['What services do you offer?', 'tax_office_services', /register.*update.*valid permanently/i],
    ['I want to register an ID card.', 'tax_office_register', /register an ID card/i],
    ["I don't have an ID card yet.", 'tax_office_register', /register an ID card/i],
    ['I have no ID card.', 'tax_office_register', /register an ID card/i],
    ['Can I change information on my ID card?', 'tax_office_update', /update.*tax office/i],
    ['How long is the ID card valid?', 'tax_office_validity', /valid permanently/i],
    ['Can I renew my ID card?', 'tax_office_no_renewal', /do not need to renew.*valid permanently.*update/i],
  ] as const;

  for (const npcId of ['npc_tax_clerk_marcus', 'npc_tax_clerk_nadia']) {
    const context = { npcId, roleId: 'tax_office_staff', personality: 'cheerful' };
    const opening = await engine.node(context, 'tax_office_start');
    assert.equal(opening.text, 'Hello! How can I help you?');
    for (const [input, expectedNode, expectedText] of cases) {
      const reply = await engine.reply(context, input);
      assert.equal(reply.node.id, expectedNode, `${npcId}: ${input}`);
      assert.match(reply.text, expectedText, `${npcId}: ${input}`);
      assert.equal(reply.misunderstood, false, `${npcId}: ${input}`);
      assert.notEqual(reply.intent, null, `${npcId}: ${input}`);
    }
    const unknownServiceQuestion = await engine.reply(context, 'Do I need to show a passport for the ID card?');
    assert.equal(unknownServiceQuestion.node.id, 'tax_office_clarify');
    assert.equal(unknownServiceQuestion.intent, null);
    assert.equal(unknownServiceQuestion.misunderstood, false, 'Tax Office service topics must not reach AI');
    assert.doesNotMatch(unknownServiceQuestion.text, /passport/i);
  }
});

test('NPC-07 answers every everyday topic from allowlisted context or the authored missing-fact response', async () => {
  const { engine } = await fixture();
  const context = { npcId: 'npc_mila_florist', npcName: 'Mila', roleId: 'townsperson', personality: 'cheerful',
    locationName: 'Harbour Lane', cityName: 'Northport', countryName: 'Testland', townLocationName: 'Harbour Lane',
    profile: { profileVersion: 1 as const, age: 34, hometown: 'Uppsala', family: ['my sister Ana'], job: 'Florist',
      hobbies: ['arranging flowers', 'reading novels'], favouriteFood: 'vegetable soup', likes: ['dogs'],
      dislikes: ['loud traffic'], conversationTopics: ['jazz music', 'painting', 'travel'],
      dailyRoutine: ['open the flower shop early'] } };
  const cases = [
    ['What you name?', 'global_name', 'Mila'], ['How old you?', 'global_age', '34'],
    ['Where you from?', 'global_origin', 'Uppsala'], ['Tell me about your family', 'global_family', 'sister Ana'],
    ['What you do for work?', 'global_job', 'Florist'], ['Where you work?', 'global_workplace', 'Harbour Lane'],
    ['What are your hobbies?', 'global_hobbies', 'arranging flowers'], ['What food you like?', 'global_food', 'vegetable soup'],
    ['What do you like?', 'global_likes', 'dogs'], ["What don't you like?", 'global_dislikes', 'loud traffic'],
    ['Do you read?', 'global_books', 'reading novels'], ['What music do you like?', 'global_music', 'jazz music'],
    ['Do you paint?', 'global_art', 'painting'], ['Do you have a pet?', 'global_pets', 'dogs'],
    ['Do you like travel?', 'global_travel', 'travel'], ['What is this place?', 'global_local_places', 'Northport'],
    ['What is your daily routine?', 'global_routine', 'open the flower shop early'],
    ['How are you?', 'global_wellbeing', 'great'], ['How is the weather today?', 'global_weather', 'live weather'],
    ['Thank you', 'global_thanks', "You're welcome"], ["I'm sorry", 'global_apology', 'apologizing'],
    ['You are kind', 'global_compliment', 'kind'], ['Goodbye', 'global_goodbye', 'Bye'],
  ] as const;
  for (const [input, node, fact] of cases) {
    const reply = await engine.reply(context, input);
    assert.equal(reply.node.id, node, input);
    assert.match(reply.text, new RegExp(fact, 'i'), input);
    assert.doesNotMatch(reply.text, /\{\w+\}/, input);
  }
  for (const input of ['Do you like school?', 'What are you doing now?', 'What are your plans?']) {
    const reply = await engine.reply(context, input);
    assert.match(reply.text, /haven't shared/i, input);
    assert.doesNotMatch(reply.text, /\{\w+\}/, input);
  }
});

test('NPC-07 store small talk is brief, factual, and redirects without changing service intent', async () => {
  const { engine } = await fixture();
  const context = { npcId: 'npc_mia', npcName: 'Mia', roleId: 'barista', personality: 'cheerful', store: true,
    profile: { profileVersion: 1 as const, hobbies: ['listening to jazz'] },
    locationName: 'Dynamic Café', cityName: 'Dynamic City' };
  const reply = await engine.reply(context, 'What is your name?', true);
  assert.equal(reply.intent, 'ask_name');
  assert.match(reply.text, /Mia.*help you.*shop/i);
  assert.ok(reply.text.split(/[.!?]+/).filter(Boolean).length <= 2);
});

async function fixture() {
  const content = await loadSeedContent(resolve('../../content'));
  const nodes: CachedDialogueNode[] = content.dialogues.flatMap(file => file.nodes.map(node => ({
    node, scope: file.scope, version: file.version,
    roleId: file.scope === 'role' ? file.role : null,
    npcId: file.scope === 'npc' ? file.npcId : null,
  })));
  let queries = 0;
  class ContentDatabase extends DatabaseService {
    override async query<Row extends import('pg').QueryResultRow = import('pg').QueryResultRow>(): Promise<import('pg').QueryResult<Row>> {
      queries++;
      const rows = nodes.filter(entry => entry.scope === 'npc').map(({ node, scope, version, roleId, npcId }) => {
        const { id, text, ...rules } = node;
        return { id, scope, version, role_id: roleId, npc_id: npcId, npc_text: text, next_rules: rules };
      });
      // The generic DB mock models the exact dialogue SELECT row shape.
      return { rows: rows as unknown as Row[], rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] };
    }
  }
  class FixtureCache extends DialogueCacheService {
    protected override async commonNodes(): Promise<CachedDialogueNode[]> { return nodes.filter(entry => entry.scope !== 'npc'); }
    protected override async loadCountries(): Promise<import('@life-abroad/shared').CountryEntity[]> {
      return [
        { id: 'country_germany', name: 'Germany' },
        { id: 'country_sweden', name: 'Sweden' },
      ];
    }
  }
  const cache = new FixtureCache(new ContentDatabase(new ConfigService()));
  return { content, nodes, cache, engine: new DialogueService(cache), queries: () => queries };
}

test('T4 recognizes polite ticket and directions requests and imperfect meaningful English', async () => {
  const { engine, content } = await fixture();
  for (const input of ['Could I have a bus ticket, please?', 'Hi! I would like a bus ticket.', 'Can I get a ticket for the bus?', 'I need bus ticket', 'A ticket to Maplewood, please.']) {
    const reply = await engine.reply(receptionist, input);
    assert.equal(reply.intent, 'request_bus_ticket', input);
    assert.equal(reply.node.id, 'receptionist_ticket_request');
    assert.equal(reply.node.completesStep, 'arrival_ask');
    assert.equal(reply.misunderstood, false);
  }
  for (const input of ['How do I get to town?', 'Could you tell me how to reach town?', 'Please give me directions to town.', 'Where is the town centre?', "I don't know how to reach town."]) {
    assert.equal((await engine.reply(receptionist, input)).intent, 'ask_town_directions', input);
  }
  for (const input of ['How do I get to the tax office?', 'How I get to town', 'How can we go to the town centre?']) {
    assert.equal((await engine.reply(receptionist, input)).intent, 'ask_town_directions', input);
  }
  const quest = content.quests.find(entry => entry.id === 'q_station_arrival');
  assert.deepEqual(quest?.steps.map(step => step.id), ['arrival_greet', 'arrival_ask', 'arrival_ticket', 'arrival_exit']);
  assert.deepEqual(quest?.steps[1]?.doneWhen, { intent: 'ask_town_directions', alternativeIntents: ['request_bus_ticket'] });
});

test('T4 applies NPC then role then global intent precedence and personality wording', async () => {
  const { engine } = await fixture();
  assert.equal((await engine.reply(receptionist, 'bus ticket please')).node.id, 'receptionist_ticket_request');
  assert.equal((await engine.reply(receptionist, 'ticket please')).node.id, 'station_receptionist_ticket');
  assert.equal((await engine.reply(receptionist, 'I feel fine')).node.id, 'global_fine');
  const greeting = await engine.reply(receptionist, 'hello');
  assert.equal(greeting.node.id, 'receptionist_welcome');
  assert.equal(greeting.text, 'Welcome to Test Country! The bus takes you to Market Street. Would you like a bus ticket?');
  const defaultGreeting = await engine.reply({ ...receptionist, personality: 'unknown' }, 'hello');
  assert.equal(defaultGreeting.text, 'Welcome! You can take the bus to Market Street. Would you like a bus ticket?');
  const other = { ...receptionist, npcId: 'another_receptionist' };
  assert.equal((await engine.reply(other, 'bus ticket')).node.id, 'station_receptionist_ticket');
  const stranger = { ...other, roleId: 'unrelated' };
  const global = await engine.reply(stranger, 'hello');
  assert.equal(global.node.id, 'global_how_are_you');
  assert.equal((await engine.reply(stranger, 'bus ticket')).node.id, 'global_repeat');
});

test('NPCs answer name questions, including a common learner mistake', async () => {
  const { engine } = await fixture();
  const context = { ...receptionist, npcName: 'Ruth' };
  for (const input of ['What is your name?', "What's your name?", 'What you name?', 'Who are you?']) {
    const reply = await engine.reply(context, input);
    assert.equal(reply.intent, 'ask_name', input);
    assert.equal(reply.node.id, 'global_name', input);
    assert.equal(reply.text, 'My name is Ruth.', input);
    assert.equal(reply.misunderstood, false, input);
  }
});

test('incomplete question stems get an immediate clarification instead of an AI-eligible misunderstanding', async () => {
  const { engine } = await fixture();
  const expected = new Set([
    'What were you going to say?',
    'Could you finish your question?',
    "Sorry, I don't understand. What do you mean?",
    'Could you say a little more?',
    'What would you like to ask?',
    "Sorry, I didn't catch that. Could you try again?",
  ]);

  for (const [variationIndex, input] of ['are you', 'Can you?', 'What do you…'].entries()) {
    const reply = await engine.reply({ ...receptionist, variationIndex }, input);
    assert.equal(reply.node.id, 'global_incomplete_question', input);
    assert.equal(reply.intent, null, input);
    assert.equal(reply.misunderstood, false, input);
    assert.ok(expected.has(reply.text), reply.text);
  }

  assert.notEqual((await engine.reply(receptionist, 'Are you from Sweden?')).node.id, 'global_incomplete_question');
});

test('T4 misunderstandings, boundaries and refusals never return a successful intent', async () => {
  const { engine } = await fixture();
  for (const input of ['', '   ', 'this is something else', 'ticketseller', "I don't want a bus ticket", 'not a bus ticket', '🚀', 'SELECT * FROM quests']) {
    const reply = await engine.reply(receptionist, input);
    assert.equal(reply.intent, null, input);
    assert.equal(reply.misunderstood, true);
    assert.equal(reply.node.id, 'receptionist_repeat');
    assert.equal(reply.node.completesStep, undefined);
  }
  const role = { ...receptionist, npcId: 'another' };
  assert.equal((await engine.reply(role, 'unknown')).node.id, 'station_receptionist_repeat');
  assert.equal((await engine.reply({ ...role, roleId: 'unrelated', currentNodeId: 'receptionist_start' }, 'unknown')).node.id, 'global_repeat');
});

test('T4 cache shares concurrent loads and protects content from caller mutation', async () => {
  const { engine, cache, queries } = await fixture();
  await Promise.all(Array.from({ length: 10 }, () => engine.reply(receptionist, 'hello')));
  assert.equal(queries(), 1);
  const reply = await engine.reply(receptionist, 'hello');
  reply.node.text.default = 'mutated';
  assert.notEqual((await engine.reply(receptionist, 'hello')).node.text.default, 'mutated');
  assert.ok((await cache.getNodes()).length > 0);
  assert.equal(queries(), 1);
});

test('T4 broken or cross-NPC links fall back safely; missing fallback fails closed', async () => {
  const { nodes, engine } = await fixture();
  const start = nodes.find(entry => entry.node.id === 'receptionist_start');
  assert.ok(start?.node.intents?.[0]);
  start.node.intents[0].next = 'mia_jazz';
  // Also remove the matching role rule to exercise the broken link itself.
  for (const entry of nodes) if (entry.scope === 'role') entry.node.intents = [];
  const reply = await engine.reply(receptionist, 'bus ticket');
  assert.equal(reply.intent, null);
  assert.equal(reply.node.id, 'receptionist_repeat');
  const unsafe = await fixture();
  const unsafeStart = unsafe.nodes.find(entry => entry.node.id === 'receptionist_start');
  assert.ok(unsafeStart);
  unsafeStart.node.fallback = 'receptionist_welcome';
  const unsafeFallback = await unsafe.engine.reply(receptionist, 'unknown');
  assert.equal(unsafeFallback.node.id, 'station_receptionist_repeat');
  assert.equal(unsafeFallback.node.completesStep, undefined);
  class EmptyCache extends DialogueCacheService {
    override async getNodes(): Promise<CachedDialogueNode[]> { return []; }
  }
  const empty = new DialogueService(new EmptyCache(new DatabaseService(new ConfigService())));
  await assert.rejects(empty.reply(receptionist, 'unknown'), ServiceUnavailableException);
});

test('T4 failed cache loads can retry', async () => {
  let attempts = 0;
  class RetryingDatabase extends DatabaseService {
    override async query<Row extends import('pg').QueryResultRow = import('pg').QueryResultRow>(): Promise<import('pg').QueryResult<Row>> {
      if (++attempts === 1) throw new Error('temporary database failure');
      return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
    }
  }
  const cache = new DialogueCacheService(new RetryingDatabase(new ConfigService()));
  await assert.rejects(cache.getNodes(), /temporary database failure/);
  const nodes = await cache.getNodes();
  assert.ok(nodes.some(entry => entry.scope === 'global'));
  assert.ok(nodes.some(entry => entry.scope === 'role'));
  assert.ok(nodes.every(entry => entry.scope !== 'npc'));
  assert.equal(attempts, 2);
});

test('T42.i2a airport destination country entity matching and newcomer vs locked country rendering', async () => {
  const { engine } = await fixture();
  const countries = [
    { id: 'country_germany', name: 'Germany' },
    { id: 'country_sweden', name: 'Sweden' },
  ];

  // 1. Newcomer context (countryId is null, countryName undefined)
  const newcomerContext = {
    npcId: 'npc_airport_agent',
    roleId: 'airport_check_in_agent',
    personality: 'cheerful',
    countryId: null,
    countries,
  };

  // Valid non-negated inputs match Germany, route to checked_in, and populate countryName in newcomer context
  for (const input of ['Germany', 'to Germany', 'i will fly to germany']) {
    const reply = await engine.reply(newcomerContext, input);
    assert.equal(reply.node.id, 'airport_agent_checked_in', input);
    assert.equal(reply.intent, 'state_destination_country', input);
    assert.equal(reply.misunderstood, false, input);
    assert.equal(reply.node.completesStep, 'airport_check_in', input);
    assert.match(reply.text, /Germany/, input);
    assert.doesNotMatch(reply.text, /\{countryName\}/, input);
  }

  // Negated clause "Not Germany" must NOT match country, falls back to repeat
  const negatedReply = await engine.reply(newcomerContext, 'Not Germany');
  assert.equal(negatedReply.node.id, 'airport_agent_repeat');
  assert.equal(negatedReply.intent, null);
  assert.equal(negatedReply.misunderstood, true);

  // "Hello" does NOT match destination, matches greet intent instead and routes to welcome
  const helloReply = await engine.reply(newcomerContext, 'Hello');
  assert.equal(helloReply.node.id, 'airport_agent_welcome');
  assert.equal(helloReply.intent, 'greet');
  assert.equal(helloReply.misunderstood, false);

  // Single-word "checkin" matches check_in_luggage and guides player to pick a country
  const checkinReply = await engine.reply(newcomerContext, 'i want to checkin');
  assert.equal(checkinReply.node.id, 'airport_agent_destination');
  assert.equal(checkinReply.intent, 'check_in_luggage');
  assert.equal(checkinReply.misunderstood, false);

  // Asking what to do routes to airport_agent_help instead of generic repeat
  const helpReply = await engine.reply(newcomerContext, 'what should we do now?');
  assert.equal(helpReply.node.id, 'airport_agent_help');
  assert.equal(helpReply.intent, 'ask_airport_help');
  assert.equal(helpReply.misunderstood, false);
  assert.match(helpReply.text, /I will fly to Sweden/);

  // 2. Already-locked country context (countryId and countryName already set)
  const lockedContext = {
    npcId: 'npc_airport_agent',
    roleId: 'airport_check_in_agent',
    personality: 'cheerful',
    countryId: 'country_sweden',
    countryName: 'Sweden',
    countries,
  };

  // Stating destination when already locked retains the locked countryName in boarding pass
  const lockedReply = await engine.reply(lockedContext, 'i will fly to sweden');
  assert.equal(lockedReply.node.id, 'airport_agent_checked_in');
  assert.equal(lockedReply.intent, 'state_destination_country');
  assert.equal(lockedReply.misunderstood, false);
  assert.match(lockedReply.text, /Sweden/);
  assert.doesNotMatch(lockedReply.text, /\{countryName\}/);

  // Mentioning another country when already locked does not match check-in (prevents output inconsistency)
  const lockedDiffReply = await engine.reply(lockedContext, 'Germany');
  assert.equal(lockedDiffReply.node.id, 'airport_agent_repeat');
  assert.equal(lockedDiffReply.intent, null);
  assert.equal(lockedDiffReply.misunderstood, true);
});

test('T42.i2b DialogueService matches keywords with fillers, contractions, and clauses without breaking filler phrases', async () => {
  const { engine, nodes } = await fixture();

  // Real content: contractions, missing apostrophes, clauses, and polite fillers
  const ticketRoleReply = await engine.reply({ ...receptionist, npcId: 'another_receptionist' }, "I'd like a ticket");
  assert.equal(ticketRoleReply.intent, 'request_bus_ticket');
  assert.equal(ticketRoleReply.node.id, 'station_receptionist_ticket');

  const clauseReply = await engine.reply(receptionist, 'Hello! Bus ticket please');
  assert.equal(clauseReply.intent, 'request_bus_ticket');
  assert.equal(clauseReply.node.id, 'receptionist_ticket_request');

  for (const input of ['Excuse me, how do I get to the tax office?', 'Hello! How do I get to the tax office?']) {
    const dirReply = await engine.reply(receptionist, input);
    assert.equal(dirReply.intent, 'ask_town_directions', input);
    assert.equal(dirReply.node.id, 'receptionist_directions', input);
  }

  const weatherReply = await engine.reply(receptionist, "What's the weather?");
  assert.equal(weatherReply.node.id, 'global_weather');
  assert.equal(weatherReply.misunderstood, false);

  const taxReply = await engine.reply({ npcId: 'npc_tax_clerk_marcus', roleId: 'tax_office_staff', personality: 'cheerful' }, 'I dont have an id card');
  assert.equal(taxReply.intent, 'register_id_card');
  assert.equal(taxReply.node.id, 'tax_office_register');

  const miaReply = await engine.reply({ npcId: 'npc_mia', roleId: 'barista', personality: 'cheerful', currentNodeId: 'mia_jazz' }, 'I do not');
  assert.equal(miaReply.intent, 'dislike_music');
  assert.equal(miaReply.node.id, 'mia_jazz_no');

  const refusedContraction = await engine.reply(receptionist, 'I dont want a bus ticket');
  assert.equal(refusedContraction.intent, null);
  assert.equal(refusedContraction.misunderstood, true);
  assert.equal(refusedContraction.node.id, 'receptionist_repeat');

  // Stripping fillers must not turn "Are you alright?" / "Are you well?" into incomplete questions
  for (const input of ['Are you alright?', 'Are you well?']) {
    const okReply = await engine.reply(receptionist, input);
    assert.notEqual(okReply.node.id, 'global_incomplete_question', input);
  }

  // Exact filler-containing keywords ("excuse me", "check in my luggage", "a ticket") must still match via raw text
  const custom = await fixture();
  const airportStart = custom.nodes.find(entry => entry.node.id === 'airport_agent_start');
  assert.ok(airportStart?.node.intents);
  airportStart.node.intents = [
    { name: 'check_in_luggage', keywords: ['check in my luggage'], next: 'airport_agent_destination' },
  ];
  const start = custom.nodes.find(entry => entry.node.id === 'receptionist_start');
  assert.ok(start?.node.intents);
  start.node.intents = [
    { name: 'polite_attention', keywords: ['excuse me'], next: 'receptionist_welcome' },
    { name: 'request_single_ticket', keywords: ['a ticket'], next: 'receptionist_ticket_request' },
  ];

  const luggageReply = await custom.engine.reply(
    { npcId: 'npc_airport_agent', roleId: 'airport_check_in_agent', personality: 'cheerful', countryId: null, countries: [] },
    'Please check in my luggage',
  );
  assert.equal(luggageReply.intent, 'check_in_luggage');
  assert.equal(luggageReply.node.id, 'airport_agent_destination');

  const excuseMeReply = await custom.engine.reply(receptionist, 'Excuse me, could you help?');
  assert.equal(excuseMeReply.intent, 'polite_attention');
  assert.equal(excuseMeReply.node.id, 'receptionist_welcome');

  const aTicketReply = await custom.engine.reply(receptionist, "I'd like a ticket");
  assert.equal(aTicketReply.intent, 'request_single_ticket');
  assert.equal(aTicketReply.node.id, 'receptionist_ticket_request');
});

