// Game state machine and controller.
// States: unconfigured, not_connected, loading, playlist, ready, playing, revealed, exhausted
import * as auth from './auth.js';
import * as playlistMod from './playlist.js';
import * as songs from './songs.js';
import * as shuffle from './shuffle.js';
import * as player from './player.js';
import * as extra from './extra.js';
import { DEFAULT_PLAYLIST_ID } from './config.js';
import { load, save } from './storage.js';

const subscribers = new Set();
let state = {
  name: 'loading',
  round: 0,
  song: null,          // current song object (never rendered before reveal)
  playing: false,
  busy: false,
  notice: null,        // { kind: 'error'|'info', text }
  playlist: null,
  stats: null,
  remaining: 0,
  loadProgress: null
};
let catalog = new Map();
let session = null;

export const getState = () => state;
export function subscribe(fn) { subscribers.add(fn); fn(state); return () => subscribers.delete(fn); }
function set(patch) { state = { ...state, ...patch }; subscribers.forEach(fn => fn(state)); }

export function notify(text, kind = 'error', action = null) { set({ notice: { kind, text, action } }); }
export function clearNotice() { set({ notice: null }); }

const MESSAGES = {
  premium_required: 'Spotify Premium is nodig om af te spelen.',
  device_unavailable: 'Spotify reageert niet, waarschijnlijk is de app in slaap gevallen. Open Spotify, speel kort iets af en kom terug.',
  device_asleep: 'Spotify is in slaap gevallen. Maak hem even wakker voor het volgende nummer.',
  no_device: 'Kies eerst waar de muziek moet klinken (instellingen).',
  sdk_timeout: 'De Spotify-speler in deze browser start niet. Kies een ander apparaat in de instellingen.',
  sdk_load_failed: 'De Spotify-speler kon niet laden. Check je internet of kies een ander apparaat.',
  session_expired: 'Je Spotify-sessie is verlopen. Verbind opnieuw.',
  empty_playlist: 'Deze playlist heeft geen speelbare nummers.',
  autoplay_blocked: 'De browser blokkeerde het afspelen. Druk nog een keer op Volgende nummer.'
};

export function messageFor(err) {
  const code = err?.code || err?.message;
  if (MESSAGES[code]) return MESSAGES[code];
  if (err?.status === 403) return 'Spotify weigert dit verzoek. Staat je account in de app onder User Management?';
  if (err?.status === 429) return 'Even rustig aan, Spotify vraagt om een korte pauze.';
  return 'Er ging iets mis met Spotify. Probeer het nog eens.';
}

function fail(err) {
  console.error(err);
  if (err?.message === 'session_expired' || err?.message === 'not_logged_in') {
    set({ name: 'not_connected', busy: false, notice: { kind: 'error', text: MESSAGES.session_expired } });
    return;
  }
  const code = err?.code || err?.message;
  set({ busy: false, notice: { kind: 'error', text: messageFor(err), action: ['device_unavailable', 'device_asleep'].includes(code) ? 'spotify' : null } });
}

player.onPlayerEvent(e => {
  if (e.type === 'state') {
    if (state.song?.special) return;   // Spotify is paused during the intermezzo
    if (state.name === 'playing' || state.name === 'revealed') set({ playing: e.playing });
  } else if (e.type === 'premium_required') notify(MESSAGES.premium_required);
  else if (e.type === 'autoplay_blocked') notify(MESSAGES.autoplay_blocked);
  else if (e.type === 'auth_error') fail(new Error('session_expired'));
  else if (e.type === 'device_lost') notify('Verbinding met de speler even kwijt. Hij probeert opnieuw te verbinden.', 'info');
});

export async function start() {
  if (!auth.isConfigured()) return set({ name: 'unconfigured' });
  const redirect = await auth.handleRedirect();
  if (redirect.handled && redirect.returnTo) { window.location.replace(redirect.returnTo); return; }
  if (redirect.error) notify(redirect.error === 'access_denied' ? 'Verbinden met Spotify geannuleerd.' : 'Verbinden met Spotify mislukt. Probeer opnieuw.');
  if (!auth.isLoggedIn()) return set({ name: 'not_connected' });
  const selected = playlistMod.getSelectedPlaylist();
  return openPlaylist(selected?.id || DEFAULT_PLAYLIST_ID);
}

export async function showPlaylists() {
  set({ name: 'loading', busy: true, loadPhase: 'playlists', loadCount: 0, loadTotal: 0, loadProgress: 'Playlists ophalen' });
  try {
    const playlists = await playlistMod.listUsablePlaylists();
    set({ name: 'playlist', busy: false, playlists, loadProgress: null });
  } catch (err) {
    fail(err);
    if (state.name === 'loading') set({ name: 'playlist', playlists: [] });
  }
}

export async function openPlaylist(id, { force = false } = {}) {
  set({ name: 'loading', busy: true, loadPhase: 'tracks', loadCount: 0, loadTotal: 0, loadProgress: 'Platen uit de kast halen', notice: null });
  try {
    const [{ playlist, tracks }, sources] = await Promise.all([
      playlistMod.loadTracks(id, { force, onProgress: (n, total) => set({ loadCount: n, loadTotal: total, loadProgress: 'Platen uit de kast halen' }) }),
      songs.loadSources()
    ]);
    playlistMod.setSelectedPlaylist(playlist);
    set({ loadPhase: 'years', loadCount: tracks.length, loadTotal: tracks.length, loadProgress: playlist.name || 'Jaartallen koppelen' });
    await new Promise(r => setTimeout(r, 450)); // let the finish animation land
    const built = songs.buildCatalog(tracks, sources, songs.getLocalMeta(id));
    catalog = built.catalog;
    session = shuffle.loadSession(id, [...catalog.keys()]);
    shuffle.saveSession(id, session);
    set({
      name: shuffle.isExhausted(session) ? 'exhausted' : 'ready',
      busy: false, loadProgress: null, song: null, playing: false,
      playlist: { id: playlist.id, name: playlist.name },
      stats: built.stats, round: session.round, remaining: shuffle.remaining(session)
    });
  } catch (err) {
    if (err?.status === 404 || err?.status === 403 || err?.code === 'empty_playlist') {
      notify(id === DEFAULT_PLAYLIST_ID
        ? 'De standaardplaylist kan niet geladen worden. Spotify geeft alleen playlists die van jou zijn (of waar je aan meewerkt). Kies hieronder een andere.'
        : 'Deze playlist kan niet geladen worden. Kies een playlist die van jou is.');
      playlistMod.setSelectedPlaylist({ id: null, name: null });
      return showPlaylists();
    }
    fail(err);
    if (state.name === 'loading') await showPlaylists();
  }
}

// "Start na het intro": skip ~12% of the song (30 s for a typical 4-minute song),
// at least 15 s, at most 60 s, and always leave a minute of music.
export const isIntroSkip = () => load('introSkip', false);
export const setIntroSkip = on => save('introSkip', Boolean(on));

export function startOffset(song) {
  if (!isIntroSkip()) return 0;
  const d = song.durationMs;
  if (!d) return 30000;
  const ms = Math.min(60000, Math.max(15000, d * 0.12));
  return Math.max(0, Math.min(ms, d - 60000));
}

export async function next() {
  if (state.busy || !session) return;
  if (state.name === 'playing' && state.playing) return;   // pause or reveal first
  if (!player.getDevicePref()) return notify(MESSAGES.no_device, 'info');
  clearNotice();
  extra.hideVideo();
  if (extra.isDue(session.round + 1)) return playIntermezzo();
  const id = shuffle.nextId(session);
  shuffle.saveSession(state.playlist.id, session);
  if (!id) {
    player.pause().catch(() => {});
    player.stop();
    return set({ name: 'exhausted', song: null, playing: false, remaining: 0 });
  }
  const song = catalog.get(id);
  set({ name: 'playing', busy: true, song, round: session.round, remaining: shuffle.remaining(session), playing: false });
  try {
    await player.prime();
    await player.playTrack(song.uri, startOffset(song));
    set({ busy: false, playing: true });
  } catch (err) {
    fail(err);
  }
}

// The surprise: the clip's audio instead of a Spotify song, the video at the reveal.
function playIntermezzo() {
  extra.markDone();
  const audio = extra.playAudio();          // first, while still inside the click
  player.pause().catch(() => {});
  player.stop();
  session.round += 1;
  shuffle.saveSession(state.playlist.id, session);
  set({ name: 'playing', busy: false, song: extra.SONG, round: session.round, remaining: shuffle.remaining(session), playing: true });
  audio.catch(() => set({ playing: false }));
}

extra.onFinished(() => {
  if (state.song?.special) set({ playing: false });
});

export function reveal() {
  if (state.name !== 'playing' || !state.song) return;
  set({ name: 'revealed' });
  if (state.song.special) { extra.showVideo(); set({ playing: true }); }
}

export async function togglePause() {
  if (!state.song) return;
  if (state.song.special) {
    if (state.playing) { extra.pause(); set({ playing: false }); }
    else { extra.resume().catch(() => {}); set({ playing: true }); }
    return;
  }
  try {
    if (state.playing) { await player.pause(); set({ playing: false }); }
    else { await player.resume(); set({ playing: true }); }
  } catch (err) { fail(err); }
}

export async function replay() {
  if (!state.song) return;
  try { await player.prime(); await player.replay(); set({ playing: true }); } catch (err) { fail(err); }
}

export function newSession() {
  if (!state.playlist) return;
  player.pause().catch(() => {});
  player.stop();
  extra.hideVideo();
  session = shuffle.newSession([...catalog.keys()]);
  shuffle.saveSession(state.playlist.id, session);
  extra.rearm(0);
  set({ name: 'ready', song: null, playing: false, round: 0, remaining: shuffle.remaining(session), notice: null });
}

export function logout() {
  player.pause().catch(() => {});
  player.stop();
  auth.logout();
  set({ name: 'not_connected', song: null, playlist: null, playing: false });
}

export const login = () => auth.login();

export function saveClientId(value) {
  if (!auth.setClientId(value)) { notify('Dat lijkt geen geldige Client ID (32 tekens, letters en cijfers).'); return false; }
  clearNotice();
  set({ name: auth.isLoggedIn() ? state.name : 'not_connected' });
  return true;
}

export function resetClientId() {
  logout();
  set({ name: 'unconfigured' });
}

// Called by the heartbeat in app.js.
export function deviceAsleep() {
  if (state.notice?.action !== 'spotify') notify(MESSAGES.device_asleep, 'error', 'spotify');
}
export function deviceAwake() {
  if (state.notice?.text === MESSAGES.device_asleep) clearNotice();
}
