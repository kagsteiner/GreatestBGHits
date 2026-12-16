'use strict';

const { createMomentFinder, matchMoments } = require('../src/commentary/moments');
const { commentatorFromEnv, createCommentator, spokenNames } = require('../src/commentary/commentator');
const { getConfig, speak, speakStream, writeComment } = require('../src/commentary/gemini');

const names = { player1: 'Anton', player2: 'Bernd' };

/** The log entries of one move. */
function turn({ luck = 0, loss = 0, equity = 0, ...rest } = {}) {
    const dice = { die1: 3, die2: 1 };
    return [
        { type: 'roll', who: 'player1', dice, luck, told: { equity } },
        { type: 'grade', who: 'player1', kind: 'move', action: '8/5 6/5', loss, best: '8/5 6/5' },
        { type: 'move', who: 'player1', move: '8/5 6/5', dice, seq: 7, ...rest }
    ];
}

function moments(log, length = 5) {
    return matchMoments({ length, names, games: [{ number: 1, score: { player1: 0, player2: 0 }, log }] });
}

describe('moments of a match', () => {
    test('a nearly perfect move is not worth a comment', () => {
        expect(moments(turn({ loss: 0.03 }))).toEqual([]);
    });

    test.each([[0.05, 'Fehler'], [0.1, 'Schnitzer'], [0.2, 'schwerer Schnitzer'], [0.4, 'katastrophaler Schnitzer']])(
        'losing %d is a %s', (loss, word) => {
            const [found] = moments(turn({ loss, equity: 0.5 }));
            expect(found).toMatchObject({ kind: 'mistake', seq: 7, player: 'Anton', opponent: 'Bernd' });
            expect(found.facts).toEqual(['Vor dem Wurf: Anton stand viel besser', 'Wurf: 3-1', `Bewertung des Zugs: ${word}`]);
        }
    );

    test('a lucky roll is told only with the move made from it', () => {
        const log = turn({ luck: 0.6, equity: -0.2 });
        const finder = createMomentFinder({ length: 5, names });
        finder.startGame({ score: { player1: 0, player2: 0 } });
        expect(finder.next(log[0])).toBeNull();
        expect(finder.next(log[1])).toBeNull();
        expect(finder.next(log[2])).toMatchObject({ kind: 'luck', facts: ['Vor dem Wurf: Anton stand etwas schlechter', 'Wurf: 3-1, riesiges Glück'] });
    });

    test('a hard best play is praised, an obvious one is not', () => {
        expect(moments(turn({ told: { gap: 0.1, plays: 16 } }))).toMatchObject([{ kind: 'perfect' }]);
        expect(moments(turn({ told: { gap: 0.5, plays: 16 } }))).toEqual([]);
    });

    test('a double and its grade stay untold until it is answered', () => {
        const finder = createMomentFinder({ length: 5, names });
        finder.startGame({ score: { player1: 0, player2: 0 } });
        expect(finder.next({ type: 'grade', who: 'player1', kind: 'cube', action: 'Double', loss: 0.4 })).toBeNull();
        expect(finder.next({ type: 'double', who: 'player1', cube: 2 })).toBeNull();
        expect(finder.next({ type: 'grade', who: 'player2', kind: 'take', action: 'Take', loss: 0 })).toBeNull();
        expect(finder.next({ type: 'take', who: 'player2' })).toMatchObject({
            kind: 'cube',
            facts: ['Anton hat verdoppelt: ein katastrophaler Schnitzer', 'Bernd hat angenommen: richtig']
        });
    });

    test('the end of the match has the final score', () => {
        const [found] = moments([{ type: 'game-over', winner: 'player2', points: 2, kind: 'gammon' }], 2);
        expect(found.kind).toBe('match-over');
        expect(found.facts).toContain('Spielstand: Bernd 2, Anton 0');
    });
});

describe('the commentator', () => {
    const config = getConfig({ GEMINI_API_KEY: 'test-key' });
    const match = (log) => ({ id: 'm1', length: 5, names: { player1: 'kalle', player2: 'ANTON' }, games: [{ number: 1, score: { player1: 0, player2: 0 }, log }] });
    const heard = async (speech) => {
        const pieces = [];
        for await (const piece of speech) pieces.push(piece);
        return pieces.join('');
    };
    const setUp = (overrides = {}) => {
        const writeComment_ = jest.fn(async (moment) => `Autsch, ${moment.player}.`);
        const speakStream_ = jest.fn(async function* speech(text, voice) { yield `${voice}: `; yield text; });
        const commentator = createCommentator({
            config, knownNames: ['Anton', 'Bernd'], writeComment: writeComment_, speakStream: speakStream_, ...overrides
        });
        return { commentator, writeComment: writeComment_, speakStream: speakStream_ };
    };

    test('the friend is called by the known name, whatever they entered', () => {
        expect(spokenNames({ player1: 'Zorro', player2: 'anton' }, ['Anton', 'Bernd'])).toEqual({ player1: 'Bernd', player2: 'Anton' });
        expect(spokenNames({ player1: 'Zorro', player2: 'Xaver' }, ['Anton', 'Bernd'])).toEqual({ player1: 'Zorro', player2: 'Xaver' });
    });

    test('is written once, when first asked for, and spoken once per voice', async () => {
        const { commentator, writeComment: write, speakStream: say } = setUp();
        commentator.follow(match(turn({ loss: 0.2 })), 0);
        const id = commentator.latest('m1');
        expect(write).not.toHaveBeenCalled();
        const [one, two, three] = await Promise.all(['female', 'female', 'male'].map((voice) => heard(commentator.listen(id, voice))));
        expect([one, two, three]).toEqual(['Leda: Autsch, Bernd.', 'Leda: Autsch, Bernd.', 'Algieba: Autsch, Bernd.']);
        expect(write).toHaveBeenCalledTimes(1);
        expect(say).toHaveBeenCalledTimes(2);
    });

    test('only what the latest action brought is commented', () => {
        const { commentator } = setUp();
        commentator.follow(match(turn({ loss: 0.2 })), 7);
        expect(commentator.latest('m1')).toBeNull();
        commentator.follow(match(turn({ loss: 0.2 })), 6);
        expect(commentator.latest('m1')).toBe('m1:7');
        expect(commentator.latest('m2')).toBeNull();
    });

    test('a failure reaches only the listener', async () => {
        const { commentator } = setUp({ writeComment: async () => { throw new Error('quota'); } });
        commentator.follow(match(turn({ loss: 0.2 })), 0);
        await expect(heard(commentator.listen('m1:7', 'male'))).rejects.toThrow('quota');
        expect(() => commentator.follow({ id: 'broken' }, 0)).not.toThrow();
        expect(commentator.listen('m1:7', 'constructor')).toBeNull();
        expect(commentator.listen('m1:99', 'male')).toBeNull();
    });

    test('there is none without a key', () => {
        expect(commentatorFromEnv({})).toBeNull();
    });
});

describe('Gemini client', () => {
    const config = getConfig({ GEMINI_API_KEY: 'test-key', GEMINI_VOICE_MALE: 'Puck' });
    const answer = (content) => ({ ok: true, json: async () => ({ steps: [{ type: 'thought' }, { type: 'model_output', content }] }) });
    const body = () => JSON.parse(global.fetch.mock.calls[0][1].body);
    const realFetch = global.fetch;
    afterEach(() => { global.fetch = realFetch; });

    test('voices come from the environment', () => {
        expect(config.voices.male).toBe('Puck');
    });

    test('writes one clean line from facts and recent comments', async () => {
        global.fetch = jest.fn(async () => answer([{ type: 'text', text: '„Autsch, Anton.“\n' }]));
        const line = await writeComment({ player: 'Anton', opponent: 'Bernd', facts: ['Wurf: 3-1'] }, ['Na bitte.'], config);
        expect(line).toBe('Autsch, Anton.');
        expect(body().input).toMatch(/Wurf: 3-1[\s\S]*Na bitte\./);
    });

    test('speaks with the given voice and returns the audio', async () => {
        global.fetch = jest.fn(async () => answer([{ type: 'audio', data: Buffer.from('RIFF').toString('base64') }]));
        expect((await speak('Autsch.', 'Puck', config)).toString()).toBe('RIFF');
        expect(body().generation_config.speech_config).toEqual([{ voice: 'Puck' }]);
        expect(body().input[0].content[0].text).toBe('Autsch.');
    });

    test('speaks piece by piece, however the stream is cut', async () => {
        const event = (data) => `event: step.delta\ndata: ${JSON.stringify({ delta: { type: 'audio', data: Buffer.from(data).toString('base64') } })}\n\n`;
        const stream = `${event('ab')}${event('cd')}data: [DONE]\n\n`;
        async function* body() { for (let at = 0; at < stream.length; at += 25) yield Buffer.from(stream.slice(at, at + 25)); }
        global.fetch = jest.fn(async () => ({ ok: true, body: body() }));
        const pieces = [];
        for await (const piece of speakStream('Autsch.', 'Puck', config)) pieces.push(piece.toString());
        expect(pieces).toEqual(['ab', 'cd']);
    });

    test('errors name the model but not the key', async () => {
        global.fetch = jest.fn(async () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'quota' } }) }));
        await expect(speak('x', 'Puck', config)).rejects.toThrow('gemini-3.8-flash-tts answered 429: quota');
    });
});
