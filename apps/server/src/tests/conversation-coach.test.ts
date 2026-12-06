import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationReplyEnrichmentService } from '../modules/conversations/conversation-reply-enrichment.service';

test('backend recasts service English by default but never rewrites ID-card identity answers', async () => {
  const service = new ConversationReplyEnrichmentService(
    {} as never,
    {} as never,
    { enabled: false } as never,
    {} as never,
    {} as never,
    { context: async () => ({ familiarity: 0, affinity: 0, stage: 'stranger', reactionMood: null, reactionExpiresAt: null }) } as never,
    { resolve: async () => ({ id: 'neutral' }) } as never,
  );
  const base = {
    client: {} as never,
    userId: 'user-id',
    conversationId: 'conversation-id',
    conversation: { npc_id: 'npc_tax_clerk_marcus', pending_order: null } as never,
    context: {} as never,
    history: [],
  };
  const request = { text: 'I need ID card', clientMessageId: 'message-id' };
  const arrival = { locationId: 'loc_tax_office' } as never;

  const recast = await service.enrich({ ...base, request,
    scripted: { arrival, nodeId: 'application_name', responseText: 'What is your full name?',
      metadata: { arrival, intent: 'register_id_card', misunderstood: false } } });
  assert.equal(recast.responseText, 'Oh, you need an ID card? What is your full name?');

  const identityAnswer = await service.enrich({ ...base, request,
    scripted: { arrival, nodeId: 'application_origin', responseText: 'Where do you come from?',
      metadata: { arrival, intent: 'save_id_card_address', misunderstood: false } } });
  assert.equal(identityAnswer.responseText, 'Where do you come from?');

  const alwaysEnabled = await service.enrich({ ...base, request,
    scripted: { arrival, nodeId: 'application_name', responseText: 'What is your full name?',
      metadata: { arrival, intent: 'register_id_card', misunderstood: false } } });
  assert.equal(alwaysEnabled.responseText, 'Oh, you need an ID card? What is your full name?');
});

test('backend subtly recasts airport turns when AI is off and leaves natural input untouched', async () => {
  const service = new ConversationReplyEnrichmentService(
    {} as never,
    {} as never,
    { enabled: false } as never,
    {} as never,
    {} as never,
    { context: async () => ({ familiarity: 0, affinity: 0, stage: 'stranger', reactionMood: null, reactionExpiresAt: null }) } as never,
    { resolve: async () => ({ id: 'neutral' }) } as never,
  );
  const base = {
    client: {} as never,
    userId: 'user-id',
    conversationId: 'conversation-id',
    conversation: { npc_id: 'npc_airport_agent', pending_order: null } as never,
    context: {} as never,
    history: [],
  };
  const arrival = { locationId: 'loc_airport' } as never;
  const authoredReply = 'Sweden is a wonderful destination! Have a safe flight.';
  const scripted = {
    arrival,
    nodeId: 'airport_destination',
    responseText: authoredReply,
    metadata: { arrival, intent: 'state_destination_country', misunderstood: false },
  };

  const recast = await service.enrich({
    ...base,
    request: { text: 'I want fly to Sweden', clientMessageId: 'message-id-1' },
    scripted,
  });
  assert.equal(recast.responseText, `Oh, you want to fly to Sweden? ${authoredReply}`);

  const natural = await service.enrich({
    ...base,
    request: { text: 'I want to fly to Sweden.', clientMessageId: 'message-id-2' },
    scripted,
  });
  assert.equal(natural.responseText, authoredReply);
});
