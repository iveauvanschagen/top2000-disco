// Time-synced lyrics from LRCLIB (https://lrclib.net), fetched while a song plays.
// Nothing is stored in the repository or on the device. Only synced lyrics for a
// recording with the same length count; anything else means "no lyrics".
import { norm, cleanTitle } from './years.js';

const API = 'https://lrclib.net/api';
const TIMEOUT = 10000;
const MAX_DIFF = 3;          // seconds between the Spotify track and the lyrics' recording
const cache = new Map();     // spotifyId -> lines or null (this session only)

// "[01:02.34]text" -> { time: 62340, text }. Empty lines are instrumental gaps.
export function parseLrc(lrc = '') {
  const offset = parseInt(lrc.match(/^\[offset:\s*([+-]?\d+)\s*\]/im)?.[1] || '0', 10);
  const lines = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const tags = raw.match(/^\s*((?:\[\d+:\d+(?:[.:]\d+)?\]\s*)+)(.*)$/);
    if (!tags) continue;
    const text = tags[2].replace(/<\d+:\d+(?:[.:]\d+)?>/g, '').replace(/\s+/g, ' ').trim();
    for (const [, m, s, f = '0'] of tags[1].matchAll(/\[(\d+):(\d+)(?:[.:](\d+))?\]/g)) {
      const time = Number(m) * 60000 + Number(s) * 1000 + Number(`0.${f}`) * 1000 - offset;
      lines.push({ time: Math.max(0, Math.round(time)), text });
    }
  }
  lines.sort((a, b) => a.time - b.time);
  return lines.filter((l, i) => l.text || (i > 0 && lines[i - 1].text));   // no double gaps
}

// Index of the line being sung at the given time, -1 before the first line.
export function lineAt(lines, ms) {
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= ms) lo = mid + 1; else hi = mid;
  }
  return lo - 1;
}

function usable(rec) {
  if (!rec?.syncedLyrics) return null;
  const lines = parseLrc(rec.syncedLyrics);
  return lines.filter(l => l.text).length >= 3 ? lines : null;
}

async function request(path, params) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const res = await fetch(`${API}/${path}?${new URLSearchParams(params)}`, { signal: ctrl.signal });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`lyrics_${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

// Best search result: same title and artist, synced, closest in length.
export function pickBest(results, { title, artist, seconds }) {
  const t = norm(title);
  const a = norm(artist);
  if (!t || !a) return null;
  const ranked = (Array.isArray(results) ? results : [])
    .filter(r => r?.syncedLyrics && norm(r.trackName) === t)
    .filter(r => { const x = norm(r.artistName); return x && (x.includes(a) || a.includes(x)); })
    .map(r => ({ r, diff: Math.abs(r.duration - seconds) }))
    .filter(x => x.diff <= MAX_DIFF)
    .sort((x, y) => x.diff - y.diff);
  for (const { r } of ranked) { const lines = usable(r); if (lines) return lines; }
  return null;
}

async function lookup(song) {
  const seconds = Math.round(song.durationMs / 1000);
  const artist = song.artists?.[0] || song.artist;
  const spotifyTitle = cleanTitle(song.title);
  const exact = usable(await request('get', { track_name: spotifyTitle, artist_name: artist, duration: seconds }));
  if (exact) return exact;
  // Second chance: another album or spelling, e.g. the title of the official list.
  const plain = spotifyTitle.replace(/\s+-\s+.*$/, '').replace(/\s*[([].*?[)\]]/g, '').trim();
  const titles = [...new Set([plain, song.displayTitle].filter(Boolean))];
  for (const title of titles) {
    const hit = pickBest(await request('search', { track_name: title, artist_name: artist }), { title, artist, seconds });
    if (hit) return hit;
  }
  return null;
}

// Resolves to an array of lines, or null when there are no usable synced lyrics.
export async function find(song) {
  if (!song || song.special || !song.durationMs) return null;
  if (cache.has(song.spotifyId)) return cache.get(song.spotifyId);
  try {
    const lines = await lookup(song);
    cache.set(song.spotifyId, lines);
    return lines;
  } catch (err) {
    console.warn('lyrics', err?.message);   // offline or slow: simply no button
    return null;
  }
}
