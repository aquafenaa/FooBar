import { ChannelType, Guild, GuildChannel, Message, MessageMentionOptions, SendableChannels, Snowflake, User } from 'discord.js';
import cron from 'node-cron';
import { z as zod } from 'zod';
import { OpenResponsesResult, ResponsesRequest } from '@openrouter/sdk/models';

import { ToolDefault, getChatbot, getEnabledTools, getConversationByChannel, getConversationFiles, getConversationMessages, getConversationTokenCount, getConversationToolResults, getIndexChannel, getIndexMessage, getIndexRole, getIndexUser, getNextChannelRef, getNextMessageRef, getNextRoleRef, getNextUserRef, getSubscribersAmong, insertConversationMessage, insertConversationFile, insertConversationToolResult, updateConversationMessageContent, insertIndexChannel, insertIndexMessage, insertIndexRole, insertIndexUser, resolveChannelRef, resolveRoleRef, resolveUserRef, upsertConversation, upsertDiscordUser } from '../data';
import { ChatbotTable, ConversationMessageTable, ConversationTable, ConversationToolResultTable, HeartbeatTable } from '../types/schema';
import { estimateTokens, millisToCronSchedule, safeFetch, splitPoint, trackFence } from '../utils';
import { discordClient, openRouter } from '..';
import { MAX_EMBED_LENGTH, PromptToolResult, compactToolResults, digestToolResults, endConversation, waitForCompaction, waitForSummary, getRelevantMessages, getRelevantSummaries, getToolResultTokenCount, getVisibleToolResults, splitToolResults, summarizeConversation, toolResultText } from './conversation';
import localTools, { LocalTool, OutgoingFile, bindReplyFiles } from './tools';
import { getMemories, isAttached } from './context';
import { getRelevantSkills } from './skills';
import { AUTO_EFFORT, judgeEffort } from './effort';
import { DEFAULT_MODEL, DEFAULT_REASONING_EFFORT, DEFAULT_TEMPERATURE, getSupportedEfforts, reasoningFor, supportsFiles, supportsImages, supportsTemperature, supportsTools, temperatureFor } from './models';
import { isSandboxEnabled, readNotes } from './sandbox';
import { withCaptions, withImagePlaceholders, withImages } from './vision';
import { FilePart, KeptFile, describeFiles, withFiles } from './files';
import { isDMServer } from './dm';
import { McpOffer, callMcpTool, getMcpOffers } from './mcp';
import { buildPromptModules } from './prompts';

const MAX_MESSAGE_LENGTH = 2000;
const PADDING_LENGTH = 8;
// what the model writes to end one Discord message and start the next. <|...|> marks what it writes, unlike the XML tags it's shown
const NEW_MESSAGE_TOKEN = '<|new_message|>';
const MAX_TOOL_STEPS = 50; // number of model calls allowed per reply, when it keeps asking for tools
// tokens of tool output within one reply before its older results are compacted to digests, so a long task doesn't keep growing its prompt
const MAX_REPLY_TOOL_TOKENS = 20_000;
const KEEP_FULL_TOOL_RESULTS = 10; // the latest results a reply always keeps in full when it compacts, so it has what it needs to carry on
// only whitespace, or characters that show as nothing (zero-width spaces, the braille blank...)
const BLANK_MESSAGE = /^[\s\u200B-\u200D\u2060\uFEFF\u2800]*$/;
const MAX_TOOL_SYNOPSIS_LENGTH = 300; // characters of the line under the tool list, saying what they were used for
const HEARTBEAT_OK = 'HEARTBEAT_OK'; // what the model replies to a heartbeat with nothing worth posting
const DELETED_MEMORY_DURATION = 10 * 60_000; // 10 minutes, far longer than a reply takes to generate
const MAX_CONVERSATION_TOKENS = 10_000; // ~125 messages, counting tool results as shown. past this, the conversation is summarized and a new one starts
const MESSAGE_BREAK_GAP = 60 * 60_000; // 1 hour. a longer silence between two messages is marked, so the model knows time has passed
const MAX_IMAGE_MESSAGES = 8; // a model with vision sees the images in this many of the latest messages. older ones are given by their captions
const MAX_FILE_MESSAGES = 4; // the files in this many of the latest messages are attached. older ones are only named (see files.ts)

// shown as each channel's type in the index, so the model knows what it can do there (e.g. threads can't hold threads)
const CHANNEL_TYPE_NAMES: Partial<Record<ChannelType, string>> = {
  [ChannelType.DM]: 'dm',
  [ChannelType.GuildText]: 'text',
  [ChannelType.GuildAnnouncement]: 'announcement',
  [ChannelType.GuildForum]: 'forum',
  [ChannelType.GuildMedia]: 'media',
  [ChannelType.GuildVoice]: 'voice',
  [ChannelType.GuildStageVoice]: 'stage',
  [ChannelType.GuildCategory]: 'category',
  [ChannelType.PublicThread]: 'thread',
  [ChannelType.AnnouncementThread]: 'thread',
  [ChannelType.PrivateThread]: 'private thread',
};

// only works within my servers, sorry! otherwise it's a waste of tokens & money :/
const ALLOWED_SERVERS = ['917588427959058462', '1064698336185172010', '708642778300547142', '1148069131711680633', '1547088936256671866'];
// a DM with the bot's owner counts as its own allowed server
function isAllowedServer(serverID: Snowflake): boolean {
  return ALLOWED_SERVERS.includes(serverID) || isDMServer(serverID);
}

/**
 * What the model is told in a DM with its owner: that it has full control, and every server it can reach, so it can name them in tools
 */
function dmContext(chatbot: ChatbotTable): string {
  const attr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const servers = [...discordClient.guilds.cache.values()].map((guild) => `<server id="${guild.id}" name="${attr(guild.name)}" />`).join('\n      ');
  return `<direct_message private="${chatbot.detached}">
      This is a private DM with your owner, who has full control over you. Every tool works here, across every server you're in:
      channel and message tools take a channel or message from any server (its id, a <#id> mention, or a Discord message link),
      and tools about a server's members, counters, or your nickname take a server, by its id or name. Private channels can be read too.
      ${chatbot.detached ? 'This DM is private right now, so what\'s said here stays here.' : 'This DM shares memories and summaries with every attached server.'}
      <servers>
      ${servers}
      </servers>
    </direct_message>`;
}

// messages deleted recently, so a reply that's still generating doesn't save them afterwards
const recentlyDeleted = new Set<string>();
function markMessageDeleted(message_id: string): void {
  recentlyDeleted.add(message_id);
  setTimeout(() => recentlyDeleted.delete(message_id), DELETED_MEMORY_DURATION).unref(); // unref, so it never holds up shutdown
}

// what the model is given: its conversation, then the output of each round and its tools' results
type ModelInput = Exclude<ResponsesRequest['input'], string | undefined>[number];
type ModelTool = NonNullable<ResponsesRequest['tools']>[number];
// a message from formatInput, which has an extra system one for the index
type ModelMessage = { role: 'user' | 'assistant' | 'system', content: string | ({ type: 'input_text', text: string } | { type: 'input_image', detail: 'auto', imageUrl: string } | FilePart)[] };

// converts one of our tools into the shape OpenRouter expects
function toModelTool(name: string, localTool: LocalTool): ModelTool {
  // the format has no field for examples, so they're added to the end of the description
  const examples = (localTool.inputExamples ?? []).map((example) => JSON.stringify(example.input)).join('\n');
  const description = localTool.description ?? '';

  return {
    type: 'function',
    name,
    description: (examples ? `${description}\n\nExample inputs:\n${examples}` : description) || undefined,
    parameters: zod.toJSONSchema(localTool.inputSchema),
    strict: false, // our schemas have optional fields, which strict mode doesn't allow
  };
}
// one of an MCP server's tools, whose schema is already JSON schema
function toMcpModelTool(name: string, offer: McpOffer): ModelTool {
  return { type: 'function', name, description: offer.description, parameters: offer.parameters, strict: false };
}

// the name of a tool that ran on OpenRouter's side, from its item in a response. undefined for any other item
function serverToolName(item: { type: string }): string | undefined {
  if (item.type === 'web_search_call') return 'web_search'; // some models' own search
  if (item.type === 'shell_call') return 'shell';
  return item.type.startsWith('openrouter:') ? item.type.replace(/^openrouter:/, '') : undefined; // e.g. openrouter:web_search -> web_search
}

// a tool call's arguments, which the model writes as JSON. a broken call gets no input, so the tool itself says what's missing
function parseToolInput(args: string): any {
  try {
    return JSON.parse(args);
  } catch {
    return {};
  }
}

const EMBEDDING_MODEL = 'openai/text-embedding-3-small';
const SIMILARITY_QUERY_MESSAGES = 5; // the latest messages embedded together to find relevant summaries and past messages

/**
 * The text embedded to find relevant summaries and past messages: the conversation's last SIMILARITY_QUERY_MESSAGES messages
 * (fewer if it's new), with a heartbeat's prompt counting as the newest, plus the replied-to message if it isn't among them.
 * Contents only, oldest first, one per line, the way past messages are embedded, so names don't skew it towards one person.
 * Cut from the start past MAX_EMBED_LENGTH, so the newest are the ones kept
 */
function similarityQuery(context: ConversationMessageTable[], heartbeatMessage?: ConversationMessageTable, referenced?: ConversationMessageTable): string {
  // not sorted yet at this point, and discord gives its context newest first
  const recent = [...context, ...(heartbeatMessage ? [heartbeatMessage] : [])]
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-SIMILARITY_QUERY_MESSAGES);
  if (referenced && !recent.some((msg) => msg.message_id === referenced.message_id)) recent.push(referenced);

  const text = recent
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((msg) => msg.message_content.trim())
    .filter(Boolean)
    .join('\n');
  return text.length > MAX_EMBED_LENGTH ? text.slice(-MAX_EMBED_LENGTH) : text;
}

async function getEmbedding(text: string): Promise<number[]> {
  return (await getEmbeddings([text]))[0];
}
// several texts in one call, in the same order
async function getEmbeddings(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const embedding = await openRouter.embeddings.generate({
    requestBody: { model: EMBEDDING_MODEL, input: texts, encodingFormat: 'float' },
  });
  if (typeof embedding === 'string') throw new Error('Expected an embedding, not a string');
  if (embedding.data.length !== texts.length) throw new Error(`Expected ${texts.length} embeddings, got ${embedding.data.length}`);

  // sorted by index, in case the provider doesn't keep their order
  return [...embedding.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((data) => data.embedding as number[]);
}

// a message's reactions, e.g. "😭 3 (you) · :pepeLaugh: 2". empty if it has none
function formatReactions(message: Message<boolean>): string {
  return message.reactions.cache.map((reaction) => {
    const emoji = reaction.emoji.id ? `:${reaction.emoji.name}:` : reaction.emoji.name; // custom emoji by name, rather than the long <:name:id>
    return `${emoji} ${reaction.count}${reaction.me ? ' (you)' : ''}`;
  }).join(' · ');
}

// a rough, readable length of time, e.g. "3 hours" or "2 days"
function formatElapsed(millis: number): string {
  const hours = Math.round(millis / (60 * 60_000));
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
}

/**
 * Given short term memories, return a formatted chatbot input
 * Resolves user, channel, and role mentions.
 * With vision, the latest messages' images are attached, along with the out-of-context reference's
*/
async function formatInput(guild: Guild | undefined, currentChannel: SendableChannels, conversation: ConversationTable, referenceMessage: ConversationMessageTable | undefined, toolList: PromptToolResult[], convoContext: ConversationMessageTable[], vision: boolean, filesOf: (messageID: string) => KeptFile[]): Promise<ModelMessage[]> {
  if (!convoContext) return [];

  const MENTION_RE = /<(?:@!?(\d{17,20})|#(\d{17,20})|@&(\d{17,20}))>/g; // 3 capture groups for users, channels, & role mentions respectively
  const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

  // e.g. no permission to read pins in this channel. not worth failing the reply over
  const pins = ((await safeFetch(() => currentChannel.messages.fetchPins()))?.items ?? []).map((pin) => pin.message);
  // in a thread or forum post, the message it started from comes first, moved up rather than listed twice if it's pinned too.
  // it's in the parent channel for a thread started from a message. null when there isn't one (e.g. a thread started on its own) or it was deleted
  const starter = currentChannel.isThread() ? await safeFetch(() => currentChannel.fetchStarterMessage()) : undefined;
  const pinnedMessages = [
    ...(starter ? [{ message: starter, starter: true }] : []),
    ...pins.filter((message) => message.id !== starter?.id).map((message) => ({ message, starter: false })),
  ];
  // the referenced message too, so its author and anyone it mentions are known, even when it's from outside the context
  const allMessages = referenceMessage ? [referenceMessage, ...convoContext] : convoContext;
  const mentionedUserIDs: Snowflake[] = allMessages.map((m) => m.author_id);
  const mentionedChannelIDs: Snowflake[] = [];
  const mentionedRoleIDs: Snowflake[] = [];

  // get all references from each message
  allMessages.forEach((msg) => {
    for (const m of msg.message_content.matchAll(MENTION_RE)) {
      const [, userId, channelId, roleId] = m; // exactly one of the three is defined
      if (userId) mentionedUserIDs.push(userId);
      if (channelId) mentionedChannelIDs.push(channelId);
      if (roleId) mentionedRoleIDs.push(roleId);
    }
  });

  // resolve mentionables in guild from IDs. a DM has no guild, so users and channels are looked up anywhere instead, and roles are skipped
  const fetchUser = async (id: string): Promise<{ id: string, user: User, nickname?: string | null } | undefined> => (guild
    ? safeFetch(() => guild.members.fetch(id))
    : safeFetch(async () => ({ id, user: await discordClient.users.fetch(id) })));
  const mentionedUsers = (await Promise.all([...new Set(mentionedUserIDs)].map(fetchUser))).filter((m) => m !== undefined && m !== null);
  let mentionedChannels = Array.from((await Promise.all([...new Set(mentionedChannelIDs)].map((channel) => safeFetch(() => (guild ? guild.channels.fetch(channel) : discordClient.channels.fetch(channel)))))).filter((m) => m !== undefined && m !== null).values()) as GuildChannel[];
  const mentionedRoles = guild ? Array.from((await Promise.all([...new Set(mentionedRoleIDs)].map((role) => safeFetch(() => guild.roles.fetch(role))))).filter((m) => m !== undefined && m !== null).values()) : [];

  const referenceMap = new Map<string, string>();

  // populate all references with their relevant symbols, and add to map
  mentionedUsers.map((user) => {
    let indexUser = getIndexUser(conversation.conversation_id, user.id);
    if (indexUser) {
      referenceMap.set(indexUser.user_id, indexUser.shorthand);
      return indexUser;
    }

    // if it doesn't exist, we must create it and insert it
    indexUser = {
      conversation_id: conversation.conversation_id,
      user_id: user.id,
      shorthand: `[@${getNextUserRef(conversation.conversation_id)}]`,
    };
    insertIndexUser(indexUser);
    referenceMap.set(indexUser.user_id, indexUser.shorthand);

    return indexUser;
  });
  // in a thread, the channel it's in gets a ref too, so the model can use it (e.g. for a new forum post, since a thread can't hold threads)
  if (currentChannel.isThread() && currentChannel.parent && !mentionedChannels.some((channel) => channel.id === currentChannel.parentId)) {
    mentionedChannels.push(currentChannel.parent);
  }

  mentionedChannels.map((channel) => {
    let indexChannel = getIndexChannel(conversation.conversation_id, channel.id);
    if (indexChannel) {
      referenceMap.set(indexChannel.channel_id, indexChannel.shorthand);
      return indexChannel;
    }

    // if it doesn't exist, we must create it and insert it
    indexChannel = {
      conversation_id: conversation.conversation_id,
      channel_id: channel.id,
      shorthand: `[#${getNextChannelRef(conversation.conversation_id)}]`,
    };
    insertIndexChannel(indexChannel);
    referenceMap.set(indexChannel.channel_id, indexChannel.shorthand);

    return indexChannel;
  });
  mentionedRoles.map((role) => {
    let indexRole = getIndexRole(conversation.conversation_id, role.id);
    if (indexRole) {
      referenceMap.set(indexRole.role_id, indexRole.shorthand);
      return indexRole;
    }

    // if it doesn't exist, we must create it and insert it
    indexRole = {
      conversation_id: conversation.conversation_id,
      role_id: role.id,
      shorthand: `[&${getNextRoleRef(conversation.conversation_id)}]`,
    };
    insertIndexRole(indexRole);
    referenceMap.set(indexRole.role_id, indexRole.shorthand);

    return indexRole;
  });
  convoContext.map((message) => {
    let indexMessage = getIndexMessage(conversation.conversation_id, message.message_id);
    if (indexMessage) {
      referenceMap.set(indexMessage.message_id, indexMessage.shorthand);
      return indexMessage;
    }

    // if it doesn't exist, we must create it and insert it
    indexMessage = {
      conversation_id: conversation.conversation_id,
      message_id: message.message_id,
      shorthand: `[$${getNextMessageRef(conversation.conversation_id)}]`,
    };
    insertIndexMessage(indexMessage);
    referenceMap.set(indexMessage.message_id, indexMessage.shorthand);

    return indexMessage;
  });

  // if there's a reference message, but not currently in the conversation's context, we must insert it to both the list and the map
  const outOfContextReference = referenceMessage !== undefined && !referenceMap.get(referenceMessage.message_id);
  if (referenceMessage && outOfContextReference) {
    referenceMap.set(referenceMessage.message_id, '[$0]');
    convoContext.unshift(referenceMessage);
  }

  // the current channel is always [#0], so drop it if it was also mentioned, or it'd be listed twice
  mentionedChannels = mentionedChannels.filter((channel) => channel.id !== currentChannel.id);
  mentionedChannels.unshift(currentChannel as GuildChannel);
  referenceMap.set(currentChannel.id, '[#0]');

  // replaces mentioned IDs with their shorter references. (saves a HUGE number of input tokens, since long numbers tokenize poorly)
  const stm = convoContext.map((msg) => ({
    ...msg,
    message_content: msg.message_content.replace(/^> -# .*(?:\r?\n|$)/gm, '').replace(MENTION_RE, (_, u, c, r) => referenceMap.get(u ?? c ?? r) ?? 'unknown'),
  }));

  // reactions are read live, since saved messages were frozen before most of theirs came in.
  // one fetch refreshes the recent messages in the cache, and discord.js keeps cached messages' reactions up to date after that
  await safeFetch(() => currentChannel.messages.fetch({ limit: 100 }));
  const reactionsOf = (messageID: string): string => {
    const message = currentChannel.messages.cache.get(messageID);
    return message ? formatReactions(message) : '';
  };
  // reactions to the bot's own messages go in the index instead, since a tag in its own turns would invite it to write one
  const reactionsToBot: string[] = [];

  // the bot's own messages are left out, since an assistant turn can't hold images
  const imageMessages = vision ? [...new Set([...(outOfContextReference ? [stm[0]] : []), ...stm.slice(-MAX_IMAGE_MESSAGES)])]
    .filter((msg) => msg.author_id !== discordClient.user!.id) : [];
  // files are attached for every model, in fewer messages, since a text file can be far longer than a caption. they were kept when their message was saved
  const fileMessages = stm.slice(-MAX_FILE_MESSAGES).filter((msg) => msg.author_id !== discordClient.user!.id);
  const withImagesByID = new Map(await Promise.all([...new Set([...imageMessages, ...fileMessages])].map(async (msg) => {
    const images = imageMessages.includes(msg) ? await withImages(msg.message_content) : { text: msg.message_content, images: [] };
    const files = fileMessages.includes(msg) ? withFiles(images.text, filesOf(msg.message_id)) : { text: images.text, parts: [] };
    return [msg.message_id, { text: files.text, images: images.images, files: files.parts }] as const;
  })));

  // format the message to include message number, and reference message number
  const modelMessages: ModelMessage[] = stm.flatMap((msg, i): ModelMessage[] => {
    const messageShorthand = referenceMap.get(msg.message_id) ?? '[$unknown]';
    const reactions = reactionsOf(msg.message_id);

    // a long silence gets its own user turn, so it also works before the bot's messages (e.g. heartbeats). the out-of-context reference is skipped, since it's out of order
    const previous = i > 0 && !(i === 1 && outOfContextReference) ? stm[i - 1] : undefined;
    const gap = previous ? msg.timestamp - previous.timestamp : 0;
    const messageBreak: ModelMessage[] = gap > MESSAGE_BREAK_GAP ? [{ role: 'user', content: `<message_break elapsed="${formatElapsed(gap)}" />` }] : [];

    if (msg.author_id === discordClient.user!.id) {
      if (reactions) reactionsToBot.push(`<reactions message="${messageShorthand}">${reactions}</reactions>`);
      return [...messageBreak, { role: 'assistant', content: `${messageShorthand} ${msg.message_content}` }];
    }

    const shown = withImagesByID.get(msg.message_id);
    const text = `${messageShorthand} ${referenceMap.get(msg.reference_id ?? '') !== undefined ? `↪ ${referenceMap.get(msg.reference_id!)} ` : ''}${msg.author_name}: ${shown?.text ?? msg.message_content}${reactions ? ` <reactions>${reactions}</reactions>` : ''}`;
    if (!shown?.images.length && !shown?.files.length) return [...messageBreak, { role: 'user', content: text }];

    return [...messageBreak, {
      role: 'user',
      content: [{ type: 'input_text', text }, ...shown.images.map((imageUrl) => ({ type: 'input_image' as const, detail: 'auto' as const, imageUrl })), ...shown.files],
    }];
  });

  const indexMsg: ModelMessage = {
    role: 'system',
    content:
    `<index>
    ${mentionedUsers.length === 0
    ? ''
    : `<users>
      ${mentionedUsers.map((user) => `<user id="${user.id}" name="${esc(user.user.displayName)}" nick="${esc(user.nickname ?? '')}" bot="${user.user.bot}" refID="${referenceMap.get(user.id)}" />`).join('\n\t')}
    </users>`}
    ${mentionedChannels.length === 0
    ? ''
    : `<channels>
      ${mentionedChannels.map((channel) => {
    // a thread points to the channel it's in, when that has a ref
    const isThread = [ChannelType.PublicThread, ChannelType.AnnouncementThread, ChannelType.PrivateThread].includes(channel.type);
    const parentRef = isThread && channel.parentId ? referenceMap.get(channel.parentId) : undefined;
    return `<channel id="${channel.id}" name="${esc(channel.name ?? '')}" refID="${referenceMap.get(channel.id)}" type="${CHANNEL_TYPE_NAMES[channel.type] ?? 'other'}"${parentRef ? ` parent="${parentRef}"` : ''} />`;
  }).join('\n\t')}
    </channels>`}
    ${mentionedRoles.length === 0
    ? ''
    : `<roles>
      ${mentionedRoles.map((role) => `<role id="${role.id}" name="${esc(role.name)}" mentionable="${role.mentionable}" refID="${referenceMap.get(role.id)}" />`).join('\n\t')}
      </roles>`}
    ${toolList.length === 0 // past tool results go here, since a tool result can only go right after the call that made it
    ? ''
    : `<tool_results>
      ${toolList.map((tool) => {
    // older results are compacted to a short note, so the newest can be shown in full
    const { text, truncated } = toolResultText(tool);
    return `<tool_result name="${esc(tool.tool_name)}" time="${new Date(tool.timestamp).toLocaleString()}"${tool.compacted && tool.digest ? ' compacted="true"' : ''}${truncated ? ' truncated="true"' : ''}>${esc(text)}</tool_result>`;
  }).join('\n\t')}
    </tool_results>`}
    ${pinnedMessages.length === 0
    ? ''
    : `<pinned_messages>
      ${pinnedMessages.map((msg) => `<msg authorID="${msg.message.author.id}"${msg.starter ? ' starter="true"' : ''}>${esc(msg.starter ? withImagePlaceholders(msg.message) : msg.message.content)}</msg>`).join('\n\t')}
    </pinned_messages>`}
    ${reactionsToBot.length === 0
    ? ''
    : `<reactions_to_your_messages>
      ${reactionsToBot.join('\n\t')}
    </reactions_to_your_messages>`}
    </index>`,
  };
  modelMessages.unshift(indexMsg);

  return modelMessages;
}

/**
 * Who a message from the chatbot may ping: only the users it mentions who have subscribed in this server, so it can't ping people who never opted in.
 * Anyone else it mentions still shows as a mention, just without a notification. Roles ping as usual, and @everyone and @here never do.
 * Only the mentioned users are listed, which also keeps it under discord's limit of 100
 */
function chatbotMentions(serverID: Snowflake, content: string): MessageMentionOptions {
  const mentioned = [...new Set([...content.matchAll(/<@!?(\d{17,20})>/g)].map((match) => match[1]))];
  return { parse: ['roles'], users: [...getSubscribersAmong(serverID, mentioned)].slice(0, 100), repliedUser: true };
}

// turn user, channel, & role shorthands back into Discord mentions, and strip what it copied from the prompt. unknown refs are left as written
function resolveRefs(conversationID: string, text: string): string {
  return text
    .replace(/\[@\d+\]/g, (ref) => { const id = resolveUserRef(conversationID, ref); return id ? `<@${id}>` : ref; })
    .replace(/\[#\d+\]/g, (ref) => { const id = resolveChannelRef(conversationID, ref); return id ? `<#${id}>` : ref; })
    .replace(/\[&\d+\]/g, (ref) => { const id = resolveRoleRef(conversationID, ref); return id ? `<@&${id}>` : ref; })
    .replace(/(?<!")\[\$\d+\]|\[\$\d+\](?!")/g, '') // replace local message numbers from output
    .replace(/<reactions\b[^>]*>[\s\S]*?<\/reactions>/g, '') // in case it copies the reaction tags it's shown
    .replace(/<message_break\b[^>]*\/>/g, ''); // same for the message breaks
}

/**
 * Splits text into the messages the model asked for with NEW_MESSAGE_TOKEN.
 * A token inside a code block is left as it is, so it can show the token in code without breaking the block
 */
function splitOnNewMessage(text: string): string[] {
  const [first, ...parts] = text.split(NEW_MESSAGE_TOKEN);
  const segments: string[] = [];
  let current = first;
  for (const part of parts) {
    // each segment starts outside a code block, since it only ends outside one
    if (trackFence(current, null)) {
      current += NEW_MESSAGE_TOKEN + part;
    } else {
      segments.push(current);
      current = part;
    }
  }
  segments.push(current);
  // only blank lines are trimmed from the start, so code indentation on a segment's first line survives
  return segments.map((segment) => segment.replace(/^\s*\n/, '').trimEnd());
}

// splits one message into Discord-safe chunks (<= 2000 chars), preserving open code fences across the split
function splitLongMessage(text: string): string[] {
  const chunks: string[] = [];
  let rest = text;
  let open: string | null = null; // fence line still open at the start of `rest`

  while (rest.length > 0) {
    const prefix = open ? `${open}\n` : '';

    if (prefix.length + rest.length <= MAX_MESSAGE_LENGTH) {
      chunks.push(prefix + rest);
      break;
    }

    const window = rest.slice(0, MAX_MESSAGE_LENGTH - prefix.length - PADDING_LENGTH);
    const cut = splitPoint(window, open !== null);
    const piece = rest.slice(0, cut);

    const stillOpen = trackFence(piece, open);
    const closer = stillOpen ? `\n${/^`+/.exec(stillOpen)![0]}` : '';

    if (piece.trim()) chunks.push(prefix + piece.trimEnd() + closer);

    open = stillOpen;
    // Consume exactly one separator so code indentation on the next line survives
    rest = rest.slice(cut).replace(/^(\n\n|\n| )/, '');
  }
  return chunks;
}

/**
 * Some providers send the reply back as its content parts written out as JSON, e.g. [{"text": "hi", "type": "text"}],
 * with a part for each message the model split it into. That's turned back into text, with the splits kept.
 * Anything else is returned as it is, including a reply that only starts with [
 */
function unwrapTextParts(text: string, model: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[{') || !trimmed.endsWith('}]')) return text;

  let parts: unknown;
  try {
    parts = JSON.parse(trimmed);
  } catch {
    return text;
  }
  const isTextPart = (part: any) => part?.type === 'text' && typeof part.text === 'string' && Object.keys(part).length === 2;
  if (!Array.isArray(parts) || parts.length === 0 || !parts.every(isTextPart)) return text;

  console.warn(`Unwrapped a reply sent as JSON content parts (${parts.length}), from ${model}`);
  return parts.map((part) => part.text.trim()).join(`\n${NEW_MESSAGE_TOKEN}\n`);
}

/**
 * Splits a finished LLM response into Discord messages: first where the model wrote NEW_MESSAGE_TOKEN,
 * then wherever a message is too long for Discord
 */
async function formatResponse(conversationID: string, agentResponse: string): Promise<string[]> {
  return splitOnNewMessage(resolveRefs(conversationID, agentResponse))
    .flatMap(splitLongMessage)
    // a message with nothing visible in it is never sent, or saved
    .filter((chunk) => !BLANK_MESSAGE.test(chunk));
}

// what a reply is generated for: a message someone sent the bot, or a heartbeat, which has no message to answer
type ReplyTrigger = {
  channel: SendableChannels, // a server's channel, or a DM
  onStatus?: (status: string) => void, // told what the reply is doing (e.g. which tool it's using), for a live status message
  control?: ReplyControl, // its Stop and Cancel buttons
} & (
  // context: recent messages before it. continuation: the reply to it is being continued with ⏩, rather than written from the start
  { message: Message, reference?: Message<boolean>, context: Message<boolean>[], continuation?: Continuation }
  // a heartbeat isn't shown the channel. it can look with fetch_channel or search_channel
  // the caller picks the heartbeat's conversation id, so it can settle the conversation even if this fails partway
  | { heartbeat: HeartbeatTable, conversation_id: string });

interface GeneratedReply {
  conversation_id: string,
  chunks: string[], // the reply split into Discord-sized messages. empty if there's nothing to send
  stopReason?: StopReason, // why it ended before the model was done, if it did
  // its own tool results, as they were when it finished, for continuing it even after its conversation is summarized (which deletes them)
  toolResults: ConversationToolResultTable[],
  files: OutgoingFile[], // attached to it with attach_file, to go on its first message
}

// why a reply ended before the model was done: Stop was pressed, it ran out of tool rounds, or its response was cut off (e.g. out of output tokens)
type StopReason = 'stopped' | 'max_steps' | 'cut_off';

// a reply being continued from where it ended, with ⏩
interface Continuation {
  conversation_id: string, // the conversation it was written in, which may have ended since
  // its messages. their status makes them look like a reply still being written, but they're given as they were before it, since they're what's continued
  messageIDs: Snowflake[],
  toolResults: ConversationToolResultTable[], // its tool results so far, from GeneratedReply. given again if their conversation has ended
}

// how a reply still being written can be cut short, by the buttons on its status message (see replies.ts)
interface ReplyControl {
  stop: AbortSignal, // no more tools: what's running is given up on, and the model answers right away with what it has
  cancel: AbortSignal, // drop the reply entirely. generateReply throws, and whatever started it cleans up
  // its author added a message while it was being written: this attempt is dropped, but what its tools did is kept for the next one
  restart?: AbortSignal,
  toolCallIDs: string[], // the tool results it saved, filled in as it goes, so a cancelled reply's can be marked as such
  toolCalls: { name: string, input: unknown }[], // the tools it's used, for the summary above it. kept across restarts
  files: OutgoingFile[], // what attach_file has attached to it. kept across restarts, like what its other tools did
}

// what a reply being written shows, on its status message, or in place of the reply while it's retried. under the tools it's used so far
const THINKING_STATUS = '-# thinking...';
const TYPING_STATUS = '-# typing...';
const STOPPED_STATUS = '-# ⏹️ stopped using tools, typing the reply...';
// in place of a reply that's still being written, wherever the model would otherwise see its status message
const WRITING_PLACEHOLDER = '[a reply the bot was still writing]';

// status messages and retried replies still being written. they show a status rather than anything said, so the model sees a placeholder
const writingMessages = new Set<Snowflake>();
function setWriting(messageID: Snowflake, writing: boolean): void {
  if (writing) writingMessages.add(messageID);
  else writingMessages.delete(messageID);
}

const STOPPED_TOOL_RESULT = 'Stopped by the user before it finished, so there is no result. It may still have taken effect.';
const STOPPED_NOTE = 'The user pressed Stop: no more tools. Reply now, with what you have so far.';
const STOPPED_EMPTY_REPLY = '-# stopped before it could reply';

// what a heartbeat was given, as saved for its summary
function heartbeatText(heartbeat: HeartbeatTable): string {
  return heartbeat.context ? `${heartbeat.prompt}\n\nContext: ${heartbeat.context}` : heartbeat.prompt;
}

// a heartbeat's final turn, in place of a message to answer
function heartbeatTurn(heartbeat: HeartbeatTable): string {
  return `<heartbeat name="${heartbeat.heartbeat_name}" time="${new Date().toLocaleString('en-US', { dateStyle: 'full', timeStyle: 'long' })}">
${heartbeat.prompt}
</heartbeat>
${heartbeat.context ? `<heartbeat_context>
${heartbeat.context}
</heartbeat_context>
` : ''}This is a scheduled heartbeat, not a message from anyone. Nothing from the channel is shown, so use fetch_channel or search_channel if you need to see what's been said.
${heartbeat.silent
    ? 'This heartbeat is silent: your reply isn\'t posted anywhere, so do what it asks with your tools. If something is worth saying in Discord, use send_message. End with a short note of what you did, for your own memory.'
    : `Your reply is posted in [#0]. If there's nothing worth posting, reply with exactly ${HEARTBEAT_OK} and nothing will be sent.`}`;
}

/**
 * How /chatbot tools lays out its modal: the groups it shows, in its two lists (a checkbox group holds at most 10).
 * Only the modal knows about groups: ticking or unticking one turns each of its tools on or off, which are saved one by one.
 * Tools are named as the model sees them, with openrouter's server tools (web_search, shell) by their name after "openrouter:".
 * Each MCP server is a checkbox of its own too, in a third list under these, keyed by mcpGroupKey in mcp.ts
 */
const TOOL_GROUPS: { list: 'discord' | 'other', key: string, label: string, description: string, tools: string[] }[] = [
  { list: 'discord', key: 'channels', label: 'Channels & messages', description: 'Read and search channels, send and delete its own messages, send embeds, create threads', tools: ['fetch_channel', 'search_channel', 'fetch_embed', 'send_message', 'delete_message', 'create_embed', 'create_thread'] },
  { list: 'discord', key: 'users', label: 'Users', description: 'Look up members and roles of the server', tools: ['search_users', 'list_users', 'view_user', 'view_role'] },
  { list: 'discord', key: 'roles', label: 'Roles', description: 'Create, edit, give, remove, and delete roles, for people who could themselves', tools: ['edit_role', 'manage_role', 'delete_role'] },
  { list: 'discord', key: 'reactions', label: 'Reactions, nickname & avatar', description: 'React to messages, change its own nickname and avatar', tools: ['react_to_message', 'change_nickname', 'set_avatar'] },
  { list: 'discord', key: 'memories', label: 'Memories & summaries', description: 'Save and read memories, search past conversations', tools: ['create_memory', 'edit_memory', 'list_memories', 'search_memories', 'view_memory', 'remove_memory', 'search_summaries'] },
  { list: 'discord', key: 'skills', label: 'Skills', description: 'Create, read, and manage its own skills', tools: ['create_skill', 'list_skills', 'view_skill', 'edit_skill', 'delete_skill'] },
  { list: 'discord', key: 'reminders', label: 'Reminders', description: 'Create and manage reminders', tools: ['create_reminder', 'edit_reminder', 'list_reminders', 'view_reminder', 'remove_reminder'] },
  { list: 'discord', key: 'heartbeats', label: 'Heartbeats', description: 'Schedule prompts for itself to run later', tools: ['list_heartbeats', 'create_heartbeat', 'edit_heartbeat', 'delete_heartbeat'] },
  { list: 'discord', key: 'counters', label: 'Counters', description: 'Change the server\'s counters', tools: ['list_counters', 'counter'] },
  { list: 'other', key: 'web_search', label: 'Web search', description: 'Search the web', tools: ['web_search'] },
  { list: 'other', key: 'fetch_url', label: 'Fetch URLs', description: 'Read web pages and call APIs', tools: ['fetch_url'] },
  { list: 'other', key: 'workspace', label: 'Workspace', description: 'Run commands and write files in its sandbox', tools: ['shell', 'run_command', 'write_file', 'edit_file'] },
  { list: 'other', key: 'images', label: 'Images & files', description: 'Look at images, read files from URLs or its workspace, and attach files to its replies', tools: ['view_image', 'read_file', 'attach_file'] },
  { list: 'other', key: 'x_search', label: 'X search', description: 'Search posts on X (costs about 5 cents a search)', tools: ['x_search'] },
  { list: 'other', key: 'bluesky', label: 'Bluesky', description: 'Read Bluesky, and post or DM where it\'s logged in', tools: ['bluesky', 'bluesky_act', 'bluesky_dms'] },
  { list: 'other', key: 'metacog', label: 'Metacog', description: 'Shift its own mindset, or structure its reasoning', tools: ['metacog'] },
  { list: 'other', key: 'add_mcp', label: 'Add MCP servers', description: 'Add MCP servers itself. Only ever in a DM with its owner', tools: ['add_mcp_tool'] },
];

// tools we execute ourselves, by the name the model sees. web search and shell run on OpenRouter's side.
// a function, rather than a constant, since tools.ts imports this file too, so its tools may not be loaded yet when this one is
function getLocalTools(): Record<string, LocalTool> {
  return {
    react_to_message: localTools.reactToMessage,
    change_nickname: localTools.changeNickname,
    set_avatar: localTools.setAvatar,

    create_reminder: localTools.createReminder,
    edit_reminder: localTools.editReminder,
    list_reminders: localTools.listReminders,
    view_reminder: localTools.viewReminder,
    remove_reminder: localTools.removeReminder,
    list_heartbeats: localTools.listHeartbeats,
    create_heartbeat: localTools.createHeartbeat,
    edit_heartbeat: localTools.editHeartbeat,
    delete_heartbeat: localTools.deleteHeartbeat,

    fetch_channel: localTools.fetchChannel,
    search_channel: localTools.searchChannel,
    fetch_embed: localTools.fetchEmbed,
    search_users: localTools.searchUsers,
    list_users: localTools.listUsers,
    view_user: localTools.viewUser,
    view_role: localTools.viewRole,
    edit_role: localTools.editRole,
    manage_role: localTools.manageRole,
    delete_role: localTools.deleteRole,
    send_message: localTools.sendMessage,
    delete_message: localTools.deleteMessage,
    create_embed: localTools.createEmbed,
    create_thread: localTools.createThread,

    create_memory: localTools.createMemory,
    edit_memory: localTools.editMemory,
    list_memories: localTools.listMemories,
    search_memories: localTools.searchMemories,
    view_memory: localTools.viewMemory,
    remove_memory: localTools.removeMemory,
    search_summaries: localTools.searchSummaries,

    create_skill: localTools.createSkill,
    list_skills: localTools.listSkills,
    view_skill: localTools.viewSkill,
    edit_skill: localTools.editSkill,
    delete_skill: localTools.deleteSkill,

    fetch_url: localTools.fetchURL,
    view_image: localTools.viewImage, // captions instead when the model has no vision, by replyContext.vision
    read_file: localTools.readFile,
    attach_file: localTools.attachFile,
    list_counters: localTools.listCounters,
    counter: localTools.counter,
    metacog: localTools.metacog,
    x_search: localTools.xSearch,
    bluesky: localTools.bluesky,
    bluesky_act: localTools.blueskyAct,
    bluesky_dms: localTools.blueskyDMs,

    run_command: localTools.runCommand,
    write_file: localTools.writeFile,
    edit_file: localTools.editFile,

    add_mcp_tool: localTools.addMcpTool,
  };
}

// every tool /chatbot tools can turn on and off, with whether it's on until a server says otherwise. openrouter's server tools
// aren't ours, so they're always on by default. a tool in no group is listed too, so it isn't left off just for not being in the modal.
// MCP servers are handled by getMcpOffers, and listed on their own in the modal
function toolDefaults(): ToolDefault[] {
  const local = getLocalTools();
  const names = new Set([...TOOL_GROUPS.flatMap((group) => group.tools), ...Object.keys(local)]);
  return [...names].map((name) => ({ name, defaultEnabled: local[name]?.defaultEnabled ?? true }));
}

/**
 * Whether a tool call could have changed something (sent a message, saved a memory, ran a command...), rather than only looked something up.
 * A dirty result is never forgotten, even when its reply is cancelled or regenerated, since what it did still happened.
 * Anything not listed counts as dirty, so a new tool is never silently forgotten
 */
function isDirtyCall(name: string, input: any): boolean {
  switch (name) {
    case 'fetch_channel':
    case 'search_channel':
    case 'fetch_embed':
    case 'search_users':
    case 'list_users':
    case 'view_user':
    case 'list_reminders':
    case 'view_reminder':
    case 'list_memories':
    case 'search_memories':
    case 'view_memory':
    case 'list_skills':
    case 'view_skill':
    case 'attach_file': // its files only go out with the reply, so if the reply is cancelled, nothing happened
    case 'list_counters':
    case 'list_heartbeats':
    case 'search_summaries':
    case 'view_image':
    case 'read_file': // it can save to the workspace, but only a download, which doing again is harmless
    case 'metacog':
    case 'x_search':
    case 'bluesky':
    case 'web_search':
      return false;
    case 'bluesky_dms': return input?.action === 'send';
    case 'fetch_url': return (input?.method ?? 'GET') !== 'GET';
    default: return true;
  }
}

// a short phrase for what one tool call did, e.g. ['searched', '"weather today"']. calls with the same verb are listed together
function describeToolCall(name: string, input: any): [string, string] {
  // plain text only, since it's shown as discord markdown, where backticks or a <@id> would break or ping.
  // user and role refs too, since the header goes through formatResponse with the reply, which turns them into pings
  const clip = (value: unknown, max = 40) => {
    const text = String(value ?? '').replace(/\s+/g, ' ').replace(/[`*_~|<>\\]/g, '')
      .replace(/\[@\d+\]/g, 'a user')
      .replace(/\[&\d+\]/g, 'a role')
      .trim();
    const clipped = text.length > max ? `${text.substring(0, max - 1)}…` : text;
    return clipped.replace(/https?:\/\/\S+/g, (url) => `<${url}>`); // after clipping, so the brackets are never cut off. <> stops discord embedding links
  };
  const quote = (value: unknown) => (value ? `"${clip(value)}"` : '');
  const host = (url: unknown) => {
    try { return new URL(String(url)).hostname; } catch { return clip(url); }
  };
  const actionVerbs: Record<string, string> = { create: 'created', add: 'updated', set: 'set', edit: 'edited', delete: 'deleted' };

  switch (name) {
    case 'web_search': return ['searched', quote(input.query)];
    case 'x_search': return ['searched X for', quote(input.query)];
    case 'bluesky':
      if (input.action === 'search') return ['searched Bluesky for', quote(input.target)];
      if (input.action === 'notifications') return ['checked Bluesky notifications', ''];
      return [`${input.more ? 'scrolled' : 'read'} Bluesky`, clip(input.target) || input.action];
    case 'bluesky_act': {
      const blueskyVerbs: Record<string, string> = {
        post: 'posted on Bluesky',
        reply: 'replied on Bluesky',
        delete: 'deleted a Bluesky post',
        like: 'liked a Bluesky post',
        unlike: 'unliked a Bluesky post',
        repost: 'reposted on Bluesky',
        unrepost: 'undid a Bluesky repost',
        mark_read: 'marked Bluesky notifications read',
        edit_profile: 'edited Bluesky profile',
        // these say who
        follow: 'followed on Bluesky',
        unfollow: 'unfollowed on Bluesky',
        mute: 'muted on Bluesky',
        unmute: 'unmuted on Bluesky',
        block: 'blocked on Bluesky',
        unblock: 'unblocked on Bluesky',
      };
      const verb = blueskyVerbs[input.action] ?? `used ${name}`;
      if (input.action === 'post' || input.action === 'reply') return [verb, quote(input.text)];
      return [verb, ['follow', 'unfollow', 'mute', 'unmute', 'block', 'unblock'].includes(input.action) ? clip(input.target) : ''];
    }
    case 'bluesky_dms':
      if (input.action === 'send') return ['sent a Bluesky DM to', clip(input.with)];
      if (input.action === 'read') return ['read Bluesky DMs with', clip(input.with)];
      return ['checked Bluesky DMs', ''];
    case 'fetch_url': return ['fetched', host(input.url)];
    case 'view_image': return ['looked at images', ''];
    case 'read_file': return input.url ? ['read a file from', host(input.url)] : ['read', clip(input.path)];
    // a verb of its own for each mode, so two in one reply aren't run together. a call missing its fields failed, so it's just the verb
    case 'metacog': {
      const list = (items: unknown) => (Array.isArray(items) ? items.map((item) => quote(item)).filter(Boolean).join(' / ') : '');
      switch (input.mode) {
        case 'feel': return ['felt', [clip(input.sigil, 8), quote(input.quality)].filter(Boolean).join(' ')];
        case 'drugs': return ['took', input.displaces ? `${clip(input.substance)}, replacing ${quote(input.displaces)}` : clip(input.substance)];
        case 'become': return ['became', clip(input.name)];
        case 'name': return ['named', quote(input.named)];
        case 'ritual': return ['performed a ritual for', quote(input.threshold)];
        case 'counterfactual': return ['dropped the assumption', quote(input.wall_to_remove)];
        case 'deconstruct': return ['deconstructed', quote(input.subject)];
        case 'synthesis': {
          const lenses = [input.lens_a, input.lens_b, input.lens_c].map((lens) => clip(lens?.name, 20)).filter(Boolean).join(' / ');
          return ['weighed', [lenses, input.problem ? `on ${quote(input.problem)}` : ''].filter(Boolean).join(' ')];
        }
        case 'fork': return ['forked into', list(input.threads)];
        case 'tether': return ['anchored to', quote(input.anchor_point)];
        default: return ['reflected', clip(input.mode)];
      }
    }
    case 'shell':
    case 'run_command': return ['ran', quote(input.command ?? (Array.isArray(input.commands) ? input.commands.join('; ') : ''))];
    case 'write_file': return ['wrote', clip(input.path)];
    case 'edit_file': return ['edited', clip(input.path)];
    // channel refs like [#3] are left as written, so they're turned into channel links with the rest of the reply
    case 'fetch_channel': return ['read', clip(input.channel) || 'this channel'];
    case 'search_channel': return [`searched ${clip(input.channel) || 'this channel'} for`, quote(input.query ?? input.author)];
    case 'send_message': return input.user ? ['sent a DM to', clip(input.user)] : ['sent a message in', clip(input.channel) || 'this channel'];
    case 'delete_message': return ['deleted its message', clip(input.message_id)];
    case 'create_embed': return ['sent an embed in', clip(input.channel) || 'this channel'];
    case 'create_thread': return ['created thread', quote(input.name)];
    case 'react_to_message': return ['reacted', clip(input.emoji, 8)];
    case 'change_nickname': return ['changed nickname to', quote(input.nickname) || 'default'];
    case 'set_avatar': return [input.reset ? 'reset its avatar' : 'changed its avatar', ''];
    case 'create_reminder': return ['created reminder', quote(input.reminder_name)];
    case 'edit_reminder': return ['edited reminder', quote(input.reminder_name)];
    case 'view_reminder': return ['checked reminder', quote(input.reminder_name)];
    case 'remove_reminder': return ['removed reminder', quote(input.reminder_name)];
    case 'list_reminders': return ['listed reminders', ''];
    case 'create_memory': return ['saved memory', quote(input.name)];
    case 'edit_memory': return ['updated memory', quote(input.name)];
    case 'view_memory': return ['read memory', quote(input.name)];
    case 'remove_memory': return ['forgot memory', quote(input.name)];
    case 'list_memories': return ['listed memories', ''];
    case 'search_memories': return ['searched memories for', quote(input.query)];
    case 'search_summaries': return ['searched summaries for', quote(input.query)];
    case 'attach_file': return ['attached', (input.files ?? []).map((file: any) => quote(file.name || (file.path ?? file.url ?? '').split('/').pop())).join(', ')];
    case 'create_skill': return ['created skill', quote(input.name)];
    case 'edit_skill': return ['edited skill', quote(input.name)];
    case 'view_skill': return ['read skill', quote(input.name)];
    case 'delete_skill': return ['deleted skill', quote(input.name)];
    case 'list_skills': return input.name ? ['searched skills for', quote(input.name)] : ['listed skills', ''];
    case 'list_counters': return ['listed counters', ''];
    case 'list_heartbeats': return ['listed heartbeats', ''];
    case 'counter': return [`${actionVerbs[input.action] ?? input.action} counter`, quote(input.name)];
    case 'create_heartbeat': return ['created heartbeat', quote(input.name)];
    case 'edit_heartbeat': return ['edited heartbeat', quote(input.name)];
    case 'delete_heartbeat': return ['deleted heartbeat', quote(input.name)];
    // role refs like [&2] are left as written, so they're turned into role mentions with the rest of the reply
    case 'view_role': return ['viewed role', clip(input.role)];
    case 'edit_role': return input.role ? ['edited role', clip(input.role)] : ['created role', quote(input.name)];
    case 'manage_role': return input.action === 'remove' ? [`removed ${clip(input.role)} from`, clip(input.user)] : [`gave ${clip(input.role)} to`, clip(input.user)];
    case 'delete_role': return ['deleted role', clip(input.role)];
    case 'add_mcp_tool': return ['added MCP server', quote(input.name)];
    default: return [`used ${name}`, ''];
  }
}

// shown above the reply: each tool once, with how many times it was used, then a line on what they were used for
function formatToolHeader(calls: { name: string, input: unknown }[]): string {
  if (calls.length === 0) return '';

  const counts = new Map<string, number>();
  calls.forEach((call) => counts.set(call.name, (counts.get(call.name) ?? 0) + 1));
  const used = [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(', ');

  const byVerb = new Map<string, string[]>();
  calls.forEach((call) => {
    const [verb, detail] = describeToolCall(call.name, call.input ?? {});
    const details = byVerb.get(verb) ?? [];
    if (detail && !details.includes(detail)) details.push(detail);
    byVerb.set(verb, details);
  });
  let synopsis = [...byVerb].map(([verb, details]) => (details.length > 0 ? `${verb} ${details.join(', ')}` : verb)).join(' · ');
  if (synopsis.length > MAX_TOOL_SYNOPSIS_LENGTH) synopsis = `${synopsis.substring(0, MAX_TOOL_SYNOPSIS_LENGTH - 1)}…`;
  if (synopsis.lastIndexOf('<') > synopsis.lastIndexOf('>')) synopsis += '>'; // cut partway through a link, so it'd embed without its closing bracket

  return `> -# used ${used}\n> -# ${synopsis}`;
}

/**
 * Generates the chatbot's reply, and saves the conversation it's part of.
 * A heartbeat gets a conversation of its own, which the caller summarizes once it has sent the reply.
 * Sending, and handling errors, is left to the caller
 */
async function generateReply(serverID: Snowflake, trigger: ReplyTrigger): Promise<GeneratedReply> {
  const { channel } = trigger;
  const userMessage = 'message' in trigger ? trigger.message : undefined;
  const messageReference = 'message' in trigger ? trigger.reference : undefined;
  const recentMessages = 'context' in trigger ? trigger.context : [];
  const heartbeat = 'heartbeat' in trigger ? trigger.heartbeat : undefined;
  const heartbeatConversationID = 'heartbeat' in trigger ? trigger.conversation_id : undefined;
  const continuation = 'continuation' in trigger ? trigger.continuation : undefined;
  // a continued reply waits for any digests or summary still being written about what it did so far, so it's given them
  const continuedConversations = [...new Set([continuation?.conversation_id, ...continuation?.toolResults.map((result) => result.conversation_id) ?? []])]
    .filter((id): id is string => !!id);
  await Promise.all(continuedConversations.map(waitForCompaction));
  const continuedSummaries = (await Promise.all(continuedConversations.map(waitForSummary))).filter((summary) => !!summary);

  const chatbot = getChatbot(serverID)!;
  const model = chatbot.model ?? DEFAULT_MODEL;
  const vision = supportsImages(model);
  const enabledToolNames = new Set(getEnabledTools(serverID, toolDefaults()));
  // a DM with the bot's owner is a server of its own, with no guild behind it. it gets full control over every server instead
  const isDM = isDMServer(serverID);
  const guild = isDM ? undefined : await discordClient.guilds.fetch(serverID);
  // the workspace is shared like the main memories, so detached servers don't get it. a DM always does, even when private, since it has full control
  const useSandbox = isSandboxEnabled() && (isAttached(serverID) || isDM);

  let conversation = heartbeat ? undefined : getConversationByChannel(channel.id);
  if (heartbeat) {
    // already expired, so it's never taken as the channel's active conversation. if the bot stops mid-beat, startup summarizes it
    conversation = {
      conversation_id: heartbeatConversationID!,
      channel_id: channel.id,
      source_id: serverID,
      platform: 'discord',
      expires_at: Date.now(),
    };
  } else if (!conversation) { // if no active conversations, create a new one
    conversation = {
      conversation_id: `${channel.id}${userMessage!.id}`,
      channel_id: channel.id,
      source_id: serverID,
      platform: 'discord',
      expires_at: Date.now() + 3_600_000, // expires in an hour
    };
  } else {
    conversation.expires_at = Date.now() + 3_600_000; // expires in an hour
    // delete any current archival task for this conversation
    cron.getTasks().forEach((task) => {
      if (task.name === conversation?.conversation_id) {
        task.destroy();
      }
    });
  }

  // save the conversation (or its new expiry), so its index and messages have something to reference
  upsertConversation(conversation);

  // schedule new archive task. a heartbeat's is summarized by its caller instead
  if (!heartbeat) {
    cron.schedule(millisToCronSchedule(conversation.expires_at)!, () => summarizeConversation(conversation.conversation_id), {
      name: conversation.conversation_id,
    });
  }

  const conversationContext = getConversationMessages(conversation.conversation_id);
  // with vision, the model is shown the images themselves, so their captions are made alongside the reply, and saved once they're done.
  // the bot's own messages are captioned first as usual, since an assistant turn can't hold images
  const pendingCaptions = new Map<string, Promise<string>>();
  // other files get a line each too, after the images. the readable ones are kept here until their message is saved, and saved with it.
  // the big or unreadable ones are saved to the sandbox now, so this only runs once per message
  const pendingFiles = new Map<string, KeptFile[]>();
  const describe = async (message: Message): Promise<string> => {
    const isBot = message.author.id === discordClient.user?.id;
    const { lines: fileLines, files } = isBot ? { lines: [], files: [] } : await describeFiles(message, useSandbox);
    if (files.length > 0) pendingFiles.set(message.id, files);
    const withFileLines = (text: string) => [text, ...fileLines].filter(Boolean).join('\n');
    if (!vision || isBot) return withFileLines(await withCaptions(message));
    pendingCaptions.set(message.id, withCaptions(message).then(withFileLines));
    return withFileLines(withImagePlaceholders(message));
  };
  // filtered before captioning, so messages already saved (with their captions) aren't captioned again
  const uniqueContext: ConversationMessageTable[] = await Promise.all(recentMessages.filter((txt) => !conversationContext.find((convoTxt) => convoTxt.message_id === txt.id))
    .map(async (ctx) => {
      const writing = writingMessages.has(ctx.id) && !continuation?.messageIDs.includes(ctx.id);
      const content = writing ? WRITING_PLACEHOLDER : await describe(ctx);

      return {
        conversation_id: conversation.conversation_id,
        message_id: ctx.id,
        // the bot's own earlier replies are its turns, not a user's
        role: ctx.author.id === discordClient.user?.id ? 'assistant' : 'user',

        author_id: ctx.author.id,
        author_name: ctx.author.displayName,
        user_id: upsertDiscordUser(ctx.author),
        timestamp: ctx.createdTimestamp,

        reference_id: ctx.reference?.messageId ?? undefined,
        message_content: content,
        token_count: estimateTokens(content),
      };
    }));
  // a retried reply's message is already saved, with its captions, so it's reused rather than captioned and added again
  const savedUserMessage = userMessage && conversationContext.find((msg) => msg.message_id === userMessage.id);
  const userContent = userMessage && !savedUserMessage ? await describe(userMessage) : '';
  const userConvoMessage: ConversationMessageTable | undefined = savedUserMessage ?? (userMessage && {
    conversation_id: conversation.conversation_id,
    role: 'user',
    author_name: userMessage.author.displayName,
    author_id: userMessage.author.id,
    user_id: upsertDiscordUser(userMessage.author),
    message_id: userMessage.id,
    reference_id: messageReference?.id ?? undefined,
    timestamp: userMessage.createdTimestamp,
    message_content: userContent,
    token_count: estimateTokens(userContent),
  });

  conversationContext.push(...uniqueContext);
  if (userConvoMessage && !savedUserMessage) conversationContext.push(userConvoMessage);

  // saved so the summary knows why the bot posted, but kept out of conversationContext, since it's given as the last turn instead.
  // saved now, rather than with the rest, so it's there even if the reply fails partway
  const heartbeatContent = heartbeat ? heartbeatText(heartbeat) : '';
  const heartbeatMessage: ConversationMessageTable | undefined = heartbeat && {
    conversation_id: conversation.conversation_id,
    role: 'user',
    author_name: 'heartbeat',
    author_id: 'heartbeat',
    message_id: `heartbeat${Date.now()}`,
    timestamp: Date.now(),
    message_content: heartbeatContent,
    token_count: estimateTokens(heartbeatContent),
  };
  if (heartbeatMessage) insertConversationMessage(heartbeatMessage);

  // add the referenced message to beginning of context if it isn't already included
  let referenceMessage: ConversationMessageTable | undefined;

  if (messageReference) {
    if (!conversationContext.find((stm) => messageReference.id === stm.message_id)) {
      referenceMessage = {
        role: messageReference.author.id === discordClient.user?.id ? 'assistant' : 'user',
        conversation_id: conversation.conversation_id,
        timestamp: messageReference.createdTimestamp,
        author_id: messageReference.author.id,
        author_name: messageReference.author.displayName,
        user_id: upsertDiscordUser(messageReference.author),
        message_content: writingMessages.has(messageReference.id) ? WRITING_PLACEHOLDER : await describe(messageReference), // saved with the rest, so it's captioned too
        message_id: messageReference.id,
      };
    }
  }

  // what's being answered: the user's message, or the heartbeat's prompt
  const promptMessage = (userConvoMessage ?? heartbeatMessage)!;
  // summaries and past messages are found by similarity to it, padded with what led up to it:
  // the last few messages of the conversation (or the heartbeat's prompt, which is kept out of it), plus the message being replied to
  const embeddingQuery = similarityQuery(conversationContext, heartbeatMessage, referenceMessage ?? conversationContext.find((msg) => msg.message_id === messageReference?.id));
  // they're a nice-to-have, so a failed embedding call shouldn't stop the reply. the latest summaries are still given without it
  const promptEmbedding = await getEmbedding(embeddingQuery).catch((error) => {
    console.error(error);
    return undefined;
  });
  const relevantSummaries = getRelevantSummaries(conversation, promptEmbedding);
  // a continued reply whose conversation has ended: that conversation's summary is what's left of it, so it's always given
  continuedSummaries.forEach((summary) => {
    if (summary.conversation_id === conversation.conversation_id || relevantSummaries.some((given) => given.conversation_id === summary.conversation_id)) return;
    relevantSummaries.push(summary);
  });
  relevantSummaries.sort((a, b) => a.timestamp - b.timestamp);
  const relevantMessages = (() => {
    try {
      return getRelevantMessages(conversation, promptEmbedding);
    } catch (error) {
      console.error(error);
      return [];
    }
  })();

  // sort by chronological order
  conversationContext.sort((msg1, msg2) => msg1.timestamp - msg2.timestamp);

  // the latest results in full, and older ones by their digest, so a long conversation's prompt doesn't keep growing. the full results are still kept for the summary
  // a continued reply's tool results from a conversation that's since ended are given again, since summarizing deletes them.
  // as they are now if they're still there (e.g. with newer digests), or as they were when the reply finished
  const live = new Map(continuedConversations.filter((id) => id !== conversation.conversation_id)
    .flatMap((id) => getConversationToolResults(id)).map((result) => [result.tool_call_id, result]));
  const carriedResults = (continuation?.toolResults ?? []).filter((result) => result.conversation_id !== conversation.conversation_id)
    .map((result) => live.get(result.tool_call_id) ?? result);
  const toolContext = splitToolResults([...carriedResults, ...getVisibleToolResults(conversation.conversation_id)].sort((a, b) => a.timestamp - b.timestamp));
  const filesOf = (messageID: string) => pendingFiles.get(messageID) ?? getConversationFiles(conversation.conversation_id, messageID);
  const agentInput = await formatInput(guild, channel, conversation, referenceMessage, toolContext, conversationContext, vision, filesOf);
  const indexMsg = agentInput.shift()!;
  // dated, so the model can tell how long ago it was
  const formatDate = (timestamp: number) => new Date(timestamp).toLocaleDateString('en-US', { dateStyle: 'medium' });
  const summaryStr = relevantSummaries.map((summary) => `<summary date="${formatDate(summary.timestamp)}">${summary.summary}</summary>`).join('\n');
  // the date only, not the time. where it was said, so the bot can tell a message from another server or channel
  const relevantMessageStr = relevantMessages.map((msg) => `<msg date="${formatDate(msg.timestamp)}"${msg.role === 'assistant' ? ' you="true"' : ''} user_id="${msg.author_id}" nick="${msg.author_name}"`
    + `${msg.server_id && msg.server_id !== serverID ? ` server_id="${msg.server_id}"` : ''}${msg.channel_id ? ` channel_id="${msg.channel_id}"` : ''}>${msg.message_content}</msg>`).join('\n');
  const memories = getMemories(serverID);
  // only their name and description: the model reads the whole of one with view_skill when it needs it
  const attr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const skillStr = getRelevantSkills(serverID, promptEmbedding)
    .map((skill) => `<skill name="${attr(skill.name)}">${skill.description}</skill>`).join('\n');
  const workspaceNotes = useSandbox ? await readNotes() : '';
  // given to every tool by the bot, never by the model
  const replyContext = {
    server_id: serverID,
    channel_id: channel.id, // where heartbeats the bot schedules will post, and the default channel for channel tools
    conversation_id: conversation.conversation_id, // for resolving refs like [#3], and saving what send_message sends
    // memory tools save to the shared context unless the server is detached. a DM shares unless it's been made private
    shareable: isAttached(serverID),
    reference_message_id: messageReference?.id, // the message the user is replying to, shown to the model as [$0]
    dm: isDM || undefined, // full control: channel and server tools can reach any server the bot is in
    vision, // view_image shows the image itself, or a caption of it for a model without vision
    requester_id: userMessage?.author.id, // role tools check what they could do themselves. a heartbeat has no one asking
  };
  // attach_file adds to these. a silent heartbeat's reply isn't posted, so it has nowhere to attach them, and is told to use send_message
  const replyFiles = trigger.control?.files ?? [];
  if (!heartbeat?.silent) bindReplyFiles(replyContext, replyFiles);

  // the server's prompt modules in order, by default `system` (SYSTEM.md, unless it's been set) and `persona`
  const systemPrompt = `${buildPromptModules(serverID)}
    <message_splitting>
      Write ${NEW_MESSAGE_TOKEN} to end your current Discord message and start a new one. Use it sparingly, like a person sending a quick follow-up.
    </message_splitting>
    <relevant_summaries>
      ${summaryStr}
    </relevant_summaries>
    ${relevantMessageStr ? `<relevant_messages>
      Past messages from earlier conversations that may relate to this one, for reference. They're not part of this conversation.
      ${relevantMessageStr}
    </relevant_messages>` : ''}
    <memory_list>
      ${memories.map((memory) => memory.name).join('\n')}
    </memory_list>
    ${skillStr ? `<skills>
      Skills that may relate to this conversation: instructions for how to do something. Read the whole of one with view_skill before following it.
      ${skillStr}
    </skills>` : ''}
    ${workspaceNotes ? `<workspace_notes>
      ${workspaceNotes}
    </workspace_notes>` : ''}
    ${isDM ? dmContext(chatbot) : ''}
    <conversation conversation_id="${conversation.conversation_id}" server_id="${serverID}" current_date="${new Date().toLocaleString('en-US', { dateStyle: 'full', timeStyle: 'long' })}" />
    <index>
      ${indexMsg.content}
    </index>`;

  // models without tool support get none, rather than an error. tools in groups turned off with /chatbot tools are filtered out below
  const offeredTools: ModelTool[] | undefined = chatbot.tools_enabled && supportsTools(model) ? [
    {
      type: 'openrouter:web_search',
      parameters: { engine: 'native', maxResults: 20 }, // "native" on Grok includes X search
    },
    // our own persistent workspace when it's set up and the server is attached. otherwise openrouter's shell, which is a fresh container each reply
    ...(useSandbox ? [
      toModelTool('run_command', localTools.runCommand),
      toModelTool('write_file', localTools.writeFile),
      toModelTool('edit_file', localTools.editFile),
    ] : [{
      // runs commands in a sandbox on openrouter's side (python 3.11 and node 22 are installed), never on this machine.
      // network is limited to package registries, so it can still pip/npm install
      type: 'openrouter:shell',
      parameters: {
        engine: 'openrouter',
        environment: {
          type: 'container_auto',
          networkPolicy: { type: 'allowlist', allowedDomains: ['*'] },
        },
      },
    } as ModelTool]),
    toModelTool('react_to_message', localTools.reactToMessage),
    toModelTool('change_nickname', localTools.changeNickname),
    toModelTool('set_avatar', localTools.setAvatar),
    toModelTool('create_reminder', localTools.createReminder),
    toModelTool('edit_reminder', localTools.editReminder),
    toModelTool('list_reminders', localTools.listReminders),
    toModelTool('view_reminder', localTools.viewReminder),
    toModelTool('remove_reminder', localTools.removeReminder),
    toModelTool('list_heartbeats', localTools.listHeartbeats),
    toModelTool('create_heartbeat', localTools.createHeartbeat),
    toModelTool('edit_heartbeat', localTools.editHeartbeat),
    toModelTool('delete_heartbeat', localTools.deleteHeartbeat),
    toModelTool('fetch_channel', localTools.fetchChannel),
    toModelTool('search_channel', localTools.searchChannel),
    toModelTool('fetch_embed', localTools.fetchEmbed),
    toModelTool('search_users', localTools.searchUsers),
    toModelTool('list_users', localTools.listUsers),
    toModelTool('view_user', localTools.viewUser),
    toModelTool('view_role', localTools.viewRole),
    toModelTool('edit_role', localTools.editRole),
    toModelTool('manage_role', localTools.manageRole),
    toModelTool('delete_role', localTools.deleteRole),
    toModelTool('send_message', localTools.sendMessage),
    toModelTool('delete_message', localTools.deleteMessage),
    toModelTool('create_embed', localTools.createEmbed),
    toModelTool('create_thread', localTools.createThread),
    toModelTool('create_memory', localTools.createMemory),
    toModelTool('edit_memory', localTools.editMemory),
    toModelTool('list_memories', localTools.listMemories),
    toModelTool('search_memories', localTools.searchMemories),
    toModelTool('view_memory', localTools.viewMemory),
    toModelTool('remove_memory', localTools.removeMemory),
    toModelTool('search_summaries', localTools.searchSummaries),
    toModelTool('create_skill', localTools.createSkill),
    toModelTool('list_skills', localTools.listSkills),
    toModelTool('view_skill', localTools.viewSkill),
    toModelTool('edit_skill', localTools.editSkill),
    toModelTool('delete_skill', localTools.deleteSkill),
    toModelTool('fetch_url', localTools.fetchURL),
    // the same tool either way, but a model without vision is told it gets a description of the image, and can ask about it
    toModelTool('view_image', vision ? localTools.viewImage : localTools.viewImageCaptioned),
    toModelTool('read_file', localTools.readFile),
    toModelTool('attach_file', localTools.attachFile), // nothing is sent until the reply is, so a cancelled reply's files are never posted // offered without a workspace too, where it can still read urls
    toModelTool('list_counters', localTools.listCounters),
    toModelTool('counter', localTools.counter),
    toModelTool('metacog', localTools.metacog),
    // only offered once the key is in .env, so the model doesn't reach for a tool that can't work
    ...(process.env.TWITTER_API_KEY ? [toModelTool('x_search', localTools.xSearch)] : []),
    toModelTool('bluesky', localTools.bluesky), // always offered, since most of it works through the public API without a login
    // acting as the bot's account is public, and its DMs are private, so only attached servers get these, and only once there's a login
    ...(process.env.BLUESKY_HANDLE && (isAttached(serverID) || isDM) ? [
      // toModelTool('bluesky_act', localTools.blueskyAct),
      toModelTool('bluesky_dms', localTools.blueskyDMs),
    ] : []),
    // it can reach any server and private addresses, so only the bot's owner gets it
    ...(isDM ? [toModelTool('add_mcp_tool', localTools.addMcpTool)] : []),
  ] : undefined;
  // server tools have no name, only a type like openrouter:web_search
  const enabledTools = offeredTools?.filter((t) => enabledToolNames.has('name' in t ? t.name : serverToolName(t)!));
  // each MCP server's tools, by the name the model sees. asked again after add_mcp_tool adds one here, so it can use them right away
  const loadMcpTools = async () => (offeredTools ? getMcpOffers(serverID) : new Map<string, McpOffer>());
  const withMcpTools = (offers: Map<string, McpOffer>) => {
    const all = [...enabledTools ?? [], ...[...offers].map(([name, offer]) => toMcpModelTool(name, offer))];
    return all.length ? all : undefined;
  };
  let mcpTools = await loadMcpTools();
  let tools = withMcpTools(mcpTools);

  const localToolMap = getLocalTools();

  const messages = agentInput as ModelInput[];
  // the heartbeat goes in as the last turn, in place of a message to answer. it isn't saved, so it never looks like something a person said
  if (heartbeat) messages.push({ role: 'user', content: heartbeatTurn(heartbeat) });
  // a continuation is given nothing more: its input ends with the reply so far, as the model's own turns, for it to carry on from

  let streamStr = '';
  let stopReason: StopReason | undefined;
  let ended = false; // the loop ended on its own, rather than running out of steps

  // this reply's own tool results, where they are in messages, so older ones can be compacted to digests as it goes
  const replyResults: { index: number, result: ConversationToolResultTable, compacted: boolean }[] = [];
  const savedResults = new Map<string, ConversationToolResultTable>(); // by call id, as saved
  const toolCalls = trigger.control?.toolCalls ?? []; // for the header above the reply, and the live one on its status

  const { stop, cancel, restart, toolCallIDs } = trigger.control ?? {};
  // Cancel, or a restart, cut the model off mid-stream, and end this attempt
  const abort = cancel && restart ? AbortSignal.any([cancel, restart]) : cancel;
  // settles the moment Stop, Cancel, or a restart happens, so tools still running are given up on right away, rather than waited for
  const interrupted = new Promise<void>((resolve) => {
    [stop, abort].forEach((signal) => {
      if (signal?.aborted) resolve();
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
  });

  // the status: the tools used so far, then what it's doing now. once stopped, it says so until the reply is done
  let stage = THINKING_STATUS;
  const showStatus = (newStage?: string) => {
    if (newStage && !stop?.aborted) stage = newStage;
    trigger.onStatus?.([formatToolHeader(toolCalls), stage].filter(Boolean).join('\n'));
  };
  stop?.addEventListener('abort', () => { stage = STOPPED_STATUS; showStatus(); }, { once: true });
  if (stop?.aborted) stage = STOPPED_STATUS;
  showStatus(); // a restarted reply's status shows the tools from before it
  // saved as each one runs, so a reply that fails partway still has a record of what it did. once it's cancelled, only what could have
  // changed something is kept, marked as from a cancelled reply. a lookup that finishes late is dropped
  const saveToolResult = (result: ConversationToolResultTable, input: unknown) => {
    const dirty = isDirtyCall(result.tool_name, input);
    if (cancel?.aborted && !dirty) return;
    insertConversationToolResult({ ...result, dirty, discarded: cancel?.aborted ? 'cancelled' : undefined, input: input === undefined ? undefined : JSON.stringify(input) });
    toolCallIDs?.push(result.tool_call_id);
  };

  // judged once, so every step of the reply below uses the same effort. the referenced message may already be part of the context
  let reasoningEffort = chatbot.reasoning_effort ?? DEFAULT_REASONING_EFFORT;
  if (reasoningEffort === AUTO_EFFORT && getSupportedEfforts(model).length > 0) {
    const reference = referenceMessage ?? conversationContext.find((msg) => msg.message_id === messageReference?.id);
    reasoningEffort = await judgeEffort({ message: promptMessage, reference, toolResults: toolContext, memories }, abort);
  }

  // the SDK doesn't run tools for us, so loop until the model stops asking for them
  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    abort?.throwIfAborted();
    // the tools it was using are done, so it's back to thinking, until the stream says it's typing or using another one
    if (step > 0) showStatus(THINKING_STATUS);
    // after Stop, this is the last call, whatever comes back
    const finishing = !!stop?.aborted;
    const stream = await openRouter.beta.responses.send({
      responsesRequest: {
        model,
        ...(supportsTemperature(model) ? { temperature: temperatureFor(model, chatbot.temperature ?? DEFAULT_TEMPERATURE) } : {}),
        // reasoning counts toward it too. openrouter treats 0 as no limit, and refuses the request if the credits can't cover that much output
        maxOutputTokens: 20_000,
        instructions: systemPrompt,
        reasoning: reasoningFor(model, reasoningEffort),
        input: messages,
        tools,
        // a PDF for a model that can't read one is turned into text with the free engine. otherwise openrouter falls back to paid OCR.
        // it only reads PDFs with a text layer, so a scanned one comes back empty
        ...(supportsFiles(model) ? {} : { plugins: [{ id: 'file-parser' as const, pdf: { engine: 'cloudflare-ai' as const } }] }),
        // after Stop, it has to answer rather than call another tool
        ...(finishing && tools ? { toolChoice: 'none' as const } : {}),
        stream: true,
      },
    }, { fetchOptions: { signal: abort } });

    let stepText = ''; // text from this round only, so a "let me check" before a tool call doesn't get posted alongside the real answer
    let afterToolUse = false; // server tools (web search, shell) run mid-response, so text can continue right after one
    // server tools run on OpenRouter's side, in the middle of the response. each is listed as soon as it finishes, rather than once the response ends
    const listedServerTools = new Set<string>();
    const listServerTool = (item: any) => {
      listedServerTools.add(item.id);
      toolCalls.push({ name: serverToolName(item)!, input: item.action });
    };
    let response: OpenResponsesResult | undefined;
    for await (const event of stream) {
      if (event.type === 'response.output_item.added') {
        const toolName = serverToolName(event.item) ?? (event.item.type === 'function_call' ? event.item.name : undefined);
        if (toolName) {
          showStatus(`-# using ${toolName}...`);
          afterToolUse = true;
        } else if (event.item.type === 'reasoning') {
          showStatus(THINKING_STATUS);
        }
      } else if (event.type === 'response.output_item.done' && serverToolName(event.item)) {
        listServerTool(event.item);
        showStatus(THINKING_STATUS); // it's done, and the model carries on
      } else if (event.type === 'response.output_text.delta') {
        if (stage !== TYPING_STATUS && !stop?.aborted) showStatus(TYPING_STATUS);
        let text = event.delta;
        if (afterToolUse) {
          // the model never adds a line break itself, so text before and after a tool would run together ("...hellOKAY...").
          // exactly one break, and only after real text: whitespace on either side of the tool is dropped,
          // and the break waits for the first delta that isn't only whitespace
          text = text.replace(/^\s+/, '');
          if (text) {
            stepText = stepText.trim() ? `${stepText.trimEnd()}\n` : '';
            afterToolUse = false;
          }
        }
        stepText += text;
      } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        response = event.response;
      } else if (event.type === 'response.failed') {
        throw new Error(event.response.error?.message ?? 'The response failed');
      } else if (event.type === 'error') {
        throw new Error(event.message);
      }
    }
    if (!response) throw new Error('The response ended without finishing');
    streamStr = unwrapTextParts(stepText, response.model) || streamStr; // keep the earlier text if the final round has none

    // record server-side tool calls (web search, shell), which come back already executed. a shell call has its results on it.
    // a web search's are citations on the messages after it
    const { output } = response;
    output.forEach((item: any, i) => {
      const toolName = serverToolName(item);
      if (!toolName) return;

      const { sources, ...input } = item.action ?? {};
      let results = item.output;
      if (!results) {
        // up to the next call of the same tool, since other tools' calls can come in between (e.g. a search then a shell call)
        const nextCall = output.findIndex((other, j) => j > i && serverToolName(other) === toolName);
        const citations = output.slice(i + 1, nextCall === -1 ? undefined : nextCall)
          .flatMap((other) => (other.type === 'message' ? other.content : []))
          .flatMap((part) => (part.type === 'output_text' ? part.annotations ?? [] : []))
          .flatMap((annotation) => (annotation.type === 'url_citation' ? [{ title: annotation.title, url: annotation.url, cited_text: (annotation as any).content }] : []));
        results = citations.length > 0 ? citations : sources;
      }

      // already listed while it streamed, almost always
      if (!listedServerTools.has(item.id)) {
        listServerTool(item);
        showStatus();
      }
      saveToolResult({
        conversation_id: conversation.conversation_id,
        timestamp: Date.now(),
        tool_call_id: item.callId ?? item.id,
        tool_name: toolName,
        output: JSON.stringify({ input, results }),
      }, input);
    });

    // even if it asks for a tool anyway, it gets no more calls
    if (finishing) {
      if (!streamStr.trim()) streamStr = STOPPED_EMPTY_REPLY;
      stopReason = 'stopped';
      ended = true;
      break;
    }

    const toolUses = output.filter((item) => item.type === 'function_call');
    if (response.status !== 'completed') stopReason = 'cut_off';
    if (response.status !== 'completed' || toolUses.length === 0) {
      ended = true;
      break;
    }

    // run each requested tool, then hand the results back for the next step.
    // after Stop, ones not started yet are skipped, and ones still running are given up on. they finish in the background, and still take effect
    const toolResults: ModelInput[] = await Promise.all(toolUses.map(async (toolUse): Promise<ModelInput> => {
      const stoppedResult: ModelInput = { type: 'function_call_output', callId: toolUse.callId, output: STOPPED_TOOL_RESULT };
      if (stop?.aborted || abort?.aborted) return stoppedResult;

      // listed once it finishes, or once it's given up on, so the live list grows with every result
      let listed = false;
      const input = parseToolInput(toolUse.arguments);
      const list = () => {
        if (listed) return;
        listed = true;
        toolCalls.push({ name: toolUse.name, input });
        showStatus();
      };
      const run = (async (): Promise<ModelInput> => {
        const localTool = enabledToolNames.has(toolUse.name) ? localToolMap[toolUse.name] : undefined; // in case it calls one that's turned off
        const mcpTool = mcpTools.get(toolUse.name);
        let output: any;
        if (localTool) output = await localTool.execute(input, { context: replyContext });
        else if (mcpTool) output = await callMcpTool(mcpTool, input, { images: vision, signal: abort });
        else output = { result: 'failure', message: `There is no tool named ${toolUse.name}` };
        if (localTool === localTools.addMcpTool && output?.result === 'success' && output.server_id === serverID) {
          mcpTools = await loadMcpTools();
          tools = withMcpTools(mcpTools);
        }
        // view_image's image and read_file's PDF are given to the model as they are, and left out of what's saved, since they're huge
        const image: string | undefined = typeof output === 'object' ? output?.image : undefined;
        const file: FilePart | undefined = typeof output === 'object' ? output?.file : undefined;
        const outputStr = typeof output === 'string' ? output : JSON.stringify(image || file ? { ...output, image: undefined, file: undefined } : output);

        const saved = {
          conversation_id: conversation.conversation_id,
          timestamp: Date.now(),
          tool_call_id: toolUse.callId,
          tool_name: toolUse.name,
          output: outputStr,
        };
        saveToolResult(saved, input);
        savedResults.set(toolUse.callId, { ...saved, input: input === undefined ? undefined : JSON.stringify(input) });
        list();
        return {
          type: 'function_call_output',
          callId: toolUse.callId,
          output: image || file
            ? [{ type: 'input_text', text: outputStr }, ...(image ? [{ type: 'input_image' as const, detail: 'auto' as const, imageUrl: image }] : []), ...(file ? [file] : [])]
            : outputStr,
        };
      })();
      run.catch((error) => console.error(error)); // a tool given up on can still fail later, with nothing waiting on it

      return Promise.race([run, interrupted.then(() => { list(); return stoppedResult; })]);
    }));
    abort?.throwIfAborted();

    // a stopped reply is told why its tools stopped, and that it has to answer now
    const firstResult = messages.length + output.length;
    messages.push(...output as ModelInput[], ...toolResults, ...(stop?.aborted ? [{ role: 'user' as const, content: STOPPED_NOTE }] : []));
    toolUses.forEach((toolUse, i) => {
      const result = savedResults.get(toolUse.callId);
      if (result) replyResults.push({ index: firstResult + i, result, compacted: false });
    });

    // once this reply's tool output gets too big, everything but its latest results is swapped for digests, and it carries on
    const full = replyResults.filter((entry) => !entry.compacted);
    if (!stop?.aborted && full.reduce((sum, entry) => sum + estimateTokens(entry.result.output), 0) > MAX_REPLY_TOOL_TOKENS) {
      const older = replyResults.slice(0, -KEEP_FULL_TOOL_RESULTS).filter((entry) => !entry.compacted);
      if (older.length > 0) {
        showStatus('-# compacting tool results...');
        const digests = await digestToolResults(older.map((entry) => entry.result)); // saved too, so later replies have them
        older.forEach((entry) => {
          const digest = digests.get(entry.result.tool_call_id);
          if (!digest) return; // left in full, and tried again next round
          entry.compacted = true;
          messages[entry.index] = { type: 'function_call_output', callId: entry.result.tool_call_id, output: `(compacted to a note, to save space) ${digest}` };
        });
        abort?.throwIfAborted();
      }
    }
  }
  abort?.throwIfAborted();
  if (!ended) stopReason = 'max_steps';

  // skip any message deleted while the reply was generating, since its delete event found nothing to delete yet
  // each message's files right after it, since they need it saved first
  conversationContext.filter((ctx) => !recentlyDeleted.has(ctx.message_id)).forEach((ctx) => {
    insertConversationMessage(ctx);
    pendingFiles.get(ctx.message_id)?.forEach((file) => insertConversationFile({ ...file, conversation_id: ctx.conversation_id, message_id: ctx.message_id }));
  });
  // filled in once they're done, rather than holding up the reply. a message deleted by then isn't saved, so nothing is updated
  pendingCaptions.forEach((caption, message_id) => caption.then((content) => updateConversationMessageContent(message_id, content, estimateTokens(content))));

  // every reply resends the whole conversation, so once it's this big, wrap it up into a summary and start fresh.
  // a heartbeat's conversation is summarized as soon as it's sent anyway
  // tool results count as they're shown: the newest in full, older ones by their digest
  // read before the conversation can be summarized below, which deletes them
  const ownCallIDs = new Set(toolCallIDs ?? []);
  const toolResults = getConversationToolResults(conversation.conversation_id).filter((result) => ownCallIDs.has(result.tool_call_id));

  if (!heartbeat) {
    if (getConversationTokenCount(conversation.conversation_id) + getToolResultTokenCount(conversation.conversation_id) > MAX_CONVERSATION_TOKENS) {
      endConversation(conversation).catch((error) => console.error(error)); // in the background, so it doesn't hold up anything
    } else {
      // results that just aged out of the full window get their digests, ready for the next reply
      compactToolResults(conversation.conversation_id).catch((error) => console.error(error));
    }
  }

  // a heartbeat with nothing worth saying stays silent. its caller decides whether there's anything to summarize
  // unless it attached files, which are posted either way, without the text saying there was nothing to post
  const replyText = streamStr.trim();
  const nothingToSay = !replyText || replyText.replace(/[.!]+$/, '') === HEARTBEAT_OK;
  if (heartbeat && nothingToSay && replyFiles.length === 0) return { conversation_id: conversation.conversation_id, chunks: [], toolResults, files: [] };
  if (heartbeat && nothingToSay) streamStr = '';

  // a continuation goes on right after the reply's text, so the tools it used are listed at its end, in a paragraph of their own
  // the model's text without blank lines before it (some models start with a few after their tool calls) or whitespace after it.
  // only whole blank lines, so a reply starting with indented text keeps its indent
  const header = formatToolHeader(toolCalls);
  const text = streamStr.replace(/^\s*\n/, '').trimEnd();
  const chunks = await formatResponse(conversation.conversation_id, (continuation ? [text, header] : [header, text]).filter(Boolean).join('\n\n'));
  return { conversation_id: conversation.conversation_id, chunks, stopReason, toolResults, files: [...replyFiles] };
}

export { Continuation, GeneratedReply, ReplyControl, StopReason, splitLongMessage, TOOL_GROUPS, toolDefaults,THINKING_STATUS, TYPING_STATUS, STOPPED_STATUS, setWriting, getEmbedding, getEmbeddings, formatReactions, formatResponse, resolveRefs, chatbotMentions, generateReply, isAllowedServer, markMessageDeleted };
