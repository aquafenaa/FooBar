import { Snowflake } from 'discord.js';

import { getAttachedServers, getChatbot, getMemoriesBySource, getSkillsBySources } from '../data';
import { MemoryTable, SkillTable } from '../types/schema';

// source_id of the context shared between every attached server, making up the bot's "one personality"
const MAIN_SOURCE = 'main';

// whether the server's chatbot shares the main context. servers without a chatbot (e.g. bluesky posts) keep to themselves
function isAttached(server_id: Snowflake): boolean {
  const chatbot = getChatbot(server_id);
  return !!chatbot && !chatbot.detached;
}

/**
 * The servers whose summaries, messages and memories make up a server's chatbot's context: every attached server (DMs included),
 * since the bot is one personality across all of them. A detached server only has its own, and the others don't have its
 */
function getContextSources(server_id: Snowflake): Snowflake[] {
  return isAttached(server_id) ? getAttachedServers() : [server_id];
}

/**
 * Every memory the server's chatbot has. Attached, that's the main ones plus every attached server's own
 * (saved before new memories all went to main). Detached, only its own.
 * One per name, since names aren't case-sensitive: the server's own first, then main, then the other servers'
 */
function getMemories(server_id: Snowflake): MemoryTable[] {
  if (!isAttached(server_id)) return getMemoriesBySource(server_id);

  const others = getContextSources(server_id).filter((source) => source !== server_id);
  const byName = new Map<string, MemoryTable>();
  [server_id, MAIN_SOURCE, ...others].flatMap((source) => getMemoriesBySource(source)).forEach((memory) => {
    const key = memory.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, memory);
  });
  return [...byName.values()];
}
// the memory with this name (not case-sensitive), picked the same way as getMemories
function findMemory(server_id: Snowflake, name: string): MemoryTable | undefined {
  const key = name.toLowerCase();
  return getMemories(server_id).find((memory) => memory.name.toLowerCase() === key);
}

// where a server's skills can come from, in the order a name clash is settled: its own first, then main, then the other attached servers'
function getSkillSources(server_id: Snowflake): string[] {
  if (!isAttached(server_id)) return [server_id];
  return [server_id, MAIN_SOURCE, ...getContextSources(server_id).filter((source) => source !== server_id)];
}
/**
 * Every skill the server's chatbot has, one per name (not case-sensitive), picked like getMemories.
 * Attached, that's the shared ones plus any an attached server made while it was detached. Detached, only its own
 */
function getSkills(server_id: Snowflake): SkillTable[] {
  const sources = getSkillSources(server_id);
  const rank = (source: string) => sources.indexOf(source);
  const byName = new Map<string, SkillTable>();
  getSkillsBySources(sources).sort((a, b) => rank(a.source_id) - rank(b.source_id)).forEach((skill) => {
    const key = skill.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, skill);
  });
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
// the skill with this name (not case-sensitive), picked the same way as getSkills
function findSkill(server_id: Snowflake, name: string): SkillTable | undefined {
  const key = name.trim().toLowerCase();
  return getSkills(server_id).find((skill) => skill.name.toLowerCase() === key);
}

export { MAIN_SOURCE, isAttached, getContextSources, getMemories, findMemory, getSkillSources, getSkills, findSkill };
