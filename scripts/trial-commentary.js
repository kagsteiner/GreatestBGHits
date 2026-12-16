'use strict';

// Tries the commentator out on a whole match, without the game: finds the
// moments, has Gemini write and speak the comments, and makes a page to listen
// to them, with the time each one took.
//
//   node scripts/trial-commentary.js [--db data/app.db --match <id>] [--length 5] [--seed 1]
//       [--max 20] [--names Anton,Bernd] [--voices Aoede,Algieba] [--audition] [--dry]
//
// Without --match two imperfect computer players play a match first, with the
// browser engine. --dry only prints the moments and calls no one. --audition
// also speaks one sentence with several voices. The names of a stored match are
// replaced by --names before anything is sent.

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { BgEngineClient } = require('../src/engines/bgEngine');
const { FriendTable } = require('../src/friendMatch');
const { matchMoments } = require('../src/commentary/moments');
const { getConfig, speak, writeComment } = require('../src/commentary/gemini');

const OUT = path.resolve(__dirname, '..', 'tmp', 'commentary');
const AUDITION = ['Aoede', 'Sulafat', 'Leda', 'Kore', 'Algieba', 'Zubenelgenubi', 'Achird', 'Algenib'];
const REMEMBERED = 10;
// The whole match is told within minutes: stay below the 10 speech requests per minute of the first paid tier.
const SPEECH_GAP_MS = 6500;

function parseArgs(argv) {
    const options = { length: 5, seed: 1, max: 20, names: process.env.COMMENTARY_NAMES?.split(',') || ['Anton', 'Bernd'], voices: null, dry: false, audition: false, db: 'data/app.db' };
    for (let index = 0; index < argv.length; index++) {
        const name = argv[index].replace(/^--/, '');
        if (name === 'dry' || name === 'audition') options[name] = true;
        else if (['names', 'voices'].includes(name)) options[name] = argv[++index].split(',');
        else if (['length', 'seed', 'max'].includes(name)) options[name] = Number(argv[++index]);
        else if (['db', 'match'].includes(name)) options[name] = argv[++index];
        else throw new Error(`Unknown argument '${argv[index]}'`);
    }
    return options;
}

function randomFrom(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

async function playedMatch({ length, seed, names }) {
    const BGHelmet = require('../public/engine/bghelmet.js');
    const engine = await BGHelmet.load({ net: path.join(__dirname, '..', 'public', 'engine', 'engine.bgnn'), threads: 4 });
    const client = new BgEngineClient();
    client.fetchJson = async (route, body) => engine[route.replace('/v1/', '')](body);
    const random = randomFrom(seed);
    const table = new FriendTable({ engine: client, randomInt: (min, max) => min + Math.floor(random() * (max - min)) });
    const browsers = { player1: 'trial-1', player2: 'trial-2' };
    table.join(browsers.player1, names[0]);
    table.join(browsers.player2, names[1]);
    await table.chooseLength(browsers.player1, length);
    await table.chooseLength(browsers.player2, length);
    const { match } = table;
    // Judges every play a little wrong, sometimes very wrong.
    const misjudged = (equity) => equity + (random() - 0.5) * (random() < 0.12 ? 0.5 : 0.08);
    while (match.phase !== 'match-over') {
        const seat = match.phase === 'respond' ? match.offer.to : match.board.turn;
        let action;
        if (match.phase === 'move') {
            const rated = await client.analyzeChecker({ ogid: table.ogid(match), plies: 1, maxMoves: 12 });
            const [choice] = rated.moves.map((move) => ({ move, value: misjudged(move.equity) })).sort((a, b) => b.value - a.value);
            const play = match.legal.plays.find((item) => item.move === choice.move.move) || match.legal.plays[0];
            action = { type: 'move', key: play.key };
        } else if (match.phase === 'turn') {
            const cube = match.turnCube;
            const gain = Math.min(cube.doubleTakeEquity, cube.doublePassEquity) - cube.noDoubleEquity;
            action = { type: misjudged(gain) > 0.02 ? 'double' : 'roll' };
        } else if (match.phase === 'respond') {
            const cube = match.turnCube;
            const takes = !cube || misjudged(cube.doubleTakeEquity) <= cube.doublePassEquity;
            action = { type: takes ? 'take' : 'pass' };
        } else {
            action = { type: 'next-game' };
        }
        await table.act(browsers[seat], action);
    }
    return { length, names: match.names, games: match.games };
}

function storedMatch({ db, match: id, names }) {
    const Database = require('better-sqlite3');
    const row = new Database(path.resolve(db), { readonly: true })
        .prepare('SELECT match_length, games_json FROM friend_matches WHERE id = ?').get(id);
    if (!row?.games_json) throw new Error('No such match with its games');
    return { length: row.match_length, names: { player1: names[0], player2: names[1] }, games: JSON.parse(row.games_json) };
}

async function timed(task) {
    const start = Date.now();
    return { value: await task(), ms: Date.now() - start };
}

let nextSpeech = 0;

/** speak, timed, once the rate limit allows another request. */
async function pacedSpeech(...args) {
    const at = Math.max(Date.now(), nextSpeech);
    nextSpeech = at + SPEECH_GAP_MS;
    await new Promise((resolve) => setTimeout(resolve, at - Date.now()));
    return timed(() => speak(...args));
}

const escape = (text) => String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const player = (file, label) => `<label>${label} <audio controls preload="none" src="${file}"></audio></label>`;

function writePage(comments, audition) {
    const rows = comments.map((item) => `<section><small>Game ${item.game}, ${item.kind}; text ${item.textMs} ms, `
        + `speech ${item.speech.map((s) => `${s.ms} ms`).join(' / ')}</small><p>${escape(item.text)}</p>`
        + `${item.speech.map((s) => player(s.file, s.voice)).join(' ')}`
        + `<details><summary>Facts</summary><ul>${item.facts.map((fact) => `<li>${escape(fact)}</li>`).join('')}</ul></details></section>`);
    const voices = audition.map((item) => player(item.file, item.voice)).join('<br>');
    fs.writeFileSync(path.join(OUT, 'index.html'), `<!DOCTYPE html><html lang="de"><meta charset="utf-8"><title>Commentary trial</title>
<style>body{font:16px/1.5 system-ui;max-width:760px;margin:2rem auto;padding:0 1rem}section{border-top:1px solid #ccc;padding:1rem 0}
p{font-size:1.15rem;margin:.3rem 0}small,details{color:#666}label{display:inline-flex;align-items:center;gap:.4rem}audio{height:32px}</style>
<h1>Commentary trial</h1>${voices ? `<h2>Voices</h2>${voices}` : ''}<h2>Comments</h2>${rows.join('\n')}</html>`);
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const match = options.match ? storedMatch(options) : await playedMatch(options);
    const moments = matchMoments(match);
    const moves = match.games.flatMap((game) => game.log).filter((entry) => entry.type === 'move').length;
    console.log(`${match.games.length} games, ${moves} moves, ${moments.length} moments`);
    if (options.dry) {
        for (const item of moments) console.log(`\n[${item.game}] ${item.kind} ${item.weight.toFixed(2)} ${item.player}\n  ${item.facts.join('\n  ')}`);
        return;
    }
    fs.mkdirSync(OUT, { recursive: true });
    const config = getConfig();
    const voices = options.voices || Object.values(config.voices);
    const comments = [];
    for (const item of moments.slice(0, options.max)) try {
        const written = await timed(() => writeComment(item, comments.slice(-REMEMBERED).map((c) => c.text), config));
        const speech = await Promise.all(voices.map(async (voice) => {
            const spoken = await pacedSpeech(written.value, voice, config);
            const file = `${comments.length + 1}-${voice}.wav`;
            fs.writeFileSync(path.join(OUT, file), spoken.value);
            return { voice, file, ms: spoken.ms };
        }));
        comments.push({ ...item, text: written.value, textMs: written.ms, speech });
        console.log(`[${item.kind}] ${written.value}  (${written.ms} + ${speech.map((s) => s.ms).join('/')} ms)`);
    } catch (error) {
        // As in a game: no comment this time.
        console.log(`[${item.kind}] skipped: ${error.message}`);
    }
    const audition = [];
    if (options.audition && comments.length) {
        for (const voice of AUDITION) try {
            const file = `voice-${voice}.wav`;
            fs.writeFileSync(path.join(OUT, file), (await pacedSpeech(comments[0].text, voice, config)).value);
            audition.push({ voice, file });
        } catch (error) {
            console.log(`${voice} skipped: ${error.message}`);
        }
    }
    writePage(comments, audition);
    console.log(`Listen: ${path.join(OUT, 'index.html')}`);
}

main().then(() => process.exit(0), (error) => {
    console.error(error.message);
    process.exit(1);
});
