import { Snowflake } from 'discord.js';

interface ServerTable {
  server_id: Snowflake;
  dm_user_id?: Snowflake; // set for a DM with the bot, treated as a server of its own: whose DM it is, which is also its server_id
}
interface ChannelTable {
  server_id: Snowflake,
  channel_id: Snowflake;
}
// one person, across platforms. user_id is our own
interface UserTable {
  user_id: number,

  discord_id?: Snowflake,
  discord_name?: string, // username
  discord_display?: string, // display name

  bluesky_did?: string,
  bluesky_handle?: string,
  bluesky_display?: string;
}
interface MessageTable {
  server_id: Snowflake,
  channel_id: Snowflake,
  message_id: Snowflake,

  author_id: number; // UserTable.user_id
}

interface HeartBoardTable {
  server_id: Snowflake,
  board_name: string,

  enabled: boolean,
  deny_author: boolean,
  threshold: number,

  output_channel: Snowflake;
}
interface HeartBoardEmojiTable {
  server_id: Snowflake,
  board_name: string,
  emoji: string;
}
interface HeartBoardMessageTable {
  server_id: Snowflake,
  board_name: string,
  message_id: Snowflake,

  total_emojis: number,

  channel_id: Snowflake,
  embed_id: Snowflake;
}

interface VoicePingTable {
  server_id: Snowflake,
  voiceping_name: string,
  enabled: boolean,

  message_template: string,
  output_channel: Snowflake;
}
interface VoicePingInputTable {
  server_id: Snowflake,
  voiceping_name: string,
  channel_id: Snowflake;
}

interface ChatbotTable {
  server_id: Snowflake,

  chatbot_enabled: boolean,
  tools_enabled: boolean,
  detached: boolean, // true = keeps its own context, instead of sharing the 'main' context with other servers
  model?: string, // openrouter model id, e.g. z-ai/glm-5.3. the default model if unset
  reasoning_effort?: string, // e.g. low, high, max. which ones work depends on the model. the default effort if unset
  temperature?: number, // 0-2, how random its replies are. the default temperature if unset
}
// a tool a server has turned on or off. a tool with no row here uses its own default (defaultEnabled)
interface ChatbotToolTable {
  server_id: Snowflake,
  tool_name: string, // as the model sees it, or mcp:<name> for a whole MCP server
  enabled: boolean,
}
interface ChatbotPromptTable {
  server_id: Snowflake,
  prompt_name: string, // also the tag it's wrapped in. 'system' and 'persona' are made with every chatbot
  content: string, // empty for nothing, except the 'system' module, which uses SYSTEM.md while it's empty
  position?: number, // where it goes in the prompt, in creation order. set when it's first saved
}
// a file from a message, downloaded once when the message is saved, so it can be attached on later replies without fetching it again
interface ConversationFileTable {
  conversation_id: string,
  message_id: string,
  url: string, // matches the file's "(url) [file: name, size]" line in the message's content
  name: string,
  kind: 'text' | 'pdf',
  content: string | Buffer, // the text (cut short if it's too long), or the PDF itself
  words?: number, // the text's whole length in words, so the model can be told if it was cut short
}
interface MemoryTable {
  name: string,
  source_id: string, // where the memory belongs: the server id on discord, the post path on bluesky, or 'main' if shared between servers
  content: string,
}
interface SkillTable {
  source_id: string, // 'main' if shared between attached servers, or a detached server's id
  name: string,
  description: string,
  text: string,
  created_by: 'user' | 'bot',
}
interface ConversationTable {
  conversation_id: string,
  platform: 'discord' | 'bluesky',
  channel_id?: string, // channel the conversation takes place in, if the platform has them
  source_id?: string, // where the conversation came from: the server id on discord, or the post path on bluesky
  expires_at: number; // date in millis
  summary_attempts?: number, // summaries tried and failed. see summarizeConversation
  summarized_at?: number, // when it was last summarized. see summarizeConversation
}
interface ConversationMessageTable {
  conversation_id: string,
  message_id: string,
  reference_id?: string,

  token_count?: number,

  author_name: string,
  author_id: string,
  user_id?: number, // UserTable.user_id of the author. unset for heartbeats
  role: 'system' | 'user' | 'assistant',

  message_content: string,
  timestamp: number;
}
// a past message found by similarity, along with where it was said. see getRelevantMessages
interface SimilarMessage extends ConversationMessageTable {
  server_id?: string,
  channel_id?: string,
  similarity: number;
}
interface ConversationSummaryTable {
  conversation_id: string,
  // where the conversation took place: `{server_id}#{channel_id}` on discord, or the post path on bluesky.
  // prefixed with `main#` for the copy shared between servers. See toSummarySource/fromSummarySource
  source_id: string,
  summary: string,
  timestamp: number,
  embedding: number[] | undefined;
}
interface ConversationToolResultTable {
  conversation_id: string,
  tool_name: string,
  tool_call_id: string,
  timestamp: number,
  output: string;
  dirty?: boolean, // whether the call could have changed something (sent a message, saved a memory, ran a command...), rather than only looked
  discarded?: ToolResultDiscard, // set when its reply was cancelled, failed, or replaced by another version. see getVisibleToolResults
  input?: string, // the call's arguments, as JSON, so its digest can say what was asked
  digest?: string, // a short note standing in for the output once it's too old to show in full. see compactToolResults
}
// why a tool result no longer belongs to the reply on screen
type ToolResultDiscard = 'cancelled' | 'failed' | 'replaced';
interface IndexUserTable {
  conversation_id: string,
  user_id: string,
  shorthand: string;
}
interface IndexMessageTable {
  conversation_id: string,
  message_id: string,
  shorthand: string;
}
interface IndexChannelTable {
  conversation_id: string,
  channel_id: string,
  shorthand: string;
}
interface IndexRoleTable {
  conversation_id: string,
  role_id: string,
  shorthand: string;
}

interface ChatbotSubscriberTable {
  server_id: Snowflake,
  user_id: Snowflake;
}
interface SavedAnonymizedChat {
  server_id: Snowflake,
  message_id: Snowflake,

  reference_content?: string,
  message_content: string,
}

interface AutomaticResponseTable {
  server_id: Snowflake,
  name: string,
  enabled: boolean,

  activation_regex: string,
  capture_regex: string,
  output_template: string;
}
interface ResponseMessageTable {
  server_id: Snowflake,
  message_id: Snowflake;
}

interface CounterTable {
  server_id: Snowflake,
  counter_name: string, // not case-sensitive
  value: number;
}
interface ReminderTable {
  server_id: Snowflake,
  reminder_name: string,
  channel_id: Snowflake,

  repeats: boolean,
  cron_schedule: string,
  message_content: string;
}
// a prompt the chatbot is given on a schedule, with no message to answer
interface HeartbeatTable {
  server_id: Snowflake,
  heartbeat_name: string, // not case-sensitive
  channel_id: Snowflake,
  created_by: Snowflake, // the admin who made it, or the bot's own id if the bot scheduled it

  repeats: boolean,
  silent?: boolean, // its reply is never posted, for beats that only use tools (e.g. browsing Bluesky). it can still send_message
  cron_schedule: string,
  prompt: string,
  context?: string; // background shown with the prompt, e.g. what happened that it's following up on
}
// a remote MCP server whose tools the chatbot is offered in this server
interface McpServerTable {
  server_id: Snowflake,
  mcp_name: string, // not case-sensitive. letters, numbers, - and _ only, since it starts the name of each of its tools
  url: string,
  description: string, // what it's for, shown to the model with each of its tools
  auth_token?: string, // sent as "Authorization: Bearer <token>". never shown back
  created_by: Snowflake, // the admin who added it, or the bot's own id if it added it
}

export {
  ServerTable, UserTable, // ChannelTable, MessageTable, /* Core structures */
  AutomaticResponseTable, ResponseMessageTable, ReminderTable, HeartbeatTable, McpServerTable, CounterTable, HeartBoardTable, HeartBoardEmojiTable, HeartBoardMessageTable, VoicePingTable, VoicePingInputTable, /* Features */
  ChatbotTable, ChatbotToolTable, ChatbotPromptTable, SavedAnonymizedChat, ChatbotSubscriberTable, MemoryTable, SkillTable, ConversationTable, ConversationMessageTable, SimilarMessage, ConversationFileTable, ConversationSummaryTable, ConversationToolResultTable, ToolResultDiscard, IndexUserTable, IndexMessageTable, IndexChannelTable, IndexRoleTable, /* AI-related structures */
};
