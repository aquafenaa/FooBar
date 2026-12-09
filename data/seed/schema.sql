-- one person, across platforms. user_id is our own, so a discord account and a bluesky account can be the same user
CREATE TABLE IF NOT EXISTS User(
  user_id INTEGER PRIMARY KEY,

  discord_id VARCHAR(20) UNIQUE,
  discord_name VARCHAR(40), -- username
  discord_display VARCHAR(40), -- display name

  bluesky_did VARCHAR(100) UNIQUE, -- e.g. did:plc:...
  bluesky_handle VARCHAR(253),
  bluesky_display VARCHAR(64)
);

CREATE TABLE IF NOT EXISTS Server(
  server_id VARCHAR(20) PRIMARY KEY,
  dm_user_id VARCHAR(20) -- set for a DM with the bot, treated as a server of its own: whose DM it is, which is also its server_id
);

CREATE TABLE IF NOT EXISTS Channel(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  channel_id VARCHAR(20) PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS Message(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  channel_id VARCHAR(20) NOT NULL REFERENCES Channel(channel_id) ON DELETE CASCADE,
  message_id VARCHAR(20) PRIMARY KEY,

  author_id INTEGER NOT NULL REFERENCES User(user_id)
);

CREATE TABLE IF NOT EXISTS HeartBoard(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  board_name TEXT NOT NULL,
  
  enabled BOOLEAN,
  deny_author BOOLEAN,
  threshold INTEGER,

  output_channel VARCHAR(20),

  PRIMARY KEY(server_id, board_name)
);
CREATE TABLE IF NOT EXISTS HeartBoardEmoji(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  board_name TEXT NOT NULL, 
  emoji TEXT NOT NULL,

  FOREIGN KEY (server_id, board_name) REFERENCES HeartBoard(server_id, board_name) ON DELETE CASCADE,
  PRIMARY KEY(server_id, board_name, emoji)
);
CREATE TABLE IF NOT EXISTS HeartBoardMessage(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  board_name TEXT NOT NULL,
  message_id VARCHAR(20) NOT NULL,

  total_emojis INTEGER NOT NULL,

  channel_id VARCHAR(20) NOT NULL,
  embed_id VARCHAR(20) NOT NULL,

  FOREIGN KEY (server_id, board_name) REFERENCES HeartBoard(server_id, board_name) ON DELETE CASCADE,
  PRIMARY KEY (server_id, board_name, message_id)
);

CREATE TABLE IF NOT EXISTS VoicePing(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  voiceping_name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL,
  
  message_template VARCHAR(2000),
  output_channel VARCHAR(20),

  PRIMARY KEY (server_id, voiceping_name)
);
CREATE TABLE IF NOT EXISTS VoicePingInput(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  channel_id VARCHAR(20) NOT NULL,
  voiceping_name TEXT NOT NULL,

  PRIMARY KEY (server_id, voiceping_name, channel_id),
  FOREIGN KEY (server_id, voiceping_name) REFERENCES VoicePing(server_id, voiceping_name) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS Chatbot(
  server_id VARCHAR(20) PRIMARY KEY REFERENCES Server(server_id) ON DELETE CASCADE,

  chatbot_enabled BOOLEAN,
  tools_enabled BOOLEAN,
  detached BOOLEAN,
  model TEXT,
  reasoning_effort TEXT,
  temperature REAL
);
CREATE TABLE IF NOT EXISTS ChatbotTool(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  tool_name VARCHAR(80) NOT NULL,
  enabled BOOLEAN NOT NULL,

  PRIMARY KEY (server_id, tool_name)
);
CREATE TABLE IF NOT EXISTS ChatbotPrompt(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  prompt_name VARCHAR(32) NOT NULL COLLATE NOCASE,
  content TEXT NOT NULL,
  position INTEGER NOT NULL,

  PRIMARY KEY (server_id, prompt_name)
);
CREATE TABLE IF NOT EXISTS ChatbotSubscriber(
  server_id VARCHAR(20) REFERENCES Server(server_id) ON DELETE CASCADE,
  user_id VARCHAR(20),

  PRIMARY KEY(server_id, user_id)
);
CREATE TABLE IF NOT EXISTS SavedAnonymizedChats(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  message_id VARCHAR(20),

  reference_content TEXT,
  message_content VARCHAR(2000) NOT NULL,

  PRIMARY KEY (server_id, message_id)
);

CREATE TABLE IF NOT EXISTS Memory(
  source_id VARCHAR(50) NOT NULL,
  name VARCHAR(100) NOT NULL COLLATE NOCASE,
  content TEXT NOT NULL,

  PRIMARY KEY (source_id, name)
);

-- instructions given to the chatbot when they relate to what's being said, found by similarity to their text
CREATE TABLE IF NOT EXISTS Skill(
  source_id VARCHAR(50) NOT NULL, -- 'main' if shared between attached servers, or a detached server's id
  name VARCHAR(100) NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL,
  text TEXT NOT NULL,
  created_by VARCHAR(4) NOT NULL, -- 'user' (with /skills) or 'bot' (with its tools)
  embedding BLOB, -- of its text. NULL until it's embedded, which startup retries

  PRIMARY KEY (source_id, name)
);

CREATE TABLE IF NOT EXISTS Conversation(
  conversation_id VARCHAR(50) PRIMARY KEY,
  platform VARCHAR(50) NOT NULL,
  channel_id VARCHAR(50),
  source_id VARCHAR(50),
  expires_at INTEGER NOT NULL,
  summary_attempts INTEGER,
  summarized_at INTEGER -- when it was last summarized. its messages are kept, so this stops it being summarized again
);
CREATE TABLE IF NOT EXISTS ConversationMessage(
  conversation_id VARCHAR(50) NOT NULL REFERENCES Conversation(conversation_id) ON DELETE CASCADE,
  message_id VARCHAR(50) NOT NULL,
  reference_id VARCHAR(50),

  token_count INTEGER NOT NULL,

  author_name VARCHAR(40) NOT NULL,
  author_id VARCHAR(50) NOT NULL,
  user_id INTEGER REFERENCES User(user_id) ON DELETE SET NULL, -- the author, if they're a person or the bot (not a heartbeat)

  role VARCHAR (9),
  message_content TEXT,
  timestamp INTEGER,
  embedding BLOB, -- written when the conversation is summarized, so past messages can be found by similarity

  PRIMARY KEY (conversation_id, message_id)
);
CREATE TABLE IF NOT EXISTS ConversationFile(
  conversation_id VARCHAR(50) NOT NULL,
  message_id VARCHAR(50) NOT NULL,
  url TEXT NOT NULL,

  name TEXT NOT NULL,
  kind VARCHAR(4) NOT NULL,
  content BLOB NOT NULL,
  words INTEGER,

  PRIMARY KEY (conversation_id, message_id, url),
  FOREIGN KEY (conversation_id, message_id) REFERENCES ConversationMessage(conversation_id, message_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS ConversationToolResult(
  conversation_id VARCHAR(50) NOT NULL REFERENCES Conversation(conversation_id) ON DELETE CASCADE,
  tool_name VARCHAR(50) NOT NULL,
  tool_call_id VARCHAR(100) NOT NULL,
  timestamp INTEGER,
  output TEXT,
  dirty BOOLEAN,
  discarded TEXT,
  input TEXT,
  digest TEXT,

  PRIMARY KEY (conversation_id, tool_call_id)
);
CREATE TABLE IF NOT EXISTS ConversationSummary(
  conversation_id VARCHAR(50) NOT NULL REFERENCES Conversation(conversation_id) ON DELETE CASCADE,
  source_id VARCHAR(100) NOT NULL,
  summary TEXT,
  timestamp INTEGER,
  embedding BLOB,

  PRIMARY KEY (conversation_id, source_id)
);
CREATE TABLE IF NOT EXISTS IndexUser(
  conversation_id VARCHAR(50) NOT NULL REFERENCES Conversation(conversation_id) ON DELETE CASCADE,
  user_id VARCHAR(20) NOT NULL,
  shorthand VARCHAR(20) NOT NULL,

  PRIMARY KEY (conversation_id, user_id)
);
CREATE TABLE IF NOT EXISTS IndexMessage(
  conversation_id VARCHAR(50) NOT NULL REFERENCES Conversation(conversation_id) ON DELETE CASCADE,
  message_id VARCHAR(20) NOT NULL,
  shorthand VARCHAR(20) NOT NULL,

  PRIMARY KEY (conversation_id, message_id)
);
CREATE TABLE IF NOT EXISTS IndexChannel(
  conversation_id VARCHAR(50) NOT NULL REFERENCES Conversation(conversation_id) ON DELETE CASCADE,
  channel_id VARCHAR(20) NOT NULL,
  shorthand VARCHAR(20) NOT NULL,

  PRIMARY KEY (conversation_id, channel_id)
);
CREATE TABLE IF NOT EXISTS IndexRole(
  conversation_id VARCHAR(50) NOT NULL REFERENCES Conversation(conversation_id) ON DELETE CASCADE,
  role_id VARCHAR(20) NOT NULL,
  shorthand VARCHAR(20) NOT NULL,

  PRIMARY KEY (conversation_id, role_id)
);

CREATE TABLE IF NOT EXISTS AutomaticResponse(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  name VARCHAR(40) NOT NULL,
  
  enabled BOOLEAN NOT NULL,
  activation_regex VARCHAR(40) NOT NULL,
  capture_regex VARCHAR(40),
  output_template VARCHAR(40) NOT NULL,

  PRIMARY KEY (server_id, name)
);
CREATE TABLE IF NOT EXISTS ResponseMessage(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  message_id VARCHAR(20) NOT NULL,

  PRIMARY KEY (server_id, message_id)
);

CREATE TABLE IF NOT EXISTS Reminder(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  channel_id VARCHAR(20) NOT NULL,
  reminder_name VARCHAR(40) NOT NULL,

  repeats BOOLEAN,
  cron_schedule VARCHAR(40) NOT NULL,
  message_content TEXT,

  PRIMARY KEY (server_id, reminder_name)
);

CREATE TABLE IF NOT EXISTS Heartbeat(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  heartbeat_name VARCHAR(40) NOT NULL COLLATE NOCASE,
  channel_id VARCHAR(20) NOT NULL,
  created_by VARCHAR(20) NOT NULL,

  repeats BOOLEAN,
  silent BOOLEAN,
  cron_schedule VARCHAR(40) NOT NULL,
  prompt TEXT NOT NULL,
  context TEXT,

  PRIMARY KEY (server_id, heartbeat_name)
);

CREATE TABLE IF NOT EXISTS Counter(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  counter_name VARCHAR(40) NOT NULL COLLATE NOCASE,
  value INTEGER NOT NULL DEFAULT 0,

  PRIMARY KEY (server_id, counter_name)
);

CREATE TABLE IF NOT EXISTS McpServer(
  server_id VARCHAR(20) NOT NULL REFERENCES Server(server_id) ON DELETE CASCADE,
  mcp_name VARCHAR(32) NOT NULL COLLATE NOCASE,
  url TEXT NOT NULL,
  description TEXT NOT NULL,
  auth_token TEXT,
  created_by VARCHAR(20) NOT NULL,

  PRIMARY KEY (server_id, mcp_name)
);
