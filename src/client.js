const { Client, GatewayIntentBits, Partials } = require('discord.js');
const { DISCORD_TOKEN, LOG_CHANNEL_ID } = require('./config');
const { handleMessage } = require('./messageHandler');
const { handleJarvisTrigger } = require('./jarvis');
const { handleSecretSantaDM } = require('./secretSanta');
const { handleWatchInteraction } = require('./watch');
const logger = require('./logger');
const { version } = require('../package.json');

function createClient() {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages, // secret santa sign-ups happen in DMs
      GatewayIntentBits.GuildVoiceStates, // "jarvis, play ..." needs to know which voice channel you're in
    ],
    // Partials.Channel is required to receive DMs at all.
    partials: [Partials.Message, Partials.Channel],
  });

  client.once('ready', () => {
    logger.init(client, LOG_CHANNEL_ID);
    logger.info(`Logged in as ${client.user.tag} (Senbo v${version})`);
  });

  client.on('messageCreate', (message) => {
    // DMs to the bot are Secret Santa only — no memes or uploads there.
    if (!message.guildId) {
      handleSecretSantaDM(message).catch((err) => logger.error('Unhandled error in handleSecretSantaDM:', err));
      return;
    }
    handleMessage(message).catch((err) => logger.error('Unhandled error in handleMessage:', err));
    handleJarvisTrigger(message).catch((err) => logger.error('Unhandled error in handleJarvisTrigger:', err));
  });

  // Links (e.g. Tenor/Giphy) often show up with no embed at first — Discord adds
  // the embed a moment later via messageUpdate. Catch those here.
  client.on('messageUpdate', async (oldMessage, newMessage) => {
    const hadEmbeds = oldMessage?.embeds?.length ?? 0;
    const hasEmbeds = newMessage?.embeds?.length ?? 0;
    if (hasEmbeds <= hadEmbeds) return; // no new embed appeared

    try {
      // Messages from before a restart aren't cached and arrive without content.
      if (newMessage.partial) newMessage = await newMessage.fetch();
      await handleMessage(newMessage);
    } catch (err) {
      logger.error('Unhandled error in handleMessage (update):', err);
    }
  });

  // Buttons on the watch remote and on search results.
  client.on('interactionCreate', (interaction) => {
    handleWatchInteraction(interaction).catch((err) => logger.error('Unhandled error in handleWatchInteraction:', err));
  });

  client.on('error', (err) => logger.error('Discord client error:', err));
  client.on('shardDisconnect', () => logger.warn('Discord shard disconnected.'));
  client.on('shardReconnecting', () => logger.warn('Discord shard reconnecting...'));

  return client;
}

function start() {
  const client = createClient();
  client.login(DISCORD_TOKEN);
  return client;
}

module.exports = { createClient, start };
