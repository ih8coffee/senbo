// How Jarvis addresses people, based on their pronoun role in the server:
//   he/him  -> "sir"
//   she/her -> "ma'am"
//   neither (or both) -> their display name
const HE_HIM_ROLE_ID = '1503850237503078462';
const SHE_HER_ROLE_ID = '1503850198340735200';

function titleForMember(member, fallbackName) {
  const he = member.roles.cache.has(HE_HIM_ROLE_ID);
  const she = member.roles.cache.has(SHE_HER_ROLE_ID);
  if (he && !she) return 'sir';
  if (she && !he) return "ma'am";
  return member.displayName || fallbackName;
}

/** Works out how to address whoever sent the message (server message or DM). */
async function titleFor(message) {
  const author = message.author;
  const fallbackName = author?.globalName || author?.username || 'friend';

  // In a server, the member (and their roles) comes with the message.
  if (message.member) return titleForMember(message.member, fallbackName);

  // In a DM, find them in the server that has the pronoun roles.
  for (const guild of message.client?.guilds?.cache?.values() ?? []) {
    if (!guild.roles.cache.has(HE_HIM_ROLE_ID) && !guild.roles.cache.has(SHE_HER_ROLE_ID)) continue;
    // force: true so a role they just added or removed counts straight away.
    const member = await guild.members.fetch({ user: author.id, force: true }).catch(() => null);
    if (member) return titleForMember(member, fallbackName);
  }
  return fallbackName;
}

/** Swaps every "sir" in a reply for the right title or name. */
function applyTitle(text, title) {
  const capitalised = title[0].toUpperCase() + title.slice(1);
  return text.replace(/\bsir\b/g, title).replace(/\bSir\b/g, capitalised);
}

module.exports = { titleFor, applyTitle, HE_HIM_ROLE_ID, SHE_HER_ROLE_ID };
