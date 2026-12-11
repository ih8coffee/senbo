const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');
const { titleFor, applyTitle } = require('./honorific');

// Sign-ups, wishlists and (once drawn) assignments live in data/secret-santa.json.
// assignments maps santa's user ID -> the user ID they're buying for.
const DATA_DIR = path.join(__dirname, '..', 'data');

// Only the organizer (ih8coffee) can draw the names.
const ORGANIZER_ID = '344108179635961857';
const DATA_FILE = path.join(DATA_DIR, 'secret-santa.json');

// Keeps room to forward the whole wishlist to someone's santa in one Discord message.
const WISHLIST_MAX = 1500;

// ---------------------------------------------------------------------------
// Patterns. People talk to Jarvis normally, so each action accepts many phrasings.
// They're checked top to bottom and the first match wins, so the order matters:
// wishlist commands come first because wishlist text can contain words like
// "leave" or "join".
// ---------------------------------------------------------------------------
const re = (s) => new RegExp(s, 'i');

// Optional start: "hey jarvis, can you please ..."
const LEAD = String.raw`^\s*(?:(?:hey|yo|hi|ok|okay)\s+)?(?:jarvis[\s,:!.-]*)?(?:(?:actually|also|and|oh|ok|okay|so|um+|uh+|nvm|wait|one\s+more\s+thing)[\s,]+)*(?:(?:can|could|would|will)\s+you\s+|please\s+|pls\s+|plz\s+)*`;
// "wishlist", "wish list", "wish-list", "list", "christmas list"
const LIST = String.raw`(?:wish\s*-?\s*list|(?:christmas\s+|xmas\s+|santa\s+)?list)`;
const XMAS = String.raw`(?:christmas|xmas|secret\s+santa)`;
// Allows a polite tail: "... please", "..., thanks!"
const END = String.raw`\s*[.!?,]*(?:\s*(?:please|pls|plz|thanks?|thank\s+you|ty|thx|cheers)(?:\s+(?:and\s+thank\s+you|and\s+thanks|thanks?|mate|man|bro))?\s*[.!?]*)?\s*$`;
// An item can't be "me" ("put me on the list" means sign me up) or start with "to" ("I want to join").
const ITEM = String.raw`(?!me\b|to\b)([\s\S]+?)`;
// Stricter item for plain wishes, so "I want in", "I'd like to join", "I want out" and "I'd love that" aren't taken as items.
const WISH = String.raw`(?!(?:me|to|in|out|be|join|sign|play|participate|it|that|this|my|the\s+list|part|a\s+look|signed|added|enrolled|registered|entered|taken|removed|put|in\s+on)\b)([\s\S]+?)`;
// Optional "too" / "as well" / "for christmas" on the end of a plain wish.
const TAIL = String.raw`(?:\s+(?:too|as\s+well|also))?(?:\s+for\s+${XMAS})?(?:\s+(?:too|as\s+well|also))?${END}`;

// Replace the whole wishlist. Captures the new text.
const WISHLIST_SET = [
  re(String.raw`${LEAD}(?:my\s+)?wish\s*-?\s*list\s*(?:is\b\s*[:\-]?|:|-|=)\s*([\s\S]+)$`), //   wishlist: ..., ...
  re(String.raw`${LEAD}(?:set|change|update|replace|make)\s+(?:my\s+)?${LIST}\s*(?:to|:|-|=|as)\s*([\s\S]+)$`), // change my wishlist to ...
  re(String.raw`${LEAD}here(?:'?s|\s+is)\s+my\s+${LIST}\s*[:\-]?\s*([\s\S]+)$`), //  here's my wishlist: ...
];

// Wipe the wishlist.
const WISHLIST_CLEAR = [
  re(String.raw`\b(?:clear|delete|remove|reset|wipe|empty|scrap|erase|nuke)\s+(?:out\s+)?(?:my\s+|the\s+)?(?:whole\s+|entire\s+)?${LIST}\b`),
  re(String.raw`\bstart\s+(?:my\s+)?(?:${LIST}\s+)?over\b`),
  re(String.raw`\b(?:get|have)\s+my\s+${LIST}\s+(?:cleared|wiped|reset|deleted|emptied|erased)\b`),
];

// Take one item off. Captures the item.
const WISHLIST_REMOVE = [
  re(String.raw`${LEAD}(?:can|could|may)\s+(?:i|you)\s+(?:please\s+)?(?:get|have)\s+${ITEM}\s+(?:removed|taken\s+off|deleted|crossed\s+off|scratched\s+off)(?:\s+(?:from|off)\s+(?:of\s+)?(?:my\s+|the\s+)?${LIST})?${END}`),
  re(String.raw`${LEAD}(?:remove|delete|take|scratch|cross|drop|get\s+rid\s+of)\s+${ITEM}\s+(?:off|from|out\s+of)\s+(?:of\s+)?(?:my\s+|the\s+)?${LIST}${END}`),
  re(String.raw`${LEAD}(?:i\s+)?(?:don'?t|do\s+not|no\s+longer)\s+(?:want|need)\s+(?!it\b|this\b|in\b)${ITEM}\s+anymore${END}`),
  // Short form last, so "remove X from my list" is matched by the full patterns above.
  re(String.raw`${LEAD}(?:remove|delete|scratch|cross\s+off|take\s+off|get\s+rid\s+of)\s+(?!(?:me|out|my|it|that|this|everything|all)\b)([\s\S]+?)${END}`),
];

// Add one item. Captures the item.
const WISHLIST_ADD = [
  re(String.raw`${LEAD}(?:can|could|may)\s+(?:i|you)\s+(?:please\s+)?(?:get|have)\s+${ITEM}\s+(?:added|put)(?:\s+(?:to|on|onto)\s+(?:my\s+|the\s+)?${LIST})?${END}`),
  re(String.raw`${LEAD}(?:also\s+)?(?:add|put|stick|throw|chuck|include)\s+${ITEM}\s+(?:on|onto|to|in|into)\s+(?:my\s+|the\s+)?${LIST}${END}`), // add ... to my list
  re(String.raw`${LEAD}for\s+${XMAS}\s*,?\s*i\s*(?:want|would\s+like|'?d\s+like|wish\s+for)\s+${ITEM}${END}`), // for christmas I want ...
  re(String.raw`${LEAD}(?:i\s*(?:also\s+)?(?:want|would\s+like|'?d\s+like|wish\s+for))\s+${ITEM}\s+for\s+${XMAS}${END}`), // I'd like ... for christmas
  re(String.raw`${LEAD}all\s+i\s+want\s+(?:for\s+${XMAS}\s+)?is\s+${ITEM}${END}`), //   all I want is ...
  // Plain wishes, no "for christmas" needed: "id also like ...", "i want ... too", "i'd love ..."
  re(String.raw`${LEAD}(?:(?:oh\s+)?and\s+)?i\s*(?:'?d|\s+would)?\s+(?:also\s+)?(?:really\s+)?(?:like|want|wanna|love|wish\s+for)\s+${WISH}${TAIL}`),
  // "can I also get ...", "could I have ..."
  re(String.raw`${LEAD}(?:(?:oh\s+)?and\s+)?(?:can|could|may)\s+i\s+(?:also\s+)?(?:get|have)\s+${WISH}${TAIL}`),
  // "i'm hoping for ...", "also a ...", "and a ..."
  re(String.raw`${LEAD}i'?m\s+(?:also\s+)?(?:hoping|wishing)\s+for\s+${WISH}${TAIL}`),
  re(String.raw`^\s*(?:(?:hey|yo)\s+)?(?:jarvis[\s,:!.-]*)?(?:oh[\s,]+)?(?:and|also|plus)[\s,]+(?:also\s+)?(?=(?:a|an|some)\s)${WISH}${TAIL}`),
  re(String.raw`${LEAD}(?:add|gimme|give\s+me|i'?ll\s+take)\s+${WISH}${TAIL}`),
];

// Show the wishlist.
const WISHLIST_SHOW = [
  re(String.raw`${LEAD}(?:show|see|view|check|send|give|tell)?\s*(?:me\s+)?(?:my\s+|the\s+)?${LIST}${END}`), // wishlist / show my list
  re(String.raw`\bwhat(?:'?s|\s+is|\s+do\s+i\s+have|\s+have\s+i\s+got)\s+(?:on|in)?\s*my\s+${LIST}\b`), // what's on my list
  re(String.raw`\bwhat(?:'?s|\s+is)\s+my\s+${LIST}\b`),
  re(String.raw`\b(?:can|could|may)\s+i\s+(?:please\s+)?(?:get|see|have|check|view)\s+(?:a\s+look\s+at\s+)?my\s+${LIST}\b`),
  re(String.raw`\b(?:show|send|give|tell)\s+me\s+(?:what'?s\s+on\s+)?my\s+${LIST}\b`),
  re(String.raw`\bwhat\s+did\s+i\s+(?:ask\s+for|put\s+down|put|want|write)\b`),
  re(String.raw`\bi\s+(?:want|wanna|would\s+like|'?d\s+like)\s+(?:to\s+see\s+)?my\s+${LIST}\b`),
];

// How many are in (count only, no names, so nothing gives assignments away).
const COUNT = [
  re(String.raw`\bhow\s+many\s+(?:people|of\s+us|have|are|signed|joined|so\s+far)\b`),
  re(String.raw`\bwho(?:'?s|\s+is|\s+else\s+is|\s+has)\s+(?:in|joined|signed\s+up|doing\s+(?:it|this|secret\s+santa)|playing)\b`),
];

// Check whether you're signed up.
const STATUS = [
  re(String.raw`\bam\s+i\s+(?:in|signed\s+up|on\s+the\s+list|registered|still\s+in)\b`),
  re(String.raw`\b(?:did|have)\s+i\s+(?:already\s+)?(?:get\s+|got\s+|been\s+)?(?:sign(?:ed)?\s+up|join(?:ed)?|register(?:ed)?|added|enrolled)\b`),
  re(String.raw`\b(?:check|confirm|see)\s+(?:if|whether|that)\s+(?:i'?m|i\s+am)\s+(?:in|signed\s+up|on\s+the\s+list|registered)\b`),
  re(String.raw`\bis\s+my\s+name\s+(?:on|down)\b`),
  re(String.raw`\b(?:did|has)\s+(?:it|that|my\s+sign\s*-?\s*up)\s+(?:work|go\s+through|gone\s+through)\b`),
  re(String.raw`^\s*(?:jarvis[\s,:!.-]*)?status${END}`),
];

// Drop out.
const LEAVE = [
  re(String.raw`\b(?:drop(?:ping)?\s*out|leave|leaving|withdraw|unsubscribe|opt(?:ing)?\s*out|back(?:ing)?\s*out|bail(?:ing)?)\b`),
  re(String.raw`\b(?:sign|count|take|remove|cross|scratch)\s+me\s+(?:out|off)\b|\b(?:remove|take)\s+me\s+from\b`),
  re(String.raw`\b(?:i'?m|i\s+am)\s+(?:out|not\s+(?:doing|joining)|no\s+longer)\b`),
  re(String.raw`\bcancel\s+(?:my\s+)?(?:sign\s*-?\s*up|spot|entry|place)\b`),
  re(String.raw`\bi\s+(?:don'?t|do\s+not)\s+want\s+to\s+(?:do\s+(?:it|this|secret\s+santa)|join|play|participate|be\s+in)\b`),
  re(String.raw`\b(?:can'?t|cannot)\s+(?:do|make)\s+it\b`),
  re(String.raw`\bi\s+want\s+out\b`),
  re(String.raw`\b(?:get|be|have)\s+(?:me\s+)?(?:taken|crossed|scratched|signed)\s+(?:off|out)\b`),
  re(String.raw`\b(?:get|be|have)\s+(?:me\s+)?(?:removed|withdrawn|unregistered|dropped)\b`),
  re(String.raw`\b(?:remove|withdraw|unregister|exclude|drop)\s+me\b`),
];

// Sign up.
const JOIN = [
  re(String.raw`\b(?:sign\s*(?:me\s*)?up|join|enrol+|register|opt\s*in)\b`),
  re(String.raw`\b(?:get|be|have)\s+(?:me\s+)?(?:signed\s+up|added|enrolled|registered|entered|put\s+(?:in|down|on))\b`),
  re(String.raw`\bi\s+(?:want|wanna)\s+(?:to\s+)?be\s+in\b`),
  re(String.raw`\b(?:get|be)\s+in\s+on\b|\btak(?:e|ing)\s+part\b|\bparticipat(?:e|ing)\b`),
  re(String.raw`\b(?:add|include|enter|count|sign)\s+me\b`),
  re(String.raw`\b(?:i'?m|i\s+am)\s+(?:in|down|game)\b|\bcount\s+me\s+in\b|\bdeal\s+me\s+in\b`),
  re(String.raw`\b(?:add|put)\s+me\s+(?:in|on|to|down)\b|\blet\s+me\s+(?:in|join|play)\b`),
  re(String.raw`\bi\s+want\s+(?:in|to\s+(?:join|play|participate|do\s+(?:it|this|secret\s+santa)))\b`),
  re(String.raw`\bi'?(?:d|\s+would)\s+(?:like|love)\s+to\s+(?:join|play|participate|do\s+(?:it|this|secret\s+santa))\b`),
  re(String.raw`\b(?:secret\s+santa|ss)\s+me\b|^\s*(?:jarvis[\s,:!.-]*)?me\s+too${END}`),
];

const THANKS = [re(String.raw`\b(?:thanks?|thank\s+you|thx|ty|cheers|appreciate\s+it|tysm)\b`)];

// Organizer only: draw the names and DM everyone their person.
const ASSIGN = [
  re(String.raw`${LEAD}(?:do|run|send(?:\s+out)?|make|draw|start)\s+(?:the\s+)?(?:secret\s+santa\s+)?(?:assignments|names|draw)\b`),
  re(String.raw`^\s*(?:jarvis[\s,:!.-]*)?(?:assign|draw\s+names)${END}`),
];

// "who do I have?" — your assigned person and their wishlist.
const WHO = [
  re(String.raw`\bwho\s+(?:do|did)\s+i\s+(?:have|get|got|draw|pull)\b`),
  re(String.raw`\bwho(?:'?s|\s+is)\s+my\s+(?:person|giftee|recipient|target|assignment|match|secret\s+santa\s+person)\b`),
  re(String.raw`\bwho\s+am\s+i\s+(?:a\s+)?(?:santa|secret\s+santa|buying|getting|shopping)\s+for\b`),
  re(String.raw`\b(?:my\s+(?:person|giftee|recipient|assignment)(?:'s)?\s+(?:wish\s*-?\s*)?list)\b`),
];

const matchAny = (list, text) => {
  for (const r of list) {
    const m = text.match(r);
    if (m) return m;
  }
  return null;
};

// ---------------------------------------------------------------------------

// Picks one of several lines so Jarvis doesn't repeat himself word for word.
const pick = (...lines) => lines[Math.floor(Math.random() * lines.length)];

const HELP =
  "At your service, sir. I'm running 🎅 **Secret Santa** this year. Simply tell me what you'd like, for example:\n" +
  '• "sign me up" / "I\'m in"\n' +
  '• "add ... to my wishlist" / "for christmas I want ..."\n' +
  '• "wishlist: ..., ..., ..." (replaces the whole list)\n' +
  '• "take ... off my list" / "clear my wishlist"\n' +
  '• "what\'s on my list?" / "am I in?" / "how many people are in?"\n' +
  '• "who do I have?" (once names are drawn)\n' +
  '• "drop out"\n' +
  "When assignments go out, I'll pass your wishlist to your santa, discreetly of course.";

const NEEDS_SIGNUP = "I'm afraid you're not on the roster yet, sir. Say **sign me up** and I'll take your wishlist from there.";

function load() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') logger.error('Could not read secret-santa.json:', err.message);
    return { participants: {} };
  }
}

// Write to a temp file, then rename, so a crash mid-write can't corrupt the list.
function save(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

/** Everyone who's signed up (with wishlist, if set), for the assignment step later. */
function getParticipants() {
  return Object.entries(load().participants).map(([id, p]) => ({ id, ...p }));
}

const cleanItem = (s) => s.trim().replace(/^[-•*]\s*/, '').replace(/[.!]+$/, '').trim();
const items = (p) => (p.wishlist ? p.wishlist.split('\n').map((l) => l.trim()).filter(Boolean) : []);

function showWishlist(p) {
  return p.wishlist
    ? `🎁 **Your wishlist, as it stands:**\n${p.wishlist}`
    : 'Your wishlist is currently empty, sir. Say "add ... to my wishlist" whenever you\'re ready.';
}

function setWishlist(p, text) {
  p.wishlist = text;
  p.wishlistUpdatedAt = new Date().toISOString();
}

const tooLong = (text) =>
  text.length > WISHLIST_MAX
    ? `That would bring your wishlist to ${text.length} characters, sir, which is rather more than I can pass along. Under ${WISHLIST_MAX}, if you would.`
    : null;

// --- Assignments -----------------------------------------------------------

/** DMs a user by ID, addressing them by their own title. Returns true if it went through. */
async function dmUser(client, userId, text) {
  try {
    const user = await client.users.fetch(userId);
    const title = await titleFor({ author: user, client }).catch(() => 'sir');
    await user.send(applyTitle(text, title));
    return true;
  } catch (err) {
    logger.warn(`Secret Santa: could not DM ${userId}:`, err.message);
    return false;
  }
}

const santaOf = (data, receiverId) =>
  Object.keys(data.assignments || {}).find((s) => data.assignments[s] === receiverId);

const receiverLine = (p) =>
  p.wishlist
    ? `🎁 **Their wishlist:**\n${p.wishlist}`
    : "Their wishlist is empty for now, sir. I'll pass it along the moment they write one.";

/**
 * One shuffled loop: each person buys for the next one along. Nobody can draw
 * themselves, and nobody gets stuck in a little pair while others form a separate group.
 */
function drawNames(ids) {
  const order = [...ids];
  for (let i = order.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const assignments = {};
  order.forEach((id, i) => (assignments[id] = order[(i + 1) % order.length]));
  return assignments;
}

async function runAssignments(message, data, reply) {
  if (message.author.id !== ORGANIZER_ID) {
    return reply("My apologies, sir, but drawing the names is the organizer's call.");
  }
  if (data.assignments) {
    return reply('The names have already been drawn, sir. I shan\'t redraw them and spoil the surprise.');
  }
  const ids = Object.keys(data.participants);
  if (ids.length < 3) {
    return reply(`Only ${ids.length} on the roster, sir. I'd want at least three to keep it a secret.`);
  }

  data.assignments = drawNames(ids);
  data.assignedAt = new Date().toISOString();
  save(data);
  logger.info(`Secret Santa: names drawn for ${ids.length} participants`);

  const failed = [];
  for (const santaId of ids) {
    const receiver = data.participants[data.assignments[santaId]];
    const ok = await dmUser(
      message.client,
      santaId,
      `🎅 **The names have been drawn, sir.** You're Secret Santa for **${receiver.name}**.\n` +
        `${receiverLine(receiver)}\n\n` +
        "Do send me your own wishlist too, your santa is waiting on it. Ask \"who do I have?\" any time. And mum's the word. 🤫"
    );
    if (!ok) failed.push(data.participants[santaId].name);
  }

  return reply(
    `Done, sir. ${ids.length} names drawn, and everyone has been sent their person. The full list stays with me.` +
      (failed.length ? `\n⚠️ I couldn't DM: ${failed.join(', ')}. They can ask me "who do I have?" once they message me.` : '')
  );
}

/** After someone's wishlist changes, send the new version to their santa. */
async function forwardToSanta(message, data, receiverId) {
  const santaId = santaOf(data, receiverId);
  if (!santaId) return;
  const p = data.participants[receiverId];
  const ok = await dmUser(
    message.client,
    santaId,
    p.wishlist
      ? `📬 **${p.name}** has updated their wishlist, sir:\n${p.wishlist}`
      : `📬 **${p.name}** has cleared their wishlist, sir. I'll let you know if they write a new one.`
  );
  if (ok) logger.info(`Secret Santa: forwarded ${p.name}'s wishlist to their santa`);
}

/** Handles a DM sent to the bot. */
async function handleSecretSantaDM(message) {
  if (message.author?.bot) return;

  const title = await titleFor(message);
  const reply = (text) => message.reply(applyTitle(text, title));
  // Phones type curly apostrophes ("I’d"); straighten them so the patterns match.
  const content = (message.content || '').replace(/[‘’]/g, "'").trim();
  const user = message.author;
  const data = load();
  const me = data.participants[user.id];
  const count = () => Object.keys(data.participants).length;
  let m;

  // --- Assignments ---
  if (matchAny(ASSIGN, content)) return runAssignments(message, data, reply);

  if (matchAny(WHO, content)) {
    if (!data.assignments) return reply("The names haven't been drawn yet, sir. I'll DM you the moment they are.");
    const receiverId = data.assignments[user.id];
    if (!receiverId) return reply("You weren't on the roster when the names were drawn, I'm afraid, sir.");
    const receiver = data.participants[receiverId];
    return reply(`You're Secret Santa for **${receiver.name}**, sir.\n${receiverLine(receiver)}`);
  }

  // --- Wishlist ---
  if ((m = matchAny(WISHLIST_SET, content))) {
    if (!me) return reply(NEEDS_SIGNUP);
    // One item per line: split on new lines and on commas outside brackets ("a hoodie (L, black)" stays whole).
    const text = m[1]
      .split(/\n|,(?![^()]*\))/)
      .map(cleanItem)
      .filter(Boolean)
      .join('\n');
    if (!text) return reply(showWishlist(me));
    if (tooLong(text)) return reply(tooLong(text));
    const hadOne = Boolean(me.wishlist);
    setWishlist(me, text);
    save(data);
    logger.info(`Secret Santa: ${user.tag} ${hadOne ? 'replaced' : 'set'} their wishlist`);
    await forwardToSanta(message, data, user.id);
    const saved = hadOne
      ? pick("Done, sir. I've filed the new wishlist and shredded the old one.", 'New wishlist on file, sir. The old one has been retired.')
      : pick('Wishlist recorded, sir.', "Noted and filed, sir. Your santa will be well informed.");
    return reply(`${saved}\n\n${showWishlist(me)}`);
  }

  if (matchAny(WISHLIST_CLEAR, content)) {
    if (!me) return reply(NEEDS_SIGNUP);
    delete me.wishlist;
    delete me.wishlistUpdatedAt;
    save(data);
    await forwardToSanta(message, data, user.id);
    return reply("Wishlist wiped clean, sir. A fresh start whenever you're ready.");
  }

  if ((m = matchAny(WISHLIST_REMOVE, content))) {
    if (!me) return reply(NEEDS_SIGNUP);
    // Ignore filler words so "the lego set" still matches "a lego set".
    const core = (s) => s.toLowerCase().replace(/\b(?:a|an|the|my|some|that|those|these)\b/g, ' ').replace(/\s+/g, ' ').trim();
    const target = core(cleanItem(m[1]));
    const before = items(me);
    const after = target ? before.filter((line) => !core(line).includes(target)) : before;
    if (after.length === before.length) {
      return reply(`I've looked, sir, but there's no "${cleanItem(m[1])}" on your wishlist.\n\n${showWishlist(me)}`);
    }
    if (after.length) setWishlist(me, after.join('\n'));
    else {
      delete me.wishlist;
      delete me.wishlistUpdatedAt;
    }
    save(data);
    logger.info(`Secret Santa: ${user.tag} removed an item from their wishlist`);
    await forwardToSanta(message, data, user.id);
    return reply(`${pick('Removed, sir.', 'Struck from the list, sir.', 'Consider it gone, sir.')}\n\n${showWishlist(me)}`);
  }

  if ((m = matchAny(WISHLIST_ADD, content))) {
    if (!me) return reply(NEEDS_SIGNUP);
    const item = cleanItem(m[1]);
    const text = me.wishlist ? `${me.wishlist}\n${item}` : item;
    if (tooLong(text)) return reply(tooLong(text));
    setWishlist(me, text);
    save(data);
    logger.info(`Secret Santa: ${user.tag} added an item to their wishlist`);
    await forwardToSanta(message, data, user.id);
    return reply(
      `${pick('Added, sir. 🎁', "It's on the list, sir.", 'An excellent choice, sir. Added.', 'Noted, sir. 🎁')}\n\n${showWishlist(me)}`
    );
  }

  if (matchAny(WISHLIST_SHOW, content)) {
    if (!me) return reply(NEEDS_SIGNUP);
    return reply(showWishlist(me));
  }

  // --- Sign-up ---
  if (matchAny(COUNT, content)) {
    const n = count();
    return reply(
      n === 0
        ? 'No one has signed up yet, sir. The roster is looking rather lonely.'
        : n === 1
          ? 'Just the one on the roster so far, sir.'
          : `${n} people on the roster so far, sir.`
    );
  }

  if (matchAny(STATUS, content)) {
    if (!me) return reply("You're not on the roster yet, sir. Say **sign me up** and I'll see to it.");
    return reply(
      me.wishlist
        ? "You're confirmed, sir, wishlist and all. 🎁 Ask \"what's on my list?\" to review it."
        : "You're confirmed, sir, though your wishlist is still empty. Say \"add ... to my wishlist\" to start one."
    );
  }

  // Leave is checked before join: "I don't want to join anymore" contains "join".
  if (matchAny(LEAVE, content)) {
    if (!me) return reply('You were never on the roster, sir, so no harm done.');
    if (data.assignments) {
      return reply("The names have already been drawn, sir, so dropping out would leave someone without a gift. Do have a word with the organizer.");
    }
    delete data.participants[user.id];
    save(data);
    logger.info(`Secret Santa: ${user.tag} dropped out (${count()} signed up)`);
    return reply(
      "Very well, sir. I've taken you off the Secret Santa roster and discarded your wishlist. Say **sign me up** should you change your mind."
    );
  }

  if (matchAny(JOIN, content)) {
    if (me) return reply(pick("You're already on the roster, sir. 🎁", "Already taken care of, sir. You're in."));
    if (data.assignments) return reply("I'm afraid sign-ups closed when the names were drawn, sir. Next year, perhaps.");
    data.participants[user.id] = {
      tag: user.tag,
      name: user.globalName || user.username,
      joinedAt: new Date().toISOString(),
    };
    save(data);
    const n = count();
    logger.info(`Secret Santa: ${user.tag} signed up (${n} signed up)`);
    return reply(
      `Welcome aboard, sir. 🎅 You're participant number ${n}.\n` +
        'Now, what would you like? Say "add ... to my wishlist" for one thing at a time, or "wishlist: ..., ..." for the whole list. ' +
        'You may revise it right up until assignments go out.'
    );
  }

  if (matchAny(THANKS, content)) return reply(pick('Always a pleasure, sir.', 'At your service.', 'Happy to help, sir. 🎅'));

  return reply(HELP);
}

module.exports = { handleSecretSantaDM, getParticipants };
