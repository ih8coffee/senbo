// ---------- remote control message (buttons) ----------

const allowed = (userId) => !WATCH.allowedUserIds.length || WATCH.allowedUserIds.includes(userId);

async function stopAll() {
  await ctl('/stop', {});
  if (current) {
    history.update(current.entry, { ended: true });
    await closeRemote('Stopped');
  }
  current = null;
  stopWatcher();
}

async function poster(item) {
  const id = item.Type === 'Episode' ? item.SeriesId || item.Id : item.Id;
  try {
    const url = new URL(`/Items/${id}/Images/Primary`, WATCH.jellyfinUrl);
    url.searchParams.set('maxHeight', '360');
    url.searchParams.set('quality', '85');
    const res = await fetch(url, { headers: { Authorization: `MediaBrowser Token="${WATCH.jellyfinApiKey}"` }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

function progressBar(pos, total, width = 16) {
  if (!total) return '';
  const filled = Math.min(width - 1, Math.round((pos / total) * (width - 1)));
  return '▬'.repeat(filled) + '🔘' + '▬'.repeat(width - 1 - filled);
}

const btn = (id, label, style = ButtonStyle.Secondary, disabled = false) =>
  new ButtonBuilder().setCustomId(`jr:${id}`).setLabel(label).setStyle(style).setDisabled(disabled);

function remoteView(status) {
  const item = current.item;
  const paused = status?.state === 'paused';
  const pos = status?.position ?? current.entry?.positionSec ?? 0;
  const total = status?.duration || (item.RunTimeTicks ? item.RunTimeTicks / 1e7 : 0);
  const isEp = item.Type === 'Episode';

  const embed = new EmbedBuilder()
    .setColor(paused ? 0xffb547 : 0xff8a3d)
    .setAuthor({ name: paused ? '⏸  Paused' : '▶  Now showing' })
    .setTitle(isEp ? item.SeriesName : displayTitle(item))
    .setDescription(
      [
        isEp ? `**S${pad(item.ParentIndexNumber)}E${pad(item.IndexNumber)}**${item.Name ? ` · ${item.Name}` : ''}` : null,
        total ? `${progressBar(pos, total)}\n\`${fmtTime(pos)} / ${fmtTime(total)}\`` : `\`${fmtTime(pos)}\``,
      ].filter(Boolean).join('\n\n')
    )
    .setFooter({ text: [current.by?.name ? `Requested by ${current.by.name}` : null, status?.profile ? `profile ${status.profile}` : null, 'updates every 30 s'].filter(Boolean).join(' · ') });
  if (current.posterUrl) embed.setThumbnail(current.posterUrl);

  const noPrev = !isEp || !previousEpisode();
  const noNext = !isEp || !nextEpisode();
  const rows = [
    new ActionRowBuilder().addComponents(
      btn('prev', '⏮', ButtonStyle.Secondary, noPrev),
      btn('back10', '−10s'),
      btn('toggle', paused ? '▶ Resume' : '⏸ Pause', ButtonStyle.Primary),
      btn('fwd30', '+30s'),
      btn('next', '⏭', ButtonStyle.Secondary, noNext),
    ),
    new ActionRowBuilder().addComponents(
      btn('back300', '−5m'),
      btn('stop', '⏹ Stop', ButtonStyle.Danger),
      btn('fwd300', '+5m'),
      btn('refresh', '↻'),
    ),
  ];
  return { embeds: [embed], components: rows };
}

let remoteBusy = Promise.resolve();

/** Posts (fresh: new message at the bottom, for a new item) or updates the remote. */
function postRemote({ fresh = false, status = null } = {}) {
  remoteBusy = remoteBusy.then(async () => {
    if (!current?.textChannel) return;
    const st = status || (await ctl('/status').catch(() => null));
    if (fresh || !current.remoteMsg) {
      const old = current.remoteMsg;
      current.remoteMsg = null;
      if (old) await old.delete().catch(() => {});
      const img = await poster(current.item);
      current.posterUrl = null;
      const view = remoteView(st);
      if (img) view.embeds[0].setThumbnail('attachment://poster.jpg');
      current.remoteMsg = await current.textChannel.send({ ...view, files: img ? [new AttachmentBuilder(img, { name: 'poster.jpg' })] : [] });
      current.posterUrl = current.remoteMsg.embeds[0]?.thumbnail?.url || null;
    } else {
      await current.remoteMsg.edit(remoteView(st)).catch(() => { current.remoteMsg = null; });
    }
  }).catch((err) => logger.warn('Remote update failed:', err.message));
  return remoteBusy;
}

async function closeRemote(label) {
  const msg = current?.remoteMsg;
  if (!msg) return;
  current.remoteMsg = null;
  const embed = EmbedBuilder.from(msg.embeds[0]).setAuthor({ name: `⏹  ${label}` }).setColor(0x5d6578).setFooter(null);
  await msg.edit({ embeds: [embed], components: [] }).catch(() => {});
}

// ---------- search and history ----------

async function cmdSearch(message, query, where, reply) {
  await message.channel.sendTyping().catch(() => {});
  const src = where === 'anime' ? 'anilist' : where;
  const { imdb, anilist } = await searchAll(query, src);
  const embeds = [];
  const playable = [];

  const section = (name, color, list) => {
    if (!Array.isArray(list)) return embeds.push(new EmbedBuilder().setColor(color).setTitle(name).setDescription(`Couldn't reach ${name}: ${list.error}`));
    if (!list.length) return;
    const e = new EmbedBuilder().setColor(color).setTitle(`${name}: "${query}"`);
    for (const r of list) {
      if (r.inLibrary && !playable.some((p) => p.Id === r.inLibrary.Id)) playable.push(r.inLibrary);
      const bits = [r.kind, r.years, r.episodes ? `${r.episodes} eps` : null, r.score ? `${r.score}%` : null].filter(Boolean).join(' · ');
      e.addFields({
        name: `${r.inLibrary ? '✅' : '▫️'} ${r.title}`.slice(0, 256),
        value: `${bits}\n${r.inLibrary ? '**In our library**' : 'Not in the library'} · [${r.source === 'imdb' ? r.id : `AniList ${r.id}`}](${r.url})`.slice(0, 1024),
      });
    }
    if (list[0]?.image) e.setThumbnail(list[0].image);
    embeds.push(e);
  };
  section('IMDb', 0xf5c518, imdb);
  section('AniList', 0x3db4f2, anilist);

  if (!embeds.length) return reply(`Nothing came up for "${query}", sir.`);
  const components = playable.length
    ? [new ActionRowBuilder().addComponents(playable.slice(0, 5).map((i) => btn(`play:${i.Id}`, `▶ ${i.Name}`.slice(0, 80), ButtonStyle.Success)))]
    : [];
  return message.reply({ embeds, components });
}

async function cmdHistory(message, filter) {
  const list = history.recent(10, filter);
  if (!list.length) return message.reply(filter ? `Nothing matching "${filter}" in the watch history yet.` : 'The watch history is empty so far.');
  const lines = list.map((e) => {
    const when = `<t:${Math.floor(new Date(e.startedAt).getTime() / 1000)}:R>`;
    const prog = e.finished ? '✓ finished' : e.durationSec ? `${fmtTime(e.positionSec)} / ${fmtTime(e.durationSec)}` : fmtTime(e.positionSec);
    return `${when} **${e.title}**\n${prog}${e.by?.name ? ` · ${e.by.name}` : ''}`;
  });
  const embed = new EmbedBuilder()
    .setColor(0xff8a3d)
    .setTitle(filter ? `Watch history: "${filter}"` : 'Watch history')
    .setDescription(lines.join('\n\n').slice(0, 4000));
  return message.reply({ embeds: [embed] });
}

// ---------- button presses ----------

async function handleWatchInteraction(interaction) {
  if (!interaction.isButton() || !interaction.customId.startsWith('jr:')) return false;
  const action = interaction.customId.slice(3);
  const title = await titleFor({ author: interaction.user, member: interaction.member, client: interaction.client }).catch(() => 'sir');
  const say = (text) => interaction.followUp({ content: applyTitle(text, title), ephemeral: true }).catch(() => {});

  if (!allowed(interaction.user.id)) {
    await interaction.reply({ content: applyTitle("My apologies, sir, but I'm not authorised to take that order from you.", title), ephemeral: true }).catch(() => {});
    return true;
  }
  await interaction.deferUpdate().catch(() => {});

  try {
    if (action.startsWith('play:')) {
      const voice = interaction.member?.voice?.channel;
      if (!voice) return say("Do join a voice channel first, sir, and I'll put it on there."), true;
      const it = await getItem(action.slice(5));
      if (!it) return say("That's no longer in the library, sir."), true;
      const found = it.Type === 'Series' ? await seriesStart(it) : { item: it };
      if (found.missing) return say(`I'm afraid ${found.missing} isn't in the library yet, sir.`), true;
      const { item } = await startPlayback(found, {
        guildId: interaction.guildId, channelId: voice.id, textChannel: interaction.channel, subsMode: 'auto',
        by: { id: interaction.user.id, name: interaction.member?.displayName || interaction.user.username },
      });
      logger.info(`${interaction.user.tag} started "${displayTitle(item)}" from search`);
      return true;
    }

    if (!current) {
      await interaction.message.edit({ components: [] }).catch(() => {});
      return say('Nothing is playing at the moment, sir.'), true;
    }
    const seek = { back10: -10, fwd30: 30, back300: -300, fwd300: 300 }[action];
    if (seek) {
      await ctl('/seek', { by: seek });
    } else if (action === 'toggle') {
      const s = await ctl('/status');
      if (s.state === 'paused') { await ctl('/resume', {}); startWatcher(); } else await ctl('/pause', {});
    } else if (action === 'next' || action === 'prev') {
      const ep = action === 'next' ? nextEpisode() : previousEpisode();
      if (!ep) return say(`There's no ${action === 'next' ? 'next' : 'earlier'} episode in the library, sir.`), true;
      await startPlayback({ item: ep, series: current.series, episodes: current.episodes }, current);
      return true; // startPlayback posts a fresh remote
    } else if (action === 'stop') {
      await stopAll();
      return true;
    }
    await postRemote({ fresh: interaction.message.id !== current.remoteMsg?.id });
  } catch (err) {
    if (err.message === 'STREAMER_DOWN') await say("The streaming account isn't online, sir.");
    else { logger.error(`Remote button "${action}" failed:`, err); await say(`I'm afraid that didn't work, sir: ${err.message}`); }
  }
  return true;
}

module.exports = { handleWatchCommand, handleWatchInteraction };
