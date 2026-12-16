/* The commentators of the friendly match: German voices that say a sentence
   about a notable moment. The server writes and speaks it when a page asks for
   it, and it plays here while it is still being spoken: raw 16-bit PCM, mono,
   24 kHz. A comment that comes too late, or fails, is left out. */
import { playHeaders } from './playClient.js';
import { addVoice, chosenVoice } from './sounds.js';

const SAMPLE_RATE = 24000;
const KEY_PREFIX = 'comment-';
const DESCRIPTIONS = { female: 'German commentator, female voice', male: 'German commentator, male voice' };
// The match has moved on when a comment has not started this long after its moment.
const TOO_LATE_MS = 10000;
// Heard at once, a piece could run out before the next one arrives.
const HEAD_START_S = 0.15;

let context = null;
let latest = null;
// When the comment now playing ends, in the context's time.
let busyUntil = 0;

/** Browsers let a page speak only after a click or key on it, and may stop it again in the background. */
function unlock() {
  if (!chosenVoice().startsWith(KEY_PREFIX)) return;
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!Context) return;
  context = context || new Context({ sampleRate: SAMPLE_RATE });
  if (context.state !== 'running') context.resume().catch(() => {});
}

/** Queue a piece of PCM (an even number of bytes) to play at `time`; returns when it ends. */
function schedule(bytes, time) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const buffer = context.createBuffer(1, bytes.byteLength / 2, SAMPLE_RATE);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.start(time);
  return time + buffer.duration;
}

async function speak(id, voice) {
  const asked = performance.now();
  const query = new URLSearchParams({ id, voice: voice.slice(KEY_PREFIX.length) });
  const response = await window.fetch(`friend/comment?${query}`, { headers: playHeaders() });
  if (!response.ok || !response.body) return;
  const reader = response.body.getReader();
  let rest = new Uint8Array(0);
  let time = null;
  for (;;) {
    const { done, value } = await reader.read();
    // The player may have switched the voice or the sound off meanwhile.
    if (done || chosenVoice() !== voice || context?.state !== 'running') break;
    if (time === null) {
      // Never over the comment before; by then this one may be too old.
      const wait = Math.max(0, busyUntil - context.currentTime);
      if (performance.now() - asked + wait * 1000 > TOO_LATE_MS) break;
      time = context.currentTime + Math.max(wait, HEAD_START_S);
    }
    const bytes = new Uint8Array(rest.length + value.length);
    bytes.set(rest);
    bytes.set(value, rest.length);
    const even = bytes.length - (bytes.length % 2);
    rest = bytes.slice(even);
    if (even) time = schedule(bytes.subarray(0, even), Math.max(time, context.currentTime));
    busyUntil = time;
  }
  reader.cancel().catch(() => {});
}

function say(id) {
  const voice = chosenVoice();
  if (!voice.startsWith(KEY_PREFIX)) return;
  unlock();
  // No comment this time.
  speak(id, voice).catch(() => {});
}

/** Put the server's commentators ({ female: 'name', male: 'name' }) into the speech menu. */
export function offerCommentators(voices) {
  for (const [key, name] of Object.entries(voices || {})) {
    addVoice(`${KEY_PREFIX}${key}`, `${name} (German)`, DESCRIPTIONS[key] || 'German commentator', () => say('greeting'));
  }
}

/** The latest comment of the match, by its id: say it if it is a new one. */
export function hearComment(id, { silent = false } = {}) {
  if (!id || id === latest) return;
  latest = id;
  if (!silent) say(id);
}

for (const event of ['pointerdown', 'keydown', 'touchend']) window.addEventListener(event, unlock);
