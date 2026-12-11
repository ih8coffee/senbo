const net = require('net');
const { spawn } = require('child_process');
const { MC } = require('./config');
const logger = require('./logger');
const { titleFor, applyTitle } = require('./honorific');

const START_RE =
  /^\s*(hey\s+)?jarvis[\s,:!.-]*(please\s+)?(start|boot|launch|turn\s+on|fire\s+up)\s+(up\s+)?(the\s+)?(minecraft\s+|mc\s+)?server\b/i;
const STATUS_RE =
  /^\s*(hey\s+)?jarvis[\s,:!.-]*(is\s+)?(the\s+)?(minecraft\s+|mc\s+)?server\s+(up|online|running|on)\b/i;

const POLL_MS = 5000;
const MAX_WAIT_MS = 10 * 60 * 1000;

let starting = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function portOpen(port, host = '127.0.0.1', timeout = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeout);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

function launchServer() {
  const dir = MC.serverDir;
  const script = MC.startScript;
  const isPs = script.toLowerCase().endsWith('.ps1');
  // `start` opens the server in its own window, independent of this bot process.
  const cmd = isPs
    ? `start "Minecraft Server" /D "${dir}" powershell.exe -ExecutionPolicy Bypass -File "${script}"`
    : `start "Minecraft Server" /D "${dir}" cmd.exe /c "${script}"`;
  const child = spawn(cmd, { shell: true, cwd: dir, detached: true, stdio: 'ignore' });
  child.on('error', (err) => logger.error('Failed to launch the Minecraft server:', err.message));
  child.unref();
}

function addressInfo() {
  const lines = [];
  if (MC.javaAddress) lines.push(`Java: \`${MC.javaAddress}\``);
  if (MC.bedrockAddress) lines.push(`Bedrock: \`${MC.bedrockAddress}\``);
  return lines.length ? '\n' + lines.join('\n') : '';
}

async function waitUntilUp() {
  const deadline = Date.now() + MAX_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    if (await portOpen(MC.port)) {
      await sleep(MC.readyDelaySeconds * 1000); // the port opens before the worlds finish loading
      return true;
    }
  }
  return false;
}

async function run(message, wantsStart, title) {
  const reply = (text) => message.reply(applyTitle(text, title));
  const send = (text) => message.channel.send(applyTitle(text, title));
  if (process.platform !== 'win32') {
    await reply("I'm afraid I'm not running on the server's machine, sir, so that's beyond my reach from here.");
    logger.warn('Minecraft command received but this bot is not running on Windows / the server PC.');
    return;
  }

  const up = await portOpen(MC.port);

  if (!wantsStart) {
    await reply(
      up
        ? `The server is online and running smoothly, sir.${addressInfo()}`
        : 'The server is offline at the moment, sir. Say "jarvis, start the minecraft server" and I\'ll bring it up.'
    );
    return;
  }

  if (up) {
    await reply(`The server is already up and running, sir.${addressInfo()}`);
    return;
  }
  if (starting) {
    await reply('Already working on it, sir. Just a moment longer.');
    return;
  }

  starting = true;
  try {
    launchServer();
    logger.info(`Minecraft server start requested by ${message.author.tag}`);
    await reply("Right away, sir. Starting the Minecraft server now. I'll let you know the moment it's ready.");

    const ok = await waitUntilUp();
    await send(
      ok
        ? `${message.author}, the server is up and ready for you, sir.${addressInfo()}`
        : `${message.author}, I'm afraid the server still isn't responding after 10 minutes, sir. Someone may want to check the host machine.`
    );
    if (ok) logger.info('Minecraft server is up.');
    else logger.warn('Minecraft server did not come up within 10 minutes.');
  } finally {
    starting = false;
  }
}

/**
 * Handles "jarvis, start the minecraft server" / "jarvis, is the server up".
 * Returns true if the message was a server command (so the caller should skip the
 * usual jarvis meme reply), false otherwise.
 */
async function handleMinecraftCommand(message) {
  if (!MC.enabled) return false;

  const content = message.content || '';
  const wantsStart = START_RE.test(content);
  const wantsStatus = !wantsStart && STATUS_RE.test(content);
  if (!wantsStart && !wantsStatus) return false;

  if (!MC.channelIds.includes(message.channelId)) return false;

  const title = await titleFor(message);

  if (MC.allowedUserIds.length && !MC.allowedUserIds.includes(message.author.id)) {
    await message.reply(applyTitle("My apologies, sir, but I'm not authorised to take that order from you.", title));
    return true;
  }

  // Runs in the background so the long wait doesn't block anything else.
  run(message, wantsStart, title).catch((err) => {
    starting = false;
    logger.error('Minecraft command failed:', err);
  });
  return true;
}

module.exports = { handleMinecraftCommand, START_RE, STATUS_RE };
