/* The commentator of the friendly match: a German voice that says a sentence
   about a notable moment, the same for both players. The server chooses the
   voice, and writes and speaks the comment when a page asks for it; it plays
   here while it is still being spoken: raw 16-bit PCM, mono, 24 kHz. A comment
   that comes too late, or fails, is left out. The #commentatorToggle checkbox
   turns it on and off for this player. */
import { $ } from './boardView.js';
import { playHeaders } from './playClient.js';
import { soundOn } from './sounds.js';

const SAMPLE_RATE = 24000;
const STORAGE = 'bgCommentator';
// The match has moved on when a comment has not started this long after its moment.
const TOO_LATE_MS = 10000;
// Heard at once, a piece could run out before the next one arrives.
const HEAD_START_S = 0.15;

// Whether the server has a commentator, and the player wants to hear it.
let offered = false;
let wanted = stored();
let context = null;
let latest = null;
// When the comment now playing ends, in the context's time.
let busyUntil = 0;

function stored() {
  try {
    return window.localStorage.getItem(STORAGE) !== '0';
  } catch {
    return true;
  }
}

function store(on) {
  try {
    window.localStorage.setItem(STORAGE, on ? '1' : '0');
  } catch {
    // the commentator is back next time
  }
}

const listening = () => offered && wanted && soundOn();

/** Browsers let a page speak only after a click or key on it, and may stop it again in the background. */
function unlock() {
  if (!listening()) return;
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

async function speak(id) {
  const asked = performance.now();
  const response = await window.fetch(`friend/comment?${new URLSearchParams({ id })}`, { headers: playHeaders() });
  if (!response.ok || !response.body) return;
  const reader = response.body.getReader();
  let rest = new Uint8Array(0);
  let time = null;
  for (;;) {
    const { done, value } = await reader.read();
    // The player may have switched the commentator or the sound off meanwhile.
    if (done || !listening() || context?.state !== 'running') break;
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
  // Without a click on the page so far it could not be heard, so it need not be spoken.
  if (!listening() || !context) return;
  unlock();
  // No comment this time.
  speak(id).catch(() => {});
}

/** Connect the #commentatorToggle checkbox; the choice is remembered. */
export function initCommentator() {
  const toggle = $('#commentatorToggle');
  toggle.checked = wanted;
  toggle.addEventListener('change', () => {
    wanted = toggle.checked;
    store(wanted);
    unlock();
    say('greeting');
  });
}

/** Whether the server has a commentator; only then there is something to switch. */
export function offerCommentator(available) {
  offered = available;
  $('#commentatorRow').hidden = !available;
}

/** The latest comment of the match, by its id: say it if it is a new one. */
export function hearComment(id, { silent = false } = {}) {
  if (!id || id === latest) return;
  latest = id;
  if (!silent) say(id);
}

for (const event of ['pointerdown', 'keydown', 'touchend']) window.addEventListener(event, unlock);
