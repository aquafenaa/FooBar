import path from 'node:path';
import { Snowflake } from 'discord.js';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import cron from 'node-cron';
import { readFileSync } from 'fs';

import { AutomaticResponseTable, ReminderTable, HeartbeatTable, McpServerTable, CounterTable, ChatbotSubscriberTable, ChatbotTable, ChatbotPromptTable, HeartBoardEmojiTable, HeartBoardMessageTable, HeartBoardTable, SavedAnonymizedChat, ServerTable, VoicePingInputTable, VoicePingTable, MemoryTable, SkillTable, ConversationTable, ConversationMessageTable, SimilarMessage, UserTable, ConversationFileTable, ConversationSummaryTable, ConversationToolResultTable, ToolResultDiscard, IndexUserTable, IndexMessageTable, IndexChannelTable, IndexRoleTable } from './types/schema';
import { ConfigData, ServerConfig, ServerData } from './types/bot';
import { getBaseSystemPrompt } from './chatbot/prompts';
import { SOURCE_SEPARATOR, toBlob } from './chatbot/conversation';
import { MAIN_SOURCE } from './chatbot/context';

const schemaPath = path.join(__dirname, '../data/seed/schema.sql');
const schema = readFileSync(schemaPath, 'utf-8');

const dataPath = path.join(__dirname, '../data/data.json');
const configPath = path.join(__dirname, '../data/config.json');

const dbPath = path.join(__dirname, '../data/foobar.db');
const db = new Database(dbPath);
db.pragma('foreign_keys = ON');
sqliteVec.load(db); // vec_distance_cosine, for finding past messages by similarity without loading them all

db.exec(schema);

// ==================== McpServer ====================
function getMcpServer(server_id: Snowflake, mcp_name: string): McpServerTable | undefined {
  return db.prepare('SELECT * FROM McpServer WHERE server_id = ? AND mcp_name = ?').get(server_id, mcp_name) as McpServerTable | undefined;
}
function getMcpServersByServer(server_id: Snowflake): McpServerTable[] {
  return db.prepare('SELECT * FROM McpServer WHERE server_id = ?').all(server_id) as McpServerTable[];
}
function insertMcpServer(mcp: McpServerTable): void {
  db.prepare('INSERT INTO McpServer (server_id, mcp_name, url, description, auth_token, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(mcp.server_id, mcp.mcp_name, mcp.url, mcp.description, mcp.auth_token ?? null, mcp.created_by);
}
function updateMcpServer(mcp: McpServerTable): void {
  db.prepare('UPDATE McpServer SET url = ?, description = ?, auth_token = ? WHERE server_id = ? AND mcp_name = ?')
    .run(mcp.url, mcp.description, mcp.auth_token ?? null, mcp.server_id, mcp.mcp_name);
}
// only the row. removeMcpServer in chatbot/mcp.ts also closes its connection
function deleteMcpServer(server_id: Snowflake, mcp_name: string): void {
  db.prepare('DELETE FROM McpServer WHERE server_id = ? AND mcp_name = ?').run(server_id, mcp_name);
}

// ==================== Server ====================
function getAllServers(): Snowflake[] {
  const servers = db.prepare('SELECT server_id FROM Server').all() as { server_id: Snowflake }[];
  return servers.map((srv) => srv.server_id);
}

// ==================== Chatbot ====================
function getChatbot(server_id: Snowflake): ChatbotTable | null {
  const chatbot = db.prepare('SELECT * FROM Chatbot WHERE server_id = ?').get(server_id ?? '') as ChatbotTable | null;
  if (!chatbot) return null;

  chatbot.chatbot_enabled = Boolean(chatbot.chatbot_enabled);
  chatbot.tools_enabled = Boolean(chatbot.tools_enabled);
  chatbot.detached = Boolean(chatbot.detached);
  chatbot.model = chatbot.model ?? undefined;
  chatbot.reasoning_effort = chatbot.reasoning_effort ?? undefined;
  chatbot.temperature = chatbot.temperature ?? undefined;
  return chatbot;
}
// servers whose chatbot shares the 'main' context
function getAttachedServers(): Snowflake[] {
  return (db.prepare('SELECT server_id FROM Chatbot WHERE detached IS NOT 1').all() as { server_id: Snowflake }[]).map((row) => row.server_id);
}
function upsertChatbot(chatbot: ChatbotTable): void {
  db.prepare(`
    INSERT INTO Chatbot (server_id, chatbot_enabled, tools_enabled, detached, model, reasoning_effort, temperature)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(server_id) DO UPDATE SET
      chatbot_enabled = excluded.chatbot_enabled,
      tools_enabled = excluded.tools_enabled,
      detached = excluded.detached,
      model = excluded.model,
      reasoning_effort = excluded.reasoning_effort,
      temperature = excluded.temperature
  `).run(
    chatbot.server_id,
    chatbot.chatbot_enabled ? 1 : 0,
    chatbot.tools_enabled ? 1 : 0,
    chatbot.detached ? 1 : 0,
    chatbot.model ?? null,
    chatbot.reasoning_effort ?? null,
    chatbot.temperature ?? null,
  );
}
// its prompts and tool settings too, so a chatbot made again starts fresh
function deleteChatbot(server_id: Snowflake) {
  db.prepare('DELETE FROM ChatbotPrompt WHERE server_id = ?').run(server_id);
  db.prepare('DELETE FROM ChatbotTool WHERE server_id = ?').run(server_id);
  db.prepare('DELETE FROM Chatbot WHERE server_id = ?').run(server_id);
}

// ==================== ChatbotTool ====================
// a tool the chatbot can offer, and whether servers have it until they turn it off (true), or only once they turn it on (false)
type ToolDefault = { name: string, defaultEnabled: boolean };

// which of the given tools are on in a server: what it's set them to, or each tool's own default where it hasn't
function getEnabledTools(server_id: Snowflake, tools: ToolDefault[]): string[] {
  const rows = db.prepare('SELECT tool_name, enabled FROM ChatbotTool WHERE server_id = ?').all(server_id) as { tool_name: string, enabled: number }[];
  const saved = new Map(rows.map((row) => [row.tool_name, Boolean(row.enabled)]));
  return tools.filter((tool) => saved.get(tool.name) ?? tool.defaultEnabled).map((tool) => tool.name);
}
const setToolsEnabled = db.transaction((server_id: Snowflake, tools: { name: string, enabled: boolean }[]) => {
  const upsert = db.prepare(`
    INSERT INTO ChatbotTool (server_id, tool_name, enabled) VALUES (?, ?, ?)
    ON CONFLICT(server_id, tool_name) DO UPDATE SET enabled = excluded.enabled
  `);
  tools.forEach((tool) => upsert.run(server_id, tool.name, tool.enabled ? 1 : 0));
});
// back to its default
function resetToolEnabled(server_id: Snowflake, tool_name: string): void {
  db.prepare('DELETE FROM ChatbotTool WHERE server_id = ? AND tool_name = ?').run(server_id, tool_name);
}

// ==================== ChatbotPrompt ====================
// in the order they go in the prompt
function getPrompts(server_id: Snowflake): ChatbotPromptTable[] {
  return db.prepare('SELECT * FROM ChatbotPrompt WHERE server_id = ? ORDER BY position').all(server_id) as ChatbotPromptTable[];
}
function getPrompt(server_id: Snowflake, prompt_name: string): ChatbotPromptTable | undefined {
  return db.prepare('SELECT * FROM ChatbotPrompt WHERE server_id = ? AND prompt_name = ?').get(server_id, prompt_name) as ChatbotPromptTable | undefined;
}
// a new module goes after the others. an existing one keeps its place, and only its content changes
function upsertPrompt(prompt: ChatbotPromptTable): void {
  db.prepare(`
    INSERT INTO ChatbotPrompt (server_id, prompt_name, content, position)
    VALUES (?, ?, ?, (SELECT COALESCE(MAX(position) + 1, 0) FROM ChatbotPrompt WHERE server_id = ?))
    ON CONFLICT(server_id, prompt_name) DO UPDATE SET content = excluded.content
  `).run(prompt.server_id, prompt.prompt_name, prompt.content, prompt.server_id);
}
function deletePrompt(server_id: Snowflake, prompt_name: string): void {
  db.prepare('DELETE FROM ChatbotPrompt WHERE server_id = ? AND prompt_name = ?').run(server_id, prompt_name);
}
// puts the server's modules in this order. any left out keep their position
const reorderPrompts = db.transaction((server_id: Snowflake, prompt_names: string[]) => {
  const update = db.prepare('UPDATE ChatbotPrompt SET position = ? WHERE server_id = ? AND prompt_name = ?');
  prompt_names.forEach((prompt_name, position) => update.run(position, server_id, prompt_name));
});
function isChatbotSubscriber(server_id: Snowflake, user_id: Snowflake): boolean {
  return db.prepare('SELECT 1 FROM ChatbotSubscriber WHERE server_id = ? AND user_id = ?').get(server_id, user_id) !== undefined;
}
function addChatbotSubscriber(server_id: Snowflake, user_id: Snowflake): void {
  db.prepare('INSERT INTO ChatbotSubscriber (server_id, user_id) VALUES (?, ?)').run(server_id, user_id);
}
function getChatbotSubscriber(server_id: Snowflake, user_id: Snowflake): ChatbotSubscriberTable | undefined {
  return db.prepare('SELECT * FROM ChatbotSubscriber WHERE server_id = ? AND user_id = ?').get(server_id, user_id) as ChatbotSubscriberTable | undefined;
}
// which of the given users have subscribed to the chatbot in this server
function getSubscribersAmong(server_id: Snowflake, user_ids: string[]): Set<string> {
  if (user_ids.length === 0) return new Set();

  const rows = db.prepare(`SELECT user_id FROM ChatbotSubscriber WHERE server_id = ? AND user_id IN (${user_ids.map(() => '?').join(', ')})`)
    .all(server_id, ...user_ids) as { user_id: string }[];
  return new Set(rows.map((row) => row.user_id));
}
function removeChatbotSubscriber(server_id: Snowflake, user_id: Snowflake): void {
  db.prepare('DELETE FROM ChatbotSubscriber WHERE server_id = ? AND user_id = ?').run(server_id, user_id);
}

// ==================== SavedAnonymizedChats ====================
function saveAnonymizedMessage(anonymizedChat: SavedAnonymizedChat) {
  db.prepare('INSERT OR IGNORE INTO SavedAnonymizedChats (server_id, message_id, reference_content, message_content) VALUES (?, ?, ?, ?)')
    .run(anonymizedChat.server_id, anonymizedChat.message_id, anonymizedChat.reference_content, anonymizedChat.message_content);
}

// ==================== Memory ====================
// NOTE: names are case-insensitive, and only unique within a source
function getMemory(source_id: string, name: string): MemoryTable | undefined {
  return db.prepare('SELECT * FROM Memory WHERE source_id = ? AND name = ?').get(source_id, name) as MemoryTable | undefined;
}
function getMemoriesBySource(source_id: string): MemoryTable[] {
  return db.prepare('SELECT * FROM Memory WHERE source_id = ?').all(source_id) as MemoryTable[];
}
function upsertMemory(memory: MemoryTable): void {
  db.prepare(`
    INSERT INTO Memory (source_id, name, content)
    VALUES (?, ?, ?)
    ON CONFLICT(source_id, name) DO UPDATE SET
      content = excluded.content
  `).run(memory.source_id, memory.name, memory.content);
}
function deleteMemory(source_id: string, name: string): void {
  db.prepare('DELETE FROM Memory WHERE source_id = ? AND name = ?').run(source_id, name);
}

// ==================== Skill ====================
// every column but the embedding, which only sqlite reads (see getSimilarSkills), and is large
const SKILL_COLUMNS = 'source_id, name, description, text, created_by';

function getSkillsBySources(source_ids: string[]): SkillTable[] {
  if (source_ids.length === 0) return [];
  return db.prepare(`SELECT ${SKILL_COLUMNS} FROM Skill WHERE source_id IN (${source_ids.map(() => '?').join(', ')}) ORDER BY name`)
    .all(...source_ids) as SkillTable[];
}
// an edit clears the embedding, since it's of the old text. embedSkill fills it in again
function upsertSkill(skill: SkillTable): void {
  db.prepare(`
    INSERT INTO Skill (source_id, name, description, text, created_by)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_id, name) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      embedding = CASE WHEN text = excluded.text THEN embedding END,
      text = excluded.text
  `).run(skill.source_id, skill.name, skill.description, skill.text, skill.created_by);
}
function deleteSkill(source_id: string, name: string): void {
  db.prepare('DELETE FROM Skill WHERE source_id = ? AND name = ?').run(source_id, name);
}
function getUnembeddedSkills(): SkillTable[] {
  return db.prepare(`SELECT ${SKILL_COLUMNS} FROM Skill WHERE embedding IS NULL`).all() as SkillTable[];
}
// only if its text is still what was embedded, so an edit made while the embedding call ran isn't given the old one
function setSkillEmbedding(skill: SkillTable, embedding: number[]): void {
  db.prepare('UPDATE Skill SET embedding = ? WHERE source_id = ? AND name = ? AND text = ?').run(toBlob(embedding), skill.source_id, skill.name, skill.text);
}
/**
 * The skills from the given sources at least min similar to an embedding, most similar first.
 * The similarity is computed by sqlite-vec, so no embedding leaves the database
 */
function getSimilarSkills(embedding: number[], source_ids: string[], min: number): SkillTable[] {
  if (source_ids.length === 0 || embedding.length === 0) return [];
  return db.prepare(`
    SELECT ${SKILL_COLUMNS} FROM (
      SELECT *, 1 - vec_distance_cosine(embedding, ?) AS similarity
      FROM Skill
      WHERE embedding IS NOT NULL AND source_id IN (${source_ids.map(() => '?').join(', ')})
    )
    WHERE similarity >= ?
    ORDER BY similarity DESC
  `).all(toBlob(embedding), ...source_ids, min) as SkillTable[];
}

// ==================== Conversation ====================
function getConversation(conversation_id: string): ConversationTable | undefined {
  return db.prepare('SELECT * FROM Conversation WHERE conversation_id = ?').get(conversation_id) as ConversationTable | undefined;
}
function getConversationByChannel(channel_id: Snowflake): ConversationTable | undefined {
  // NOTE: Only returns an active conversation. Expired ones are waiting to be summarized
  return db.prepare('SELECT * FROM Conversation WHERE channel_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1')
    .get(channel_id, Date.now()) as ConversationTable | undefined;
}
function getAllConversations(): ConversationTable[] {
  return db.prepare('SELECT * FROM Conversation').all() as ConversationTable[];
}
function getConversationsBySource(source_id: string): ConversationTable[] {
  return db.prepare('SELECT * FROM Conversation WHERE source_id = ?').all(source_id) as ConversationTable[];
}
function getExpiredConversations(now: number = Date.now()): ConversationTable[] {
  return db.prepare('SELECT * FROM Conversation WHERE expires_at <= ?').all(now) as ConversationTable[];
}
function upsertConversation(conversation: ConversationTable): void {
  db.prepare(`
    INSERT INTO Conversation (conversation_id, platform, channel_id, source_id, expires_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET
      platform = excluded.platform,
      channel_id = excluded.channel_id,
      source_id = excluded.source_id,
      expires_at = excluded.expires_at
  `).run(conversation.conversation_id, conversation.platform, conversation.channel_id ?? null, conversation.source_id ?? null, conversation.expires_at);
}
// kept apart from upsertConversation, which leaves it as it is
function setSummaryAttempts(conversation_id: string, attempts: number): void {
  db.prepare('UPDATE Conversation SET summary_attempts = ? WHERE conversation_id = ?').run(attempts, conversation_id);
}
function setSummarizedAt(conversation_id: string, summarized_at: number): void {
  db.prepare('UPDATE Conversation SET summarized_at = ? WHERE conversation_id = ?').run(summarized_at, conversation_id);
}
function deleteConversation(conversation_id: string): void {
  db.prepare('DELETE FROM Conversation WHERE conversation_id = ?').run(conversation_id);
}
// NOTE: cascades, so this also deletes every conversation's messages, summaries, tool results, and index
function deleteAllConversations(): void {
  db.prepare('DELETE FROM Conversation').run();
}

// ==================== User ====================
/**
 * The local user_id of a discord account, made the first time it's seen. Its names are kept up to date each time
 */
function upsertDiscordUser(user: { id: Snowflake, username?: string, displayName?: string }): number {
  const row = db.prepare(`
    INSERT INTO User (discord_id, discord_name, discord_display) VALUES (?, ?, ?)
    ON CONFLICT(discord_id) DO UPDATE SET
      discord_name = COALESCE(excluded.discord_name, discord_name),
      discord_display = COALESCE(excluded.discord_display, discord_display)
    RETURNING user_id
  `).get(user.id, user.username ?? null, user.displayName ?? null) as { user_id: number };
  return row.user_id;
}
function getUser(user_id: number): UserTable | undefined {
  return db.prepare('SELECT * FROM User WHERE user_id = ?').get(user_id) as UserTable | undefined;
}
function getUserByDiscordID(discord_id: Snowflake): UserTable | undefined {
  return db.prepare('SELECT * FROM User WHERE discord_id = ?').get(discord_id) as UserTable | undefined;
}

// ==================== ConversationMessage ====================
// every column but the embedding, which is only needed for searching, and is large
const MESSAGE_COLUMNS = 'conversation_id, message_id, reference_id, token_count, author_name, author_id, user_id, role, message_content, timestamp';
// sqlite gives NULL for missing optional values, which the rest of the code expects as undefined
function toConversationMessage(row: any): ConversationMessageTable {
  return { ...row, reference_id: row.reference_id ?? undefined, user_id: row.user_id ?? undefined };
}
function getConversationMessages(conversation_id: string): ConversationMessageTable[] {
  // NOTE: Ordered by timestamp for prompt feeding
  return db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM ConversationMessage WHERE conversation_id = ? ORDER BY timestamp ASC`)
    .all(conversation_id).map(toConversationMessage);
}
// a snowflake, rather than a placeholder author like 'heartbeat'
const DISCORD_ID_PATTERN = /^\d{17,20}$/;
function insertConversationMessage(message: ConversationMessageTable): void {
  // a discord author without a user_id given gets one, with the name it was saved under
  const userID = message.user_id
    ?? (DISCORD_ID_PATTERN.test(message.author_id) ? upsertDiscordUser({ id: message.author_id, displayName: message.author_name }) : undefined);
  db.prepare(`INSERT OR IGNORE INTO ConversationMessage
    (conversation_id, message_id, reference_id, token_count, author_name, author_id, user_id, role, message_content, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      message.conversation_id,
      message.message_id,
      message.reference_id ?? null,
      message.token_count ?? null,
      message.author_name,
      message.author_id,
      userID ?? null,
      message.role,
      message.message_content,
      message.timestamp,
    );
}
// in one transaction, since a conversation's messages are embedded all at once
const setConversationMessageEmbeddings = db.transaction((embeddings: { conversation_id: string, message_id: string, embedding: number[] }[]) => {
  const update = db.prepare('UPDATE ConversationMessage SET embedding = ? WHERE conversation_id = ? AND message_id = ?');
  embeddings.forEach((row) => update.run(toBlob(row.embedding), row.conversation_id, row.message_id));
});
/**
 * Past messages most similar to an embedding, from conversations whose source is one of source_ids, newest similarity first.
 * Only ones at least min similar are counted, and of those, only the top fraction (at least 1) is returned.
 * The similarity is computed by sqlite-vec, so no embedding leaves the database.
 *
 * Leaves out the given conversation's messages, and any message also in it (a new conversation's first messages can come from the last one).
 * A message saved in more than one past conversation is returned once, from where it's most similar
 */
function getSimilarConversationMessages(embedding: number[], source_ids: string[], conversation_id: string, min: number, top: number): SimilarMessage[] {
  if (source_ids.length === 0 || embedding.length === 0) return [];

  const columns = MESSAGE_COLUMNS.split(', ').map((column) => `m.${column}`).join(', ');
  return db.prepare(`
    WITH scored AS (
      SELECT ${columns}, c.source_id AS server_id, c.channel_id, 1 - vec_distance_cosine(m.embedding, ?) AS similarity
      FROM ConversationMessage m
      JOIN Conversation c ON c.conversation_id = m.conversation_id
      WHERE m.embedding IS NOT NULL
        AND m.conversation_id != ?
        AND m.message_id NOT IN (SELECT message_id FROM ConversationMessage WHERE conversation_id = ?)
        AND c.source_id IN (${source_ids.map(() => '?').join(', ')})
    ),
    passing AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY message_id ORDER BY similarity DESC) AS copy
      FROM scored
      WHERE similarity >= ?
    ),
    ranked AS (
      SELECT *, ROW_NUMBER() OVER (ORDER BY similarity DESC) AS position, COUNT(*) OVER () AS total
      FROM passing
      WHERE copy = 1
    )
    -- position <= ceil(total * top), with at least 1. written without ceil(), since sqlite's math functions are optional
    SELECT * FROM ranked
    WHERE position - 1 < MAX(1, total * ?)
    ORDER BY similarity DESC
  `).all(toBlob(embedding), conversation_id, conversation_id, ...source_ids, min, top).map((row: any) => {
    const { copy, position, total, ...message } = row;
    return { ...toConversationMessage(message), server_id: row.server_id ?? undefined, channel_id: row.channel_id ?? undefined, similarity: row.similarity };
  });
}
// ==================== ConversationFile ====================
// its message has to be saved first. they're deleted along with it
function insertConversationFile(file: ConversationFileTable): void {
  db.prepare('INSERT OR IGNORE INTO ConversationFile (conversation_id, message_id, url, name, kind, content, words) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(file.conversation_id, file.message_id, file.url, file.name, file.kind, file.content, file.words ?? null);
}
function getConversationFiles(conversation_id: string, message_id: string): ConversationFileTable[] {
  const files = db.prepare('SELECT * FROM ConversationFile WHERE conversation_id = ? AND message_id = ?').all(conversation_id, message_id) as ConversationFileTable[];
  return files.map((file) => ({ ...file, words: file.words ?? undefined }));
}

// NOTE: message ids are unique across a platform, so these two don't need the conversation
function isConversationMessage(message_id: string): boolean {
  return db.prepare('SELECT 1 FROM ConversationMessage WHERE message_id = ?').get(message_id) !== undefined;
}
// e.g. when a reply is switched to another version. does nothing if the message isn't saved
function updateConversationMessageContent(message_id: string, message_content: string, token_count: number): void {
  db.prepare('UPDATE ConversationMessage SET message_content = ?, token_count = ? WHERE message_id = ?').run(message_content, token_count, message_id);
}
function deleteConversationMessageByID(message_id: string): void {
  db.prepare('DELETE FROM ConversationMessage WHERE message_id = ?').run(message_id);
}
function deleteConversationMessage(conversation_id: string, message_id: string): void {
  db.prepare('DELETE FROM ConversationMessage WHERE conversation_id = ? AND message_id = ?').run(conversation_id, message_id);
}
function clearConversationMessages(conversation_id: string): void {
  db.prepare('DELETE FROM ConversationMessage WHERE conversation_id = ?').run(conversation_id);
}
// total size of the conversation's saved messages, as estimated when each was saved
function getConversationTokenCount(conversation_id: string): number {
  return (db.prepare('SELECT COALESCE(SUM(token_count), 0) AS total FROM ConversationMessage WHERE conversation_id = ?')
    .get(conversation_id) as { total: number }).total;
}

// ==================== ConversationSummary ====================
// every column but the embedding, which only sqlite reads (see getSimilarConversationSummaries), and is large
const SUMMARY_COLUMNS = 'conversation_id, source_id, summary, timestamp';
function toConversationSummary(row: any): ConversationSummaryTable {
  return {
    conversation_id: row.conversation_id,
    source_id: row.source_id,
    summary: row.summary,
    timestamp: row.timestamp,
    embedding: undefined,
  };
}
// NOTE: a conversation can have two summaries: its local one (`{server}#{channel}`), and the copy shared between servers (`main#{server}#{channel}`)
function getConversationSummary(conversation_id: string, source_id: string): ConversationSummaryTable | undefined {
  const summary = db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM ConversationSummary WHERE conversation_id = ? AND source_id = ?`).get(conversation_id, source_id);
  return summary ? toConversationSummary(summary) : undefined;
}
function getConversationSummaries(): ConversationSummaryTable[] {
  return db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM ConversationSummary ORDER BY timestamp ASC`).all().map(toConversationSummary);
}
/**
 * Every summary whose source_id is, or starts with, the given source. e.g.
 * `{server}` gets the server's local summaries, `main#{server}` its shared ones, and `main` every shared one
 */
function getConversationSummariesBySource(source_id: string): ConversationSummaryTable[] {
  // matches `{source_id}` exactly, or `{source_id}#...`. substr instead of LIKE, so '_' and '%' in post paths aren't wildcards
  return db.prepare(`
    SELECT ${SUMMARY_COLUMNS} FROM ConversationSummary
    WHERE source_id = ? OR substr(source_id, 1, length(?) + 1) = ? || ?
    ORDER BY timestamp ASC
  `).all(source_id, source_id, source_id, SOURCE_SEPARATOR).map(toConversationSummary);
}

/**
 * A `context` CTE of the summaries from any of the given servers, local (`{server}`, `{server}#...`) or shared (`main#{server}`, `main#{server}#...`),
 * leaving out one conversation's. One row per conversation: the local copy when there are both, since it has every message.
 * Returned with its parameters, which come before any of the query's own
 */
function contextSummariesCTE(server_ids: string[], exclude_conversation_id: string | undefined): { sql: string, params: unknown[] } {
  const sharedPrefix = `${MAIN_SOURCE}${SOURCE_SEPARATOR}`;
  const sources = server_ids.flatMap((id) => [id, `${sharedPrefix}${id}`]);
  // substr instead of LIKE, so '_' and '%' in post paths aren't wildcards
  const matches = sources.map(() => '(source_id = ? OR substr(source_id, 1, length(?) + 1) = ? || ?)').join(' OR ');
  return {
    sql: `
      WITH copies AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY conversation_id
          ORDER BY substr(source_id, 1, length(?)) = ? -- local (0) before shared (1)
        ) AS copy
        FROM ConversationSummary
        WHERE (${matches}) AND conversation_id IS NOT ?
      ),
      context AS (SELECT * FROM copies WHERE copy = 1)`,
    params: [sharedPrefix, sharedPrefix, ...sources.flatMap((source) => [source, source, source, SOURCE_SEPARATOR]), exclude_conversation_id ?? null],
  };
}
// every summary from the given servers (see contextSummariesCTE), in chronological order
function getConversationSummariesBySources(server_ids: string[], exclude_conversation_id?: string): ConversationSummaryTable[] {
  if (server_ids.length === 0) return [];
  const { sql, params } = contextSummariesCTE(server_ids, exclude_conversation_id);
  return db.prepare(`${sql} SELECT ${SUMMARY_COLUMNS} FROM context ORDER BY timestamp ASC`).all(...params).map(toConversationSummary);
}
// the n most recent summaries from the given servers (see contextSummariesCTE), newest first
function getLatestConversationSummaries(server_ids: string[], exclude_conversation_id: string | undefined, n: number): ConversationSummaryTable[] {
  if (server_ids.length === 0 || n <= 0) return [];
  const { sql, params } = contextSummariesCTE(server_ids, exclude_conversation_id);
  return db.prepare(`${sql} SELECT ${SUMMARY_COLUMNS} FROM context ORDER BY timestamp DESC LIMIT ?`).all(...params, n).map(toConversationSummary);
}
/**
 * The k summaries from the given servers (see contextSummariesCTE) most similar to an embedding, at least min similar, most similar first.
 * The local copy is picked before scoring, so a shared copy never stands in for it. Leaves out the conversations in exclude_ids.
 * The similarity is computed by sqlite-vec, so no embedding leaves the database
 */
function getSimilarConversationSummaries(embedding: number[], server_ids: string[], exclude_conversation_id: string | undefined, exclude_ids: string[], min: number, k: number): ConversationSummaryTable[] {
  if (server_ids.length === 0 || embedding.length === 0 || k <= 0) return [];
  const { sql, params } = contextSummariesCTE(server_ids, exclude_conversation_id);
  return db.prepare(`${sql}
    SELECT ${SUMMARY_COLUMNS} FROM (
      SELECT *, 1 - vec_distance_cosine(embedding, ?) AS similarity
      FROM context
      WHERE embedding IS NOT NULL
        ${exclude_ids.length > 0 ? `AND conversation_id NOT IN (${exclude_ids.map(() => '?').join(', ')})` : ''}
    )
    WHERE similarity >= ?
    ORDER BY similarity DESC
    LIMIT ?
  `).all(...params, toBlob(embedding), ...exclude_ids, min, k).map(toConversationSummary);
}
function upsertConversationSummary(summary: ConversationSummaryTable): void {
  db.prepare(`
    INSERT INTO ConversationSummary (conversation_id, source_id, summary, timestamp, embedding)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(conversation_id, source_id) DO UPDATE SET
      summary = excluded.summary,
      timestamp = excluded.timestamp,
      embedding = COALESCE(excluded.embedding, embedding) -- reads don't load it, so an upsert without one keeps the old one
  `).run(summary.conversation_id, summary.source_id, summary.summary, summary.timestamp, toBlob(summary.embedding) ?? null);
}
function deleteConversationSummary(conversation_id: string, source_id: string): void {
  db.prepare('DELETE FROM ConversationSummary WHERE conversation_id = ? AND source_id = ?').run(conversation_id, source_id);
}

// ==================== ConversationToolResult ====================
function getConversationToolResults(conversation_id: string): ConversationToolResultTable[] {
  // NOTE: Ordered by timestamp for prompt feeding
  // NOTE: every result, including discarded ones. what the model and summaries see goes through getVisibleToolResults
  return (db.prepare('SELECT * FROM ConversationToolResult WHERE conversation_id = ? ORDER BY timestamp ASC, rowid ASC')
    .all(conversation_id) as ConversationToolResultTable[])
    .map((result) => ({ ...result, dirty: Boolean(result.dirty), discarded: result.discarded ?? undefined, input: result.input ?? undefined, digest: result.digest ?? undefined }));
}
function insertConversationToolResult(toolResult: ConversationToolResultTable): void {
  db.prepare('INSERT OR IGNORE INTO ConversationToolResult (conversation_id, tool_name, tool_call_id, timestamp, output, dirty, discarded, input) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(toolResult.conversation_id, toolResult.tool_name, toolResult.tool_call_id, toolResult.timestamp, toolResult.output, toolResult.dirty ? 1 : 0, toolResult.discarded ?? null, toolResult.input ?? null);
}
function setToolResultDigests(digests: { tool_call_id: string, digest: string }[]): void {
  const update = db.prepare('UPDATE ConversationToolResult SET digest = ? WHERE tool_call_id = ?');
  db.transaction(() => digests.forEach(({ tool_call_id: id, digest }) => update.run(digest, id)))();
}
// marks results as no longer part of the reply on screen, or (with undefined) as part of it again
function setToolResultsDiscarded(tool_call_ids: string[], discarded: ToolResultDiscard | undefined): void {
  const update = db.prepare('UPDATE ConversationToolResult SET discarded = ? WHERE tool_call_id = ?');
  db.transaction(() => tool_call_ids.forEach((id) => update.run(discarded ?? null, id)))();
}
function clearConversationToolResults(conversation_id: string): void {
  db.prepare('DELETE FROM ConversationToolResult WHERE conversation_id = ?').run(conversation_id);
}

// ==================== Index ====================
// next unused reference number in a conversation's index. Reads the number out of each shorthand, so '[@3]', '@3', and '3' all count as 3
function getNextRef(table: 'IndexUser' | 'IndexMessage' | 'IndexChannel' | 'IndexRole', conversation_id: string): number {
  const refs = db.prepare(`SELECT shorthand FROM ${table} WHERE conversation_id = ?`).all(conversation_id) as { shorthand: string }[];

  // highest + 1, rather than the row count, so a deleted row's number never gets handed out twice
  return refs.reduce((next, ref) => {
    const refNumber = Number(ref.shorthand.match(/\d+/)?.[0] ?? -1);
    return refNumber >= next ? refNumber + 1 : next;
  }, 1); // starts from 1. 0 is reserved for referenced messages
}

// ==================== IndexUser ====================
function getNextUserRef(conversation_id: string): number {
  return getNextRef('IndexUser', conversation_id);
}
function getIndexUser(conversation_id: string, user_id: string): IndexUserTable | undefined {
  return db.prepare('SELECT * FROM IndexUser WHERE conversation_id = ? AND user_id = ?')
    .get(conversation_id, user_id) as IndexUserTable | undefined;
}
function getIndexUsers(conversation_id: string): IndexUserTable[] {
  return db.prepare('SELECT * FROM IndexUser WHERE conversation_id = ?').all(conversation_id) as IndexUserTable[];
}
function insertIndexUser(indexUser: IndexUserTable): void {
  db.prepare('INSERT OR IGNORE INTO IndexUser (conversation_id, user_id, shorthand) VALUES (?, ?, ?)')
    .run(indexUser.conversation_id, indexUser.user_id, indexUser.shorthand);
}
// resolves a user's shorthand (as given to the chatbot) back to its user id
function resolveUserRef(conversation_id: string, user_ref: string): string | undefined {
  const indexUser = db.prepare('SELECT user_id FROM IndexUser WHERE conversation_id = ? AND shorthand = ?')
    .get(conversation_id, user_ref) as { user_id: string } | undefined;
  return indexUser?.user_id;
}
function deleteIndexUser(conversation_id: string, user_id: string): void {
  db.prepare('DELETE FROM IndexUser WHERE conversation_id = ? AND user_id = ?').run(conversation_id, user_id);
}

// ==================== IndexMessage ====================
function getNextMessageRef(conversation_id: string): number {
  return getNextRef('IndexMessage', conversation_id);
}
function getIndexMessage(conversation_id: string, message_id: string): IndexMessageTable | undefined {
  return db.prepare('SELECT * FROM IndexMessage WHERE conversation_id = ? AND message_id = ?')
    .get(conversation_id, message_id) as IndexMessageTable | undefined;
}
function getIndexMessages(conversation_id: string): IndexMessageTable[] {
  return db.prepare('SELECT * FROM IndexMessage WHERE conversation_id = ?').all(conversation_id) as IndexMessageTable[];
}
function insertIndexMessage(indexMessage: IndexMessageTable): void {
  db.prepare('INSERT OR IGNORE INTO IndexMessage (conversation_id, message_id, shorthand) VALUES (?, ?, ?)')
    .run(indexMessage.conversation_id, indexMessage.message_id, indexMessage.shorthand);
}
// resolves a message's shorthand (as given to the chatbot) back to its message id
function resolveMessageRef(conversation_id: string, message_ref: string): string | undefined {
  const indexMessage = db.prepare('SELECT message_id FROM IndexMessage WHERE conversation_id = ? AND shorthand = ?')
    .get(conversation_id, message_ref) as { message_id: string } | undefined;
  return indexMessage?.message_id;
}
function deleteIndexMessage(conversation_id: string, message_id: string): void {
  db.prepare('DELETE FROM IndexMessage WHERE conversation_id = ? AND message_id = ?').run(conversation_id, message_id);
}

// ==================== IndexChannel ====================
function getNextChannelRef(conversation_id: string): number {
  return getNextRef('IndexChannel', conversation_id);
}
function getIndexChannel(conversation_id: string, channel_id: string): IndexChannelTable | undefined {
  return db.prepare('SELECT * FROM IndexChannel WHERE conversation_id = ? AND channel_id = ?')
    .get(conversation_id, channel_id) as IndexChannelTable | undefined;
}
function getIndexChannels(conversation_id: string): IndexChannelTable[] {
  return db.prepare('SELECT * FROM IndexChannel WHERE conversation_id = ?').all(conversation_id) as IndexChannelTable[];
}
function insertIndexChannel(indexChannel: IndexChannelTable): void {
  db.prepare('INSERT OR IGNORE INTO IndexChannel (conversation_id, channel_id, shorthand) VALUES (?, ?, ?)')
    .run(indexChannel.conversation_id, indexChannel.channel_id, indexChannel.shorthand);
}
// resolves a channel's shorthand (as given to the chatbot) back to its channel id
function resolveChannelRef(conversation_id: string, channel_ref: string): string | undefined {
  // [#0] is reserved for the channel the conversation takes place in, which isn't stored in the index
  if (channel_ref === '[#0]') return getConversation(conversation_id)?.channel_id ?? undefined;

  const indexChannel = db.prepare('SELECT channel_id FROM IndexChannel WHERE conversation_id = ? AND shorthand = ?')
    .get(conversation_id, channel_ref) as { channel_id: string } | undefined;
  return indexChannel?.channel_id;
}
function deleteIndexChannel(conversation_id: string, channel_id: string): void {
  db.prepare('DELETE FROM IndexChannel WHERE conversation_id = ? AND channel_id = ?').run(conversation_id, channel_id);
}

// ==================== IndexRole ====================
function getNextRoleRef(conversation_id: string): number {
  return getNextRef('IndexRole', conversation_id);
}
function getIndexRole(conversation_id: string, role_id: string): IndexRoleTable | undefined {
  return db.prepare('SELECT * FROM IndexRole WHERE conversation_id = ? AND role_id = ?')
    .get(conversation_id, role_id) as IndexRoleTable | undefined;
}
function getIndexRoles(conversation_id: string): IndexRoleTable[] {
  return db.prepare('SELECT * FROM IndexRole WHERE conversation_id = ?').all(conversation_id) as IndexRoleTable[];
}
function insertIndexRole(indexRole: IndexRoleTable): void {
  db.prepare('INSERT OR IGNORE INTO IndexRole (conversation_id, role_id, shorthand) VALUES (?, ?, ?)')
    .run(indexRole.conversation_id, indexRole.role_id, indexRole.shorthand);
}
// resolves a role's shorthand (as given to the chatbot) back to its role id
function resolveRoleRef(conversation_id: string, role_ref: string): string | undefined {
  const indexRole = db.prepare('SELECT role_id FROM IndexRole WHERE conversation_id = ? AND shorthand = ?')
    .get(conversation_id, role_ref) as { role_id: string } | undefined;
  return indexRole?.role_id;
}
function deleteIndexRole(conversation_id: string, role_id: string): void {
  db.prepare('DELETE FROM IndexRole WHERE conversation_id = ? AND role_id = ?').run(conversation_id, role_id);
}

// ==================== HeartBoard ====================
function getHeartBoard(server_id: Snowflake, board_name: string): HeartBoardTable | undefined {
  return db.prepare('SELECT * FROM HeartBoard WHERE server_id = ? AND board_name = ?')
    .get(server_id, board_name) as HeartBoardTable | undefined;
}
function getHeartBoardsByServer(server_id: Snowflake): HeartBoardTable[] {
  return db.prepare('SELECT * FROM HeartBoard WHERE server_id = ?').all(server_id) as HeartBoardTable[];
}
function getHeartBoardsByEmoji(server_id: Snowflake, emoji: string): HeartBoardTable[] {
  return db.prepare(`
    SELECT HeartBoard.* FROM HeartBoard
    JOIN HeartBoardEmoji ON HeartBoard.server_id = HeartBoardEmoji.server_id
                        AND HeartBoard.board_name = HeartBoardEmoji.board_name
    WHERE HeartBoard.server_id = ? AND HeartBoardEmoji.emoji = ?
  `).all(server_id, emoji) as HeartBoardTable[];
}
function insertHeartBoard(board: HeartBoardTable): void {
  db.prepare('INSERT INTO HeartBoard (server_id, board_name, enabled, deny_author, threshold, output_channel) VALUES (?, ?, ?, ?, ?, ?)')
    .run(board.server_id, board.board_name, board.enabled ? 1 : 0, board.deny_author ? 1 : 0, board.threshold, board.output_channel);
}
function updateHeartBoard(board: HeartBoardTable): void {
  db.prepare(`UPDATE HeartBoard SET enabled = ?, deny_author = ?, threshold = ?, output_channel = ?
    WHERE server_id = ? AND board_name = ?`)
    .run(board.enabled ? 1 : 0, board.deny_author ? 1 : 0, board.threshold, board.output_channel, board.server_id, board.board_name);
}
function deleteHeartBoard(server_id: Snowflake, board_name: string): void {
  db.prepare('DELETE FROM HeartBoard WHERE server_id = ? AND board_name = ?').run(server_id, board_name);
}

// ==================== HeartBoardEmoji ====================
function getHeartBoardEmojis(server_id: Snowflake, board_name: string): HeartBoardEmojiTable[] {
  return db.prepare('SELECT * FROM HeartBoardEmoji WHERE server_id = ? AND board_name = ?')
    .all(server_id, board_name) as HeartBoardEmojiTable[];
}
function insertHeartBoardEmoji(emoji: HeartBoardEmojiTable): void {
  db.prepare('INSERT OR IGNORE INTO HeartBoardEmoji (server_id, board_name, emoji) VALUES (?, ?, ?)')
    .run(emoji.server_id, emoji.board_name, emoji.emoji);
}
function deleteHeartBoardEmoji(server_id: Snowflake, board_name: string, emoji: string): void {
  db.prepare('DELETE FROM HeartBoardEmoji WHERE server_id = ? AND board_name = ? AND emoji = ?')
    .run(server_id, board_name, emoji);
}
function deleteAllHeartBoardEmojis(server_id: Snowflake, board_name: string): void {
  db.prepare('DELETE FROM HeartBoardEmoji WHERE server_id = ? AND board_name = ?').run(server_id, board_name);
}

// ==================== HeartBoardMessage ====================
function getHeartBoardMessage(server_id: Snowflake, board_name: string, message_id: Snowflake): HeartBoardMessageTable | undefined {
  return db.prepare('SELECT * FROM HeartBoardMessage WHERE server_id = ? AND board_name = ? AND message_id = ?')
    .get(server_id, board_name, message_id) as HeartBoardMessageTable | undefined;
}
function getHeartBoardMessagesByServer(server_id: Snowflake): HeartBoardMessageTable[] {
  return db.prepare('SELECT * FROM HeartBoardMessage WHERE server_id = ?').all(server_id) as HeartBoardMessageTable[];
}
function getEmbedMessagesByBoard(server_id: Snowflake, board_name: string): string[] {
  return db.prepare('SELECT embed_id FROM HeartBoardMessage WHERE server_id = ? AND board_name = ?')
    .all(server_id, board_name) as string[];
}
function insertHeartBoardMessage(msg: HeartBoardMessageTable): void {
  db.prepare('INSERT OR IGNORE INTO HeartBoardMessage (server_id, board_name, message_id, total_emojis, channel_id, embed_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(msg.server_id, msg.board_name, msg.message_id, msg.total_emojis, msg.channel_id, msg.embed_id);
}
function updateHeartBoardMessage(msg: HeartBoardMessageTable): void {
  db.prepare('UPDATE HeartBoardMessage SET total_emojis = ? WHERE server_id = ? AND board_name = ? AND message_id = ?')
    .run(msg.total_emojis, msg.server_id, msg.board_name, msg.message_id);
}
function deleteHeartBoardMessage(server_id: Snowflake, board_name: string, message_id: Snowflake): void {
  db.prepare('DELETE FROM HeartBoardMessage WHERE server_id = ? AND board_name = ? AND message_id = ?')
    .run(server_id, board_name, message_id);
}
function isEmbedMessage(message_id: Snowflake): boolean {
  const row = db.prepare('SELECT 1 FROM HeartBoardMessage WHERE embed_id = ?')
    .get(message_id);
  return row !== undefined;
}

// ==================== VoicePing ====================
function getVoicePing(server_id: Snowflake, voiceping_name: string): VoicePingTable | undefined {
  return db.prepare('SELECT * FROM VoicePing WHERE server_id = ? AND voiceping_name = ?')
    .get(server_id, voiceping_name) as VoicePingTable | undefined;
}
function getVoicePingsByServer(server_id: Snowflake): VoicePingTable[] {
  return db.prepare('SELECT * FROM VoicePing WHERE server_id = ?').all(server_id) as VoicePingTable[];
}
function insertVoicePing(ping: VoicePingTable): void {
  db.prepare('INSERT INTO VoicePing (server_id, voiceping_name, enabled, message_template, output_channel) VALUES (?, ?, ?, ?, ?)')
    .run(ping.server_id, ping.voiceping_name, ping.enabled ? 1 : 0, ping.message_template, ping.output_channel);
}
function updateVoicePing(ping: VoicePingTable): void {
  db.prepare('UPDATE VoicePing SET message_template = ?, enabled = ?, output_channel = ? WHERE server_id = ? AND voiceping_name = ?')
    .run(ping.message_template, ping.enabled ? 1 : 0, ping.output_channel, ping.server_id, ping.voiceping_name);
}
function deleteVoicePing(server_id: Snowflake, voiceping_name: string): void {
  db.prepare('DELETE FROM VoicePing WHERE server_id = ? AND voiceping_name = ?').run(server_id, voiceping_name);
}

// ==================== VoicePingInput ====================
function getVoicePingInputs(server_id: Snowflake, voiceping_name: string): VoicePingInputTable[] {
  return db.prepare('SELECT * FROM VoicePingInput WHERE server_id = ? AND voiceping_name = ?')
    .all(server_id, voiceping_name) as VoicePingInputTable[];
}
function insertVoicePingInput(input: VoicePingInputTable): void {
  db.prepare('INSERT OR IGNORE INTO VoicePingInput (server_id, voiceping_name, channel_id) VALUES (?, ?, ?)')
    .run(input.server_id, input.voiceping_name, input.channel_id);
}
function deleteAllVoicePingInputs(server_id: Snowflake, voiceping_name: string): void {
  db.prepare('DELETE FROM VoicePingInput WHERE server_id = ? AND voiceping_name = ?')
    .run(server_id, voiceping_name);
}
function deleteVoicePingInput(server_id: Snowflake, voiceping_name: string, channel_id: Snowflake): void {
  db.prepare('DELETE FROM VoicePingInput WHERE server_id = ? AND voiceping_name = ? AND channel_id = ?')
    .run(server_id, voiceping_name, channel_id);
}

// ==================== AutomaticResponse ====================
function getAutomaticResponse(server_id: Snowflake, name: string): AutomaticResponseTable | undefined {
  return db.prepare('SELECT * FROM AutomaticResponse WHERE server_id = ? AND name = ?')
    .get(server_id, name) as AutomaticResponseTable | undefined;
}
function getAutomaticResponsesByServer(server_id: Snowflake): AutomaticResponseTable[] {
  return db.prepare('SELECT * FROM AutomaticResponse WHERE server_id = ?').all(server_id) as AutomaticResponseTable[];
}
function insertAutomaticResponse(response: AutomaticResponseTable): void {
  db.prepare('INSERT OR IGNORE INTO AutomaticResponse (server_id, name, enabled, activation_regex, capture_regex, output_template) VALUES (?, ?, ?, ?, ?, ?)')
    .run(response.server_id, response.name, response.enabled ? 1 : 0, response.activation_regex, response.capture_regex, response.output_template);
}
function updateAutomaticResponse(response: AutomaticResponseTable): void {
  db.prepare('UPDATE AutomaticResponse SET enabled = ?, activation_regex = ?, capture_regex = ?, output_template = ? WHERE server_id = ? AND name = ?')
    .run(response.enabled ? 1 : 0, response.activation_regex, response.capture_regex, response.output_template, response.server_id, response.name);
}
function deleteAutomaticResponse(server_id: Snowflake, name: string): void {
  db.prepare('DELETE FROM AutomaticResponse WHERE server_id = ? AND name = ?').run(server_id, name);
}
function addResponseMessage(server_id: Snowflake, message_id: Snowflake): void {
  db.prepare('INSERT INTO ResponseMessage (server_id, message_id) VALUES (?, ?)').run(server_id, message_id);
}
function isResponseMessage(server_id: Snowflake, message_id: Snowflake): boolean {
  return db.prepare('SELECT 1 FROM ResponseMessage WHERE server_id = ? AND message_id = ?').get(server_id, message_id) !== undefined;
}
function deleteResponseMessage(server_id: Snowflake, message_id: Snowflake): void {
  db.prepare('DELETE FROM ResponseMessage WHERE server_id = ? AND message_id = ?').run(server_id, message_id);
}

// ==================== Counter ====================
// NOTE: counter names are case-insensitive
function getCounter(server_id: Snowflake, counter_name: string): CounterTable | undefined {
  return db.prepare('SELECT * FROM Counter WHERE server_id = ? AND counter_name = ?').get(server_id, counter_name) as CounterTable | undefined;
}
function getCountersByServer(server_id: Snowflake): CounterTable[] {
  return db.prepare('SELECT * FROM Counter WHERE server_id = ? ORDER BY counter_name ASC').all(server_id) as CounterTable[];
}
function insertCounter(counter: CounterTable): void {
  db.prepare('INSERT INTO Counter (server_id, counter_name, value) VALUES (?, ?, ?)').run(counter.server_id, counter.counter_name, counter.value);
}
function setCounterValue(server_id: Snowflake, counter_name: string, value: number): void {
  db.prepare('UPDATE Counter SET value = ? WHERE server_id = ? AND counter_name = ?').run(value, server_id, counter_name);
}
// adds in a single statement, so simultaneous uses can't overwrite each other. Returns the new value, or undefined if there's no counter
function incrementCounter(server_id: Snowflake, counter_name: string, amount: number): number | undefined {
  const row = db.prepare('UPDATE Counter SET value = value + ? WHERE server_id = ? AND counter_name = ? RETURNING value')
    .get(amount, server_id, counter_name) as { value: number } | undefined;
  return row?.value;
}
function deleteCounter(server_id: Snowflake, counter_name: string): void {
  db.prepare('DELETE FROM Counter WHERE server_id = ? AND counter_name = ?').run(server_id, counter_name);
}

// ==================== Reminder ====================
function getReminder(server_id: Snowflake, reminder_name: string): ReminderTable {
  return db.prepare('SELECT * FROM Reminder WHERE server_id = ? AND reminder_name = ?').get(server_id, reminder_name) as ReminderTable;
}
function getRemindersByServer(server_id: Snowflake): ReminderTable[] {
  return db.prepare('SELECT * FROM Reminder WHERE server_id = ?').all(server_id) as ReminderTable[];
}
function addReminder(reminder: ReminderTable): void {
  db.prepare('INSERT INTO Reminder (server_id, channel_id, reminder_name, repeats, cron_schedule, message_content) VALUES (?, ?, ?, ?, ?, ?)')
    .run(reminder.server_id, reminder.channel_id, reminder.reminder_name, reminder.repeats ? 1 : 0, reminder.cron_schedule, reminder.message_content);
}
function updateReminder(reminder: ReminderTable): void {
  db.prepare('UPDATE Reminder SET channel_id = ?, repeats = ?, cron_schedule = ?, message_content = ? WHERE server_id = ? AND reminder_name = ?')
    .run(reminder.channel_id, reminder.repeats ? 1 : 0, reminder.cron_schedule, reminder.message_content, reminder.server_id, reminder.reminder_name);
}
function deleteReminder(reminder: ReminderTable) {
  // find task with name and delete it
  const tasks = cron.getTasks();
  tasks.forEach((task) => {
    if (task.name === `${reminder.server_id}${reminder.reminder_name}`) {
      task.destroy();
    }
  });

  db.prepare('DELETE FROM Reminder WHERE server_id = ? AND reminder_name = ?').run(reminder.server_id, reminder.reminder_name);
}

// ==================== Heartbeat ====================
function getHeartbeat(server_id: Snowflake, heartbeat_name: string): HeartbeatTable | undefined {
  return db.prepare('SELECT * FROM Heartbeat WHERE server_id = ? AND heartbeat_name = ?').get(server_id, heartbeat_name) as HeartbeatTable | undefined;
}
function getHeartbeatsByServer(server_id: Snowflake): HeartbeatTable[] {
  return db.prepare('SELECT * FROM Heartbeat WHERE server_id = ?').all(server_id) as HeartbeatTable[];
}
function insertHeartbeat(heartbeat: HeartbeatTable): void {
  db.prepare('INSERT INTO Heartbeat (server_id, heartbeat_name, channel_id, created_by, repeats, silent, cron_schedule, prompt, context) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(heartbeat.server_id, heartbeat.heartbeat_name, heartbeat.channel_id, heartbeat.created_by, heartbeat.repeats ? 1 : 0, heartbeat.silent ? 1 : 0, heartbeat.cron_schedule, heartbeat.prompt, heartbeat.context ?? null);
}
function updateHeartbeat(heartbeat: HeartbeatTable): void {
  db.prepare('UPDATE Heartbeat SET channel_id = ?, repeats = ?, silent = ?, cron_schedule = ?, prompt = ?, context = ? WHERE server_id = ? AND heartbeat_name = ?')
    .run(heartbeat.channel_id, heartbeat.repeats ? 1 : 0, heartbeat.silent ? 1 : 0, heartbeat.cron_schedule, heartbeat.prompt, heartbeat.context ?? null, heartbeat.server_id, heartbeat.heartbeat_name);
}
// only the row. removeHeartbeat in chatbot/heartbeat.ts also stops its cron task
function deleteHeartbeat(server_id: Snowflake, heartbeat_name: string): void {
  db.prepare('DELETE FROM Heartbeat WHERE server_id = ? AND heartbeat_name = ?').run(server_id, heartbeat_name);
}

// ==================== Server ====================
function getServer(server_id: Snowflake): ServerTable | undefined {
  return db.prepare('SELECT * FROM Server WHERE server_id = ?').get(server_id) as ServerTable | undefined;
}
function insertServer(server_id: Snowflake): void {
  db.prepare('INSERT OR IGNORE INTO Server (server_id) VALUES (?)').run(server_id);
}
// a DM with the bot, as a server of its own, keyed by its owner's user id
function insertDMServer(user_id: Snowflake): void {
  db.prepare('INSERT INTO Server (server_id, dm_user_id) VALUES (?, ?) ON CONFLICT(server_id) DO UPDATE SET dm_user_id = excluded.dm_user_id').run(user_id, user_id);
}
function getDMServers(): ServerTable[] {
  return db.prepare('SELECT * FROM Server WHERE dm_user_id IS NOT NULL').all() as ServerTable[];
}
function deleteServer(server_id: Snowflake): void {
  db.prepare('DELETE FROM Server WHERE server_id = ?').run(server_id);
}

// for migrations that add columns, since a fresh database already has them from schema.sql
function hasColumn(table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((info) => info.name === column);
}
// for old migrations on tables that newer databases no longer have
function hasTable(table: string): boolean {
  return db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = ?').get(table) !== undefined;
}

const updateDatabase = db.transaction(() => {
  const currentVersion = (db.pragma('user_version', { simple: true }) as number);
  if (!currentVersion || currentVersion < 0) {
    const configData: ConfigData = JSON.parse(readFileSync(configPath, { encoding: 'utf-8' }));
    const data: ServerData[] = JSON.parse(readFileSync(dataPath, { encoding: 'utf-8' })).servers;
    configData.servers.forEach((server) => {
      const serverID = server.id;
      insertServer(serverID);

      const serverConfig: ServerConfig = configData.servers.filter((cd) => cd.id === serverID)[0];
      const serverData: ServerData = data.filter((d) => d.id === serverID)[0];

      if (!serverConfig || !serverData) return;

      serverConfig.serverResponses.forEach((response) => {
        const existingServerResponse = getAutomaticResponse(serverID, response.name);
        if (existingServerResponse) return;

        insertAutomaticResponse({
          server_id: serverID,
          name: response.name,
          enabled: response.enabled,
          activation_regex: response.activationRegex,
          capture_regex: response.captureRegex ?? '*',
          output_template: response.outputTemplateString,
        });
      });

      const existingDefaultHeartboard = getHeartBoard(serverID, 'legacy-heartboard');
      if (!existingDefaultHeartboard) {
        const board = serverConfig.heartBoard;

        insertHeartBoard({
          server_id: serverID,
          board_name: 'legacy-heartboard',
          enabled: board.enabled,
          deny_author: board.denyAuthor,
          threshold: board.thresholdNumber,
          output_channel: board.outputChannel,
        });

        board.emojis.forEach((emoji) => {
          insertHeartBoardEmoji({
            server_id: serverID,
            board_name: 'legacy-heartboard',
            emoji,
          });
        });

        serverData.heartBoardMessages.forEach((hbm) => insertHeartBoardMessage({
          server_id: serverID,
          board_name: 'legacy-heartboard',
          channel_id: hbm.channelID,
          embed_id: hbm.embedMessageID,
          message_id: hbm.messageID,
          total_emojis: -1,
        }));
      }

      const existingDefaultVoiceping = getVoicePing(serverID, 'legacy-voiceping');
      if (!existingDefaultVoiceping) {
        const ping = serverConfig.voicePing;

        insertVoicePing({
          server_id: serverID,
          voiceping_name: 'legacy-voiceping',
          enabled: ping.enabled,
          message_template: ping.voicePingMessage,
          output_channel: ping.outputChannel,
        });

        ping.inputChannels.forEach((inputChannel) => insertVoicePingInput({
          server_id: serverID,
          voiceping_name: 'legacy-voiceping',
          channel_id: inputChannel,
        }));
      }

      // chatbot's data can be deleted. it's not as important as other data
      db.pragma('user_version = 1');
    });
  }
  if (currentVersion < 2) {
    db.prepare('ALTER TABLE Chatbot ADD COLUMN chatbot_prompt TEXT').run();
    db.prepare('DROP TABLE IF EXISTS ChatbotShortTermMemory').run(); // IF EXISTS, since the old memory tables were later removed entirely
    db.exec(schema);
    // empty personas used to be filled with a copy of SYSTEM.md here. version 5 cleared those copies again, so it's skipped
    db.pragma('user_version = 2');
  }
  if (currentVersion < 3) {
    db.prepare('ALTER TABLE Chatbot ADD COLUMN tools_enabled BOOLEAN').run();
    db.prepare('UPDATE Chatbot SET tools_enabled = 0').run();

    db.pragma('user_version = 3');
  }
  if (currentVersion < 4) {
    if (hasTable('ChatbotShortTermMemory')) db.prepare('ALTER TABLE ChatbotShortTermMemory ADD COLUMN embedding BLOB').run(); // gone in newer databases
    db.pragma('user_version = 4');
  }
  if (currentVersion < 5) {
    // columns are checked first, since a fresh database already has them from schema.sql
    if (!hasColumn('Chatbot', 'detached')) {
      db.prepare('ALTER TABLE Chatbot ADD COLUMN detached BOOLEAN').run();
      db.prepare('UPDATE Chatbot SET detached = 0').run();
    }
    if (!hasColumn('Chatbot', 'system_prompt_override')) {
      db.prepare('ALTER TABLE Chatbot ADD COLUMN system_prompt_override TEXT').run();
    }
    if (!hasColumn('ChatbotSubscriber', 'cross_server')) {
      db.prepare('ALTER TABLE ChatbotSubscriber ADD COLUMN cross_server BOOLEAN').run();
      db.prepare('UPDATE ChatbotSubscriber SET cross_server = 0').run();
    }

    // summaries are now keyed by (conversation_id, source_id), so a conversation can have a local and a shared copy.
    // sqlite can't change a primary key, so rebuild the table. existing summaries become local ones
    const summaryKeyColumns = (db.prepare('PRAGMA table_info(ConversationSummary)').all() as { pk: number }[]).filter((info) => info.pk > 0).length;
    if (summaryKeyColumns < 2) {
      db.exec(`
        CREATE TABLE ConversationSummary_new(
          conversation_id VARCHAR(50) NOT NULL REFERENCES Conversation(conversation_id) ON DELETE CASCADE,
          source_id VARCHAR(100) NOT NULL,
          summary TEXT,
          timestamp INTEGER,
          embedding BLOB,

          PRIMARY KEY (conversation_id, source_id)
        );
        INSERT INTO ConversationSummary_new (conversation_id, source_id, summary, timestamp, embedding)
          SELECT cs.conversation_id, c.source_id || COALESCE('${SOURCE_SEPARATOR}' || c.channel_id, ''), cs.summary, cs.timestamp, cs.embedding
          FROM ConversationSummary cs JOIN Conversation c ON c.conversation_id = cs.conversation_id
          WHERE c.source_id IS NOT NULL;
        DROP TABLE ConversationSummary;
        ALTER TABLE ConversationSummary_new RENAME TO ConversationSummary;
      `);
    }

    // personas used to start as a copy of SYSTEM.md, which is now its own layer. clear those copies, so it isn't given twice
    const basePrompt = getBaseSystemPrompt().trim();
    if (basePrompt) {
      db.prepare('UPDATE Chatbot SET chatbot_prompt = \'\' WHERE trim(chatbot_prompt) = ?').run(basePrompt);
    }

    db.pragma('user_version = 5');
  }
  if (currentVersion < 6) {
    if (!hasColumn('Chatbot', 'model')) {
      db.prepare('ALTER TABLE Chatbot ADD COLUMN model TEXT').run(); // empty, so every server keeps the default model
    }
    if (!hasColumn('Chatbot', 'reasoning_effort')) {
      db.prepare('ALTER TABLE Chatbot ADD COLUMN reasoning_effort TEXT').run(); // same, for the default effort
    }
    db.pragma('user_version = 6');
  }
  if (currentVersion < 7) {
    // the old long-term, short-term, and core memory system, replaced by conversations, summaries, and memories
    db.prepare('DROP TABLE IF EXISTS ChatbotLongTermMemory').run();
    db.prepare('DROP TABLE IF EXISTS ChatbotShortTermMemory').run();
    if (hasColumn('Chatbot', 'chatbot_core_memory')) db.prepare('ALTER TABLE Chatbot DROP COLUMN chatbot_core_memory').run();
    db.pragma('user_version = 7');
  }
  if (currentVersion < 8) {
    // Heartbeat was briefly created without it
    if (!hasColumn('Heartbeat', 'context')) db.prepare('ALTER TABLE Heartbeat ADD COLUMN context TEXT').run();
    db.pragma('user_version = 8');
  }
  if (currentVersion < 9) {
    if (!hasColumn('Heartbeat', 'silent')) db.prepare('ALTER TABLE Heartbeat ADD COLUMN silent BOOLEAN').run(); // empty, so every existing heartbeat keeps posting
    db.pragma('user_version = 9');
  }
  if (currentVersion < 10) {
    if (!hasColumn('Chatbot', 'temperature')) db.prepare('ALTER TABLE Chatbot ADD COLUMN temperature REAL').run(); // empty, so every server keeps the default temperature
    db.pragma('user_version = 10');
  }
  if (currentVersion < 11) {
    // empty, so every existing result counts as it always has: not dirty, and not discarded
    if (!hasColumn('ConversationToolResult', 'dirty')) db.prepare('ALTER TABLE ConversationToolResult ADD COLUMN dirty BOOLEAN').run();
    if (!hasColumn('ConversationToolResult', 'discarded')) db.prepare('ALTER TABLE ConversationToolResult ADD COLUMN discarded TEXT').run();
    db.pragma('user_version = 11');
  }
  if (currentVersion < 12) {
    // the minimum quantization setting was taken out. which providers are used is left to the openrouter key's own settings
    if (hasColumn('Chatbot', 'min_quantization')) db.prepare('ALTER TABLE Chatbot DROP COLUMN min_quantization').run();
    db.pragma('user_version = 12');
  }
  if (currentVersion < 13) {
    if (!hasColumn('Server', 'dm_user_id')) db.prepare('ALTER TABLE Server ADD COLUMN dm_user_id VARCHAR(20)').run(); // empty, so every existing server stays a server
    db.pragma('user_version = 13');
  }
  if (currentVersion < 14) {
    if (!hasColumn('Chatbot', 'disabled_tools')) db.prepare('ALTER TABLE Chatbot ADD COLUMN disabled_tools TEXT').run(); // empty, so every server keeps every tool
    db.pragma('user_version = 14');
  }
  if (currentVersion < 15) {
    // empty, so existing results are shown as they always were until they're compacted
    if (!hasColumn('ConversationToolResult', 'input')) db.prepare('ALTER TABLE ConversationToolResult ADD COLUMN input TEXT').run();
    if (!hasColumn('ConversationToolResult', 'digest')) db.prepare('ALTER TABLE ConversationToolResult ADD COLUMN digest TEXT').run();
    db.pragma('user_version = 15');
  }
  if (currentVersion < 16) {
    // empty, so every conversation waiting to be summarized gets its full attempts
    if (!hasColumn('Conversation', 'summary_attempts')) db.prepare('ALTER TABLE Conversation ADD COLUMN summary_attempts INTEGER').run();
    db.pragma('user_version = 16');
  }
  if (currentVersion < 17) {
    // the system prompt override and persona became prompt modules, so more can be added. a missing override is an empty
    // `system` module, which still uses SYSTEM.md. columns are checked first, since a fresh database never had them
    const systemColumn = hasColumn('Chatbot', 'system_prompt_override') ? 'system_prompt_override' : 'NULL';
    const personaColumn = hasColumn('Chatbot', 'chatbot_prompt') ? 'chatbot_prompt' : 'NULL';
    const chatbots = db.prepare(`SELECT server_id, ${systemColumn} AS system_prompt, ${personaColumn} AS persona FROM Chatbot`).all() as { server_id: Snowflake, system_prompt: string | null, persona: string | null }[];
    const insert = db.prepare('INSERT OR IGNORE INTO ChatbotPrompt (server_id, prompt_name, content, position) VALUES (?, ?, ?, ?)');
    chatbots.forEach((chatbot) => {
      insert.run(chatbot.server_id, 'system', chatbot.system_prompt ?? '', 0);
      insert.run(chatbot.server_id, 'persona', chatbot.persona ?? '', 1);
    });

    if (systemColumn !== 'NULL') db.prepare('ALTER TABLE Chatbot DROP COLUMN system_prompt_override').run();
    if (personaColumn !== 'NULL') db.prepare('ALTER TABLE Chatbot DROP COLUMN chatbot_prompt').run();
    db.pragma('user_version = 17');
  }
  if (currentVersion < 18) {
    // ConversationFile is made by schema.sql. files sent before it existed aren't kept, so they show as no longer available
    db.pragma('user_version = 18');
  }
  if (currentVersion < 19) {
    // tools are turned on and off one at a time in ChatbotTool, rather than by group. each group a server had turned off becomes
    // its tools, as the groups were then (not TOOL_GROUPS, which can change). MCP servers keep their mcp:<name> key
    if (hasColumn('Chatbot', 'disabled_tools')) {
      const groupTools: Record<string, string[]> = {
        channels: ['fetch_channel', 'search_channel', 'fetch_embed', 'send_message', 'create_embed', 'create_thread'],
        users: ['search_users', 'list_users', 'view_user'],
        roles: ['edit_role', 'manage_role', 'delete_role'],
        reactions: ['react_to_message', 'change_nickname'],
        memories: ['create_memory', 'edit_memory', 'list_memories', 'view_memory', 'remove_memory', 'search_summaries'],
        reminders: ['create_reminder', 'edit_reminder', 'list_reminders', 'view_reminder', 'remove_reminder'],
        heartbeats: ['list_heartbeats', 'create_heartbeat', 'edit_heartbeat', 'delete_heartbeat'],
        counters: ['list_counters', 'counter'],
        web_search: ['web_search'],
        fetch_url: ['fetch_url'],
        workspace: ['shell', 'run_command', 'write_file', 'edit_file'],
        images: ['view_image', 'view_file'],
        x_search: ['x_search'],
        bluesky: ['bluesky', 'bluesky_act', 'bluesky_dms'],
        metacog: ['metacog'],
        add_mcp: ['add_mcp_tool'],
      };
      const chatbots = db.prepare('SELECT server_id, disabled_tools FROM Chatbot WHERE disabled_tools IS NOT NULL').all() as { server_id: Snowflake, disabled_tools: string }[];
      const insert = db.prepare('INSERT OR REPLACE INTO ChatbotTool (server_id, tool_name, enabled) VALUES (?, ?, 0)');
      chatbots.forEach((chatbot) => {
        (JSON.parse(chatbot.disabled_tools) as string[])
          .flatMap((key) => groupTools[key] ?? (key.startsWith('mcp:') ? [key] : []))
          .forEach((name) => insert.run(chatbot.server_id, name));
      });
      db.prepare('ALTER TABLE Chatbot DROP COLUMN disabled_tools').run();
    }
    db.pragma('user_version = 19');
  }
  if (currentVersion < 20) {
    // users get a local id of their own, with their discord account (and later bluesky) as columns. the old id was the discord id
    if (hasColumn('User', 'user_name')) {
      db.exec(`
        CREATE TABLE User_new(
          user_id INTEGER PRIMARY KEY,
          discord_id VARCHAR(20) UNIQUE,
          discord_name VARCHAR(40),
          discord_display VARCHAR(40),
          bluesky_did VARCHAR(100) UNIQUE,
          bluesky_handle VARCHAR(253),
          bluesky_display VARCHAR(64)
        );
        INSERT INTO User_new (discord_id, discord_name, discord_display) SELECT user_id, user_name, user_display FROM User;

        CREATE TABLE Message_new(
          server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
          channel_id VARCHAR(20) NOT NULL REFERENCES Channel(channel_id) ON DELETE CASCADE,
          message_id VARCHAR(20) PRIMARY KEY,
          author_id INTEGER NOT NULL REFERENCES User_new(user_id)
        );
        INSERT INTO Message_new (server_id, channel_id, message_id, author_id)
          SELECT m.server_id, m.channel_id, m.message_id, u.user_id FROM Message m JOIN User_new u ON u.discord_id = m.author_id;

        DROP TABLE Message;
        DROP TABLE User;
        ALTER TABLE User_new RENAME TO User;
        ALTER TABLE Message_new RENAME TO Message;
      `);
    }

    // messages are kept after their conversation is summarized, and found again by similarity
    if (!hasColumn('ConversationMessage', 'user_id')) db.prepare('ALTER TABLE ConversationMessage ADD COLUMN user_id INTEGER REFERENCES User(user_id) ON DELETE SET NULL').run();
    if (!hasColumn('ConversationMessage', 'embedding')) db.prepare('ALTER TABLE ConversationMessage ADD COLUMN embedding BLOB').run();
    if (!hasColumn('Conversation', 'summarized_at')) {
      db.prepare('ALTER TABLE Conversation ADD COLUMN summarized_at INTEGER').run();
      // every summary until now cleared its messages, so a conversation with a summary is done. marked, so startup doesn't summarize it again
      db.prepare(`
        UPDATE Conversation SET summarized_at = (SELECT MAX(s.timestamp) FROM ConversationSummary s WHERE s.conversation_id = Conversation.conversation_id)
        WHERE EXISTS (SELECT 1 FROM ConversationSummary s WHERE s.conversation_id = Conversation.conversation_id)
          AND NOT EXISTS (SELECT 1 FROM ConversationMessage m WHERE m.conversation_id = Conversation.conversation_id)
      `).run();
    }
    // the authors of messages already saved get their users
    (db.prepare('SELECT DISTINCT author_id, author_name FROM ConversationMessage WHERE user_id IS NULL').all() as { author_id: string, author_name: string }[])
      .filter((row) => DISCORD_ID_PATTERN.test(row.author_id))
      .forEach((row) => {
        const userID = upsertDiscordUser({ id: row.author_id, displayName: row.author_name });
        db.prepare('UPDATE ConversationMessage SET user_id = ? WHERE author_id = ? AND user_id IS NULL').run(userID, row.author_id);
      });

    // sharing across servers is no longer opt-in: every attached server shares everything
    if (hasColumn('ChatbotSubscriber', 'cross_server')) db.prepare('ALTER TABLE ChatbotSubscriber DROP COLUMN cross_server').run();
    db.pragma('user_version = 20');
  }
  if (currentVersion < 21) {
    // memories are one pool: every attached server's own (DMs included) become shared. a detached one keeps its own
    const local = db.prepare(`
      SELECT m.source_id, m.name FROM Memory m JOIN Chatbot c ON c.server_id = m.source_id
      WHERE c.detached IS NOT 1 ORDER BY m.source_id, m.name
    `).all() as { source_id: Snowflake, name: string }[];
    const taken = db.prepare('SELECT 1 FROM Memory WHERE source_id = ? AND name = ?'); // the name column is NOCASE
    const move = db.prepare('UPDATE Memory SET source_id = ?, name = ? WHERE source_id = ? AND name = ?');
    local.forEach(({ source_id, name }) => {
      // never overwrite: one whose name is taken in main keeps both, under a name saying where it came from
      let newName = name;
      for (let i = 2; taken.get(MAIN_SOURCE, newName); i++) newName = `${name} (server ${source_id}${i > 2 ? ` ${i - 1}` : ''})`;
      move.run(MAIN_SOURCE, newName, source_id, name);
    });
    db.pragma('user_version = 21');
  }
  if (currentVersion < 22) {
    // view_file became read_file, which reads workspace files too. a server that turned it off keeps it off
    db.prepare('UPDATE OR IGNORE ChatbotTool SET tool_name = \'read_file\' WHERE tool_name = \'view_file\'').run();
    db.prepare('DELETE FROM ChatbotTool WHERE tool_name = \'view_file\'').run();
    db.pragma('user_version = 22');
  }
});

export {
  db, updateDatabase,
  getAllServers, getServer, insertServer, insertDMServer, getDMServers, deleteServer,
  getReminder, getRemindersByServer, addReminder, updateReminder, deleteReminder,
  getHeartbeat, getHeartbeatsByServer, insertHeartbeat, updateHeartbeat, deleteHeartbeat,
  getMcpServer, getMcpServersByServer, insertMcpServer, updateMcpServer, deleteMcpServer,
  getCounter, getCountersByServer, insertCounter, setCounterValue, incrementCounter, deleteCounter,
  getChatbot, getAttachedServers, upsertChatbot, deleteChatbot,
  ToolDefault, getEnabledTools, setToolsEnabled, resetToolEnabled,
  getPrompts, getPrompt, upsertPrompt, deletePrompt, reorderPrompts,
  isChatbotSubscriber, addChatbotSubscriber, getChatbotSubscriber, getSubscribersAmong, removeChatbotSubscriber,
  upsertDiscordUser, getUser, getUserByDiscordID,
  getHeartBoard, getHeartBoardsByServer, getHeartBoardsByEmoji, insertHeartBoard, updateHeartBoard, deleteHeartBoard,
  getHeartBoardEmojis, insertHeartBoardEmoji, deleteHeartBoardEmoji, deleteAllHeartBoardEmojis,
  getHeartBoardMessage, getHeartBoardMessagesByServer, getEmbedMessagesByBoard, insertHeartBoardMessage, updateHeartBoardMessage, deleteHeartBoardMessage, isEmbedMessage,
  getVoicePing, getVoicePingsByServer, insertVoicePing, updateVoicePing, deleteVoicePing,
  getVoicePingInputs, insertVoicePingInput, deleteAllVoicePingInputs, deleteVoicePingInput,
  saveAnonymizedMessage,
  getConversation, getAllConversations, getConversationsBySource, getConversationByChannel, getExpiredConversations, upsertConversation, setSummaryAttempts, setSummarizedAt, deleteConversation, deleteAllConversations,
  getConversationMessages, insertConversationMessage, setConversationMessageEmbeddings, getSimilarConversationMessages, isConversationMessage, updateConversationMessageContent, deleteConversationMessageByID, deleteConversationMessage, clearConversationMessages, getConversationTokenCount,
  insertConversationFile, getConversationFiles,
  getMemory, getMemoriesBySource, upsertMemory, deleteMemory,
  getSkillsBySources, upsertSkill, deleteSkill, getUnembeddedSkills, setSkillEmbedding, getSimilarSkills,
  getConversationSummary, getConversationSummaries, getConversationSummariesBySource, getConversationSummariesBySources, getLatestConversationSummaries, getSimilarConversationSummaries, upsertConversationSummary, deleteConversationSummary,
  getNextUserRef, getIndexUser, getIndexUsers, insertIndexUser, resolveUserRef, deleteIndexUser,
  getConversationToolResults, insertConversationToolResult, setToolResultsDiscarded, setToolResultDigests, clearConversationToolResults,
  getNextMessageRef, getIndexMessage, getIndexMessages, insertIndexMessage, resolveMessageRef, deleteIndexMessage,
  getNextChannelRef, getIndexChannel, getIndexChannels, insertIndexChannel, resolveChannelRef, deleteIndexChannel,
  getNextRoleRef, getIndexRole, getIndexRoles, insertIndexRole, resolveRoleRef, deleteIndexRole,
  getAutomaticResponse, getAutomaticResponsesByServer, insertAutomaticResponse, updateAutomaticResponse, deleteAutomaticResponse, addResponseMessage, isResponseMessage, deleteResponseMessage,
};
