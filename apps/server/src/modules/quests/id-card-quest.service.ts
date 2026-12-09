import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { TAX_OFFICE_NPC_IDS, type QuestContent } from '@life-abroad/shared';
import type { PoolClient } from 'pg';
import { QuestsRepository } from './quests.repository';

export const ID_CARD_QUEST_ID = 'q_id_card';
export const ID_CARD_QUEST_STEPS = [
  'id_card_visit',
  'id_card_ask',
  'id_card_apply',
  'id_card_confirm',
  'id_card_receive',
] as const;

export type IdCardQuestEvent = 'visit' | 'ask' | 'apply' | 'confirm' | 'receive';

export interface IdCardQuestState {
  questId: typeof ID_CARD_QUEST_ID;
  title: string;
  status: 'not_started' | 'active' | 'done';
  currentStepId: string | null;
  objective: string | null;
  available: boolean;
  rewardsGranted: boolean;
  rewards: { xp: number; coins: number };
  hint: string | null;
}

interface Progress {
  status: IdCardQuestState['status'];
  current_step_id: string | null;
  rewards_granted_at: Date | null;
}

const EVENT_STEP_MAP: Record<IdCardQuestEvent, { expected: (typeof ID_CARD_QUEST_STEPS)[number]; next: (typeof ID_CARD_QUEST_STEPS)[number] | null }> = {
  visit: { expected: 'id_card_visit', next: 'id_card_ask' },
  ask: { expected: 'id_card_ask', next: 'id_card_apply' },
  apply: { expected: 'id_card_apply', next: 'id_card_confirm' },
  confirm: { expected: 'id_card_confirm', next: 'id_card_receive' },
  receive: { expected: 'id_card_receive', next: null },
};

function isTaxOfficeNpc(npcId: string): boolean {
  return (TAX_OFFICE_NPC_IDS as readonly string[]).includes(npcId);
}

@Injectable()
export class IdCardQuestService {
  constructor(private readonly quests: QuestsRepository) {}

  get(userId: string, client?: PoolClient): Promise<IdCardQuestState> {
    return client
      ? this.advance(client, userId)
      : this.quests.transaction(connection => this.advance(connection, userId));
  }

  apply(client: PoolClient, userId: string, event: IdCardQuestEvent, npcId: string): Promise<IdCardQuestState> {
    return this.advance(client, userId, { kind: 'event', event, npcId });
  }

  completeIssue(client: PoolClient, userId: string, npcId: string): Promise<IdCardQuestState> {
    return this.advance(client, userId, { kind: 'issue', npcId });
  }

  private async advance(
    client: PoolClient,
    userId: string,
    action?: { kind: 'event'; event: IdCardQuestEvent; npcId: string } | { kind: 'issue'; npcId: string },
  ): Promise<IdCardQuestState> {
    const quest = await this.quests.content(client, ID_CARD_QUEST_ID);
    this.assertValidContent(quest);

    if (action) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`id-card-quest:${userId}`]);
    }

    const lockClause = action ? ' FOR UPDATE' : '';
    const result = await client.query<Progress>(
      `SELECT status,current_step_id,rewards_granted_at
       FROM public.player_quests WHERE user_id=$1 AND quest_id=$2${lockClause}`,
      [userId, ID_CARD_QUEST_ID],
    );
    const progress: Progress = result.rows[0] ?? {
      status: 'not_started',
      current_step_id: ID_CARD_QUEST_STEPS[0],
      rewards_granted_at: null,
    };

    if (progress.status !== 'done' && !ID_CARD_QUEST_STEPS.some(id => id === progress.current_step_id)) {
      throw new ServiceUnavailableException('ID card quest progress is invalid');
    }

    let changed = false;
    let hint: string | null = null;

    if (action && progress.status !== 'done') {
      if (!isTaxOfficeNpc(action.npcId)) {
        hint = 'Visit Marcus or Nadia at the Tax Office to continue your ID card quest.';
      } else if (action.kind === 'issue') {
        progress.status = 'done';
        progress.current_step_id = null;
        progress.rewards_granted_at = new Date();
        changed = true;
      } else {
        const transition = EVENT_STEP_MAP[action.event];
        if (progress.current_step_id === transition.expected) {
          if (transition.next === null) {
            progress.status = 'done';
            progress.current_step_id = null;
            progress.rewards_granted_at = new Date();
          } else {
            progress.status = 'active';
            progress.current_step_id = transition.next;
          }
          changed = true;
        } else {
          const currentObjective = quest.steps.find(step => step.id === progress.current_step_id)?.description;
          hint = currentObjective
            ? `Please complete the current step first: ${currentObjective}.`
            : 'Please follow the ID card steps in order.';
        }
      }
    }

    if (changed) {
      await client.query(
        `INSERT INTO public.player_quests
         (user_id,quest_id,status,current_step_id,started_at,completed_at,rewards_granted_at)
         VALUES ($1,$2,$3::public.quest_status,$4,now(),CASE WHEN $3='done' THEN now() END,$5)
         ON CONFLICT (user_id,quest_id) DO UPDATE SET
           status=excluded.status,
           current_step_id=excluded.current_step_id,
           completed_at=excluded.completed_at,
           rewards_granted_at=excluded.rewards_granted_at`,
        [userId, ID_CARD_QUEST_ID, progress.status, progress.current_step_id, progress.rewards_granted_at],
      );
    }

    return {
      questId: ID_CARD_QUEST_ID,
      title: quest.title,
      status: progress.status,
      currentStepId: progress.current_step_id,
      objective: quest.steps.find(step => step.id === progress.current_step_id)?.description ?? null,
      available: true,
      rewardsGranted: !!progress.rewards_granted_at,
      rewards: quest.rewards,
      hint,
    };
  }

  private assertValidContent(quest: QuestContent): void {
    if (
      quest.npcId !== TAX_OFFICE_NPC_IDS[0] ||
      quest.steps.map(step => step.id).join(',') !== ID_CARD_QUEST_STEPS.join(',')
    ) {
      throw new ServiceUnavailableException('ID card quest content is invalid');
    }
  }
}
