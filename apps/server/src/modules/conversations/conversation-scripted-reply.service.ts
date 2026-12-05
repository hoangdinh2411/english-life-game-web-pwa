import { Injectable } from '@nestjs/common';
import {
  ARRIVAL_NPC_ID,
  CAFE_SELLER_NPC_IDS,
  SELLER_NPC_ID,
  SHOP_NPC_IDS,
  TAX_OFFICE_NPC_IDS,
  venueHoursLabel,
  type ArrivalState,
  type SendMessageRequest,
  type TurnMetadata,
} from '@life-abroad/shared';
import type { PoolClient } from 'pg';
import { DialogueService, isRefusal, type DialogueContext, type DialogueReply } from '../dialogue/dialogue.service';
import { AiService } from '../ai/ai.service';
import { AiUsageService } from '../ai/ai-usage.service';
import { LifeService } from '../life/life.service';
import { CoffeeQuestService } from '../quests/coffee-quest.service';
import { QuestsService } from '../quests/quests.service';
import { openingNodeIdForNpc, sellerState, type ConversationRow } from './conversations.repository';
import { SellerService } from './seller.service';
import { IdCardApplicationService } from './id-card-application.service';

interface ResolveScriptedReplyOptions {
  client: PoolClient;
  userId: string;
  conversation: ConversationRow;
  context: DialogueContext;
  request: SendMessageRequest;
  arrival: ArrivalState;
}

export interface ScriptedConversationReply {
  arrival: ArrivalState;
  metadata: TurnMetadata;
  nodeId: string;
  responseText: string;
}

const CHIT_CHAT_NODE_IDS = new Set(['global_topics', 'global_everyday_routes']);

const isCafeSeller = (npcId: string): boolean =>
  (CAFE_SELLER_NPC_IDS as readonly string[]).includes(npcId);

@Injectable()
export class ConversationScriptedReplyService {
  constructor(
    private readonly dialogue: DialogueService,
    private readonly quests: QuestsService,
    private readonly life: LifeService,
    private readonly seller: SellerService,
    private readonly coffee: CoffeeQuestService,
    private readonly idCardApplications: IdCardApplicationService,
    private readonly ai: AiService,
    private readonly aiUsage: AiUsageService,
  ) {}

  async resolve(
    options: ResolveScriptedReplyOptions,
  ): Promise<ScriptedConversationReply> {
    const { client, userId, conversation, context, request } = options;
    let { arrival } = options;
    const receptionist = conversation.npc_id === ARRIVAL_NPC_ID;

    if (
      (SHOP_NPC_IDS as readonly string[]).includes(conversation.npc_id) &&
      !(await this.life.venueOpen(client, userId, conversation.npc_id.startsWith('npc_clothes_') ? 'store' : 'cafe'))
    ) {
      const reply = await this.dialogue.node(context, 'global_store_closed');
      return {
        arrival,
        responseText: reply.text.replace('{hours}', venueHoursLabel(conversation.npc_id.startsWith('npc_clothes_') ? 'store' : 'cafe')),
        nodeId: reply.node.id,
        metadata: {
          arrival,
          intent: 'shop_closed',
          misunderstood: false,
          ...(isCafeSeller(conversation.npc_id) ||
          conversation.npc_id === 'npc_clothes_seller'
            ? { seller: sellerState(conversation) }
            : {}),
          ...([SELLER_NPC_ID, 'npc_cafe_waiter'].includes(conversation.npc_id)
            ? { coffeeQuest: await this.coffee.get(userId, client) }
            : {}),
        },
      };
    }

    if ((TAX_OFFICE_NPC_IDS as readonly string[]).includes(conversation.npc_id)) {
      const application = await this.idCardApplications.reply(client, userId, request.text, arrival);
      if (application) {
        const idCardApplication = await this.idCardApplications.summary(client, userId);
        return { arrival, ...application, metadata: { ...application.metadata, ...(idCardApplication ? { idCardApplication } : {}) } };
      }
    }

    if (
      isCafeSeller(conversation.npc_id) ||
      conversation.npc_id === 'npc_clothes_seller'
    ) {
      return this.resolveSeller(options);
    }

    let reply = await this.dialogue.reply(context, request.text);
    if (reply.misunderstood) reply = (await this.followAiIntent(client, userId, conversation, context, request.text)) ?? reply;
    let responseText = reply.text;
    let nodeId = reply.node.id;
    if (receptionist && reply.intent) {
      arrival = await this.quests.applyReceptionistIntent(
        userId,
        ARRIVAL_NPC_ID,
        reply.intent,
        client,
      );
    }
    if (
      receptionist &&
      (reply.intent === 'request_bus_ticket' ||
        reply.intent === 'ask_town_directions')
    ) {
      arrival = await this.quests.issueArrivalTicket(userId, client);
      const receipt = await this.dialogue.node(
        context,
        reply.intent === 'ask_town_directions'
          ? 'receptionist_directions_ticket_issued'
          : 'receptionist_ticket_issued',
      );
      responseText = receipt.text;
      nodeId = receipt.node.id;
    }
    return {
      arrival,
      responseText,
      nodeId,
      metadata: {
        arrival,
        intent: reply.intent,
        misunderstood: reply.misunderstood,
        ...(reply.node.end ? { closeConversation: true as const } : {}),
        ...(conversation.npc_id === 'npc_cafe_waiter'
          ? { coffeeQuest: await this.coffee.get(userId, client) }
          : {}),
      },
    };
  }

  // AI only picks an authored intent name; the server follows its authored `next`. Fail-closed.
  private async followAiIntent(
    client: PoolClient,
    userId: string,
    conversation: ConversationRow,
    context: DialogueContext,
    text: string,
  ): Promise<DialogueReply | null> {
    const npcId = conversation.npc_id;
    if (
      !context.currentNodeId ||
      CHIT_CHAT_NODE_IDS.has(context.currentNodeId) ||
      !this.ai.enabled ||
      isRefusal(text) ||
      (TAX_OFFICE_NPC_IDS as readonly string[]).includes(npcId) ||
      (SHOP_NPC_IDS as readonly string[]).includes(npcId) ||
      (await this.aiUsage.limited(client, userId))
    ) {
      return null;
    }
    const opening = openingNodeIdForNpc(npcId);
    const names = await this.dialogue.candidateIntents(context, opening);
    if (names.length === 0) return null;
    const name = await this.ai.classifyNodeIntent(context, text, names);
    return name ? this.dialogue.followIntent(context, name, opening) : null;
  }

  private async resolveSeller(
    options: ResolveScriptedReplyOptions,
  ): Promise<ScriptedConversationReply> {
    const { client, userId, conversation, context, request, arrival } = options;
    const reply = await this.seller.reply(
      client,
      userId,
      conversation,
      context,
      request.text,
    );
    const base = {
      arrival,
      responseText: reply.text,
      nodeId: reply.nodeId ?? `seller_${reply.intent}`,
    };
    if (!isCafeSeller(conversation.npc_id)) {
      return {
        ...base,
        metadata: {
          arrival,
          intent: reply.intent,
          misunderstood: reply.misunderstood,
          seller: reply.seller,
        },
      };
    }

    const event =
      reply.intent === 'greet'
        ? 'greet'
        : reply.drinkPaid
          ? 'pay_drink'
          : reply.drinkOrdered
            ? 'order_drink'
            : ['cancel', 'goodbye', 'price_changed', 'order'].includes(
                  reply.intent,
                ) && !reply.drinkOrdered
              ? 'cancel_order'
              : undefined;
    if (conversation.npc_id !== SELLER_NPC_ID) {
      return {
        ...base,
        metadata: {
          arrival,
          intent: reply.intent,
          misunderstood: reply.misunderstood,
          seller: reply.seller,
        },
      };
    }
    if (reply.greeted && event !== 'greet') {
      await this.coffee.apply(client, userId, 'greet');
    }
    const coffeeQuest = event
      ? await this.coffee.apply(client, userId, event)
      : await this.coffee.get(userId, client);
    return {
      ...base,
      metadata: {
        arrival,
        intent: reply.intent,
        misunderstood: reply.misunderstood,
        seller: reply.seller,
        coffeeQuest,
      },
    };
  }
}
