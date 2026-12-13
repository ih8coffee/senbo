const fs = require('fs');
const path = require('path');

// Load env
const envPaths = ['.env', 'watch.env', 'streamer/watch.env', 'src/watch.env'];
for (const p of envPaths) {
    const fullPath = path.resolve(process.cwd(), p);
    if (fs.existsSync(fullPath)) {
        const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
            const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
            if (match) {
                const key = match[1];
                let value = match[2] || '';
                if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
                if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
                if (!process.env[key]) process.env[key] = value;
            }
        }
        break;
    }
}

const { tmdbSearch } = require('./src/mediaSources.js');
const { execFile } = require('child_process');

const TMDB_EMBED = (process.env.TMDB_EMBED_BASE || 'http://127.0.0.1:9090').replace(/\/$/, '');
const FFPROBE = 'C:\\Program Files\\Jellyfin\\Server\\ffprobe.exe';

function probeAudio(url, headers) {
  return new Promise((resolve) => {
    if (/\/ts-proxy/.test(url)) return resolve('MKV (Skipped)');
    // Note: Removed -v error so we can see why it fails
    const args = ['-allowed_extensions', 'ALL', '-select_streams', 'a', '-show_entries', 'stream_tags=language', '-of', 'csv=p=0', '-probesize', '5000000', '-analyzeduration', '5000000'];
    let headerStr = undefined;
    if (headers) {
      headerStr = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n';
      args.push('-headers', headerStr);
    }
    args.push(url);

    execFile(FFPROBE, args, { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) {
        // Find the actual error line, ignoring the compiler/version banner
        const lines = (stderr || err.message).split(/\r?\n/);
        const errorLine = lines.find(l => /server returned|http|invalid|error|failed/i.test(l) && !/built with/i.test(l));
        return resolve(`Error: ${(errorLine || lines[lines.length - 1] || err.message).trim()}`);
      }
      const langs = stdout.split(/\r?\n/).filter(Boolean).map(l => l.trim().toLowerCase());
      resolve(langs.length ? langs.join(', ') : 'Untagged');
    });
  });
}

const t = () => new Date().toISOString().split('T')[1].slice(0, -1);

(async () => {
  const query = process.argv[2];
  if (!query) return console.log("Usage: node check-sources.js \"Title\" [season] [episode]");

  console.log(`\n[${t()}] 🔍 Searching TMDB for "${query}"...`);
  const t0 = performance.now();
  const results = await tmdbSearch(query);
  if (!results.length) return console.log("No matches.");
  
  const match = results[0];
  console.log(`[${t()}] ✅ Found: ${match.title} (${match.year}) [${match.type}] - Took ${Math.round(performance.now() - t0)}ms`);
  
  let fetchUrl = `${TMDB_EMBED}/api/streams/${match.type === 'tv' ? 'series' : 'movie'}/${match.tmdbId}`;
  if (match.type === 'tv') {
    const season = process.argv[3] || 1;
    const episode = process.argv[4] || 1;
    fetchUrl += `?season=${season}&episode=${episode}`;
  }

  console.log(`\n[${t()}] 🍿 Fetching streams from TMDB-Embed API...`);
  const t1 = performance.now();
  const res = await fetch(fetchUrl);
  const data = await res.json();
  const streams = data.streams || [];
  
  console.log(`[${t()}] 📡 Found ${streams.length} sources. TMDB-Embed API took ${Math.round(performance.now() - t1)}ms`);
  console.log(`\n⏱️ Probing audio tracks sequentially (checking all of them)...\n`);

  const tLoopStart = performance.now();
  for (let i = 0; i < streams.length; i++) {
    const s = streams[i];
    const isMkv = /\/ts-proxy/.test(s.url);
    const type = isMkv ? 'ts-proxy' : 'm3u8';
    
    const tStart = performance.now();
    const audio = await probeAudio(s.url, s.headers);
    const tEnd = Math.round(performance.now() - tStart);
    
    console.log(`[${t()}] [${i + 1}/${streams.length}] ${s.provider || 'Unknown'} | ${s.quality || '?'} | ${type} | Audio: ${audio} | Took ${tEnd}ms`);
  }
  
  console.log(`\n⏱️ Total probing time: ${Math.round(performance.now() - tLoopStart)}ms`);
})();
