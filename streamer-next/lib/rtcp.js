// RTCP helpers for keyframe requests (PLI / FIR) coming back from viewers.
//
// @lng2004/node-datachannel 0.33 (libdatachannel 0.24) has no PliHandler binding, but any RTCP
// packet that reaches a Track and is not swallowed by its media handlers is delivered to
// Track.onMessage(). libdatachannel only routes an RTCP packet to a track when one of the SSRCs
// in it is known for that track's mid (from the local or remote SDP). The streaming library
// never writes its send SSRCs into either SDP, so feedback for them is dropped before it reaches
// any track (this also means its RtcpNackResponder never sees a NACK). Fix: add
// "a=ssrc:<ssrc> cname:..." lines to the m-sections of the REMOTE description the library builds
// itself (Discord never sees it), so libdatachannel can map our SSRCs back to mid 0 / mid 1.

/** Splits a (possibly compound) RTCP buffer into feedback events we care about. */
export function parseRtcp(buf) {
  const out = [];
  let off = 0;
  while (off + 4 <= buf.length) {
    const b0 = buf[off];
    if (b0 >> 6 !== 2) break; // not RTP/RTCP version 2
    const fmt = b0 & 0x1f;
    const pt = buf[off + 1];
    const len = (buf.readUInt16BE(off + 2) + 1) * 4;
    if (len < 4 || off + len > buf.length) break;
    if (pt === 206 && len >= 12) {
      const sender = buf.readUInt32BE(off + 4);
      const media = buf.readUInt32BE(off + 8);
      if (fmt === 1) out.push({ type: 'pli', sender, media });
      else if (fmt === 4) {
        // FIR: FCI entries of 8 bytes (SSRC + seq); media SSRC field is 0.
        for (let p = off + 12; p + 8 <= off + len; p += 8) out.push({ type: 'fir', sender, media: buf.readUInt32BE(p), seq: buf[p + 4] });
      }
    } else if (pt === 205 && len >= 12 && fmt === 1) {
      out.push({ type: 'nack', sender: buf.readUInt32BE(off + 4), media: buf.readUInt32BE(off + 8) });
    }
    off += len;
  }
  return out;
}

/** Builds a PLI packet (used by the tests to play the role of a viewer / SFU). */
export function buildPli(senderSsrc, mediaSsrc) {
  const b = Buffer.alloc(12);
  b[0] = 0x80 | 1; // V=2, FMT=1
  b[1] = 206; // PSFB
  b.writeUInt16BE(2, 2); // length in 32-bit words minus one
  b.writeUInt32BE(senderSsrc >>> 0, 4);
  b.writeUInt32BE(mediaSsrc >>> 0, 8);
  return b;
}

/** Builds a FIR packet. */
export function buildFir(senderSsrc, mediaSsrc, seq = 1) {
  const b = Buffer.alloc(20);
  b[0] = 0x80 | 4;
  b[1] = 206;
  b.writeUInt16BE(4, 2);
  b.writeUInt32BE(senderSsrc >>> 0, 4);
  b.writeUInt32BE(0, 8);
  b.writeUInt32BE(mediaSsrc >>> 0, 12);
  b[16] = seq & 0xff;
  return b;
}

/**
 * Adds a=ssrc lines to the m-section with the given mid. Returns the new SDP (unchanged if the
 * mid is not found or the SSRC is already there).
 */
export function injectSsrc(sdp, mid, ssrcs, cname = 'senbo') {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  // find m-section boundaries
  const starts = [];
  lines.forEach((l, i) => { if (l.startsWith('m=')) starts.push(i); });
  for (let s = 0; s < starts.length; s++) {
    const from = starts[s];
    const to = s + 1 < starts.length ? starts[s + 1] : lines.length;
    const section = lines.slice(from, to);
    if (!section.some((l) => l.trim() === `a=mid:${mid}`)) continue;
    const add = ssrcs.filter((x) => x && !section.some((l) => l.startsWith(`a=ssrc:${x} `))).map((x) => `a=ssrc:${x >>> 0} cname:${cname}`);
    if (!add.length) return sdp;
    // insert before trailing empty lines of the section
    let at = to;
    while (at > from && lines[at - 1].trim() === '') at--;
    lines.splice(at, 0, ...add);
    return lines.join(eol);
  }
  return sdp;
}
