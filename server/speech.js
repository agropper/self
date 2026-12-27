/**
 * Speech-to-text for an encounter (Documentation/Blinded_Notary_Spec.md §4.4): MAIA asks AssemblyAI for a short-lived token, and the listening phone streams its audio straight to AssemblyAI with it, so the API key never leaves this server and the audio never passes through it.
 *
 * The stream asks for the medical vocabulary and for live speaker
 * separation: each finished turn comes back with a voice label ("A", "B"),
 * which the listening phone asks the people in the room to name once.
 * A turn ends at the end of a sentence after a short quiet, and only a long
 * quiet ends one part way (spec §4.4 item 12): the service's own defaults
 * cut a sentence at every pause. The phone opens the stream at its own
 * sample rate, and once it is open sends the context (speechContext): who
 * is talking, and the words they will use, so names and drug names are
 * written as said.
 * ASSEMBLYAI_API_KEY is optional; without it no phone can listen.
 */

/** The company the audio goes to, as the patient is told before turning listening on. */
export const SPEECH_PROVIDER = 'AssemblyAI';
/** Real-time model recommended for transcription with speaker separation (AssemblyAI, Dec 2026). */
export const SPEECH_MODEL = 'assemblyai-stt-3-7-realtime';
export const SAMPLE_RATE = 16000;
/** A listening session ends after an hour; the phone can start another. */
export const MAX_SESSION_SECONDS = 3600;
/** Ten quiet minutes end a session (AssemblyAI bills for open time). */
export const QUIET_SECONDS = 600;
/** The most voices one stream tells apart; a visit asks for the people it expects (speakersFor in gnap/encounters.js). */
export const MAX_SPEAKERS = 4;
export const MIN_SPEAKERS = 2;
/**
 * The quiet that may end a turn once the sentence sounds finished, and the
 * quiet that ends one whatever it sounds like (ms). Tried against the
 * service in December 2026: with the defaults a sentence was cut at a
 * 1.5 s pause; with a longer wait before a turn ends, a turn ran on past
 * the other person's answer and came back half a minute late.
 */
export const MIN_TURN_SILENCE = 400;
export const MAX_TURN_SILENCE = 2400;
/** The service's limits on the context sent once the stream is open. */
export const MAX_KEYTERMS = 100;
export const MAX_KEYTERM = 50;
export const MAX_PROMPT = 1750;
/** How long the phone has to open the stream with its token. */
export const TOKEN_SECONDS = 60;

const STREAM_URL = 'wss://streaming.assemblyai.com/v3/ws';
const TOKEN_URL = 'https://token.assemblyai.com/v1/token';
const LEGACY_TOKEN_URL = 'https://streaming.assemblyai.com/v3/token';

export const speechKey = () => String(process.env.ASSEMBLYAI_API_KEY || '').trim();

/** Words the speech service should expect: MAIA's name, so "MAIA, …" is written as said (spec §4.4, v0.21). */
export const KEYTERMS = Object.freeze(['MAIA']);

/**
 * The address a phone opens with its token: PCM (the phone sets its own
 * sample_rate), medical vocabulary, MAIA's name, turns as sentences, and the
 * voices told apart, as many as the visit expects. Nothing about the
 * patient goes in the address: that is sent once the stream is open.
 */
export const streamUrl = (token, { speakers = MIN_SPEAKERS } = {}) => {
  const n = Math.max(MIN_SPEAKERS, Math.min(MAX_SPEAKERS, Number(speakers) || MIN_SPEAKERS));
  const p = new URLSearchParams({
    speech_model: SPEECH_MODEL,
    encoding: 'pcm_s16le',
    sample_rate: String(SAMPLE_RATE),
    domain: 'medical-v1',
    keyterms_prompt: JSON.stringify(KEYTERMS),
    speaker_labels: 'true',
    max_speakers: String(n),
    min_turn_silence: String(MIN_TURN_SILENCE),
    max_turn_silence: String(MAX_TURN_SILENCE),
    inactivity_timeout: String(QUIET_SECONDS),
    token
  });
  return `${STREAM_URL}?${p.toString()}`;
};

const tidy = (v) => String(typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim();
/** A medication or allergy row as the word to listen for: its name, before the dose, the dates and the page. */
export const termOf = (row) => {
  const t = tidy(row).replace(/^[-*•]\s*/, '').replace(/\*\*|__/g, '')
    .replace(/\s*\((?:p\.|pp\.|page|onset|recorded|since|started)[^)]*\)/gi, '')
    .split(/\s+(?=\d)|[,;:(]|\s[-–—]\s/)[0].trim().replace(/[.]+$/, '');
  return t.length >= 3 && t.length <= MAX_KEYTERM && t.split(' ').length <= 6 && /[a-z]/i.test(t) && !/^(none|no known|not documented|nkda)\b/i.test(t) ? t : '';
};

/**
 * What the speech service is told once the stream is open: who is talking,
 * and up to 100 words to expect (MAIA, the people's names, and, on the
 * patient's own phone, the medications and allergies of their verified
 * Patient Summary). `rows` are those summary rows; a guest's phone gets the
 * names only, since it may not see the record.
 */
export function speechContext({ patientName = '', physicianName = '', otherNames = [], solo = false, rows = [] } = {}) {
  const patient = tidy(patientName).slice(0, 80);
  const physician = tidy(physicianName).slice(0, 80);
  const others = [...new Set((otherNames || []).map(tidy).filter(Boolean))].slice(0, 4);
  const people = solo
    ? `${patient || 'A patient'} talking with ${others.length ? others.join(' and ') : 'someone else'}`
    : `a clinic visit between ${physician || 'a physician'}, the physician, and ${patient ? `${patient}, the patient` : 'the patient'}${others.length ? `, with ${others.join(' and ')}` : ''}`;
  const prompt = `A conversation: ${people}. MAIA is the patient's AI assistant; people say its name to ask it something.`.slice(0, MAX_PROMPT);
  const seen = new Set();
  const keyterms = [];
  for (const t of ['MAIA', patient, physician, ...others, ...(rows || []).map(termOf)]) {
    const k = tidy(t).slice(0, MAX_KEYTERM);
    if (!k || seen.has(k.toLowerCase())) continue;
    seen.add(k.toLowerCase());
    keyterms.push(k);
    if (keyterms.length >= MAX_KEYTERMS) break;
  }
  return { prompt, keyterms };
}

export function createSpeech({ getKey = speechKey, fetchImpl = fetch, log = () => {} } = {}) {
  const tokenFrom = async (resp) => {
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(body?.error || body?.message || `token ${resp.status}`);
    if (typeof body?.token !== 'string' || !body.token) throw new Error('no token in the reply');
    return body.token;
  };
  /** A token for one listening session, and the address to open with it (`speakers`: the voices the visit expects). */
  const session = async ({ speakers } = {}) => {
    const key = getKey();
    if (!key) throw Object.assign(new Error('Speech is not set up on this host'), { code: 'SPEECH_NOT_CONFIGURED' });
    let token;
    try {
      token = await tokenFrom(await fetchImpl(TOKEN_URL, {
        method: 'POST',
        headers: { authorization: key, 'content-type': 'application/json' },
        body: JSON.stringify({ product: 'streaming', expires_in_seconds: TOKEN_SECONDS, max_session_duration_seconds: MAX_SESSION_SECONDS }),
        signal: AbortSignal.timeout(10000)
      }));
    } catch (e) {
      // The older token endpoint, in case the account is on it.
      log(`[speech] token: ${e?.message || e}; trying the older endpoint`);
      const q = new URLSearchParams({ expires_in_seconds: String(TOKEN_SECONDS), max_session_duration_seconds: String(MAX_SESSION_SECONDS) });
      token = await tokenFrom(await fetchImpl(`${LEGACY_TOKEN_URL}?${q}`, { headers: { authorization: key }, signal: AbortSignal.timeout(10000) }));
    }
    return { url: streamUrl(token, { speakers }), sampleRate: SAMPLE_RATE, maxSeconds: MAX_SESSION_SECONDS, provider: SPEECH_PROVIDER };
  };
  return { configured: () => !!getKey(), session };
}
