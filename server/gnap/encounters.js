/**
 * What was said in an encounter (Documentation/Blinded_Notary_Spec.md §4.4): the statements a listening phone transcribed, each with who said it, kept with the conversation on the patient's MAIA until the patient deletes them, and the request MAIA could make from what the physician said.
 *
 * One document per conversation (`maia_thread`), `enc_<hash>` in maia_gnap,
 * listed in `encidx_<userId>`. At most one phone listens at a time. The
 * speech service labels each voice in a session ("A", "B"); the listening
 * phone asks once who each voice is, and the labels are forgotten when that
 * session ends: no voiceprint is kept. Audio never reaches this server.
 * Either phone names a voice, from any of its statements; until then what
 * that voice says waits, unshown and undrafted (spec v0.22).
 *
 * What the physician says is drafted a paragraph at a time (spec §4.4 item
 * 12): once they pause, their words since their last request (toDraft) go
 * to the drafter together, and the phones show the latest result in one
 * place. Only words put to MAIA by name are drafted at once.
 */
import { createHash } from 'crypto';
import { GNAP_DB, getDoc, updateDoc } from './store.js';
import { afterWake, spellMaia } from './draft.js';

export const SPEAKERS = Object.freeze(['physician', 'patient', 'other']);
export const SIDES = Object.freeze(['patient', 'physician']);
/** The most statements one conversation keeps. */
export const MAX_STATEMENTS = 500;
export const MAX_TEXT = 1000;
/** The most statements one post adds. */
export const MAX_ITEMS = 20;
/** A listening phone says it is still there this often… */
export const BEAT_MS = 20 * 1000;
/** …and is taken to have stopped after this long without a word from it. */
export const LISTEN_STALE_MS = 60 * 1000;
/** The most listening sessions one patient's MAIA starts in a day. */
export const SESSIONS_PER_DAY = 30;
/** …and this many more goings-on after an interruption (a locked phone, a lost connection), which nobody taps for. */
export const RESUMES_PER_DAY = 200;
/** A listening phone's last words may arrive this long after it stopped. */
export const LATE_MS = 2 * 60 * 1000;
/** A statement this short is not drafted into a request, unless it was put to MAIA. */
export const MIN_DRAFT_WORDS = 3;
/** A paragraph: one person's statements with no one else's between, each within this long of the one before… */
export const PARA_GAP_MS = 20 * 1000;
/** …and no longer than this. */
export const PARA_MAX_CHARS = 1200;
/** The physician's words are drafted once they have paused this long. */
export const DRAFT_PAUSE_MS = 2500;
/** A statement the service gave no voice, this short ("Mm-hmm"), is nobody's to name: shown, never asked about. */
export const SHORT_WORDS = 4;
/** MAIA's name said alone ("Maya.") puts the same voice's next statement to MAIA, if it comes within this long. */
export const WAKE_MS = 20 * 1000;
/** A phone that took a statement to send has this long before another phone may (spec §4.4: one request per statement). */
export const CLAIM_MS = 60 * 1000;
/** The name a phone gives someone else who spoke (Phone_First_Setup.md §6.10): at most this long. */
export const MAX_NAME = 60;
/** A name for "someone else", tidied; empty when there is none. */
export const otherName = (v) => String(typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);

const hashOf = (s) => createHash('sha256').update(s).digest('base64url').slice(0, 32);
export const encounterIdFor = (userId, thread) => `enc_${hashOf(`${userId}\n${thread}`)}`;
export const encounterIndexIdFor = (userId) => `encidx_${userId}`;
export const isSessionId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v);
export const isStatementId = (v) => typeof v === 'string' && /^s\d{1,4}$/.test(v);
/** A voice label from the speech service ("A", "B"…); "UNKNOWN" and anything else is no voice. */
export const voiceOf = (v) => (typeof v === 'string' && /^[A-Z]{1,2}$/.test(v) ? v : null);

const iso = (now) => new Date(now).toISOString();
export const wordsIn = (text) => String(text || '').trim().split(/\s+/).filter(Boolean).length;
/** A short word nobody's voice came with: it neither asks who said it nor ends anyone's paragraph. */
export const isAside = (s) => !!s && !s.speaker && !s.voice && wordsIn(s.text) <= SHORT_WORDS;

/**
 * How many voices a session of this conversation should tell apart: the
 * patient, their guest (or, on a Just me page, the one other person), and
 * each someone else named so far (speech.js keeps it to 2–4).
 */
export function speakersFor(enc) {
  const named = new Set();
  let unnamed = false;
  for (const s of enc?.statements || []) {
    if (s.speaker !== 'other') continue;
    if (s.name) named.add(s.name.toLowerCase()); else unnamed = true;
  }
  const others = named.size + (unnamed ? 1 : 0);
  return enc?.solo ? 1 + Math.max(1, others) : 2 + others;
}
/** The names given to someone else in this conversation. */
export const otherNamesOf = (enc) => [...new Set((enc?.statements || []).filter((s) => s.speaker === 'other' && s.name).map((s) => s.name))];

/**
 * Something said that may be a command to the speaker's own phone (spec
 * §4.4, v0.22). Only a short statement that is the command and nothing
 * else, with MAIA's name before it or not; the phone asks before doing it,
 * and takes it for ordinary words once anyone says something more.
 */
export const COMMANDS = Object.freeze({
  'sign-out': /^(?:sign|log)(?:\s+me)?\s+(?:out|off)$/,
  'stop-listening': /^(?:stop|pause|end)\s+(?:the\s+)?(?:listening|recording|transcribing|transcription)$|^stop\s+listening\s+now$/,
  'new-conversation': /^(?:start\s+)?(?:a\s+)?new\s+(?:conversation|page|visit)$/,
  'save-record': /^save\s+(?:the\s+|my\s+|her\s+|his\s+|their\s+)?(?:patient(?:'?s)?\s+)?(?:record|records|chart|notes?)(?:\s+(?:to|in)\s+(?:my\s+)?files)?$/
});
export const commandOf = (text) => {
  const rest = afterWake(text);
  const t = String(rest === null ? text : rest).toLowerCase().replace(/[’]/g, "'")
    .replace(/[.!?,;:]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^(?:(?:ok|okay|so|now|please|alright|all right)\s+)+/, '')
    .replace(/(?:\s+(?:please|now|thanks|thank you))+$/, '').trim();
  if (!t || t.split(' ').length > 8) return null;
  for (const [name, re] of Object.entries(COMMANDS)) if (re.test(t)) return name;
  return null;
};

/**
 * Was this statement put to MAIA (spec §4.4, v0.21)? It starts with MAIA's
 * name and goes on, or the same voice said the name alone just before it.
 */
export function putToMaia(statements, s) {
  if (afterWake(s.text)) return true;
  if (!s.voice) return false;
  const i = statements.indexOf(s);
  for (let j = (i < 0 ? statements.length : i) - 1; j >= 0; j -= 1) {
    const p = statements[j];
    if (Date.parse(s.at) - Date.parse(p.at) > WAKE_MS) return false;
    if (p.session === s.session && p.voice === s.voice) return afterWake(p.text) === '';
  }
  return false;
}

export function newEncounter({ userId, thread, subject = null, physicianName = '', solo = false, now = Date.now() }) {
  return {
    _id: encounterIdFor(userId, thread), type: 'gnap_encounter', userId, thread,
    subject: subject || null, physicianName: String(physicianName || '').slice(0, 120),
    // Just me (Phone_First_Setup.md §6.10): the patient with someone who isn't on MAIA; no guest, nothing drafted for one.
    ...(solo ? { solo: true } : {}),
    createdAt: iso(now), updatedAt: iso(now), seq: 0,
    listening: null, voices: {}, sessions: [], statements: []
  };
}

/** The phone listening now, or null when none is (or the one that was has gone quiet). */
export const listeningOf = (enc, now = Date.now()) => {
  const l = enc?.listening;
  return l && now - Date.parse(l.beat) <= LISTEN_STALE_MS ? l : null;
};

/**
 * This phone starts listening. Another phone listening now keeps it unless
 * `takeOver`. Each start is a new session with its own voice labels.
 */
export function startListening(enc, { by, session, now = Date.now(), takeOver = false, resumed = false }) {
  if (!SIDES.includes(by) || !isSessionId(session)) return { error: 'INVALID_REQUEST' };
  const other = listeningOf(enc, now);
  if (other && other.session !== session && !takeOver) return { error: 'LISTENING_ELSEWHERE', by: other.by };
  const dayAgo = now - 24 * 60 * 60 * 1000;
  enc.sessions = (enc.sessions || []).filter((s) => Date.parse(s.at) > dayAgo);
  enc.sessions.push({ at: iso(now), by, ...(resumed ? { resumed: true } : {}) });
  delete enc.last;
  enc.listening = { by, session, since: iso(now), beat: iso(now) };
  // Labels belong to one session: an earlier one's are forgotten.
  enc.voices = { [session]: {} };
  delete enc.voiceNames;
  enc.updatedAt = iso(now);
  return { ok: true };
}

/** The listening phone is still there. */
export function beat(enc, { session, now = Date.now() }) {
  if (!enc.listening || enc.listening.session !== session) return { error: 'NOT_LISTENING' };
  enc.listening.beat = iso(now);
  return { ok: true };
}

/**
 * Listening stops: what each voice was named is forgotten (the statements
 * keep their speakers). `own`: the listening phone stopped itself, so what
 * it had already heard may still arrive (LATE_MS).
 */
export function stopListening(enc, { session, now = Date.now(), own = false }) {
  if (enc.voices) delete enc.voices[session];
  if (enc.voiceNames) delete enc.voiceNames[session];
  if (own && enc.listening?.session === session) enc.last = { session, by: enc.listening.by, at: iso(now) };
  if (enc.listening?.session === session) enc.listening = null;
  enc.updatedAt = iso(now);
  return { ok: true };
}

/** Finished statements from the listening phone. → the statements added. */
export function addStatements(enc, items, { session, now = Date.now() }) {
  const late = !enc.listening && enc.last?.session === session && now - Date.parse(enc.last.at) <= LATE_MS;
  const l = late ? enc.last : enc.listening;
  if (!l || l.session !== session) return { error: 'NOT_LISTENING' };
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) return { error: 'INVALID_REQUEST' };
  const named = { ...(enc.voices?.[session] || {}) };
  const names = { ...(enc.voiceNames?.[session] || {}) };
  // The names are forgotten once listening stopped; its last words take the name their voice's statements kept.
  if (late) for (const s of enc.statements || []) if (s.session === session && s.voice && s.speaker) { named[s.voice] = s.speaker; names[s.voice] = s.name || ''; }
  const added = [];
  for (const it of items) {
    const text = spellMaia(String(it?.text || '').replace(/\s+/g, ' ').trim()).slice(0, MAX_TEXT);
    if (!text) continue;
    if ((enc.statements || []).length >= MAX_STATEMENTS) return { error: 'FULL', added };
    const voice = voiceOf(it.voice);
    enc.seq = (enc.seq || 0) + 1;
    const s = {
      id: `s${enc.seq}`, at: iso(now), by: l.by, session, voice,
      speaker: voice && SPEAKERS.includes(named[voice]) ? named[voice] : null,
      text, suggestion: null, sent: null
    };
    if (s.speaker === 'other' && names[voice]) s.name = names[voice];
    enc.statements.push(s);
    // A command is never put to MAIA, even with its name first: the phone asks before doing it.
    const command = commandOf(text);
    if (command) s.command = command;
    else if (putToMaia(enc.statements, s)) s.toMaia = true;
    added.push(s);
  }
  if (!late) l.beat = iso(now);
  enc.updatedAt = iso(now);
  return { ok: true, added };
}

/** Who a statement is now: its speaker, and someone else's name when the phone gave one. */
const relabel = (s, speaker, name) => {
  s.speaker = speaker;
  if (name) s.name = name; else delete s.name;
  // A suggestion belongs to what the physician said.
  if (speaker !== 'physician' && !s.sent) s.suggestion = null;
};
/** Remember a voice's speaker (and name) while its session listens. */
const rememberVoice = (enc, session, voice, speaker, name) => {
  enc.voices = { ...(enc.voices || {}), [session]: { ...(enc.voices?.[session] || {}), [voice]: speaker } };
  const names = { ...(enc.voiceNames?.[session] || {}) };
  if (name) names[voice] = name; else delete names[voice];
  enc.voiceNames = { ...(enc.voiceNames || {}), [session]: names };
};

/**
 * The listening phone names a voice: its statements in this session, and
 * later ones, are that person's. Someone else may be given a name, which
 * relabels what they said. → the statements changed.
 */
export function nameVoice(enc, { session, voice, speaker, name = '', now = Date.now() }) {
  const v = voiceOf(voice);
  if (!v || !SPEAKERS.includes(speaker)) return { error: 'INVALID_REQUEST' };
  if (!enc.listening || enc.listening.session !== session) return { error: 'NOT_LISTENING' };
  const label = speaker === 'other' ? otherName(name) : '';
  rememberVoice(enc, session, v, speaker, label);
  // That voice in this session, and what the same label said in an earlier session of this conversation that nobody named yet.
  const changed = (enc.statements || []).filter((s) => s.voice === v
    && (s.session === session ? s.speaker !== speaker || (s.name || '') !== label : !s.speaker));
  for (const s of changed) relabel(s, speaker, label);
  enc.updatedAt = iso(now);
  return { ok: true, changed };
}

/**
 * Who said a statement, from either phone (spec v0.22). A statement the
 * service gave a voice names that voice: everything it said in that
 * session, and what it says later while that session listens. One with no
 * voice is named alone. → the statements changed.
 */
export function nameStatement(enc, { id, speaker, name = '', only = false, now = Date.now() }) {
  if (!isStatementId(id) || !SPEAKERS.includes(speaker)) return { error: 'INVALID_REQUEST' };
  const s = (enc.statements || []).find((x) => x.id === id);
  if (!s) return { error: 'NOT_FOUND' };
  const label = speaker === 'other' ? otherName(name) : '';
  // `only`: this statement alone (the service gave one person's words another's voice); the voice keeps its name.
  const whole = !only && !!(s.voice && s.session);
  // The voice in its session, and what the same label said in another session of this conversation that nobody named yet.
  const changed = whole
    ? (enc.statements || []).filter((x) => x.voice === s.voice
      && (x.session === s.session ? x === s || x.speaker !== speaker || (x.name || '') !== label : !x.speaker))
    : [s];
  if (whole && enc.listening?.session === s.session) rememberVoice(enc, s.session, s.voice, speaker, label);
  for (const x of changed) relabel(x, speaker, label);
  enc.updatedAt = iso(now);
  return { ok: true, changed };
}

/** Is this to be drafted at once, on its own? The physician's words put to MAIA by name, once. */
export const needsDraft = (s) => !!s && s.speaker === 'physician' && !!s.toMaia && !s.suggestion && !s.sent && !s.command
  && (!!afterWake(s.text) || afterWake(s.text) === null);
/** Does this statement start or add to a paragraph of the physician's to draft once they pause? */
export const joinsParagraph = (s) => !!s && s.speaker === 'physician' && !s.toMaia && !s.command && !s.sent;

/**
 * The physician's paragraph to draft now, or null: their newest statement
 * not yet drafted, with the statements of theirs just before it (no one
 * else's between, except a short word nobody's voice came with), back to
 * their last request or MAIA's name, within PARA_GAP_MS of each other and
 * PARA_MAX_CHARS in all. A drafted statement in it is drafted again with
 * the rest: the latest result covers the whole paragraph.
 */
export function toDraft(enc) {
  const st = enc?.statements || [];
  const stops = (s) => !!(s.sent || s.toMaia || s.command);
  let end = -1;
  for (let j = st.length - 1; j >= 0; j -= 1) {
    const s = st[j];
    if (s.speaker !== 'physician') continue;
    if (stops(s) || s.suggestion) break;
    end = j;
    break;
  }
  if (end < 0) return null;
  const para = [st[end]];
  let chars = st[end].text.length;
  for (let j = end - 1; j >= 0; j -= 1) {
    const p = st[j];
    if (isAside(p)) continue;
    if (p.speaker !== 'physician' || stops(p)) break;
    if (Date.parse(para[0].at) - Date.parse(p.at) > PARA_GAP_MS || chars + p.text.length + 1 > PARA_MAX_CHARS) break;
    para.unshift(p);
    chars += p.text.length + 1;
  }
  return { id: st[end].id, ids: para.map((p) => p.id), text: para.map((p) => p.text).join(' ') };
}

/** What the drafter made of a statement (or of the paragraph `said` ending with it): a request the physician can send, or nothing to ask. */
export function setSuggestion(enc, id, result, said = '') {
  const s = (enc.statements || []).find((x) => x.id === id);
  if (!s || s.speaker !== 'physician' || s.sent) return false;
  const words = String(said || '').slice(0, PARA_MAX_CHARS);
  s.suggestion = result?.ok && result.draft
    ? { ...result.draft, words: result.words || '', by: result.by || null, ...(s.toMaia ? { toMaia: true } : {}), ...(words ? { said: words } : {}) }
    : { none: true, ...(words ? { said: words } : {}) };
  return true;
}

/**
 * A phone takes a statement put to MAIA to send it (spec §4.4, v0.21): the
 * speaker said MAIA's name, so their phone sends it without a tap, and only
 * the first of their phones to take it does: the physician's drafted
 * request, or the patient's question to their twin (v0.22). `by` names
 * that phone for this page load; another may take it once CLAIM_MS has
 * passed unsent. `side` is whose phone asks: only their own words.
 */
export function claimStatement(enc, { id, by, side = 'physician', now = Date.now() }) {
  const s = (enc.statements || []).find((x) => x.id === id);
  if (!s || s.speaker !== side) return { error: 'NOT_FOUND' };
  if (side === 'physician' ? !s.suggestion?.toMaia : !s.toMaia) return { error: 'NOT_FOUND' };
  if (s.sent) return { error: 'SENT' };
  const who = String(by || '').slice(0, 64);
  if (!who) return { error: 'INVALID_REQUEST' };
  if (s.claim && s.claim.by !== who && now - Date.parse(s.claim.at) < CLAIM_MS) return { error: 'CLAIMED' };
  s.claim = { by: who, at: iso(now) };
  return { ok: true };
}

/**
 * "Stop listening", said and confirmed on the speaker's phone while another
 * phone listens (v0.22): that phone stops when it next hears from MAIA.
 */
export function stopByCommand(enc, { id, side, now = Date.now() }) {
  const s = (enc.statements || []).find((x) => x.id === id);
  if (!s || s.command !== 'stop-listening' || s.speaker !== side) return { error: 'NOT_FOUND' };
  if (!enc.listening || enc.listening.session !== s.session) return { ok: true };
  return stopListening(enc, { session: enc.listening.session, now });
}

/** The physician sent a request from what they said. */
export function markSent(enc, id, rowId) {
  const s = (enc.statements || []).find((x) => x.id === id);
  if (!s || s.speaker !== 'physician') return false;
  s.sent = rowId;
  return true;
}

/**
 * What a phone is shown. The suggestion is the physician's alone; the
 * session a statement was heard in only on the phone listening now (it
 * names the voices).
 */
export function encounterView(enc, { side, now = Date.now() }) {
  const l = listeningOf(enc, now);
  const listener = l && l.by === side ? l.session : null;
  // A voice nobody has named yet: its first statement asks who it is (`nameMe`, with how many more wait), the rest wait (`held`).
  const first = new Map();
  const more = new Map();
  for (const s of enc.statements || []) {
    if (s.speaker || !s.voice || !s.session) continue;
    const k = `${s.session}\n${s.voice}`;
    if (!first.has(k)) first.set(k, s.id);
    else more.set(first.get(k), (more.get(first.get(k)) || 0) + 1);
  }
  // What the voice said last: the service's first labels may be wrong, its later ones less so.
  const latest = new Map();
  for (const s of enc.statements || []) if (!s.speaker && s.voice && s.session) latest.set(`${s.session}\n${s.voice}`, s.text);
  const naming = (s) => {
    if (s.speaker) return {};
    if (!s.voice || !s.session) return isAside(s) ? { aside: true } : { nameMe: true };
    const k = `${s.session}\n${s.voice}`;
    const head = first.get(k);
    return head === s.id ? { nameMe: true, more: more.get(s.id) || 0, ...(more.get(s.id) ? { latest: latest.get(k) } : {}) } : { held: true };
  };
  // Which statements one voice said (a session's label), so a phone can say how many a name changes.
  // The session itself stays on the listening phone.
  const order = new Map();
  const groupOf = (s) => {
    if (!s.voice || !s.session) return null;
    if (!order.has(s.session)) order.set(s.session, order.size + 1);
    return `${order.get(s.session)}${s.voice}`;
  };
  return {
    thread: enc.thread, physicianName: enc.physicianName || '', createdAt: enc.createdAt, updatedAt: enc.updatedAt,
    listening: l ? { by: l.by, since: l.since } : null,
    ...(enc.visitAt ? { visitAt: enc.visitAt } : {}),
    ...(enc.solo ? { solo: true } : {}),
    statements: (enc.statements || []).map((s) => ({
      id: s.id, at: s.at, by: s.by, speaker: s.speaker, voice: s.voice, text: s.text,
      ...(s.speaker === 'other' && s.name ? { name: s.name } : {}),
      ...(groupOf(s) ? { group: groupOf(s) } : {}),
      ...naming(s),
      ...(s.toMaia ? { toMaia: true } : {}),
      ...(s.command ? { command: s.command } : {}),
      ...(listener && s.session === listener ? { session: s.session } : {}),
      ...(side === 'physician' && s.suggestion && !s.suggestion.none ? { suggestion: s.suggestion } : {}),
      // Drafted, and nothing to ask: the physician's phone stops waiting for this one.
      ...(side === 'physician' && s.suggestion?.none ? { noAsk: true, ...(s.suggestion.said ? { said: s.suggestion.said } : {}) } : {}),
      ...(s.sent ? { sent: s.sent } : {})
    }))
  };
}

// ── Storage ─────────────────────────────────────────────────────────────

export const loadEncounter = async (cloudant, userId, thread) => {
  const d = await getDoc(cloudant, encounterIdFor(userId, thread));
  return d && d.type === 'gnap_encounter' && d.userId === userId ? d : null;
};

/** Change one encounter, making it first when `create` gives one; `mutate` may return false to keep it as it was. */
export async function changeEncounter(cloudant, userId, thread, mutate, { create = null } = {}) {
  const id = encounterIdFor(userId, thread);
  let out;
  // Saved only when the change went through (an { error } leaves the document as it was).
  const apply = (d) => { out = mutate(d); return !(out === false || out?.error); };
  let doc = await updateDoc(cloudant, id, (d) => (d.type === 'gnap_encounter' && d.userId === userId ? apply(d) : false));
  if (!doc && create) {
    const fresh = create();
    if (!apply(fresh)) return { doc: null, out };
    try {
      await cloudant.saveDocument(GNAP_DB, fresh);
      doc = fresh;
      await indexEncounter(cloudant, userId, id);
    } catch (e) {
      // Made by another request at the same moment: change that one.
      if (e?.statusCode !== 409) throw e;
      doc = await updateDoc(cloudant, id, apply);
    }
  }
  return { doc, out };
}

async function indexEncounter(cloudant, userId, id) {
  const idx = encounterIndexIdFor(userId);
  const done = await updateDoc(cloudant, idx, (d) => {
    if ((d.ids || []).includes(id)) return false;
    d.ids = [...(d.ids || []), id].slice(-200);
    return true;
  });
  if (!done) {
    try { await cloudant.saveDocument(GNAP_DB, { _id: idx, type: 'gnap_encounter_index', userId, ids: [id] }); } catch (e) {
      if (e?.statusCode === 409) await updateDoc(cloudant, idx, (d) => { if ((d.ids || []).includes(id)) return false; d.ids = [...(d.ids || []), id]; return true; });
      else throw e;
    }
  }
}

/** A patient's encounters, newest last; `subject` keeps only those with one invited clinician. */
export async function listEncounters(cloudant, userId, { subject } = {}) {
  const idx = await getDoc(cloudant, encounterIndexIdFor(userId));
  const out = [];
  for (const id of (idx?.ids || []).slice(-60)) {
    const d = await getDoc(cloudant, id);
    if (!d || d.type !== 'gnap_encounter' || d.userId !== userId) continue;
    if (subject !== undefined && d.subject !== subject) continue;
    out.push(d);
  }
  return out;
}

/** The patient deletes what was said in one conversation (the requests in it stay). */
export async function deleteEncounter(cloudant, userId, thread) {
  const d = await loadEncounter(cloudant, userId, thread);
  if (!d) return false;
  await cloudant.deleteDocument(GNAP_DB, d._id);
  await updateDoc(cloudant, encounterIndexIdFor(userId), (x) => { x.ids = (x.ids || []).filter((i) => i !== d._id); return true; });
  return d;
}

/**
 * A request came in from what the physician said (`maia_spoken`): the
 * suggestion under it is spent. Only in a conversation with the clinician
 * who sent it (`subject`, when the conversation has one).
 */
export async function markSpokenRequest(cloudant, { userId, thread, statement, rowId, subject = null }) {
  if (!userId || !thread || !isStatementId(statement)) return false;
  const { out } = await changeEncounter(cloudant, userId, thread, (d) => (d.subject && d.subject !== subject ? false : markSent(d, statement, rowId)));
  return !!out;
}
