// "Disco-extra": a surprise intermezzo. When switched on it fires once, at a random
// moment within the next 5 rounds, instead of a Spotify song.
import { load, save, remove } from './storage.js';

const SRC = 'media/intermezzo.mp4';
export const SONG = {
  spotifyId: 'extra-intermezzo',
  special: true,
  uri: null,
  title: 'Volare',
  displayTitle: 'Volare',
  artist: 'Peppino della Piazza feat. Arjan',
  displayArtist: 'Peppino della Piazza feat. Arjan',
  year: 2026,
  status: 'verified',
  top2000Position: null,
  artwork: null
};

let video = null;
let onEnded = () => {};

export const isEnabled = () => load('extra', false);

// Arms the surprise: it plays as round (currentRound + 1..5).
export function setEnabled(on, currentRound = 0) {
  save('extra', Boolean(on));
  if (on) save('extraPlan', { atRound: currentRound + 1 + Math.floor(Math.random() * 5) });
  else remove('extraPlan');
  if (on) preload();
}

export function rearm(currentRound = 0) {
  if (isEnabled()) save('extraPlan', { atRound: currentRound + 1 + Math.floor(Math.random() * 5) });
}

// True when the round about to start should be the surprise.
export function isDue(nextRound) {
  const plan = load('extraPlan');
  return Boolean(isEnabled() && plan && nextRound >= plan.atRound);
}

export function markDone() { remove('extraPlan'); }

function element() {
  if (video) return video;
  video = document.getElementById('extra-video');
  video.src = SRC;
  video.addEventListener('ended', () => {
    onEnded();
    // After the clip the stage fades out by itself, so Next song is reachable again.
    setTimeout(hideVideo, 1200);
  });
  return video;
}

export function onFinished(fn) { onEnded = fn; }

// Load the clip in advance when the surprise is armed, so it starts instantly.
export function preload() { if (isEnabled()) { const v = element(); v.preload = 'auto'; v.load(); } }

// Audio only (video stays hidden). Call from a click so the browser allows sound.
export function playAudio() {
  const v = element();
  v.currentTime = 0;
  return v.play();
}

export const pause = () => element().pause();
export const resume = () => element().play();

// Reveal: the clip from the start, big on screen.
export function showVideo() {
  const v = element();
  document.body.classList.add('extra-show');
  v.currentTime = 0;
  return v.play().catch(() => {});
}

export function hideVideo() {
  document.body.classList.remove('extra-show');
  if (video) video.pause();
}
