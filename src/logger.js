const LEVEL_EMOJI = { info: 'ℹ️', warn: '⚠️', error: '❌' };

let client = null;
let logChannelId = null;
let sendQueue = Promise.resolve(); // serializes sends so bursts don't race each other

function init(discordClient, channelId) {
  client = discordClient;
  logChannelId = channelId || null;
}

function stringifyArg(arg) {
  if (arg instanceof Error) return arg.stack || arg.message;
  if (typeof arg === 'object' && arg !== null) {
    try {
      return JSON.stringify(arg);
    } catch {
      return String(arg);
    }
  }
  return String(arg);
}

function format(level, args) {
  const time = new Date().toISOString();
  const message = args.map(stringifyArg).join(' ');
  return `${LEVEL_EMOJI[level] || ''} \`[${time}]\` ${message}`;
}

function sendToChannel(text) {
  if (!client || !logChannelId) return;

  sendQueue = sendQueue
    .then(async () => {
      const channel = await client.channels.fetch(logChannelId);
      if (!channel) return;
      // Discord caps messages at 2000 chars.
      const trimmed = text.length > 1900 ? text.slice(0, 1900) + '… (truncated)' : text;
      await channel.send(trimmed);
    })
    .catch((err) => {
      // Fall back to console only — never let a logging failure crash the bot.
      console.error('Failed to send log to Discord log channel:', err.message);
    });
}

function log(level, ...args) {
  const line = format(level, args);
  const consoleFn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  consoleFn(line);
  sendToChannel(line);
}

module.exports = {
  init,
  info: (...args) => log('info', ...args),
  warn: (...args) => log('warn', ...args),
  error: (...args) => log('error', ...args),
};
