'use strict';

// The commentator of the friendly matches: after each action it picks the
// moment worth a comment, if any, and the pages of the players who chose a
// German voice fetch it. Both hear the same sentence, each in their voice. A
// comment is only written once someone asks for it, so nothing is sent to
// Google while nobody listens. What goes wrong here never disturbs the match:
// there is just no comment.

const { matchMoments } = require('./moments');
const gemini = require('./gemini');
const { log } = require('../log');

// Comments the writer sees, not to repeat itself.
const REMEMBERED = 10;
// Comments that can still be fetched.
const KEPT = 4;
// The id of the sentence with which a voice introduces itself when it is chosen.
const GREETING = 'greeting';

/** What has been spoken so far, for any number of listeners, also ones who come later. */
class Recording {
    constructor(source) {
        this.chunks = [];
        this.done = false;
        this.error = null;
        this.waiting = [];
        this.finished = this.record(source);
    }

    async record(source) {
        try {
            for await (const chunk of source) {
                this.chunks.push(chunk);
                this.wake();
            }
        } catch (error) {
            this.error = error;
        }
        this.done = true;
        this.wake();
    }

    wake() {
        this.waiting.splice(0).forEach((resolve) => resolve());
    }

    async* listen() {
        for (let index = 0; ;) {
            while (index < this.chunks.length) yield this.chunks[index++];
            if (this.error) throw this.error;
            if (this.done) return;
            await new Promise((resolve) => { this.waiting.push(resolve); });
        }
    }
}

/**
 * The names the commentator uses. `known` is [the player as they sit down, what
 * to call whoever plays them]; without it, or if that player is not there, the
 * names stay as entered.
 */
function spokenNames(names, known) {
    const [player, friend] = known;
    if (!player || !friend) return names;
    const is = (name) => name.trim().toLowerCase() === player.toLowerCase();
    if (is(names.player1)) return { player1: player, player2: friend };
    if (is(names.player2)) return { player1: friend, player2: player };
    return names;
}

/**
 * @param {{ config: object, knownNames?: string[], writeComment?: Function, speakStream?: Function }} options
 *   config: see gemini.getConfig
 */
function createCommentator({ config, knownNames = [], writeComment = gemini.writeComment, speakStream = gemini.speakStream }) {
    // Of the match at the table: the comments that can be fetched, by id, and the latest lines.
    let matchId = null;
    let comments = new Map();
    let lines = [];
    const greetings = new Map();

    function recordingOf(voices, voice, text) {
        // A failed one may be tried again.
        if (!voices.has(voice) || voices.get(voice).error) {
            voices.set(voice, new Recording((async function* spoken() {
                yield* speakStream(await text(), config.voices[voice], config);
            }())));
        }
        return voices.get(voice);
    }

    /** The sentence of a comment, written when it is first asked for. */
    function textOf(comment) {
        comment.text = comment.text || writeComment(comment.moment, lines.slice(), config).then((line) => {
            lines = [...lines, line].slice(-REMEMBERED);
            return line;
        });
        return comment.text;
    }

    return {
        voices: config.voices,

        /** An action of the match has finished; `since` was its latest event before that. */
        follow(match, since) {
            try {
                if (match.id !== matchId) {
                    matchId = match.id;
                    comments = new Map();
                    lines = [];
                }
                const names = spokenNames(match.names, knownNames);
                const fresh = matchMoments({ length: match.length, names, games: match.games }).filter((moment) => moment.seq > since);
                if (!fresh.length) return;
                // One action may bring several, e.g. a blunder and then a roll that cannot be played.
                const moment = fresh.reduce((best, item) => (item.weight > best.weight ? item : best));
                comments.set(`${match.id}:${moment.seq}`, { moment, text: null, voices: new Map() });
                while (comments.size > KEPT) comments.delete(comments.keys().next().value);
            } catch (error) {
                log(`No comment on the friend match: ${error.message}`);
            }
        },

        /** The id of the latest comment on this match, or null. */
        latest(id) {
            return (id && id === matchId && [...comments.keys()].pop()) || null;
        },

        /**
         * A comment as it is being spoken: pieces of 16-bit PCM, mono, 24 kHz.
         * @param {string} id from latest(), or 'greeting'
         * @param {string} voice a key of `voices`
         * @returns {AsyncGenerator<Buffer>|null} null if there is no such comment or voice
         */
        listen(id, voice) {
            if (!Object.hasOwn(config.voices, voice)) return null;
            if (id === GREETING) {
                const text = async () => `Hallo, hier ist ${config.voices[voice]}. Dann zeigt mal, was ihr könnt.`;
                return recordingOf(greetings, voice, text).listen();
            }
            const comment = comments.get(id);
            return comment ? recordingOf(comment.voices, voice, () => textOf(comment)).listen() : null;
        }
    };
}

/** The commentator as set up in the environment; null without a Gemini key. */
function commentatorFromEnv(env = process.env) {
    const config = gemini.getConfig(env);
    if (!config.apiKey) return null;
    return createCommentator({ config, knownNames: (env.COMMENTARY_NAMES || '').split(',').map((name) => name.trim()) });
}

module.exports = { commentatorFromEnv, createCommentator, spokenNames };
