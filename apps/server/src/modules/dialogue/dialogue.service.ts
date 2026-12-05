import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import {
  clausesOf, DEFAULT_INTENT_LEXICON, matchCountry, normalizeDialogue, normalizeWithLexicon,
  type CountryEntity, type NpcProfile,
} from '@life-abroad/shared';
import { CachedDialogueNode, DialogueCacheService } from '../../infrastructure/content/dialogue-cache.service';

export interface DialogueContext {
  npcId: string;
  npcName?: string;
  roleId: string;
  personality: string;
  currentNodeId?: string;
  variationIndex?: number;
  profile?: NpcProfile;
  locationName?: string;
  cityName?: string;
  countryName?: string;
  townLocationName?: string;
  store?: boolean;
  countryId?: string | null;
  countries?: readonly CountryEntity[];
}

export interface DialogueReply {
  node: CachedDialogueNode['node'];
  text: string;
  intent: string | null;
  misunderstood: boolean;
}

interface NormalizedInput {
  readonly raw: string;
  readonly expanded: string;
  readonly stripped: string;
  readonly clauses: readonly string[];
}

function words(input: string): string {
  return normalizeDialogue(input).toLowerCase().replace(/[^a-z0-9']/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeInput(input: string): NormalizedInput {
  const raw = words(input);
  const expanded = normalizeWithLexicon(input, DEFAULT_INTENT_LEXICON, { stripFillers: false });
  const clauses = clausesOf(input, DEFAULT_INTENT_LEXICON).map(tokens => tokens.join(' '));
  return { raw, expanded, stripped: clauses.join(' '), clauses };
}

function hasPhrase(candidate: string, phrase: string): boolean {
  // Literal phrase boundaries prevent "hi" in "this" and "ticket" in "ticketseller".
  return phrase.length > 0 && ` ${candidate} `.includes(` ${phrase} `);
}

function matches(input: NormalizedInput, keyword: string): boolean {
  const rawPhrase = words(keyword);
  if (hasPhrase(input.raw, rawPhrase) || hasPhrase(input.stripped, rawPhrase)) return true;
  if (input.clauses.some(clause => hasPhrase(clause, rawPhrase))) return true;
  const expandedPhrase = normalizeWithLexicon(keyword, DEFAULT_INTENT_LEXICON, { stripFillers: false });
  return hasPhrase(input.expanded, expandedPhrase) || hasPhrase(input.stripped, expandedPhrase);
}

function asksForDirections(input: string): boolean {
  // Learners may omit auxiliaries/articles ("how I get tax office"). Keep the
  // shape specific enough to avoid treating unrelated questions as directions.
  return /^how (?:do |can |could |would )?(?:i|we) (?:get|go|travel|reach) (?:to )?(?:the )?[a-z0-9]+(?: [a-z0-9]+){0,5}$/.test(input);
}

function asksForDirectionsInput(input: NormalizedInput): boolean {
  return asksForDirections(input.raw)
    || asksForDirections(input.expanded)
    || asksForDirections(input.stripped)
    || input.clauses.some(asksForDirections);
}

export const REFUSAL_PATTERN = /\b(?:(?:don't|do not|not|never)\s+(?:want|need|like|request|ask|asking)|(?:no|not)\s+(?:a\s+|the\s+)?(?:bus\s+)?tickets?)\b/;

function isNormalizedRefusal(normalized: NormalizedInput): boolean {
  return REFUSAL_PATTERN.test(normalized.raw) || REFUSAL_PATTERN.test(normalized.expanded);
}

export function isRefusal(input: string): boolean {
  return isNormalizedRefusal(normalizeInput(input));
}

function isIncompleteQuestion(input: string): boolean {
  if (/^(?:how|where) are you$/.test(input)) return false;
  return /^(?:(?:what|why|where|when|how) )?(?:am|are|is|was|were|do|does|did|can|could|would|will|have|has) (?:i|you|he|she|it|we|they)$/.test(input);
}

function isTaxOfficeServiceTopic(context: DialogueContext, input: string): boolean {
  return context.roleId === 'tax_office_staff' &&
    /\b(?:(?:id|identity) card|passport|register|update|renew|replace)\b/.test(input);
}

@Injectable()
export class DialogueService {
  constructor(private readonly cache: DialogueCacheService) {}

  async node(context: DialogueContext, id: string): Promise<DialogueReply> {
    const entry = (await this.cache.getNodes()).find(item => item.node.id === id &&
      (item.scope === 'npc' && item.npcId === context.npcId ||
       item.scope === 'role' && item.roleId === context.roleId || item.scope === 'global'));
    if (!entry) throw new ServiceUnavailableException('Dialogue node is unavailable.');
    return this.render(entry, context, null);
  }

  // Context is supplied by server orchestration; this service never changes quest state.
  async reply(context: DialogueContext, input: string, globalOnly = false): Promise<DialogueReply> {
    const all = (await this.cache.getNodes()).filter(entry => !globalOnly || entry.scope === 'global');
    const groups = [
      all.filter(entry => entry.scope === 'npc' && entry.npcId === context.npcId),
      all.filter(entry => entry.scope === 'role' && entry.roleId === context.roleId),
      all.filter(entry => entry.scope === 'global'),
    ];
    const applicable = groups.flat();
    const find = (id: string | undefined): CachedDialogueNode | undefined =>
      applicable.find(entry => entry.node.id === id);
    const current = find(context.currentNodeId);
    const normalized = normalizeInput(input);
    const text = normalized.raw;
    if (isIncompleteQuestion(text)) {
      const clarification = find('global_incomplete_question');
      if (clarification) return { ...this.render(clarification, context, null), misunderstood: false };
    }
    // Do not turn an explicit refusal into a positive request.
    const refused = isNormalizedRefusal(normalized);
    if (context.npcId === 'npc_airport_agent' && !refused) {
      const countries = context.countries ?? (await this.cache.getCountries().catch(() => []));
      const matched = matchCountry(input, countries);
      if (matched) {
        const target = find('airport_agent_checked_in');
        if (target) {
          const isNewcomer = !context.countryName || context.countryId === null;
          if (!isNewcomer && context.countryName && matched.name.toLowerCase() !== context.countryName.toLowerCase()) {
            // When already locked, a different destination country must not trigger check-in
          } else {
            const countryName = isNewcomer ? matched.name : (context.countryName ?? matched.name);
            return this.render(target, { ...context, countryName }, 'state_destination_country', find('global_missing_fact'));
          }
        }
      }
    }
    if (text && !refused) for (const group of groups) {
      const ordered = [...group].sort((a, b) =>
        Number(b === current) - Number(a === current) || a.node.id.localeCompare(b.node.id));
      for (const entry of ordered) for (const intent of entry.node.intents ?? []) {
        if (context.npcId === 'npc_airport_agent' && intent.name === 'state_destination_country') continue;
        const directionRequest = context.npcId === 'npc_receptionist' && intent.name === 'ask_town_directions' && asksForDirectionsInput(normalized);
        if (!directionRequest && !intent.keywords.some(keyword => matches(normalized, keyword))) continue;
        const target = find(intent.next);
        // A stale/broken link must never acknowledge a successful intent.
        if (target) return this.render(target, context, intent.name, find('global_missing_fact'));
      }
    }
    // Specific clarification first, then role clarification, then the global repeat.
    const fallbacks = groups.flatMap(group => [...group].sort((a, b) =>
      Number(b === current) - Number(a === current) || a.node.id.localeCompare(b.node.id)));
    for (const entry of fallbacks) {
      const target = find(entry?.node.fallback);
      if (target && !target.node.completesStep) {
        const reply = this.render(target, context, null);
        return isTaxOfficeServiceTopic(context, text) ? { ...reply, misunderstood: false } : reply;
      }
    }
    const repeat = groups[2]?.find(entry => entry.node.id === 'global_repeat');
    if (repeat) return this.render(repeat, context, null);
    throw new ServiceUnavailableException('Dialogue fallback is unavailable.');
  }

  /** Authored intent names AI may pick from: current node's, else the opening node's (e.g. after *_repeat). */
  async candidateIntents(context: DialogueContext, openingNodeId: string): Promise<string[]> {
    return (await this.candidateIntentEntries(context, openingNodeId)).map(item => item.intent.name);
  }

  /** Follows an authored intent chosen by AI; null when the name or its target is not authored. */
  async followIntent(context: DialogueContext, name: string, openingNodeId: string): Promise<DialogueReply | null> {
    const found = (await this.candidateIntentEntries(context, openingNodeId)).find(item => item.intent.name === name);
    if (!found) return null;
    const target = found.applicable.find(entry => entry.node.id === found.intent.next);
    if (!target) return null;
    return this.render(target, context, name, found.applicable.find(entry => entry.node.id === 'global_missing_fact'));
  }

  private async candidateIntentEntries(context: DialogueContext, openingNodeId: string) {
    if (!context.currentNodeId) return [];
    const all = await this.cache.getNodes();
    const applicable = [
      ...all.filter(entry => entry.scope === 'npc' && entry.npcId === context.npcId),
      ...all.filter(entry => entry.scope === 'role' && entry.roleId === context.roleId),
      ...all.filter(entry => entry.scope === 'global'),
    ];
    const withIntents = (id: string) => applicable.find(entry => entry.node.id === id)?.node.intents ?? [];
    const intents = withIntents(context.currentNodeId).length ? withIntents(context.currentNodeId) : withIntents(openingNodeId);
    const seen = new Set<string>();
    return intents
      .filter(intent => !(context.npcId === 'npc_airport_agent' && intent.name === 'state_destination_country'))
      .filter(intent => !seen.has(intent.name) && !!seen.add(intent.name))
      .map(intent => ({ intent, applicable }));
  }

  private render(entry: CachedDialogueNode, context: DialogueContext, intent: string | null,
    missing?: CachedDialogueNode): DialogueReply {
    const authored = entry.node.variations?.[(context.variationIndex ?? 0) % entry.node.variations.length]
      ?? entry.node.text[context.personality] ?? entry.node.text.default;
    const profile = context.profile;
    const list = (values: string[] | undefined): string | undefined => values?.join(', ');
    const topic = (pattern: RegExp): string | undefined => {
      const values = [...(profile?.hobbies ?? []), ...(profile?.likes ?? []), ...(profile?.conversationTopics ?? []),
        ...(profile?.dailyRoutine ?? [])];
      const matched = values.filter(value => pattern.test(value));
      return matched.length ? matched.join(', ') : undefined;
    };
    const values: Record<string, string | undefined> = {
      npcName: context.npcName,
      age: profile?.age === undefined ? undefined : String(profile.age),
      hometown: profile?.hometown,
      family: list(profile?.family),
      job: profile?.job ?? context.roleId.replaceAll('_', ' '),
      workplace: context.locationName,
      hobbies: list(profile?.hobbies),
      favouriteFood: profile?.favouriteFood,
      likes: list(profile?.likes),
      dislikes: list(profile?.dislikes),
      books: topic(/book|read|story|librar/i), music: topic(/music|song|jazz|instrument/i),
      art: topic(/art|paint|draw|sketch/i), pets: topic(/pet|dog|cat|animal/i),
      travel: topic(/travel|journey|cycl|bicycle|road/i), school: topic(/school|teach|class|student|learn/i),
      routine: list(profile?.dailyRoutine), cityName: context.cityName,
      locationName: context.locationName, countryName: context.countryName,
      townLocationName: context.townLocationName,
    };
    const deferred = new Set(['hours', 'item', 'price', 'order', 'total', 'menu']);
    let unavailable = false;
    const rendered = authored.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (token, key: string) => {
      if (deferred.has(key)) return token;
      const value = values[key];
      if (value === undefined) { unavailable = true; return token; }
      return value;
    });
    const base = unavailable && missing
      ? missing.node.text[context.personality] ?? missing.node.text.default
      : rendered;
    const text = context.store && intent && !['ask_menu', 'ask_price', 'order', 'paid'].includes(intent)
      ? `${base} What can I help you with in the shop?`
      : base;
    return {
      node: entry.node,
      text,
      intent,
      misunderstood: intent === null,
    };
  }
}
