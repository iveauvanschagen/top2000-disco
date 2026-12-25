// Playback: Web Playback SDK in this browser (laptop/desktop), or Spotify Connect
// to another device (iPad Spotify app, speaker) where the SDK is not supported.
import { getAccessToken } from './auth.js';
import * as sp from './spotify-api.js';
import { load, save } from './storage.js';

const SDK_URL = 'https://sdk.scdn.co/spotify-player.js';
const NEUTRAL = { title: 'Top 2000 Disco', artist: 'Raad maar...', album: '' };

// iPad/iPhone, also with "Desktopsite opvragen" (which pretends to be a Mac).
export const isIOS = () => {
  const ua = navigator.userAgent;
  const mac = /Macintosh|MacIntel/.test(ua + navigator.platform);
  return /iPad|iPhone|iPod|CriOS|FxiOS|EdgiOS/.test(ua) ||
    (mac && (navigator.maxTouchPoints > 1 || 'ontouchend' in document || Boolean(window.webkit?.messageHandlers)));
};

export const sdkSupported = () => !isIOS() && 'MediaKeys' in window;

const listeners = new Set();
let sdkPlayer = null;
let sdkDeviceId = null;
let sdkReady = null;
let currentUri = null;
let pollTimer = null;
let maskTimer = null;
let lastState = { playing: false, paused: false };
let lastCommandAt = 0;
let pollMismatch = 0;

export function onPlayerEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(type, data = {}) { listeners.forEach(fn => fn({ type, ...data })); }

// Device preference: 'browser' or a Spotify Connect device id.
export function getDevicePref() {
  const pref = load('device', sdkSupported() ? { id: 'browser', name: 'Deze browser' } : null);
  return pref?.id === 'browser' && !sdkSupported() ? null : pref;   // e.g. saved on an iPad in desktop mode
}
export function setDevicePref(device) { save('device', device); }

// Hide track metadata from OS media controls, lock screens and notifications.
function maskMediaSession() {
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  try { navigator.mediaSession.metadata = new MediaMetadata(NEUTRAL); } catch { /* ignore */ }
}
function startMasking() {
  maskMediaSession();
  clearInterval(maskTimer);
  maskTimer = setInterval(maskMediaSession, 1500);
}

function loadSdk() {
  if (sdkReady) return sdkReady;
  sdkReady = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('sdk_timeout')), 15000);
    window.onSpotifyWebPlaybackSDKReady = () => {
      sdkPlayer = new window.Spotify.Player({
        name: 'Top 2000 Disco',
        volume: 0.9,
        getOAuthToken: cb => getAccessToken().then(cb).catch(() => emit('auth_error'))
      });
      sdkPlayer.addListener('ready', ({ device_id }) => {
        clearTimeout(timeout);
        sdkDeviceId = device_id;
        resolve(device_id);
      });
      sdkPlayer.addListener('not_ready', () => emit('device_lost'));
      sdkPlayer.addListener('initialization_error', ({ message }) => { clearTimeout(timeout); reject(new Error(message)); });
      sdkPlayer.addListener('authentication_error', () => emit('auth_error'));
      sdkPlayer.addListener('account_error', () => emit('premium_required'));
      sdkPlayer.addListener('autoplay_failed', () => emit('autoplay_blocked'));
      sdkPlayer.addListener('player_state_changed', state => {
        maskMediaSession();
        if (!state) return;
        handleState({
          uri: state.track_window?.current_track?.uri,
          playing: !state.paused,
          position: state.position,
          duration: state.duration
        });
      });
      sdkPlayer.connect();
    };
    const s = document.createElement('script');
    s.src = SDK_URL;
    s.onerror = () => { clearTimeout(timeout); reject(new Error('sdk_load_failed')); };
    document.head.appendChild(s);
  });
  sdkReady.catch(() => { sdkReady = null; });
  return sdkReady;
}

function handleState({ uri, playing, position, duration }) {
  // Guard: Spotify autoplay must never continue with an unrelated song.
  if (currentUri && uri && uri !== currentUri && playing) {
    pause().catch(() => {});
    playing = false;
  }
  const ended = currentUri && !playing && position === 0 && lastState.playing;
  lastState = { playing, paused: !playing };
  emit('state', { playing, ended, position, duration });
}

function startPolling(deviceId) {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try {
      const s = await sp.getPlayback();
      if (!s) { emit('state', { playing: false }); return; }
      if (s.device?.id && s.device.id !== deviceId) { emit('device_switched', { name: s.device.name }); }
      // Spotify Connect reports state with a delay: ignore polls right after our own
      // play/pause and only accept a change when two polls in a row agree.
      if (Date.now() - lastCommandAt < 4000) return;
      if (s.is_playing !== lastState.playing && ++pollMismatch < 2) return;
      pollMismatch = 0;
      handleState({ uri: s.item?.uri, playing: s.is_playing, position: s.progress_ms, duration: s.item?.duration_ms });
    } catch { /* transient, try again next tick */ }
  }, 5000);
}

async function resolveDeviceId() {
  const pref = getDevicePref();
  if (!pref) throw Object.assign(new Error('no_device'), { code: 'no_device' });
  if (pref.id === 'browser') return loadSdk();
  return pref.id;
}

// Must be called from a click handler (autoplay rules on Safari/Chrome).
export async function prime() {
  const pref = getDevicePref();
  if (pref?.id === 'browser') {
    await loadSdk();
    await sdkPlayer.activateElement?.();
  }
}

let currentStart = 0;

// The Spotify app (iPad, phones) sometimes ignores position_ms on play. Once the
// song is really playing, jump to the start point again if it started near 0:00.
async function ensureStart(deviceId, uri, startMs) {
  for (let i = 0; i < 4; i++) {
    await new Promise(r => setTimeout(r, 1200));
    if (currentUri !== uri) return;
    try {
      const st = await sp.getPlayback();
      if (st?.item?.uri !== uri || !st.is_playing) continue;
      if (st.progress_ms < startMs - 4000) {
        lastCommandAt = Date.now();
        await sp.seek(deviceId, startMs);
      }
      return;
    } catch { /* try again */ }
  }
}

// Heartbeat for Spotify Connect devices: checks that the chosen device is still
// reachable and keeps it as the active device. Returns 'ok', 'asleep' or 'skip'.
export async function checkDevice() {
  const pref = getDevicePref();
  if (!pref || pref.id === 'browser') return 'skip';
  const devices = await sp.getDevices();
  const d = devices.find(x => x.id === pref.id);
  if (!d) return 'asleep';
  if (!d.is_active && !lastState.playing) await sp.transfer(pref.id).catch(() => {});
  return 'ok';
}

export async function playTrack(uri, startMs = 0) {
  currentUri = uri;
  currentStart = startMs;
  lastCommandAt = Date.now();
  startMasking();
  const deviceId = await resolveDeviceId();
  const body = { uris: [uri], position_ms: Math.max(0, Math.round(startMs)) };
  try {
    await sp.play(deviceId, body);
  } catch (err) {
    if (err.status === 404) {
      // Device asleep or not yet registered: transfer, then retry once.
      await sp.transfer(deviceId).catch(() => {});
      await new Promise(r => setTimeout(r, 800));
      try { await sp.play(deviceId, body); }
      catch (e2) { throw Object.assign(new Error('device_unavailable'), { code: 'device_unavailable', cause: e2 }); }
    } else if (err.status === 403) {
      throw Object.assign(new Error('premium_required'), { code: 'premium_required', cause: err });
    } else throw err;
  }
  sp.setRepeat(deviceId, 'off').catch(() => {});
  if (getDevicePref()?.id !== 'browser') {
    startPolling(deviceId);
    if (startMs > 0) ensureStart(deviceId, uri, startMs);
  }
  lastState = { playing: true, paused: false };
  emit('state', { playing: true });
}

export async function pause() {
  lastCommandAt = Date.now();
  lastState = { playing: false, paused: true };
  if (getDevicePref()?.id === 'browser' && sdkPlayer) return sdkPlayer.pause();
  const id = getDevicePref()?.id;
  await sp.pause(id).catch(() => {});
}

export async function resume() {
  lastCommandAt = Date.now();
  lastState = { playing: true, paused: false };
  if (getDevicePref()?.id === 'browser' && sdkPlayer) return sdkPlayer.resume();
  await sp.play(getDevicePref()?.id).catch(() => {});
}

export const isBrowserPlayback = () => getDevicePref()?.id === 'browser';

// Exact position in the song, only for playback in this browser (used by the lyrics).
export async function getPosition() {
  if (!isBrowserPlayback() || !sdkPlayer) return null;
  const st = await sdkPlayer.getCurrentState();
  return st ? { position: st.position, playing: !st.paused } : null;
}

export async function replay() {
  if (currentUri) return playTrack(currentUri, currentStart);
}

export async function listDevices() {
  const devices = (await sp.getDevices()).filter(d => !d.is_restricted && d.name !== 'Top 2000 Disco');
  const list = devices.map(d => ({ id: d.id, name: d.name, type: d.type, active: d.is_active }));
  return sdkSupported() ? [{ id: 'browser', name: 'Deze browser', type: 'Browser' }, ...list] : list;
}

export function stop() {
  clearInterval(pollTimer);
  currentUri = null;
}
