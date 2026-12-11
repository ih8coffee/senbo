// "jarvis, search imdb …" / "jarvis, search anime …": title info from IMDb and AniList.
// IMDb has no official free API; this uses the search-box suggestion feed imdb.com itself uses,
// so it may change without notice. AniList has a public GraphQL API (no key needed).
const IMDB_KINDS = {
  movie: 'Movie', tvMovie: 'TV movie', tvSeries: 'TV series', tvMiniSeries: 'Mini-series', tvSpecial: 'TV special', video: 'Video',
};

async function searchImdb(query, limit = 5) {
  const q = query.trim().toLowerCase();
  const first = /^[a-z0-9]/.test(q) ? q[0] : 'x';
  const res = await fetch(`https://v2.sg.media-imdb.com/suggestion/${first}/${encodeURIComponent(q)}.json`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`IMDb answered ${res.status}`);
  const j = await res.json();
  return (j.d || [])
    .filter((d) => /^tt\d+$/.test(d.id) && IMDB_KINDS[d.qid])
    .slice(0, limit)
    .map((d) => ({
      source: 'imdb',
      id: d.id,
      title: d.l,
      year: d.y || null,
      years: d.yr || (d.y ? String(d.y) : ''),
      kind: IMDB_KINDS[d.qid],
      isSeries: /^tv(Series|MiniSeries)$/.test(d.qid),
      image: d.i?.imageUrl || null,
      url: `https://www.imdb.com/title/${d.id}/`,
      extra: d.s || '', // main cast
    }));
}

const ANILIST_QUERY = `query ($q: String, $n: Int) {
  Page(perPage: $n) {
    media(search: $q, type: ANIME, sort: SEARCH_MATCH) {
      id idMal format status episodes seasonYear averageScore siteUrl
      title { romaji english native }
      coverImage { medium }
    }
  }
}`;

async function searchAnilist(query, limit = 5) {
  const res = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query: ANILIST_QUERY, variables: { q: query.trim(), n: limit } }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`AniList answered ${res.status}`);
  const j = await res.json();
  return (j.data?.Page?.media || []).map((m) => ({
    source: 'anilist',
    id: m.id,
    malId: m.idMal || null,
    title: m.title.english || m.title.romaji,
    altTitles: [m.title.romaji, m.title.english, m.title.native].filter(Boolean),
    year: m.seasonYear || null,
    years: m.seasonYear ? String(m.seasonYear) : '',
    kind: (m.format || 'anime').replace('_', ' '),
    isSeries: !['MOVIE', 'MUSIC'].includes(m.format),
    episodes: m.episodes || null,
    status: m.status ? m.status.toLowerCase().replace(/_/g, ' ') : '',
    score: m.averageScore || null,
    image: m.coverImage?.medium || null,
    url: m.siteUrl,
  }));
}

module.exports = { searchImdb, searchAnilist };
