// Lyrics on the reveal screen. The text only enters the DOM after the reveal,
// when the host asks for it (button or S), and is gone again with the next song.
import * as lyrics from './lyrics.js';
import * as player from './player.js';
import { load, save } from './storage.js';
import { fitAnswer } from './ui.js';

const $ = id => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';
export const MAX_DELAY = 1500;

let key = null;          // round the lyrics belong to
let lines = null;
let revealed = false;
let shown = false;
let index = -2;
let anchor = null;       // { position, at, playing }: last known playback position
let timer = null;
let asking = false;

// Bluetooth speakers play later than the screen shows; this holds the text back.
export const getDelay = () => Math.min(MAX_DELAY, Math.max(0, Number(load('lyricsDelay', 0)) || 0));
export const setDelay = ms => save('lyricsDelay', Number(ms) || 0);

export function update(s) {
  const active = s.name === 'playing' || s.name === 'revealed';
  const next = active && s.song ? `${s.round}|${s.song.spotifyId}` : null;
  if (next !== key) {
    hide();
    key = next;
    lines = null;
    if (next && player.isBrowserPlayback()) {
      lyrics.find(s.song).then(found => { if (key === next) { lines = found; refresh(); } });
    }
  }
  revealed = s.name === 'revealed';
  if (!revealed && shown) hide();
  refresh();
}

function refresh() {
  const available = revealed && Boolean(lines);
  $('lyrics-button').hidden = !available;
  $('reveal-button').hidden = available;
  $('lyrics-button-label').textContent = shown ? 'SONGTEKST VERBERGEN' : 'SONGTEKST TONEN';
}

export function toggle() {
  if (!revealed || !lines) return;
  if (shown) hide(); else show();
  refresh();
}

function show() {
  shown = true;
  index = -2;
  anchor = null;
  $('lyrics-lines').replaceChildren(...lines.map(l => {
    const p = document.createElement('p');
    if (l.text) p.textContent = l.text;
    else {
      const svg = document.createElementNS(SVG, 'svg');
      const use = document.createElementNS(SVG, 'use');
      use.setAttribute('href', '#i-note');
      svg.setAttribute('class', 'icon');
      svg.append(use);
      p.append(svg);
    }
    return p;
  }));
  $('lyrics').hidden = false;
  document.body.classList.add('lyrics-on');
  fitAnswer($('answer'));
  $('lyrics-lines').classList.add('jump');   // straight to the current line, no scroll from the top
  sync();
  clearInterval(timer);
  let n = 0;
  timer = setInterval(() => { if (++n % 5 === 0) sync(); draw(); }, 100);
}

function hide() {
  if (!shown) return;
  shown = false;
  clearInterval(timer);
  document.body.classList.remove('lyrics-on');
  $('lyrics').hidden = true;
  $('lyrics-lines').replaceChildren();
  if (revealed) fitAnswer($('answer'));
}

// Asks the player where the song really is; draw() counts on in between.
async function sync() {
  if (asking) return;
  asking = true;
  try {
    const p = await player.getPosition();
    if (!p || !shown) return;
    if (!p.playing && p.position === 0 && anchor?.position > 0) { anchor.playing = false; return; }   // song ended
    anchor = { ...p, at: performance.now() };
    draw();
  } catch { /* next tick */ } finally { asking = false; }
}

function draw() {
  if (!shown || !anchor) return;
  const now = anchor.position + (anchor.playing ? performance.now() - anchor.at : 0) - getDelay();
  const i = lyrics.lineAt(lines, now);
  if (i !== index) { index = i; place(); }
}

function place() {
  const list = $('lyrics-lines');
  [...list.children].forEach((p, i) => {
    p.classList.toggle('now', i === index);
    p.classList.toggle('near', Math.abs(i - index) === 1);
  });
  const target = list.children[Math.max(0, index)];
  if (!target) return;
  const y = $('lyrics').clientHeight / 2 - target.offsetTop - target.offsetHeight / 2;
  list.style.transform = `translateY(${Math.round(y)}px)`;
  if (list.classList.contains('jump')) { void list.offsetWidth; list.classList.remove('jump'); }
}
window.addEventListener('resize', () => { if (shown) { $('lyrics-lines').classList.add('jump'); place(); } });
