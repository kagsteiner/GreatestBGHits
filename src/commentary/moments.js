'use strict';

// Finds the moments of a friendly match worth a comment, and describes them in
// plain facts. The facts come from the engine's numbers alone: how the player
// stood before the roll, how lucky the roll was, and how good the decision. The
// language model only phrases them. Nothing here explains a move, as nobody has
// analysed why it was good or bad, and nothing tells how things stand now: the
// other player may be about to decide on a double.

// Equity lost by a decision, as graded on the page (shared/analysisText.js).
const DOUBTFUL = 0.02;
const ERROR = 0.04;
const BLUNDER = 0.08;
const BIG_BLUNDER = 0.16;
const DISASTER = 0.32;
// Luck of one roll, in equity.
const LUCKY = 0.3;
const VERY_LUCKY = 0.55;
const ABSURDLY_LUCKY = 0.9;
// A best play counts as hard when there was a wide choice and the runner-up was clearly
// worse, but not so much worse that anyone would have found it.
const HARD_GAP = [0.04, 0.2];
const HARD_PLAYS = 8;
// Moves without a comment before another one may come; the big moments do not wait.
const PAUSE_MOVES = 2;
// Plain errors come more rarely, and praise still more, or it wears off.
const ERROR_PAUSE_MOVES = 4;
const PRAISE_PAUSE_MOVES = 7;

const other = (seat) => (seat === 'player1' ? 'player2' : 'player1');

function lossWord(loss) {
    if (loss > DISASTER) return 'katastrophaler Schnitzer';
    if (loss > BIG_BLUNDER) return 'schwerer Schnitzer';
    if (loss > BLUNDER) return 'Schnitzer';
    return 'Fehler';
}

function luckWord(luck) {
    const size = Math.abs(luck);
    const word = luck > 0 ? 'Glück' : 'Pech';
    if (size > ABSURDLY_LUCKY) return `absurdes ${word}, so etwas sieht man selten`;
    if (size > VERY_LUCKY) return `riesiges ${word}`;
    return `viel ${word}`;
}

/** How a player stood, from their equity. */
function standingWord(equity) {
    const size = Math.abs(equity);
    if (size < 0.12) return 'stand etwa gleich gut';
    const word = equity > 0 ? 'besser' : 'schlechter';
    if (size > 0.7) return `stand haushoch ${word}`;
    if (size > 0.35) return `stand viel ${word}`;
    return `stand etwas ${word}`;
}

const diceText = ({ die1, die2 }) => (die1 === die2 ? `${die1}er-Pasch` : `${Math.max(die1, die2)}-${Math.min(die1, die2)}`);
const WIN_KIND = { single: 'einfacher Sieg', gammon: 'Gammon, zählt doppelt', backgammon: 'Backgammon, zählt dreifach', pass: 'Aufgabe nach Verdopplung' };

/**
 * Follows a match through its log and says which entries deserve a comment.
 * What only the commentator gets to know is in the entry's `told` (see
 * FriendTable.emit): the equity before a roll, and for a move its lead over the
 * second-best play (`gap`) and the number of legal plays.
 * @param {{ length: number, names: { player1: string, player2: string } }} match
 */
function createMomentFinder({ length, names }) {
    let score = { player1: 0, player2: 0 };
    let roll = null;
    let pending = null;
    let missedDouble = null;
    let silent = PRAISE_PAUSE_MOVES;

    const moment = (kind, seat, weight, facts) => {
        silent = 0;
        return { kind, weight, player: names[seat], opponent: names[other(seat)], facts };
    };

    function moveMoment(entry) {
        const seat = entry.who;
        const decision = entry.forced ? null : pending;
        const luck = roll?.luck ?? 0;
        const standing = roll?.told?.equity;
        const doubleLoss = missedDouble?.loss ?? 0;
        roll = null;
        pending = null;
        missedDouble = null;
        silent += 1;

        const loss = decision?.loss ?? 0;
        const mistake = loss > BLUNDER || (loss > ERROR && silent > ERROR_PAUSE_MOVES);
        const missed = doubleLoss > BLUNDER;
        const lucky = Math.abs(luck) > LUCKY;
        const { gap = 0, plays = 0 } = entry.told || {};
        const best = Boolean(decision) && loss < 1e-6;
        const hard = best && gap >= HARD_GAP[0] && gap <= HARD_GAP[1] && plays >= HARD_PLAYS;
        const praised = hard && silent > PRAISE_PAUSE_MOVES;
        if (!mistake && !missed && !lucky && !praised) return null;
        const weight = Math.max(mistake ? loss * 2 : 0, missed ? doubleLoss * 2 : 0, lucky ? Math.abs(luck) : 0, praised ? 0.3 : 0);
        if (weight <= 2 * BIG_BLUNDER && silent <= PAUSE_MOVES) return null;

        const player = names[seat];
        const facts = [];
        if (Number.isFinite(standing)) facts.push(`Vor dem Wurf: ${player} ${standingWord(standing)}`);
        if (missed) facts.push(`${player} hat nicht verdoppelt, das war ein ${lossWord(doubleLoss)}`);
        facts.push(`Wurf: ${diceText(entry.dice)}${lucky ? `, ${luckWord(luck)}` : ''}`);
        if (!entry.move) facts.push('Damit war kein Zug möglich');
        else if (mistake) facts.push(`Bewertung des Zugs: ${lossWord(loss)}`);
        else if (hard) facts.push('Bewertung des Zugs: der beste, und er war schwer zu finden');
        if (mistake && lucky && luck > 0) facts.push('Pointe: erst das Würfelglück, dann einen Teil davon verschenkt');
        const kind = mistake || missed ? 'mistake' : (lucky ? 'luck' : 'perfect');
        return moment(kind, seat, weight, facts);
    }

    function answerMoment(entry) {
        const { double, answer } = pending || {};
        pending = null;
        const seat = entry.who;
        const doubler = names[other(seat)];
        const verdict = (decision) => {
            const loss = decision?.loss ?? 0;
            if (loss > ERROR) return `ein ${lossWord(loss)}`;
            return loss > DOUBTFUL ? 'gerade noch vertretbar' : 'richtig';
        };
        return moment('cube', seat, 1, [
            `${doubler} hat verdoppelt: ${verdict(double)}`,
            `${names[seat]} ${entry.type === 'take' ? 'hat angenommen' : 'hat abgelehnt und gibt die Partie auf'}: ${verdict(answer)}`
        ]);
    }

    function gameOverMoment(entry) {
        score = { ...score, [entry.winner]: score[entry.winner] + entry.points };
        const { winner } = entry;
        const facts = [
            `${names[winner]} gewinnt die Partie: ${WIN_KIND[entry.kind] || entry.kind}, ${entry.points} Punkt${entry.points === 1 ? '' : 'e'}`,
            `Spielstand: ${names[winner]} ${score[winner]}, ${names[other(winner)]} ${score[other(winner)]}`
        ];
        if (score[winner] >= length) facts.push(`${names[winner]} hat damit das ganze Match bis ${length} Punkte gewonnen`);
        return moment(score[winner] >= length ? 'match-over' : 'game-over', winner, 2, facts);
    }

    return {
        startGame(game) {
            score = { ...game.score };
            roll = null;
            pending = null;
            missedDouble = null;
        },

        /** The next entry of the game's log; a moment or null. */
        next(entry) {
            switch (entry.type) {
            case 'roll':
                roll = entry;
                return null;
            case 'grade':
                if (entry.kind === 'cube' && entry.action === 'No double') missedDouble = entry;
                // The grade of a double stays untold until the double is answered.
                else if (entry.kind === 'cube') pending = { double: entry };
                else if (entry.kind === 'take') pending = { ...pending, answer: entry };
                else pending = entry;
                return null;
            case 'move': return moveMoment(entry);
            case 'take':
            case 'pass': return answerMoment(entry);
            case 'game-over': return gameOverMoment(entry);
            default: return null;
            }
        }
    };
}

/**
 * All moments of a match so far ({ length, names, games }), each with its game
 * number and the `seq` of the event it is about.
 */
function matchMoments(match) {
    const finder = createMomentFinder(match);
    const found = [];
    for (const game of match.games) {
        finder.startGame(game);
        for (const entry of game.log) {
            const moment = finder.next(entry);
            if (moment) found.push({ game: game.number, seq: entry.seq, ...moment });
        }
    }
    return found;
}

module.exports = { createMomentFinder, matchMoments };
