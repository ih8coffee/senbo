/**
 * Downloads a URL, retrying a few times with backoff. Some CDNs (Tenor's proxy
 * links included) 404 on bare requests without a browser-like User-Agent, and
 * Discord's own proxy links can briefly 404 right after an embed first appears
 * before they've fully propagated — so a short retry covers both cases.
 */
async function downloadWithRetry(url, name, attempts = 4) {
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    Accept: 'image/*,video/*,*/*;q=0.8',
  };

  let lastStatus;
  for (let i = 0; i < attempts; i++) {
    const res = await fetch(url, { headers });
    if (res.ok) {
      return Buffer.from(await res.arrayBuffer());
    }
    lastStatus = res.status;
    if (res.status !== 404 && res.status !== 403) break; // don't retry other kinds of errors
    await new Promise((r) => setTimeout(r, 500 * (i + 1))); // 0.5s, 1s, 1.5s...
  }
  throw new Error(`Failed to download ${name}: ${lastStatus}`);
}

module.exports = { downloadWithRetry };
