const { resolveVidsrc } = require('./src/mediaSources.js');
const { execSync } = require('child_process');

(async () => {
    console.log("--- Testing Scraper ---");
    try {
        // Breaking Bad TMDB ID is 1396
        const item = await resolveVidsrc({ tmdbId: 1396, type: 'tv', season: 1, episode: 1 });
        
        console.log("Selected Title:", item.title);
        console.log("Selected URL:", item.path);
        
        if (!item.path) {
            console.log("No URL returned.");
            return;
        }

        console.log("\n--- Probing Stream Audio Tracks ---");
        // Run ffprobe directly on the stream to see what the streamer sees
        const args = ['-v', 'error', '-show_entries', 'stream=index,codec_type:stream_tags=language,title', '-of', 'json'];
        if (item.headers) args.push('-headers', item.headers);
        args.push(item.path);

        try {
            const out = execSync(`ffprobe ${args.map(a => `"${a}"`).join(' ')}`, { encoding: 'utf8', timeout: 15000 });
            const streams = JSON.parse(out).streams || [];
            const audio = streams.filter(s => s.codec_type === 'audio');
            console.log(`Found ${audio.length} audio track(s):`);
            audio.forEach(a => {
                console.log(`  [${a.index}] Language: ${a.tags?.language || 'unknown'}, Title: ${a.tags?.title || 'none'}`);
            });
            
            console.log("\n--- Patching item.audioIndex for Streamer ---");
            const eng = audio.find(a => /^(en|eng|english)$/i.test(a.tags?.language || '') || /english/i.test(a.tags?.title || ''));
            if (eng) {
                item.audioIndex = eng.index;
                console.log(`✅ SUCCESS: Found English track at index ${eng.index}. Forcing item.audioIndex = ${eng.index}`);
            } else {
                console.log(`❌ FAILED: No English tag found. Falling back to default.`);
            }
            
        } catch (e) {
            console.log("ffprobe failed to read the stream:", e.message);
        }
    } catch (e) {
        console.error("Scraper Error:", e.message);
    }
})();
