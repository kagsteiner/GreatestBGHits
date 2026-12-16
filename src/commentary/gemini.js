'use strict';

// The Gemini calls of the commentator: facts to a German sentence, and the
// sentence to speech, whole or as it is being spoken. Both use the Interactions API (v1beta).

const URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

function getConfig(env = process.env) {
    const voices = { female: env.GEMINI_VOICE_FEMALE || 'Leda', male: env.GEMINI_VOICE_MALE || 'Algieba' };
    return {
        apiKey: env.GEMINI_API_KEY || '',
        textModel: env.GEMINI_TEXT_MODEL || 'gemini-3.8-flash',
        ttsModel: env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
        voices,
        // The one both players hear.
        voice: (env.COMMENTARY_VOICE || '').trim().toLowerCase() === 'male' ? voices.male : voices.female
    };
}

// For the speech model; it wants this short and the same every time.
const SPEECH_STYLE = 'relaxed, amused, dry humour, conversational pace';

const INSTRUCTION = `Du kommentierst live eine Backgammon-Partie zwischen zwei guten Freunden. Du bist der dritte Kumpel am Tisch: entspannt, frech, mit trockenem Humor. Du ziehst beide gleichermaßen auf, aber immer herzlich. Gern herrlich direkt, wenn etwas gründlich danebenging.

Du bekommst Fakten zum letzten Moment. Schreibe genau einen gesprochenen deutschen Satz dazu, höchstens 12 Wörter, gern kürzer.

- Such dir das Bemerkenswerteste heraus und lass den Rest weg. Zähl die Fakten nicht auf.
- Du kennst nur diese Fakten und siehst das Brett nicht. Sag nichts über Steine, Punkte auf dem Brett oder den Zug selbst, und nenne keinen Grund, warum eine Entscheidung gut oder schlecht war.
- Triff die Stärke der Bewertung: Ein Fehler ist weniger als ein Schnitzer, ein Schnitzer weniger als ein schwerer Schnitzer. Du darfst diese Wörter benutzen oder eigene, gleich starke.
- Glück und Pech kommen von den Würfeln, Fehler vom Spieler. Verwechsle das nicht.
- Wie jemand vor dem Wurf stand, darfst du sagen, aber nur als Vergangenheit. Behaupte nicht, eine Führung sei verspielt oder eine Partie gedreht. Sag nie, wie es jetzt steht, wer gewinnen wird, oder was jemand als Nächstes tun sollte, auch nicht zur Verdopplung.
- Nenne die Spieler beim Namen. Du darfst sie auch direkt mit Namen ansprechen und duzen. In der dritten Person verwende keine Pronomen.
- Der Satz wird vorgelesen: keine Zugnotation, keine Emojis, keine Anführungszeichen, Zahlen als Wörter.
- Wechsle ab: Wiederhole weder Wörter, Pointen noch Satzanfänge aus deinen letzten Kommentaren, und beginne nicht immer mit einem Namen.
- Lieber schlicht und trocken als bemüht witzig.

Antworte nur mit dem Satz.`;

async function request(config, body, timeoutMs) {
    if (!config.apiKey) throw new Error('GEMINI_API_KEY is not set');
    const response = await fetch(URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
        // Google need not keep the comments.
        body: JSON.stringify({ store: false, ...body }),
        signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) {
        const answer = await response.json().catch(() => ({}));
        throw new Error(`Gemini ${body.model} answered ${response.status}: ${answer.error?.message || 'no details'}`);
    }
    return response;
}

async function interact(config, body, timeoutMs) {
    const answer = await (await request(config, body, timeoutMs)).json();
    return (answer.steps || []).filter((step) => step.type === 'model_output').flatMap((step) => step.content || []);
}

/** One German sentence about a moment (src/commentary/moments.js). `recent`: the latest comments, oldest first. */
async function writeComment(moment, recent = [], config = getConfig()) {
    const input = [
        `Am Zug war: ${moment.player}. Gegenüber sitzt: ${moment.opponent}.`,
        'Fakten:',
        ...moment.facts.map((fact) => `- ${fact}`),
        ...(recent.length ? ['', 'Deine letzten Kommentare:', ...recent.map((line) => `- ${line}`)] : [])
    ].join('\n');
    const content = await interact(config, {
        model: config.textModel,
        system_instruction: INSTRUCTION,
        input,
        generation_config: { thinking_level: 'low' }
    }, 20000);
    const text = content.filter((part) => part.type === 'text').map((part) => part.text).join(' ');
    const line = text.replace(/[„“”"*]/g, '').replace(/\s+/g, ' ').trim();
    if (!line) throw new Error(`Gemini ${config.textModel} wrote no comment`);
    return line;
}

function speechRequest(text, voice, config) {
    return {
        model: config.ttsModel,
        input: [{
            type: 'user_input',
            content: [{ type: 'text', text, annotations: [{ type: 'speech_metadata', style: SPEECH_STYLE }] }]
        }],
        response_format: { type: 'audio' },
        generation_config: { speech_config: [{ voice }] }
    };
}

/** The sentence spoken by a Gemini voice, as a WAV file. */
async function speak(text, voice, config = getConfig()) {
    const content = await interact(config, speechRequest(text, voice, config), 30000);
    const audio = content.filter((part) => part.type === 'audio').pop();
    if (!audio?.data) throw new Error(`Gemini ${config.ttsModel} returned no audio`);
    return Buffer.from(audio.data, 'base64');
}

/** The events of a server-sent event stream, parsed. */
async function* serverEvents(body) {
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of body) {
        text += decoder.decode(chunk, { stream: true });
        const blocks = text.split(/\r?\n\r?\n/);
        text = blocks.pop();
        for (const block of blocks) {
            const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
            if (data && data !== '[DONE]') yield JSON.parse(data);
        }
    }
}

/** The sentence as it is being spoken: pieces of 16-bit PCM, mono, 24 kHz. */
async function* speakStream(text, voice, config = getConfig()) {
    const response = await request(config, { ...speechRequest(text, voice, config), stream: true }, 30000);
    let spoken = false;
    for await (const event of serverEvents(response.body)) {
        if (event.event_type === 'error' || event.error) {
            throw new Error(`Gemini ${config.ttsModel} stopped: ${event.error?.message || 'no details'}`);
        }
        if (event.delta?.type === 'audio' && event.delta.data) {
            spoken = true;
            yield Buffer.from(event.delta.data, 'base64');
        }
    }
    if (!spoken) throw new Error(`Gemini ${config.ttsModel} returned no audio`);
}

module.exports = { getConfig, speak, speakStream, writeComment };
