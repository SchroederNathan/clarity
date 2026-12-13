/**
 * Anchored incremental, reference-aware alignment between live
 * speech-recognition transcripts and a tokenized passage.
 *
 * Design (see plan):
 * - Final results commit an anchor (`anchorRef` into the reference words,
 *   `anchorTokens` for the committed transcript). Every result event
 *   re-aligns all *pending* (post-anchor) tokens from the anchor, which
 *   absorbs interim retro-mutations for free.
 * - A banded dynamic-programming pass absorbs substitutions, omissions,
 *   insertions, repeated words, and small recognizer rewrites without losing
 *   the passage frontier.
 * - Unmatched transcript tokens are insertion candidates; only insertions
 *   committed by a FINAL result feed the filler counter.
 * - The last matched token of an interim result is treated as "partial"
 *   (currently being spoken): the frontier points AT it, not past it.
 *
 * PURE module: no react / react-native imports, so it runs under bun for
 * the self-test scripts.
 */

// Filler lexicon (shared with the freestyle session), applied here to
// final-committed insertions only (words that did NOT match the reference —
// "so" spoken where the passage says "so" is never a filler).
import { DISCOURSE_MARKERS, FILLER_BIGRAMS, FILLER_UNIGRAMS } from '@/lib/fillers';
import { normalizeToken, sentenceAt, type TokenizedPassage } from '@/lib/passage-text';
import { PAUSE_MIN_MS } from '@/lib/score';
import {
  continuesNumber, digitCode, matchesDigit, numberForm, numberReadings, numberSpan, percentWidth,
} from '@/lib/spoken-numbers';

/** Kept as a public compatibility constant for the self-tests and callers. */
export const SKIP_TOLERANCE = 4;

const ALIGNMENT_LOOKAHEAD = 12;
const INSERTION_COST = 0.92;
// Before a recognizable phrase, two heard words can bridge three missing
// words. A lone word still cannot jump two missing positions or replace an
// unrelated word for free.
const ANCHORED_INSERTION_COST = 1.4;
const DELETION_COST = 0.78;
const SUBSTITUTION_COST = 1.62;

const WPM_WINDOW_MS = 15_000;
/** No live WPM until this much active time has elapsed. */
const WPM_MIN_ELAPSED_MS = 5_000;
/** ...and until the sample window spans at least this long. */
const WPM_MIN_SPAN_MS = 2_000;

export type TranscriptSegmentTiming = {
  /** Ms offset of the utterance start within the current recording segment. */
  startTimeMillis: number;
  /** Ms offset of the utterance end within the current recording segment. */
  endTimeMillis: number;
  /** The text portion covered by this timing span. */
  segment: string;
  /** Native segment confidence. Some engines omit it or return -1. */
  confidence?: number;
};

export type AlternativeHesitation = {
  /** Boundary in the selected, normalized transcript, before token at this index. */
  index: number;
  form: 'uh' | 'um';
  /** A timed alternative divides a first-choice word at a phrase edge. */
  timedSplit?: true;
};

export type AlignerEvent = {
  transcript: string;
  isFinal: boolean;
  /** Extra sounds supported by an otherwise identical final alternative. */
  hesitations?: AlternativeHesitation[];
  /** Same-length alternatives differing in exactly one word, by transcript offset. */
  wordAlternatives?: Map<number, string[]>;
  /** Original first choice when passage-aware selection changed the wording. */
  nativeTop?: { transcript: string; segments?: TranscriptSegmentTiming[] };
  /** Active-session ms (pauses excluded) when the event arrived — wall-clock fallback for timestamps. */
  atActiveMs: number;
  /** Recognizer-provided timings, relative to the current recording segment's audio. */
  segments?: TranscriptSegmentTiming[];
};

export type RefWordStatus = 'unspoken' | 'matched' | 'skipped';

export type WordCommit = {
  /** Index into the tokenized passage's matchable words. */
  matchableIndex: number;
  /** Index into the tokenized passage's display words. */
  displayIndex: number;
  /** Exact wording (including equivalent formatting) or approximate alignment. */
  matchKind?: 'exact' | 'fuzzy';
  /** First normalized recognizer token supporting this match. */
  heardNorm?: string;
  /** This match depends on passage-aware reranking of the native results. */
  alternativeOnly?: true;
  /** An alternative alone added a weak word beyond the timed first choice. */
  unconfirmedExtension?: true;
  /** Different first-choice word aligned here before passage-aware selection. */
  firstChoiceNorm?: string;
  /** Other native readings of this fuzzy match between two exact anchors. */
  alternatives?: string[];
  /** Per-word confidence, when provided by the native recognizer. */
  confidence?: number;
  /** Recording segment (pause/resume cycle) this word was heard in. */
  segmentIndex: number;
  /** Ms offset within that segment's audio, when the recognizer provided timings. */
  startMsInSegment?: number | null;
  endMsInSegment: number | null;
  /** Active-session ms at commit (wall-clock fallback). */
  atActiveMs: number;
};

export type CommittedInsertion = {
  /** Normalized token. */
  norm: string;
  /** Raw token as transcribed. */
  raw: string;
  /** Native confidence in this word, when available. */
  confidence?: number;
  segmentIndex: number;
  startMsInSegment?: number | null;
  endMsInSegment: number | null;
  atActiveMs: number;
  /** Last matched matchable index before this insertion; -1 when none. */
  afterMatchableIndex: number;
  /** The token replaced a reference word instead of adding an extra word. */
  substitution?: boolean;
  /** Exact replaced position, even across successive skips or replacements. */
  substitutionMatchableIndex?: number;
  /** This word alone replaced the same position in the recognizer's first choice. */
  firstChoiceReplacement?: true;
  /** Other native readings of an isolated spoken replacement. */
  alternatives?: string[];
  /** Only an alternative supplied this sound. It has no independent timing. */
  alternativeOnly?: true;
  /** Whether the scored filler lexicon matched this insertion (bigrams flag both tokens). */
  filler: boolean;
  /** An ambiguous discourse marker (`like`, `so`, `well`). Reported to the AI
   * coach, never scored — see lib/fillers.ts. */
  discourseMarker: boolean;
};

type Token = {
  raw: string;
  norm: string;
  startMs: number | null;
  endMs: number | null;
  confidence?: number;
};

type TimedToken = Token & { startMs: number; endMs: number; reranked: boolean };

function sameMatch(prior: WordCommit, hit: WordCommit | null) {
  return hit != null && hit.heardNorm === prior.heardNorm && hit.matchKind === prior.matchKind &&
    hit.startMsInSegment === prior.startMsInSegment && hit.endMsInSegment === prior.endMsInSegment;
}

// A recognizer can time only part of a transcript. Never reassemble that
// subset as a complete reading or mix tokens from overlapping clocks.
function appendFinal(
  saved: TimedToken[], transcript: string, tokens: Token[], start: number, reranked: boolean,
) {
  if (saved.length + tokens.length - start > 256) return false;
  const words = transcript.split(/\s+/).map(normalizeToken).filter(Boolean);
  if (words.length !== tokens.length || words.some((word, i) => word !== tokens[i].norm)) return false;
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    const { startMs, endMs } = token;
    if (startMs == null || endMs == null || !Number.isFinite(endMs) || !(endMs > startMs) ||
        startMs < (saved.at(-1)?.endMs ?? 0)) return false;
    saved.push({ ...token, startMs, endMs, reranked });
  }
  return true;
}

function timedTranscript(tokens: TimedToken[]) {
  return {
    transcript: tokens.map(t => t.raw).join(' '),
    segments: tokens.map(t => ({
      segment: t.raw, startTimeMillis: t.startMs, endTimeMillis: t.endMs, confidence: t.confidence,
    })),
  };
}

type MatchKind = 'exact' | 'fuzzy' | 'prefix';

type AlignmentMatch = {
  token: Token;
  refIdx: number;
  kind: MatchKind;
};

type AlignmentInsertion = {
  token: Token;
  afterRef: number;
  substitution: boolean;
  substitutionMatchableIndex?: number;
  cost: number;
};

function fillerPair(first: Token, next: Token): boolean {
  if (next.startMs != null && first.endMs != null && next.startMs - first.endMs >= PAUSE_MIN_MS) return false;
  return FILLER_BIGRAMS.has(`${first.norm} ${next.norm}`) || (first.norm === 'you' && next.norm === 'no');
}

function fillerWidth(run: AlignmentInsertion[], i: number): number {
  const first = run[i];
  const next = run[i + 1];
  if (next && fillerPair(first.token, next.token)) {
    // "You no" sounds like "you know". Only accept this spelling as an
    // isolated extra phrase. "I gave you no warning" is ordinary speech.
    if (next.token.norm === 'no') {
      return run.length === 2 && !first.substitution && !next.substitution ? 2 : 0;
    }
    return first.substitution && next.substitution ? 0 : 2;
  }
  // A recognizer can render "the" as "ah". A replacement alone is no
  // evidence of an extra hesitation, and the skipped word already counts.
  return !first.substitution && FILLER_UNIGRAMS.has(first.token.norm) ? 1 : 0;
}

// With no cost for an unread suffix, the cheapest path can treat the entire
// rest of a take as an aside after a recognition dropout. Give the DP more
// reason to rejoin at a real phrase, without rewarding isolated words in
// trailing chatter. Two short function words ("of the") aren't enough.
function lastPhraseEnd(spoken: string[], written: string[]): number {
  const phrases = new Set<string>();
  for (let j = 1; j < written.length; j++) {
    if (Math.max(written[j - 1].length, written[j].length) >= 4) {
      phrases.add(written[j - 1] + ' ' + written[j]);
    }
  }
  for (let i = spoken.length - 1; i > 0; i--) {
    if (phrases.has(spoken[i - 1] + ' ' + spoken[i])) return i;
  }
  return -1;
}

// Keep a location only when a phrase identifies one place in the reading.
function uniquePhrases(words: string[], width: number) {
  const phrases = new Map<string, number>();
  for (let i = 0; i + width <= words.length; i++) {
    const key = words.slice(i, i + width).join(' ');
    phrases.set(key, phrases.has(key) ? -1 : i);
  }
  return phrases;
}

const SHORT_CONNECTORS = new Set('a an and as at by for in of on or our the to'.split(' '));

// A weaker connector between two confident words ("office and meet")
// still needs its own literal first choice and its original clock.
function phraseEvidence(tokens: TimedToken[], i: number, extras: CommittedInsertion[], k: number, width: number) {
  const strong: number[] = [];
  let complete = true;
  for (let n = 0; n < width; n++) {
    const token = tokens[i + n], extra = extras[k + n];
    const score = token.confidence;
    if (token.reranked || score == null || !(score > 0 && score <= 1) ||
        token.startMs !== extra.startMsInSegment || token.endMs !== extra.endMsInSegment) return null;
    if (score >= 0.75) strong.push(n);
    else if (n === 0 || n === width - 1 || !SHORT_CONNECTORS.has(token.norm)) complete = false;
  }
  return { complete, strong };
}

type PhraseMatch = { start: number; ref: number; width: number; distant: boolean; strong?: number[] };

// Overlapping phrases must agree on every shared token. Separate phrases
// must preserve time order and cannot both claim the same passage word.
function phraseMoves(extras: CommittedInsertion[], matches: PhraseMatch[]) {
  const positions = new Map<CommittedInsertion, number>();
  const moves = new Map<CommittedInsertion, number>();
  for (const { start, ref, width, strong } of matches) {
    for (let n = 0; n < width; n++) {
      const extra = extras[start + n];
      const prior = positions.get(extra);
      if (prior != null && prior !== ref + n) return null;
      positions.set(extra, ref + n);
      if (!strong || strong.includes(n)) moves.set(extra, ref + n);
    }
  }
  let previous = -1, last = -1;
  for (const extra of extras) {
    const index = positions.get(extra);
    if (index == null) continue;
    if (index <= previous) return null;
    previous = index;
    if (moves.has(extra)) last = index;
  }
  return { moves, last };
}

// Recognition sometimes compresses a whole clause into one or two words.
// Probe one extra lookahead window, and open it only up to a unique exact
// ending supported by an earlier nearby phrase. A reader stopping early or
// repeating the same ending must not jump to a later occurrence.
function extendedPhraseEnd(spoken: string[], written: string[], start: number, end: number): number | null {
  if (end >= written.length || spoken.length < 5) return null;
  const tail = spoken.slice(-3);
  if (!tail.some(word => word.length >= 4)) return null;
  const limit = Math.min(written.length, end + ALIGNMENT_LOOKAHEAD);
  let found: number | null = null;
  for (let i = start; i + tail.length <= limit; i++) {
    if (!tail.every((word, j) => written[i + j] === word)) continue;
    if (i + tail.length <= end || found != null) return null;
    found = i;
  }
  if (found == null) return null;
  const before = spoken.slice(-tail.length - ALIGNMENT_LOOKAHEAD, -tail.length);
  const context = written.slice(Math.max(start, found - 2 * ALIGNMENT_LOOKAHEAD), found);
  return lastPhraseEnd(before, context) >= 0 ? found + tail.length : null;
}

// Noisy speech can lose every exact bigram in a repeated passage. Look for
// a longer sequence beyond the last one. Five of six words must agree,
// including two exact words and a distinctive exact ending. Only allow a
// single edit on longer words, never a loose phonetic match.
function lastNoisyPhraseEnd(spoken: string[], written: string[], after: number): number {
  const width = 6;
  for (let i = spoken.length - 1; i >= after + width; i--) {
    if (spoken[i].length < 4) continue;
    for (let j = width - 1; j < written.length; j++) {
      if (spoken[i] !== written[j]) continue;
      let exact = 1;
      let misses = 0;
      for (let k = 1; k < width && misses <= 1; k++) {
        const a = spoken[i - k];
        const b = written[j - k];
        if (a === b) exact++;
        else if (Math.min(a.length, b.length) < 4 || editDistance(a, b) > 1) misses++;
      }
      if (misses <= 1 && exact >= 2) return i;
    }
  }
  return -1;
}

type AlignmentResult = {
  matches: AlignmentMatch[];
  skippedRefs: number[];
  insertionRuns: AlignmentInsertion[][];
  refPos: number;
  lastMatch: number | null;
  provisionalRef: number | null;
  fullMatchCount: number;
  exactMatchCount: number;
  partialFraction: number;
  cost: number;
};

type DpStep =
  | { kind: 'match'; matchKind: MatchKind; pair?: 'spoken' | 'written'; width?: number; skipAt?: number }
  | { kind: 'substitute' }
  | { kind: 'insert' }
  | { kind: 'insert-pair' }
  | { kind: 'delete' };

type DpCell = {
  cost: number;
  previousI: number;
  previousJ: number;
  step: DpStep | null;
};

function editDistance(a: string | string[], b: string | string[]): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = new Array<number>(b.length + 1);
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * A compact phonetic key. It is intentionally conservative: it is only a
 * fallback for recognizer spellings such as "nite"/"night", never the primary
 * match signal.
 */
function phoneticKey(input: string): string {
  const value = input
    .replace(/^kn/, 'n')
    .replace(/^wr/, 'r')
    .replace(/^wh/, 'w')
    .replace(/ph/g, 'f')
    .replace(/ght/g, 't')
    .replace(/ck/g, 'k')
    .replace(/qu/g, 'k')
    .replace(/[aeiouy]/g, '')
    .replace(/(.)\1+/g, '$1');
  return value.slice(0, 6);
}

// A spelling variant like "harbor" / "harbour" can cost more after a
// skip than discarding the last word as chatter. Only bridge a single
// short gap for one extra vowel in an existing vowel group. Keep the
// full cost and the fuzzy label when comparing native alternatives.
function finalSpellingVariant(heard: string, expected: string): boolean {
  return Math.min(heard.length, expected.length) >= 5 &&
    Math.abs(heard.length - expected.length) === 1 &&
    /^[a-z]+$/.test(heard + expected) &&
    heard.replace(/[aeiou]+/g, '_') === expected.replace(/[aeiou]+/g, '_') &&
    editDistance(heard, expected) === 1;
}

function spokenForm(raw: string, norm: string): string {
  if (norm === 'okay') return 'ok';
  if (norm === "can't") return 'cannot';
  return numberForm(raw, norm);
}

// Final phrase recovery must compare the same forms as live alignment.
function spokenToken(t: Pick<Token, 'raw' | 'norm'>): string {
  return spokenForm(t.raw, t.norm);
}

function spokenDigits(tokens: Token[], at: number, code: string): boolean {
  if (at + code.length > tokens.length) return false;
  for (let k = 0; k < code.length; k++) {
    const { raw, startMs } = tokens[at + k];
    const prior = tokens[at + k - 1]?.endMs;
    if (k && startMs != null && prior != null && startMs - prior >= PAUSE_MIN_MS) return false;
    if (!matchesDigit(raw, code[k], k === code.length - 1)) return false;
  }
  return true;
}

function writtenDigits(passage: TokenizedPassage, at: number, code: string): boolean {
  const start = passage.matchableIndices[at];
  if (passage.matchableIndices[at + code.length - 1] !== start + code.length - 1) return false;
  for (let k = 0; k < code.length; k++) {
    if (!matchesDigit(passage.words[start + k], code[k], k === code.length - 1)) return false;
  }
  return true;
}

// Either the passage or the recognizer can expand a contraction. Compare
// whole forms only. A bare verb is never evidence of the missing auxiliary.
function contractedForm(first: string, next: string): string | null {
  if (next === 'not') {
    if (first === 'will') return "won't";
    if (first === 'can') return "can't";
    if (/^(is|are|was|were|do|does|did|have|has|had|could|would|should|must|need)$/.test(first)) {
      return first + "n't";
    }
  }
  if (first === 'want' && next === 'to') return 'wanna';
  if (first === 'got' && next === 'to') return 'gotta';
  if (first === 'going' && next === 'to') return 'gonna';
  if (first === "don't" && next === 'know') return 'dunno';
  if (next === 'have' && /^(could|should|would|might|must)$/.test(first)) return first + "'ve";
  if ((next === 'is' || next === 'has') && /^(he|she|it|that|there|what|who|where|when|how)$/.test(first)) {
    return first + "'s";
  }
  if (next === 'am' && first === 'i') return "i'm";
  if (next === 'are' && /^(you|we|they)$/.test(first)) return first + "'re";
  if (next === 'have' && /^(i|you|we|they)$/.test(first)) return first + "'ve";
  if (/^(i|you|he|she|it|we|they)$/.test(first)) {
    if (next === 'would' || next === 'had') return first + "'d";
    if (next === 'will') return first + "'ll";
  }
  return null;
}

// Keep the case signal on the compact side. An ordinary word such as
// “led” is not evidence that the reader spelled three separate letters.
function compactInitials(raw: string): string {
  const letters = raw.replace(/[.,;:!?]+$/, '').replace(/\./g, '');
  return /^[A-Z]{2,8}$/.test(letters) ? letters.toLowerCase() : '';
}

function writtenInitials(words: string[], at: number) {
  let letters = '';
  let gap = 0;
  for (let i = at; i < words.length && letters.length < 8; i++) {
    const raw = words[i];
    if (!/^(?:[A-Z]|[A-Za-z]\.)[,;:!?]?$/.test(raw)) {
      // The recognizer can join the remaining letters across a skipped
      // connector (“A B and C” spoken as “ABC”). Never drop an initial.
      if (gap || !letters || !/^[a-z]{1,4}$/.test(raw)) break;
      gap = letters.length;
      continue;
    }
    letters += raw[0].toLowerCase();
    if (/[,;:!?]$/.test(raw)) break;
  }
  return letters.length >= 2 ? { letters, gap } : null;
}

function spokenInitials(tokens: Token[], at: number): string {
  let letters = '';
  for (let i = at; i < Math.min(at + 8, tokens.length); i++) {
    const { norm, startMs } = tokens[i];
    if (!/^[a-z]$/.test(norm)) break;
    const previous = tokens[i - 1]?.endMs;
    if (i > at && startMs != null && previous != null && startMs - previous >= PAUSE_MIN_MS) break;
    letters += norm;
  }
  return letters;
}

function nonExactCost(
  token: Token,
  reference: string,
  allowPrefix: boolean,
): { cost: number; kind: MatchKind | null } {
  if (
    allowPrefix &&
    token.norm.length >= 2 &&
    reference.startsWith(token.norm)
  ) {
    return { cost: 0.12, kind: 'prefix' };
  }

  // A digit change is meaningful even when the strings are one edit apart.
  if (/^\d/.test(token.norm) || /^\d/.test(reference)) {
    return { cost: SUBSTITUTION_COST, kind: null };
  }

  // A one-letter edit can remove "not" (e.g. "now"). A long auxiliary
  // can also make an entire missing contraction look like a spelling edit.
  if ((reference === 'not' && token.norm.length <= 3) || (token.norm === 'not' && reference.length <= 3) ||
      (reference.endsWith("n't") && contractedForm(token.norm, 'not') === reference) ||
      (token.norm.endsWith("n't") && contractedForm(reference, 'not') === token.norm) ||
      (reference.endsWith("'ve") && contractedForm(token.norm, 'have') === reference) ||
      (token.norm.endsWith("'ve") && contractedForm(reference, 'have') === token.norm)) {
    return { cost: SUBSTITUTION_COST, kind: null };
  }

  const distance = editDistance(token.norm, reference);
  const ratio = distance / Math.max(token.norm.length, reference.length, 1);
  if (ratio <= 0.34) {
    return { cost: 0.42 + ratio, kind: 'fuzzy' };
  }

  if (
    token.norm.length >= 3 &&
    reference.length >= 3 &&
    phoneticKey(token.norm) === phoneticKey(reference)
  ) {
    return { cost: 0.7, kind: 'fuzzy' };
  }

  return { cost: SUBSTITUTION_COST, kind: null };
}

// In a standalone "X and Y" exercise the words are deliberately close.
// Don't let spelling similarity turn a confident "coat and coat" into
// credit for "coat and goat". Require both sides of the spoken pair and
// the connector, since the recognizer can also repeat a word in error.
function heardOtherMember(
  passage: TokenizedPassage, display: number, spoken: string[], at: number, confidence?: number,
): boolean {
  if (confidence == null || !(confidence >= 0.75 && confidence <= 1)) return false;
  const { start, end } = sentenceAt(passage, display);
  if (end - start !== 3 || display === start + 1) return false;
  const connector = passage.norms[start + 1];
  if (connector !== 'and' && connector !== 'or') return false;
  const direction = display === start ? 1 : -1;
  const other = passage.norms[display + direction * 2];
  const partner = spoken[at + direction * 2];
  return spoken[at] === other && spoken[at + direction] === connector &&
    (partner === other || partner === passage.norms[display]);
}

// iOS converts the start and duration from seconds separately. Round the
// native clock to nanoseconds so that touching spans share an endpoint.
// Keep malformed negative times visible to the clock checks.
function segmentTime(ms: number): number {
  return ms < 0 || Number.isInteger(ms) ? ms : Math.round(ms * 1_000_000) / 1_000_000;
}

/**
 * Split a transcript into normalized tokens. When recognizer segment timings
 * are provided, per-token end times are interpolated across each span.
 */
export function tokenizeTranscript(
  transcript: string,
  segments?: TranscriptSegmentTiming[],
): Token[] {
  const out: Token[] = [];
  const pushTokens = (text: string, startMs: number | null, endMs: number | null, confidence?: number) => {
    const raws = text.split(/\s+/).filter(Boolean);
    raws.forEach((raw, i) => {
      const norm = normalizeToken(raw);
      if (!norm) return;
      let tokenStart: number | null = null;
      let tokenEnd: number | null = null;
      if (startMs != null && endMs != null) {
        tokenStart = startMs + ((endMs - startMs) * i) / raws.length;
        tokenEnd = i === raws.length - 1 ? endMs : startMs + ((endMs - startMs) * (i + 1)) / raws.length;
      }
      // A phrase average cannot establish confidence in an individual word.
      out.push({ raw, norm, startMs: tokenStart, endMs: tokenEnd,
        confidence: raws.length === 1 ? confidence : undefined });
    });
  };

  const usable = segments?.filter((s) => s.segment.trim().length > 0) ?? [];
  if (usable.length > 0) {
    for (const seg of usable) {
      pushTokens(seg.segment, segmentTime(seg.startTimeMillis), segmentTime(seg.endTimeMillis), seg.confidence);
    }
    if (out.length > 0) return out;
  }
  pushTokens(transcript, null, null);
  return out;
}

// A lower-ranked choice can append a word after the first choice
// stopped. An earlier boundary on the previous word can instead mean
// the recognizer split one real span into two words.
function weakExtension(first: Token[], chosen: Token[]) {
  const last = first.at(-1), prior = chosen.at(-2), extra = chosen.at(-1);
  if (!last || !prior || !extra || last.norm !== prior.norm || last.startMs == null ||
      last.startMs !== prior.startMs || last.endMs == null || last.endMs <= last.startMs ||
      extra.startMs == null || extra.startMs < last.endMs || extra.startMs !== prior.endMs ||
      extra.endMs == null || extra.endMs < extra.startMs) return;
  if (extra.confidence == null || (extra.confidence >= 0 && extra.confidence < 0.05)) return extra;
}

type PendingAlignment = {
  matchedRefs: number[];
  skippedRefs: number[];
  /** Ref position after consuming all pending tokens. */
  refPos: number;
  /** Last matched matchable index (including a prefix-matched partial), or null. */
  lastMatch: number | null;
  /** Reference word visually associated with the trailing interim token. */
  provisionalRef: number | null;
  /** Full (non-prefix) matches only. */
  fullMatchCount: number;
  /** Recognizer-observed 0..1 progress through the provisional word. */
  partialFraction: number;
};

const EMPTY_PENDING: PendingAlignment = {
  matchedRefs: [],
  skippedRefs: [],
  refPos: 0,
  lastMatch: null,
  provisionalRef: null,
  fullMatchCount: 0,
  partialFraction: 0,
};

export class PassageAligner {
  private readonly refNorms: string[];
  private readonly refForms: string[];
  private readonly refDisplay: number[];
  private readonly compact: string[];
  private readonly digitCodes: string[];
  private readonly numbers: ReturnType<typeof numberReadings>[];
  private readonly spelled: ReturnType<typeof writtenInitials>[];
  private readonly displayWordCount: number;

  /** Committed status per matchable index. */
  private committed: RefWordStatus[];
  /** Commit metadata per matchable index (matched words only). */
  readonly timeline: (WordCommit | null)[];
  readonly committedInsertions: CommittedInsertion[] = [];

  private anchorRef = 0;
  private anchorTokens: Token[] = [];
  private committedMatched = 0;
  private lastCommittedMatch = -1;
  private segmentIndex = 0;
  private pending: PendingAlignment;
  private interim = false;

  // Keep timed final words for one bounded pass at Stop. Mark any phrase
  // selected using the passage so it cannot corroborate its own wording.
  // A recognizer may finalize "you know" before the words that disambiguate it.
  private finalTokens: TimedToken[] | null = [];
  // Only start a parallel first-choice transcript when an alternative
  // wins. Null means the original timings could not be verified.
  private finalNative?: TimedToken[] | null;
  private finalBoundaries: number[] = [];
  private readonly finalHesitations = new Map<number, AlternativeHesitation>();
  private readonly finalAlternatives = new Map<number, string[]>();
  private cumulativeFinal = false;

  fillerCount = 0;
  /** Ambiguous markers in committed insertions. Not part of any score. */
  discourseMarkerCount = 0;

  private wpmSamples: { atMs: number; matched: number }[] = [];

  constructor(private readonly tokenized: TokenizedPassage) {
    this.refNorms = tokenized.matchableIndices.map((d) => tokenized.norms[d]);
    this.refForms = tokenized.matchableIndices.map((d) => spokenForm(tokenized.words[d], tokenized.norms[d]));
    this.refDisplay = tokenized.matchableIndices.slice();
    this.compact = this.refDisplay.map(d => compactInitials(tokenized.words[d]));
    this.digitCodes = this.refDisplay.map(d => digitCode(tokenized.words[d]));
    this.numbers = this.refDisplay.map(d => numberReadings(tokenized.words[d]));
    this.spelled = this.refDisplay.map(d => tokenized.norms[d].length === 1 ? writtenInitials(tokenized.words, d) : null);
    this.displayWordCount = tokenized.words.length;
    this.committed = new Array(this.refNorms.length).fill('unspoken');
    this.timeline = new Array(this.refNorms.length).fill(null);
    this.pending = { ...EMPTY_PENDING };
  }

  get totalMatchable(): number {
    return this.refNorms.length;
  }

  /** Matched words, committed + pending (full matches only). */
  get matchedCount(): number {
    return this.committedMatched + this.pending.fullMatchCount;
  }

  get isComplete(): boolean {
    return Math.max(this.anchorRef, this.pending.refPos) >= this.refNorms.length;
  }

  /**
   * Display index of the first word not yet fully spoken. During an interim
   * result the last matched word counts as partial (frontier points at it).
   */
  get currentWordIndex(): number {
    if (this.interim && this.pending.provisionalRef != null) {
      return this.refDisplay[this.pending.provisionalRef];
    }
    const frontier = Math.max(this.anchorRef, this.pending.refPos);
    return frontier < this.refDisplay.length ? this.refDisplay[frontier] : this.displayWordCount;
  }

  /** Recognizer-derived fraction for the current provisional word. */
  get currentWordFraction(): number {
    return this.interim ? this.pending.partialFraction : 0;
  }

  /** Called when a new recognition session begins (start/resume/auto-restart). */
  beginSegment(segmentIndex: number): void {
    if (segmentIndex !== 0 || this.finalTokens?.length) this.finalTokens = null;
    this.segmentIndex = segmentIndex;
    this.anchorTokens = [];
    this.pending = { ...EMPTY_PENDING, refPos: this.anchorRef };
    this.interim = false;
  }

  private pendingStart(tokens: Token[]): number {
    const prior = this.anchorTokens;
    if (!prior.length || !tokens.length) return 0;
    const end = prior[prior.length - 1].endMs;
    const start = tokens[0].startMs;
    // A new timed utterance can genuinely repeat the previous one.
    if (end != null && end > 0 && start != null && start >= end) return 0;
    if (prior.every((t, i) => tokens[i]?.norm === t.norm)) return prior.length;

    // A cumulative recognizer can revise a committed phrase, e.g. drop
    // "um" from "we um agree". Ignore the old audio up to the nearest
    // token boundary. Android can also restart at zero, so require at
    // least two shared words and agreement on at least half the phrase.
    if (start == null || end == null || end <= start) return 0;
    let overlap = 0;
    for (const t of tokens) {
      if (t.startMs == null || t.endMs == null || (t.startMs + t.endMs) / 2 >= end) break;
      overlap++;
    }
    const span = Math.max(prior.length, overlap);
    if (Math.min(prior.length, overlap) < Math.max(2, span / 2)) return 0;
    const edits = editDistance(prior.map(t => t.norm), tokens.slice(0, overlap).map(t => t.norm));
    return span - edits >= Math.max(2, span / 2) ? overlap : 0;
  }

  private alignPending(tokens: Token[], isFinal: boolean, requireEnd = false): AlignmentResult {
    const pendingTokens = tokens.slice(this.pendingStart(tokens));
    const spoken = pendingTokens.map(spokenToken);
    const connected = (i: number) => {
      const left = pendingTokens[i - 1], right = pendingTokens[i];
      return left && right && !/[.!?,;:]$/.test(left.raw) &&
        (left.endMs == null || right.startMs == null || right.startMs - left.endMs < PAUSE_MIN_MS);
    };
    const continuous = (start: number, end: number) => {
      for (let i = start + 1; i < end; i++) if (!connected(i)) return false;
      return true;
    };
    const normalEnd = Math.min(
      this.refNorms.length,
      this.anchorRef + pendingTokens.length + ALIGNMENT_LOOKAHEAD,
    );
    const extension = isFinal ? extendedPhraseEnd(spoken, this.refForms, this.anchorRef, normalEnd) : null;
    const referenceEnd = extension ?? normalEnd;
    const references = this.refNorms.slice(this.anchorRef, referenceEnd);
    const written = this.refForms.slice(this.anchorRef, referenceEnd);
    const joinedWritten = written.slice(0, -1).map((word, j) => word + written[j + 1]);
    const contractions = written.slice(0, -1).map((word, j) => {
      const d = this.refDisplay[this.anchorRef + j];
      if (this.refDisplay[this.anchorRef + j + 1] !== d + 1 || /[.!?,;:]$/.test(this.tokenized.words[d])) return null;
      return contractedForm(word, written[j + 1]);
    });
    const exactEnd = lastPhraseEnd(spoken, written);
    const recoveredEnd = extension != null ? spoken.length - 1
      : isFinal ? lastNoisyPhraseEnd(spoken, written, exactEnd) : -1;
    const phraseEnd = Math.max(exactEnd, recoveredEnd);
    // In a corroborated span, let a match offset one dropped reference
    // position. This only chooses a path. Missing words stay skipped and
    // the extra credit is reversed before comparing native alternatives.
    const recoveryStart = extension != null ? spoken.length - 2 * ALIGNMENT_LOOKAHEAD : exactEnd + 1;
    const recoveryCredit = (i: number) => i >= recoveryStart && i <= recoveredEnd ? DELETION_COST : 0;
    const insertionCosts = spoken.map((_, i) => i <= phraseEnd ? ANCHORED_INSERTION_COST : INSERTION_COST);
    const rows = pendingTokens.length + 1;
    const columns = references.length + 1;
    const dp: DpCell[][] = Array.from({ length: rows }, () =>
      Array.from({ length: columns }, () => ({
        cost: Number.POSITIVE_INFINITY,
        previousI: -1,
        previousJ: -1,
        step: null,
      })),
    );
    dp[0][0].cost = 0;

    const update = (
      i: number,
      j: number,
      cost: number,
      previousI: number,
      previousJ: number,
      step: DpStep,
    ) => {
      const delta = cost - dp[i][j].cost;
      if (delta < -1e-9 || (Math.abs(delta) <= 1e-9 && step.kind === 'insert-pair')) {
        dp[i][j] = { cost, previousI, previousJ, step };
      }
    };

    for (let i = 0; i < rows; i++) {
      // "You [you know] draft" can otherwise align as "[You] you [know]
      // draft". Keep an inserted phrase together on a tie, without changing
      // the cost of matching a phrase that belongs in the passage.
      const insertedPair = i + 1 < pendingTokens.length &&
        fillerPair(pendingTokens[i], pendingTokens[i + 1]);
      // Keep the entire sound span of a split word (e.g. "deep sea" for
      // "deep-sea"), but never swallow a measured pause between its parts.
      const first = pendingTokens[i];
      const next = pendingTokens[i + 1];
      const adjacent = next && (next.startMs == null || first.endMs == null ||
        next.startMs - first.endMs < PAUSE_MIN_MS);
      const contraction = adjacent && !/[.!?,;:]$/.test(first.raw) ? contractedForm(first.norm, next.norm) : null;
      const joined = adjacent ? spoken[i] + spoken[i + 1] : null;
      const acronym = first ? compactInitials(first.raw) : '';
      const digits = first ? digitCode(first.raw) : '';
      const number = first && numberReadings(first.raw);
      const letters = first?.norm.length === 1 ? spokenInitials(pendingTokens, i) : '';
      const credit = recoveryCredit(i);
      for (let j = 0; j < columns; j++) {
        const cell = dp[i][j];
        if (!Number.isFinite(cell.cost)) continue;

        if (i < pendingTokens.length) {
          update(i + 1, j, cell.cost + insertionCosts[i], i, j, { kind: 'insert' });
        }
        if (insertedPair) {
          update(i + 2, j, cell.cost + insertionCosts[i] + insertionCosts[i + 1], i, j, { kind: 'insert-pair' });
        }
        if (j < references.length) {
          update(i, j + 1, cell.cost + DELETION_COST, i, j, { kind: 'delete' });
        }
        if (i < pendingTokens.length && j < references.length) {
          if (digits && j + digits.length <= written.length &&
              writtenDigits(this.tokenized, this.anchorRef + j, digits)) {
            update(i + 1, j + digits.length, cell.cost - credit, i, j,
              { kind: 'match', matchKind: 'exact', pair: 'written', width: digits.length });
          }
          const code = this.digitCodes[this.anchorRef + j];
          if (code && spokenDigits(pendingTokens, i, code)) {
            update(i + code.length, j + 1, cell.cost - credit, i, j,
              { kind: 'match', matchKind: 'exact', pair: 'spoken', width: code.length });
          }
          if (number) {
            const span = numberSpan(number, written, j);
            const display = this.refDisplay[this.anchorRef + j];
            if (span && this.refDisplay[this.anchorRef + j + span.width - 1] === display + span.width - 1 &&
                !this.tokenized.words.slice(display, display + span.width - 1).some(w => /[.!?,;:]$/.test(w))) {
              // A compact number confirms the quantity. It cannot tell
              // us whether the reader also said the optional “and”.
              const { width, connector } = span;
              update(i + 1, j + width, cell.cost + (connector ? DELETION_COST : 0) - credit, i, j,
                { kind: 'match', matchKind: 'exact', pair: 'written',
                  width: width - Number(!!connector), skipAt: connector });
            }
          }
          const writtenNumber = this.numbers[this.anchorRef + j];
          const span = writtenNumber && numberSpan(writtenNumber, spoken, i);
          if (span) {
            const end = i + span.width;
            const before = connected(i) && spoken[i - 1] !== written[j - 1] && continuesNumber(spoken[i - 1]);
            const after = connected(end) && spoken[end] !== written[j + 1] && (continuesNumber(spoken[end]) ||
              (spoken[end] === 'and' && connected(end + 1) && continuesNumber(spoken[end + 1])));
            if (!before && !after && continuous(i, end)) {
              update(end, j + 1, cell.cost - credit, i, j,
                { kind: 'match', matchKind: 'exact', pair: 'spoken', width: span.width });
            }
          }
          if (spoken[i][0] === '%') {
            const width = percentWidth(spoken[i], written, j);
            const display = this.refDisplay[this.anchorRef + j];
            if (width && this.refDisplay[this.anchorRef + j + width - 1] === display + width - 1 &&
                !this.tokenized.words.slice(display, display + width - 1).some(w => /[.!?,;:]$/.test(w))) {
              update(i + 1, j + width, cell.cost - credit, i, j, { kind: 'match', matchKind: 'exact', pair: 'written', width });
            }
          }
          if (written[j][0] === '%') {
            const width = percentWidth(written[j], spoken, i);
            if (width && continuous(i, i + width)) {
              update(i + width, j + 1, cell.cost - credit, i, j, { kind: 'match', matchKind: 'exact', pair: 'spoken', width });
            }
          }
          // Never glue another digit or word onto a complete quantity
          // ("70% five" is not "75%").
          if (contraction === references[j] || (!writtenNumber && written[j][0] !== '%' && joined === written[j])) {
            update(i + 2, j + 1, cell.cost - credit, i, j, { kind: 'match', matchKind: 'exact', pair: 'spoken' });
          }
          if ((!number && spoken[i][0] !== '%' && spoken[i] === joinedWritten[j]) || spoken[i] === contractions[j]) {
            update(i + 1, j + 2, cell.cost - credit, i, j, { kind: 'match', matchKind: 'exact', pair: 'written' });
          }
          // "We really are ready" can come back as "we're ready". Keep
          // the omitted word visible without losing both halves of the
          // contraction. Do not move a valid adjacent match across a gap.
          if (isFinal && first.norm.includes("'") && j + 2 < written.length &&
              contractions[j] !== first.norm && first.norm === contractedForm(written[j], written[j + 2]) &&
              ((i > 0 && spoken[i - 1] === written[j - 1]) ||
                (i + 1 < spoken.length && spoken[i + 1] === written[j + 3])) &&
              this.refDisplay[this.anchorRef + j + 2] === this.refDisplay[this.anchorRef + j] + 2 &&
              !/[.!?,;:]$/.test(this.tokenized.words[this.refDisplay[this.anchorRef + j]]) &&
              !/[.!?,;:]$/.test(this.tokenized.words[this.refDisplay[this.anchorRef + j + 1]])) {
            update(i + 1, j + 3, cell.cost + DELETION_COST - credit, i, j,
              { kind: 'match', matchKind: 'exact', pair: 'written', skipAt: 1 });
          }
          // Initialisms can arrive as one token on either side of the
          // alignment. Require every letter in order, without fuzzy joins.
          const spelled = this.spelled[this.anchorRef + j];
          if (acronym && spelled?.letters.startsWith(acronym)) {
            const skipAt = spelled.gap < acronym.length ? spelled.gap : 0;
            const end = j + acronym.length + Number(!!skipAt);
            if (end <= written.length && (!skipAt || isFinal)) {
              update(i + 1, end, cell.cost - credit + (skipAt ? DELETION_COST : 0), i, j,
                { kind: 'match', matchKind: 'exact', pair: 'written', width: acronym.length, skipAt });
            }
          }
          const compact = this.compact[this.anchorRef + j];
          if (compact && letters.startsWith(compact)) {
            update(i + compact.length, j + 1, cell.cost - credit, i, j,
              { kind: 'match', matchKind: 'exact', pair: 'spoken', width: compact.length });
          }
          // A real skip can bring two words together as a compound,
          // e.g. "sun and light" heard as "sunlight". Require both exact
          // outer anchors and an exact joined spelling within one sentence.
          if (isFinal && i > 0 && i + 1 < spoken.length && j > 0 && j + 3 < written.length &&
              spoken[i - 1] === written[j - 1] && spoken[i + 1] === written[j + 3] &&
              references[j].length >= 3 && references[j + 1].length <= 4 && references[j + 2].length >= 3 &&
              first.norm === references[j] + references[j + 2] && /^[a-z]+$/.test(first.norm) &&
              this.refDisplay[this.anchorRef + j + 2] <
                sentenceAt(this.tokenized, this.refDisplay[this.anchorRef + j]).end) {
            update(i + 1, j + 3, cell.cost + DELETION_COST - credit, i, j,
              { kind: 'match', matchKind: 'exact', pair: 'written', skipAt: 1 });
          }
          const comparison = spoken[i] === written[j]
            ? { cost: 0, kind: 'exact' as const }
            : nonExactCost(first, references[j], !isFinal && i === pendingTokens.length - 1);
          update(
            i + 1,
            j + 1,
            cell.cost + comparison.cost - (comparison.kind ? credit : 0),
            i,
            j,
            comparison.kind
              ? { kind: 'match', matchKind: comparison.kind }
              : { kind: 'substitute' },
          );
        }
      }
    }

    // Consume every transcript token, but never pay for trailing reference
    // deletions that do not help explain the audio.
    let endJ = 0;
    for (let j = 1; j < columns; j++) {
      if (dp[pendingTokens.length][j].cost < dp[pendingTokens.length][endJ].cost) {
        endJ = j;
      }
    }

    const last = pendingTokens.length - 1;
    if (isFinal && last >= 0 && referenceEnd === this.refNorms.length &&
        endJ + 2 === references.length && references[endJ].length <= 4 &&
        dp[last + 1][endJ].step?.kind === 'insert' &&
        dp[last][endJ + 1].step?.kind === 'delete' &&
        finalSpellingVariant(spoken[last], references[endJ + 1])) {
      // Check the two words immediately before the gap, including a
      // phrase already committed by a previous final recognition event.
      const anchored = [1, 2].every(offset => {
        const ref = this.anchorRef + endJ - offset;
        const prior = this.timeline[ref];
        const heard = last >= offset ? spoken[last - offset]
          : prior?.matchKind === 'exact' ? prior.heardNorm : undefined;
        return heard && heard !== spoken[last] && heard === this.refNorms[ref];
      });
      const before = last > 0 ? pendingTokens[last - 1].endMs
        : this.timeline[this.anchorRef - 1]?.endMsInSegment;
      const start = pendingTokens[last].startMs;
      if (anchored && (before == null || start == null || (start >= before && start - before < PAUSE_MIN_MS))) {
        endJ += 2;
      }
    }

    // At Stop an independently located, literal ending can be cheaper
    // to discard than to reach across a long skip. Inspect the complete
    // path in that case. The caller verifies every word and timestamp.
    if (requireEnd) endJ = references.length;

    const steps: { step: DpStep; tokenIndex: number; refIndex: number }[] = [];
    let i = pendingTokens.length;
    let j = endJ;
    while (i > 0 || j > 0) {
      const cell = dp[i][j];
      if (!cell.step) break;
      steps.push({
        step: cell.step,
        tokenIndex: cell.previousI,
        refIndex: cell.previousJ,
      });
      i = cell.previousI;
      j = cell.previousJ;
    }
    steps.reverse();

    const matches: AlignmentMatch[] = [];
    const skippedRefs: number[] = [];
    const insertionRuns: AlignmentInsertion[][] = [];
    let currentInsertionRun: AlignmentInsertion[] | null = null;
    let lastMatch: number | null = null;
    let provisionalRef: number | null = null;
    let partialFraction = 0;
    let exactMatchCount = 0;
    let cost = dp[pendingTokens.length][endJ].cost;

    const addInsertion = (index: number, substitutionMatchableIndex?: number) => {
      if (!currentInsertionRun) {
        currentInsertionRun = [];
        insertionRuns.push(currentInsertionRun);
      }
      const substitution = substitutionMatchableIndex != null;
      currentInsertionRun.push({
        token: pendingTokens[index], afterRef: lastMatch ?? this.lastCommittedMatch,
        substitution, substitutionMatchableIndex,
        cost: substitution ? SUBSTITUTION_COST : insertionCosts[index],
      });
    };

    for (const entry of steps) {
      const absoluteRef = this.anchorRef + entry.refIndex;
      // Preserve the alignment and frontier. Only the credit for this
      // attempt changes, even at the very end of the recording.
      if (isFinal && entry.step.kind === 'match' && entry.step.matchKind === 'fuzzy' &&
          heardOtherMember(this.tokenized, this.refDisplay[absoluteRef], spoken, entry.tokenIndex,
            pendingTokens[entry.tokenIndex].confidence)) {
        entry.step = { kind: 'substitute' };
      }
      switch (entry.step.kind) {
        case 'match': {
          cost += recoveryCredit(entry.tokenIndex);
          const first = pendingTokens[entry.tokenIndex];
          const width = entry.step.width ?? 2;
          const token = entry.step.pair === 'spoken'
            ? { ...first, endMs: pendingTokens[entry.tokenIndex + width - 1].endMs,
                confidence: entry.step.width ? undefined : first.confidence }
            : first;
          const matchKind = entry.step.matchKind;
          // A recognizer can attach a hesitation to the following word
          // ("umhistoric"). Only split a literal prefix from a complete
          // passage word with both neighbours in place. The token's full
          // timing stays on the match. There is no separate sound boundary.
          if (isFinal && matchKind === 'fuzzy' && !entry.step.pair) {
            const ref = references[entry.refIndex];
            const prefix = first.norm.slice(0, -ref.length);
            if (ref.length >= 4 && /^(um+|uh+|uhm)$/.test(prefix) && first.norm.endsWith(ref) &&
                entry.tokenIndex > 0 && entry.tokenIndex + 1 < spoken.length &&
                spoken[entry.tokenIndex - 1] === written[entry.refIndex - 1] &&
                spoken[entry.tokenIndex + 1] === written[entry.refIndex + 1] &&
                lastMatch === absoluteRef - 1 && FILLER_UNIGRAMS.has(prefix)) {
              insertionRuns.push([{
                token: { raw: prefix, norm: prefix, startMs: first.startMs, endMs: first.startMs },
                afterRef: lastMatch, substitution: false, cost: 0,
              }]);
            }
          }
          if (entry.step.pair === 'written') {
            // Interpolate the one span over the letters or words actually
            // heard. An intervening skipped word gets no share of the time.
            const gap = entry.step.skipAt;
            if (gap) skippedRefs.push(absoluteRef + gap);
            lastMatch = absoluteRef + width - 1 + Number(!!gap);
            const time = (k: number) => token.startMs != null && token.endMs != null
              ? token.startMs + (token.endMs - token.startMs) * k / width : null;
            for (let k = 0; k < width; k++) {
              const part = { ...token, startMs: time(k), endMs: time(k + 1) };
              if (entry.step.width) part.confidence = undefined;
              matches.push({ token: part, refIdx: absoluteRef + k + (gap && k >= gap ? 1 : 0), kind: matchKind });
            }
            exactMatchCount += width - 1;
          } else {
            matches.push({ token, refIdx: absoluteRef, kind: matchKind });
            lastMatch = absoluteRef;
          }
          provisionalRef = lastMatch;
          currentInsertionRun = null;
          if (matchKind === 'exact') exactMatchCount++;
          if (matchKind === 'prefix') {
            partialFraction = Math.max(
              0.15,
              Math.min(0.92, token.norm.length / Math.max(this.refNorms[absoluteRef].length, 1)),
            );
          } else {
            partialFraction = 0.82;
          }
          break;
        }
        case 'substitute': {
          skippedRefs.push(absoluteRef);
          provisionalRef = absoluteRef;
          partialFraction = 0.58;
          addInsertion(entry.tokenIndex, absoluteRef);
          break;
        }
        case 'insert':
        case 'insert-pair':
          addInsertion(entry.tokenIndex);
          if (entry.step.kind === 'insert-pair') {
            addInsertion(entry.tokenIndex + 1);
          }
          break;
        case 'delete':
          skippedRefs.push(absoluteRef);
          currentInsertionRun = null;
          break;
      }
    }

    return {
      matches,
      skippedRefs,
      insertionRuns,
      refPos: this.anchorRef + endJ,
      lastMatch,
      provisionalRef,
      fullMatchCount: matches.filter((match) => match.kind !== 'prefix').length,
      exactMatchCount,
      partialFraction,
      cost,
    };
  }

  /**
   * Score a recognizer alternative without changing alignment state. Higher is
   * better. Exact reference progress dominates raw recognizer confidence.
   */
  scoreEvent(event: AlignerEvent, confidence = 0): number {
    const tokens = tokenizeTranscript(event.transcript, event.segments);
    const alignment = this.alignPending(tokens, event.isFinal);

    // An inserted hesitation is compatible with a correct reading. Charging
    // both edit cost and an insertion penalty here would always select "we
    // agree" over an equally timed, more confident "we um agree". Let native
    // evidence break that tie. A missing/replaced reference still costs us.
    let insertionCount = 0;
    let cost = alignment.cost;
    for (const run of alignment.insertionRuns) {
      for (let i = 0; i < run.length;) {
        const width = fillerWidth(run, i);
        if (width && !run[i].substitution && (width === 1 || !run[i + 1].substitution)) {
          cost -= run[i].cost + (width === 2 ? run[i + 1].cost : 0);
        } else {
          insertionCount += width || 1;
        }
        i += width || 1;
      }
    }
    return (
      alignment.exactMatchCount * 4 +
      (alignment.fullMatchCount - alignment.exactMatchCount) * 2.1 -
      alignment.skippedRefs.length * 0.7 -
      insertionCount * 1.1 -
      cost * 0.35 +
      Math.max(0, confidence) * 0.25
    );
  }

  /** An alternative can support an extra sound without replacing a timed
   * transcript. Require the two actual tokens to anchor one unique boundary
   * in this final result. A cumulative callback cannot revisit old matches. */
  private commitHesitations(
    event: Pick<AlignerEvent, 'hesitations' | 'atActiveMs'>, tokens: Token[], matches: AlignmentMatch[],
  ) {
    for (const { index, form } of event.hesitations ?? []) {
      const left = tokens[index - 1];
      const right = tokens[index];
      if (!left || !right) continue;
      const at = matches.findIndex(m => m.token === left && m.kind === 'exact');
      const next = matches[at + 1];
      if (at < 0 || next?.token !== right || next.kind !== 'exact') continue;
      const j = matches[at].refIdx;
      // A recognizer may format “three” as “3”. Check uniqueness in
      // the same spoken forms that established the two exact matches.
      const before = this.refForms[j];
      const after = this.refForms[j + 1];
      if (next.refIdx !== j + 1) continue;
      if (before === after) {
        // An immediate repetition can surround a genuine hesitation.
        // Locate both copies between two other independently matched words.
        const prior = matches[at - 1];
        const following = matches[at + 2];
        if (prior?.token !== tokens[index - 2] || prior?.kind !== 'exact' || prior.refIdx !== j - 1 ||
            following?.token !== tokens[index + 1] || following?.kind !== 'exact' || following.refIdx !== j + 2 ||
            this.refForms[j - 1] === before || this.refForms[j + 2] === after) continue;
      }
      if (this.refForms.some((word, i) => i !== j && word === before && this.refForms[i + 1] === after)) continue;
      if (this.committedInsertions.some(i => i.afterMatchableIndex === j ||
          (i.filler && Math.abs(i.afterMatchableIndex - j) <= 1))) continue;

      // Event matching consumes insertions in passage order.
      const later = this.committedInsertions.findIndex(i => i.afterMatchableIndex > j);
      this.committedInsertions.splice(later < 0 ? this.committedInsertions.length : later, 0, {
        norm: form, raw: form, segmentIndex: this.segmentIndex, afterMatchableIndex: j,
        atActiveMs: event.atActiveMs, endMsInSegment: null, alternativeOnly: true,
        filler: true, discourseMarker: false,
      });
      this.fillerCount++;
    }
  }

  handleEvent(event: AlignerEvent): void {
    this.applyEvent(event, false);
  }

  private applyEvent(event: AlignerEvent, requireEnd: boolean): void {
    const tokens = tokenizeTranscript(event.transcript, event.segments);
    const alignment = this.alignPending(tokens, event.isFinal, requireEnd);

    if (event.isFinal) {
      // Compare at the same passage position, not the same transcript
      // offset. A different choice can add or remove earlier words.
      const top = event.nativeTop;
      const nativeTokens = top && tokenizeTranscript(top.transcript, top.segments);
      this.rememberFinal(event, tokens, nativeTokens);
      const first = nativeTokens && this.alignPending(nativeTokens, true);
      const extension = nativeTokens && weakExtension(nativeTokens, tokens);
      const original = first && new Map(first.matches.map(m => [m.refIdx, m.token.norm]));
      const replacements = new Map<number, string>();
      // Only attach alternatives between the actual two tokens matched
      // on either side. Never use the index as a passage position.
      let options: Map<Token, string[]> | undefined;
      if (event.wordAlternatives?.size) {
        options = new Map();
        const refs = new Map(alignment.matches.filter(m => m.kind === 'exact').map(m => [m.token, m.refIdx]));
        for (const [i, variants] of event.wordAlternatives) {
          const left = refs.get(tokens[i - 1]);
          if (left == null || refs.get(tokens[i + 1]) !== left + 2 ||
              variants.includes(this.refNorms[left + 1])) continue;
          options.set(tokens[i], variants);
        }
      }
      for (const run of first?.insertionRuns ?? []) {
        // An isolated replacement has a known position. Don't guess
        // which word of an aside or a repeated phrase occupied that slot.
        const index = run[0]?.substitutionMatchableIndex;
        if (run.length === 1 && index != null) replacements.set(index, run[0].token.norm);
      }
      for (const m of alignment.matches) {
        if (m.kind === 'prefix') continue; // never commit a prefix guess
        if (this.committed[m.refIdx] !== 'matched') {
          this.committed[m.refIdx] = 'matched';
          this.committedMatched++;
        }
        const native = original?.get(m.refIdx) ?? replacements.get(m.refIdx);
        const alternatives = m.kind === 'fuzzy' && options?.get(m.token);
        this.timeline[m.refIdx] = {
          matchableIndex: m.refIdx,
          displayIndex: this.refDisplay[m.refIdx],
          matchKind: m.kind,
          heardNorm: m.token.norm,
          ...(alternatives ? { alternatives } : {}),
          ...(original && original.get(m.refIdx) !== m.token.norm ? { alternativeOnly: true } : {}),
          ...(extension === m.token && (m.kind === 'fuzzy' || m.token.endMs === nativeTokens?.at(-1)?.endMs)
            ? { unconfirmedExtension: true } : {}),
          ...(native && native !== m.token.norm && m.kind === 'exact' ? { firstChoiceNorm: native } : {}),
          ...(m.token.confidence != null ? { confidence: m.token.confidence } : {}),
          segmentIndex: this.segmentIndex,
          startMsInSegment: m.token.startMs,
          endMsInSegment: m.token.endMs,
          atActiveMs: event.atActiveMs,
        };
      }
      for (const s of alignment.skippedRefs) {
        if (this.committed[s] === 'unspoken') this.committed[s] = 'skipped';
      }
      for (const run of alignment.insertionRuns) {
        // Filler detection: greedy bigrams first, then unigrams.
        let i = 0;
        const fillerAt = new Array<boolean>(run.length).fill(false);
        while (i < run.length) {
          const width = fillerWidth(run, i);
          if (width) {
            this.fillerCount++;
            fillerAt.fill(true, i, i + width);
          }
          i += width || 1;
        }
        run.forEach((entry, j) => {
          // "Right" for "light" is a spoken attempt. Only an additional
          // word can be a discourse marker in a passage.
          const discourseMarker = !entry.substitution && !fillerAt[j] && DISCOURSE_MARKERS.has(entry.token.norm);
          if (discourseMarker) this.discourseMarkerCount++;
          const alternatives = entry.substitution && run.length === 1 && options?.get(entry.token);
          const position = entry.substitutionMatchableIndex;
          const firstChoiceReplacement = position != null && run.length === 1 &&
            (!first || replacements.get(position) === entry.token.norm);
          this.committedInsertions.push({
            norm: entry.token.norm,
            raw: entry.token.raw,
            ...(firstChoiceReplacement ? { firstChoiceReplacement: true } : {}),
            ...(alternatives ? { alternatives } : {}),
            ...(entry.token.confidence != null ? { confidence: entry.token.confidence } : {}),
            segmentIndex: this.segmentIndex,
            startMsInSegment: entry.token.startMs,
            endMsInSegment: entry.token.endMs,
            atActiveMs: event.atActiveMs,
            afterMatchableIndex: entry.afterRef,
            substitution: entry.substitution,
            substitutionMatchableIndex: entry.substitutionMatchableIndex,
            filler: fillerAt[j],
            discourseMarker,
          });
        });
      }
      if (event.hesitations?.length) this.commitHesitations(event, tokens, alignment.matches);
      this.anchorRef = alignment.refPos;
      if (tokens.length) this.anchorTokens = tokens;
      if (alignment.lastMatch != null) this.lastCommittedMatch = alignment.lastMatch;
      this.pending = { ...EMPTY_PENDING, refPos: alignment.refPos };
      this.interim = false;
    } else {
      this.pending = {
        matchedRefs: alignment.matches.reduce<number[]>((refs, match) => {
          if (match.kind !== 'prefix') refs.push(match.refIdx);
          return refs;
        }, []),
        skippedRefs: alignment.skippedRefs,
        refPos: alignment.refPos,
        lastMatch: alignment.lastMatch,
        provisionalRef: alignment.provisionalRef,
        fullMatchCount: alignment.fullMatchCount,
        partialFraction: alignment.partialFraction,
      };
      this.interim = true;
    }
  }

  private rememberFinal(event: AlignerEvent, tokens: Token[], nativeTokens?: Token[]): void {
    const saved = this.finalTokens;
    if (!saved) return;
    if (!tokens.length) {
      if (nativeTokens?.length) this.finalNative = null;
      return;
    }
    const start = this.pendingStart(tokens);
    this.cumulativeFinal ||= start > 0;
    // A cumulative alternative might revise evidence already committed.
    // Do not replace reranked results or merge clocks across interruptions.
    if ((this.cumulativeFinal && (event.nativeTop || saved.some(t => t.reranked) ||
        this.finalAlternatives.size || this.finalHesitations.size ||
        event.wordAlternatives?.size || event.hesitations?.length)) ||
        (start > 0 && (start !== this.anchorTokens.length || this.anchorTokens.some((t, i) =>
          t.norm !== tokens[i].norm || t.startMs !== tokens[i].startMs || t.endMs !== tokens[i].endMs ||
          t.confidence !== tokens[i].confidence)))) {
      this.finalTokens = null;
      return;
    }
    const boundary = saved.length;
    if (!appendFinal(saved, event.transcript, tokens, start, !!event.nativeTop)) {
      this.finalTokens = null;
      return;
    }
    if (saved.length === boundary) return;
    if (this.finalNative !== null && (nativeTokens || this.finalNative)) {
      const first = this.finalNative ?? saved.slice(0, boundary);
      const at = first.length;
      const valid = appendFinal(first, event.nativeTop?.transcript ?? event.transcript, nativeTokens ?? tokens, 0, false);
      // The alternative may use different word boundaries, but the two
      // hypotheses must actually describe the same stretch of audio.
      this.finalNative = valid && first.length > at && first[at].startMs < saved.at(-1)!.endMs &&
        first.at(-1)!.endMs > saved[boundary].startMs ? first : null;
    }
    if (boundary) this.finalBoundaries.push(boundary);
    // Alternative offsets refer to normalized tokens in this phrase, even
    // when one of the anchors is in the previous or next callback.
    for (const [i, readings] of event.wordAlternatives ?? []) this.finalAlternatives.set(boundary + i, readings);
    for (const { index, form, timedSplit } of event.hesitations ?? []) {
      const slot = boundary + index;
      const old = this.finalHesitations.get(slot);
      if ((old && old.form !== form) || this.finalHesitations.has(slot - 1) || this.finalHesitations.has(slot + 1)) {
        this.finalTokens = null;
        return;
      }
      this.finalHesitations.set(slot, { index: slot, form, timedSplit: old?.timedSplit ?? timedSplit });
    }
  }

  // A repeated first word ("you know you had") can leave the last two
  // words of the repeat as unrelated extras until a later phrase arrives.
  private hasSplitExtra(tokens: TimedToken[]): boolean {
    const lastBoundary = this.finalBoundaries.at(-1)!;
    for (let i = 0; i < lastBoundary; i++) {
      const repeated = tokens[i + 2];
      if (repeated?.norm === tokens[i].norm && repeated.startMs - tokens[i + 1].endMs < PAUSE_MIN_MS &&
          fillerPair(tokens[i], tokens[i + 1])) return true;
    }
    // Also check pairs crossing a boundary or ending near it, including
    // immediate repeats that look like a jump ("gazed ... and gazed").
    return this.finalBoundaries.some(boundary => {
      for (let i = Math.max(0, boundary - 3); i < boundary; i++) {
        const left = tokens[i], right = tokens[i + 1];
        if (fillerPair(left, right) ||
            (left.norm === right.norm && right.startMs - left.endMs < PAUSE_MIN_MS)) return true;
      }
      return false;
    });
  }

  // In "coat and | coat" the first update cannot tell whether the
  // fuzzy match is the other drill word. Wait for a complete timed pair.
  private splitContrasts(tokens: TimedToken[]): Set<number> {
    const spoken = tokens.map(t => t.norm);
    const positions = new Set<number>();
    for (const boundary of this.finalBoundaries) {
      for (const i of [boundary - 2, boundary - 1]) {
        const left = tokens[i], right = tokens[i + 2];
        if (!left || !right || left.norm !== right.norm ||
            sentenceAt(this.tokenized, this.refDisplay[i]).start !== this.refDisplay[i] ||
            tokens[i + 1].startMs - left.endMs >= PAUSE_MIN_MS ||
            right.startMs - tokens[i + 1].endMs >= PAUSE_MIN_MS) continue;
        for (const j of [i, i + 2]) {
          if (spoken[j] !== this.refNorms[j] &&
              heardOtherMember(this.tokenized, this.refDisplay[j], spoken, j, tokens[j].confidence)) {
            positions.add(j);
          }
        }
      }
    }
    return positions;
  }

  // A recognizer may finalize each word after a skip separately. None
  // alone can cross the gap. Only reclaim literal extras with a close,
  // exact neighbour. Keep all earlier matches and real replacements.
  private recoversPhrase(joined: PassageAligner, boundaryHesitation: boolean): boolean {
    const newHesitation = boundaryHesitation && joined.fillerCount > this.fillerCount &&
      joined.committedInsertions.filter(t => t.alternativeOnly).length >
      this.committedInsertions.filter(t => t.alternativeOnly).length;
    if (joined.matchedCount <= this.matchedCount && !newHesitation) return false;
    const available = new Map(this.committedInsertions.filter(t => !t.substitution && !t.filler)
      .map(t => [t.startMsInSegment, t]));
    for (const [i, prior] of this.timeline.entries()) {
      const hit = joined.timeline[i];
      if (prior) {
        if (!sameMatch(prior, hit)) return false;
      } else if (hit) {
        const word = available.get(hit.startMsInSegment);
        if (!word || hit.matchKind !== 'exact' || spokenToken(word) !== this.refForms[i] ||
            word.norm !== hit.heardNorm || word.endMsInSegment !== hit.endMsInSegment) return false;
        const left = joined.timeline[i - 1], right = joined.timeline[i + 1];
        if (!(left?.matchKind === 'exact' && hit.startMsInSegment! - left.endMsInSegment! < PAUSE_MIN_MS) &&
            !(right?.matchKind === 'exact' && right.startMsInSegment! - hit.endMsInSegment! < PAUSE_MIN_MS)) return false;
      }
    }
    return this.committedInsertions.every(t => !(t.substitution || t.filler) || joined.committedInsertions.some(s =>
      s.norm === t.norm && s.substitutionMatchableIndex === t.substitutionMatchableIndex &&
      s.filler === t.filler && s.startMsInSegment === t.startMsInSegment &&
      (!t.alternativeOnly || (s.alternativeOnly && s.afterMatchableIndex === t.afterMatchableIndex))));
  }

  private recoverAfterGap(joined: PassageAligner, tokens: TimedToken[]): PassageAligner | null {
    if (joined.matchedCount < this.matchedCount + 2 ||
        this.fillerCount !== joined.fillerCount || this.discourseMarkerCount || joined.discourseMarkerCount ||
        tokens.some((t, i) => i && t.startMs - tokens[i - 1].endMs >= PAUSE_MIN_MS)) return null;
    // A cumulative final can repeat the complete reading unchanged.
    // rememberFinal has checked every prior word, time and confidence.
    // Only restore a gap around one separate attempt if the final
    // contains the whole reading and confirms both phrases on its own.
    if (this.cumulativeFinal) {
      return this.anchorTokens.length === tokens.length ? this.recoverAroundAttempt(joined, tokens) : null;
    }
    if (this.rejoinsAfterGap(joined, tokens)) return joined;
    return this.recoverAroundAttempt(joined, tokens) ?? this.recoverRepeatedAnchor(joined, tokens);
  }

  // A late "before" can attach to the first occurrence and strand the
  // words leading up to it. Move just the last match, at its original
  // time, if an independent earlier phrase also locates the gap.
  private recoverRepeatedAnchor(joined: PassageAligner, tokens: TimedToken[]): PassageAligner | null {
    const start = this.lastCommittedMatch;
    const prior = this.timeline[start];
    if (start < 2 || prior?.matchKind !== 'exact' || joined.timeline[start] ||
        this.timeline[start - 1]?.matchKind !== 'exact' || this.timeline[start - 2]?.matchKind !== 'exact' ||
        this.fillerCount || this.finalHesitations.size ||
        // Formatted dates and fractions can stand for several words.
        // Do not infer a skip across those unassigned timestamps.
        this.committedInsertions.some(t => t.substitution || t.afterMatchableIndex < start - 1 ||
          (t.afterMatchableIndex < start && /\d/.test(t.raw))) ||
        !this.timeline.slice(0, start).every((w, k) => !w || sameMatch(w, joined.timeline[k]))) return null;
    const end = joined.timeline.findIndex((hit, k) => k > start && hit);
    const later = joined.timeline.findIndex(hit => sameMatch(prior, hit));
    if (end < start + 2 || end - start > ALIGNMENT_LOOKAHEAD || later < end + 2 ||
        this.refForms[start] === this.refForms[end] || this.refForms[start - 1] === this.refForms[end - 1]) return null;
    const confirmed = joined.confirmedWords(tokens, 'resume');
    if (![later - 2, later - 1, later].some(k => k >= end &&
        confirmed.has(k) && confirmed.has(k + 1) && confirmed.has(k + 2))) return null;

    // Keep any ending the ordinary scoring pass could already recover.
    // No other match may be displaced, even one found only at Stop.
    const baseline = this.recoverLiteralPhrases(tokens).recoverEnding(tokens);
    if (baseline.timeline.slice(start + 1, later + 1).some(Boolean)) return null;
    const copy = baseline.copyForScoring();
    copy.timeline[start] = null;
    copy.timeline[later] = { ...prior, matchableIndex: later, displayIndex: this.refDisplay[later] };
    copy.committed.fill('skipped', start, later);
    copy.committed[later] = 'matched';
    copy.lastCommittedMatch = Math.max(later, copy.lastCommittedMatch);
    copy.anchorRef = Math.max(later + 1, copy.anchorRef);
    for (const t of baseline.committedInsertions) {
      copy.committedInsertions.push(t.afterMatchableIndex === start ? { ...t, afterMatchableIndex: later } : t);
    }
    const scored = copy.recoverLiteralPhrases(tokens);
    if (scored.matchedCount < this.matchedCount + 4 || scored.timeline.slice(start, end).some(Boolean)) return null;
    let earlierPair = false;
    for (let k = end; k < scored.timeline.length; k++) {
      const hit = scored.timeline[k];
      if (!hit) continue;
      if (!sameMatch(hit, joined.timeline[k])) return null;
      if (k + 1 < later && scored.timeline[k + 1] && confirmed.has(k) && confirmed.has(k + 1) &&
          (this.refForms[k].length >= 4 || this.refForms[k + 1].length >= 4)) earlierPair = true;
    }
    return earlierPair ? scored : null;
  }

  // A short final can put “at” inside a skip before we hear the rest
  // of “time at which”. Look for two independent phrases in the ordinary
  // whole reading, starting immediately after that gap.
  private rejoinsAfterGap(joined: PassageAligner, tokens: TimedToken[]): boolean {
    const end = joined.timeline.findIndex((hit, i) => hit && !this.timeline[i]);
    if (end < 4) return false;
    let start = end;
    while (start && !joined.timeline[start - 1]) start--;
    if (start < 2 || end - start < 2 || end - start > ALIGNMENT_LOOKAHEAD ||
        !this.timeline.slice(start, end).some(Boolean) ||
        this.refForms[start - 1] === this.refForms[end - 1] || this.refForms[start] === this.refForms[end]) return false;
    const before = joined.timeline[start - 1]!;
    const first = tokens.findIndex(t => t.startMs === joined.timeline[end]!.startMsInSegment);
    if (before.matchKind !== 'exact' || joined.timeline[start - 2]?.matchKind !== 'exact' ||
        first < 2 || tokens[first - 1].endMs !== before.endMsInSegment) return false;
    const anchors = joined.confirmedWords(tokens, 'resume');
    // "On the narrow" needs the third word to locate the first two.
    // Do not count that same word towards the second phrase.
    const shortStart = this.refForms[end].length < 4 && this.refForms[end + 1]?.length < 4;
    const next = end + (shortStart ? 3 : 2);
    if (!anchors.has(end) || !anchors.has(end + 1) ||
        ![...anchors].some(i => i >= next && anchors.has(i + 1) &&
          (this.refForms[i].length >= 4 || this.refForms[i + 1].length >= 4))) return false;
    // A lone hesitation can survive the correction if both phrases
    // locate it independently and it is the same timed sound.
    if (this.fillerCount) {
      const [sound] = joined.committedInsertions;
      const after = sound?.afterMatchableIndex;
      if (joined.committedInsertions.length !== 1 || !sound.filler || sound.alternativeOnly ||
          after < end + 1 || !anchors.has(after) || !anchors.has(after + 1) ||
          !this.committedInsertions.some(t => t.filler && !t.alternativeOnly && t.norm === sound.norm &&
            t.startMsInSegment === sound.startMsInSegment && t.endMsInSegment === sound.endMsInSegment)) return false;
    }

    // Every displaced word must belong to a confirmed pair at its own
    // time. Require literal new matches and preserve all unrelated ones.
    for (const [i, prior] of this.timeline.entries()) {
      const hit = joined.timeline[i];
      if (prior && i >= start && i < end) {
        if (!joined.timeline.some((t, j) => j >= end && anchors.has(j) &&
            t?.startMsInSegment === prior.startMsInSegment && t?.endMsInSegment === prior.endMsInSegment)) return false;
      } else if (prior) {
        if (!sameMatch(prior, hit)) return false;
      } else if (hit && (hit.matchKind !== 'exact' || !tokens.some(t => t.startMs === hit.startMsInSegment &&
          t.endMs === hit.endMsInSegment && spokenToken(t) === this.refForms[i]))) return false;
    }
    return joined.committedInsertions.every(t => this.committedInsertions.some(u =>
      u.norm === t.norm && u.startMsInSegment === t.startMsInSegment && u.endMsInSegment === t.endMsInSegment &&
      (u.substitutionMatchableIndex === t.substitutionMatchableIndex || u.afterMatchableIndex >= start - 1)));
  }

  // A misplaced short word can also pull later matches back into the
  // wrong phrase. Resolve the complete reading only when one bounded
  // skip and a separate attempt explain every timestamp through the end.
  private recoverAroundAttempt(joined: PassageAligner, tokens: TimedToken[]): PassageAligner | null {
    const gap = this.totalMatchable - tokens.length;
    if (gap < 2 || gap > ALIGNMENT_LOOKAHEAD || tokens.length < this.matchedCount + 3 ||
        this.fillerCount || joined.committedInsertions.length > 1) return null;

    const words = tokens.map(spokenToken);
    const start = words.findIndex((w, i) => w !== this.refForms[i]);
    const end = start + gap;
    if (start < 2 || words[start - 1] === this.refForms[end - 1]) return null;
    // Repeating the same word inside the gap could mean the reader
    // skipped two shorter phrases with one spoken word between them.
    if (this.cumulativeFinal && this.refForms.slice(start, end).includes(words[start])) return null;
    const at = words.findIndex((w, i) => i >= start && w !== this.refForms[i + gap]);
    const index = at + gap;
    if (at < start + 2 || at + 2 >= words.length || this.timeline[index] ||
        words[at] === words[at - 1] || words[at] === words[at + 1]) return null;
    const spoken = tokens[at];
    if (spoken.confidence == null || !(spoken.confidence > 0 && spoken.confidence <= 1)) return null;
    const uncertain = spoken.confidence < 0.75;
    // If the first difference could itself be the changed word and
    // the skip could come later, neither interpretation is unique. An
    // uncertain word cannot resolve that ambiguity on its own.
    const ambiguous = words.slice(start + 1, at).every((w, k) => w === this.refForms[start + 1 + k]);
    if (ambiguous && (uncertain || words[at] === this.refForms[at])) return null;
    const attempt = this.committedInsertions.find(t => t.startMsInSegment === spoken.startMs &&
      t.endMsInSegment === spoken.endMs && t.norm === spoken.norm);
    if (!attempt) return null;

    const confirmed = joined.confirmedWords(tokens, 'resume');
    // In “are we to know”, the first distinctive pair can occur a
    // little later. Only bridge literal, confident short words before
    // that pair. The disputed word cannot help locate this opening.
    let first = end;
    while (!confirmed.has(first) || !confirmed.has(first + 1)) {
      const t = tokens[first - gap];
      if (uncertain || ambiguous || first - end >= 3 || first + 2 >= index ||
          t.norm.length > 3 || t.confidence == null || !(t.confidence >= 0.75 && t.confidence <= 1)) return null;
      first++;
    }
    if (![...confirmed].some(i => i > index && confirmed.has(i + 1) &&
        (this.refForms[i].length >= 4 || this.refForms[i + 1].length >= 4))) return null;
    // Two independently timed phrases can locate the surrounding words
    // without identifying the sound between them. Leave it unassigned.
    if (uncertain && (attempt.substitution ||
        ![index - 2, index - 1, index + 1, index + 2].every(i => confirmed.has(i)))) return null;
    const positions = new Map<number, number>();
    for (const [i, t] of tokens.entries()) {
      if (i === at) continue;
      const j = i < start ? i : i + gap;
      const hit = joined.timeline[j];
      if (hit?.matchKind !== 'exact' || words[i] !== this.refForms[j] || hit.heardNorm !== t.norm ||
          hit.startMsInSegment !== t.startMs || hit.endMsInSegment !== t.endMs) return null;
      if (i < start && this.timeline[i]?.startMsInSegment !== t.startMs) return null;
      positions.set(t.startMs, j);
    }
    for (const [i, prior] of this.timeline.entries()) {
      if (!prior) continue;
      if (prior.startMsInSegment == null) return null;
      const j = positions.get(prior.startMsInSegment);
      if (j == null || joined.timeline[j]?.endMsInSegment !== prior.endMsInSegment ||
          (i !== j && (j < i || !confirmed.has(j)))) return null;
    }

    // Keep the original attempt for pace and assessment. Even if the
    // spelling is close, it cannot earn new credit from the correction.
    const hit = joined.timeline[index];
    if (!hit) {
      const [replacement] = joined.committedInsertions;
      if (replacement?.substitutionMatchableIndex !== index || replacement.startMsInSegment !== spoken.startMs ||
          replacement.endMsInSegment !== spoken.endMs) return null;
      if (!uncertain) return joined;
    } else if (hit.matchKind !== 'fuzzy' || hit.startMsInSegment !== spoken.startMs ||
        hit.endMsInSegment !== spoken.endMs || joined.committedInsertions.length) return null;
    const recovered = joined.copyForScoring();
    if (hit) {
      recovered.timeline[index] = null;
      recovered.committed[index] = 'skipped';
      recovered.committedMatched--;
    }
    const extra = { ...attempt, afterMatchableIndex: index - 1 };
    recovered.committedInsertions.push(uncertain ? extra : {
      ...extra, substitution: true, substitutionMatchableIndex: index,
      firstChoiceReplacement: true, alternatives: hit?.alternatives,
    });
    return recovered;
  }

  // A short final update can match the first word after a skip to an
  // earlier, similar word. Only undo that decision when the complete
  // transcript fits literally around one uniquely located gap.
  private singleGapStart(tokens: TimedToken[]): number | null {
    const gap = this.totalMatchable - tokens.length;
    if (gap < 2 || gap > ALIGNMENT_LOOKAHEAD || tokens.length < this.matchedCount) return null;
    const start = tokens.findIndex((t, i) => spokenToken(t) !== this.refForms[i]);
    // With no preceding anchor, require the entire remaining text at
    // its own times. An earlier occurrence of the first word could mean
    // the reader stopped early instead of skipping the opening.
    if (start === 0) {
      if (tokens.length < 4 || this.fillerCount || this.discourseMarkerCount || this.finalHesitations.size ||
          (tokens.length === this.matchedCount && !this.timeline.slice(0, gap).some(Boolean)) ||
          this.refForms.slice(0, gap).includes(spokenToken(tokens[0]))) return null;
      // A weak last word cannot establish the location of the reader.
      // Use the preceding phrase alone and preserve the last verdict.
      const last = tokens.length - 1;
      const uncertain = (tokens[last].confidence ?? 0) < 0.75;
      const literal = tokens.every((t, i) => !t.reranked && t.confidence != null &&
        t.confidence > 0 && t.confidence <= 1 &&
        t.norm === this.refNorms[i + gap] && spokenToken(t) === this.refForms[i + gap] &&
        (!i || t.startMs - tokens[i - 1].endMs < PAUSE_MIN_MS));
      return literal && (!uncertain || last >= 4) && this.clearEnding(tokens, 0, uncertain ? 1 : 0) ? 0 : null;
    }
    // The first mismatch fixes the latest possible start. The preceding
    // word must differ from the last missing word, or an earlier start
    // would explain the exact same reading.
    if (start < 2 || tokens.length - start < 3 ||
        spokenToken(tokens[start - 1]) === this.refForms[start + gap - 1]) return null;
    for (let i = start; i < tokens.length; i++) {
      if (spokenToken(tokens[i]) !== this.refForms[i + gap] ||
          tokens[i].startMs - tokens[i - 1].endMs >= PAUSE_MIN_MS) return null;
    }
    // “Like” in “swim like a fish” can look like an aside until the
    // ending is complete. Require the actual words and both neighbours
    // to be strong first choices entirely beyond the skip.
    if (this.fillerCount || this.discourseMarkerCount) {
      if (tokens.some(t => t.reranked) || !this.clearEnding(tokens, start)) return null;
      for (const extra of this.committedInsertions) {
        if (!extra.filler && !extra.discourseMarker) continue;
        const i = tokens.findIndex(t => t.startMs === extra.startMsInSegment);
        if (extra.alternativeOnly || i <= start || i + 1 >= tokens.length ||
            tokens[i].norm !== extra.norm || tokens[i].endMs !== extra.endMsInSegment ||
            tokens.slice(i - 1, i + 2).some(t => t.confidence! < 0.75)) return null;
      }
    }
    // The number of matches can be right while the first word after
    // the skip was matched to a similar word at its start. Move only
    // that one fuzzy match, with every other exact word fixed in time.
    if (tokens.length === this.matchedCount) {
      const score = tokens[start].confidence;
      if (!this.finalBoundaries.length || score == null || !(score >= 0.75 && score <= 1) ||
          !this.clearEnding(tokens, start) || !tokens.every((t, i) => {
            const hit = this.timeline[i <= start ? i : i + gap];
            return hit?.matchKind === (i === start ? 'fuzzy' : 'exact') &&
              hit.heardNorm === t.norm && hit.startMsInSegment === t.startMs && hit.endMsInSegment === t.endMs;
          })) return null;
    }
    return start;
  }

  // Require a unique ending made up of independently timed words.
  private clearEnding(tokens: TimedToken[], start: number, trailing = 0): boolean {
    const suffix = tokens.slice(start, tokens.length - trailing);
    if (suffix.some(t => t.confidence == null || !(t.confidence >= 0.5 && t.confidence <= 1))) return false;
    const strong = suffix.filter(t => t.confidence! >= 0.75);
    const final = suffix.slice(-3).map(spokenToken);
    if (final.some((w, i) => !/^[a-z']+$/.test(w) || w === final[i - 1])) return false;
    // Short words and repetitions such as “side by side” need strong
    // independent support on every word in the ending.
    const distinct = new Set(final).size === 3 && strong.some(t => spokenToken(t).length >= 4);
    if (strong.length < 2 || (!distinct && suffix.some(t => t.confidence! < 0.9))) return false;
    const phrase = final.join(' ');
    return uniquePhrases(this.refForms, 3).get(phrase) === this.totalMatchable - trailing - 3 &&
      uniquePhrases(tokens.map(spokenToken), 3).get(phrase) === tokens.length - trailing - 3;
  }

  // Copy the committed state at Stop. Each recovery supplies its own
  // insertions and leaves the live word cursor and recording untouched.
  private copyForScoring(): PassageAligner {
    const copy = new PassageAligner(this.tokenized);
    copy.committed = this.committed.slice();
    copy.committedMatched = this.committedMatched;
    copy.fillerCount = this.fillerCount;
    copy.discourseMarkerCount = this.discourseMarkerCount;
    copy.anchorRef = this.anchorRef;
    copy.lastCommittedMatch = this.lastCommittedMatch;
    for (let i = 0; i < this.anchorRef; i++) copy.timeline[i] = this.timeline[i];
    return copy;
  }

  // One dropout can strand the rest of the reading as extras. Keep earlier
  // decisions and only restore first choices in an otherwise empty gap.
  private recoverLiteralPhrases(tokens: TimedToken[]): PassageAligner {
    const extras = this.committedInsertions;
    if (this.cumulativeFinal || extras.length < 2) return this;
    const blocked = new Set<number>();
    const lastEvent = new Map<number, number>();
    for (const [k, t] of extras.entries()) {
      const after = t.afterMatchableIndex;
      const anchor = this.timeline[after];
      const prior = extras[k - 1];
      const end = prior?.afterMatchableIndex === after ? prior.endMsInSegment : anchor?.endMsInSegment;
      if (!anchor || t.substitution || t.alternativeOnly ||
          t.startMsInSegment == null || end == null || t.startMsInSegment < end ||
          t.startMsInSegment - end >= PAUSE_MIN_MS) blocked.add(after);
      if (t.filler || t.discourseMarker) lastEvent.set(after, k);
    }
    if (extras.every(t => blocked.has(t.afterMatchableIndex))) return this;
    const heard = tokens.map(spokenToken);
    const matches: PhraseMatch[] = [];
    const partial: PhraseMatch[] = [];
    for (let width = 2; width <= Math.min(4, extras.length); width++) {
      const written = uniquePhrases(this.refForms, width);
      const spoken = uniquePhrases(heard, width);
      let groupStart = 0;
      for (let k = 0; k + width <= extras.length; k++) {
        const after = extras[k].afterMatchableIndex;
        if (extras[k - 1]?.afterMatchableIndex !== after) groupStart = k;
        if (blocked.has(after) || extras[k + width - 1].afterMatchableIndex !== after) continue;
        // Never relocate a hesitation or a discourse marker. Only a longer
        // phrase can establish a new position after one.
        const event = lastEvent.get(after);
        if (event != null && (width === 2 || k <= event)) continue;
        const words = extras.slice(k, k + width).map(spokenToken);
        if (words.some(w => !/^[a-z']+$/.test(w)) || new Set(words).size !== width) continue;
        const distinctive = words.filter(w => w.length >= 4).length;
        const completeContext = distinctive >= (width === 2 ? 1 : 2);
        if (!completeContext && width !== 4) continue;
        const key = words.join(' ');
        const i = spoken.get(key), j = written.get(key);
        // As in the live aligner, constrain how many *missing* words a
        // phrase can cross. Timed speech earlier in the same gap counts
        // towards the search window without earning any word credit.
        const preceding = width > 2 ? k - groupStart : 0;
        if (i == null || i < 0 || j == null || j <= after || j - after - 1 > ALIGNMENT_LOOKAHEAD + preceding ||
            this.timeline.slice(after + 1, j + width).some(Boolean)) continue;
        // Extending a confident pair to the edge of a repetition can
        // assign the same token to both copies ("at at school").
        if (width > 2 && (words[0] === this.refForms[j - 1] || words.at(-1) === this.refForms[j + width] ||
            words[0] === heard[i - 1] || words.at(-1) === heard[i + width])) continue;
        const evidence = phraseEvidence(tokens, i, extras, k, width);
        if (!evidence) continue;
        const anchor = this.timeline[after];
        const distant = j - after - 1 > ALIGNMENT_LOOKAHEAD;
        if (anchor?.matchKind === 'exact' && !anchor.alternativeOnly && evidence.complete && completeContext) {
          matches.push({ start: k, ref: j, width, distant });
        } else if (width === 4 && evidence.strong.length >= 2 && evidence.strong.some(n => words[n].length >= 4)) {
          // A unique four-word first choice can locate itself even after
          // a fuzzy match. A disputed word helps locate its neighbours
          // without getting credit for the sound being practised.
          partial.push({ start: k, ref: j, width, distant, strong: evidence.strong });
        }
      }
    }
    // Neither a partial match nor a distant repetition can invalidate
    // an earlier unambiguous match.
    const plan = (partial.length ? phraseMoves(extras, matches.concat(partial)) : null) ??
      phraseMoves(extras, matches) ?? phraseMoves(extras, matches.filter(m => !m.distant));
    if (!plan?.moves.size) return this;
    return this.moveWords(plan.moves, plan.last);
  }

  // A single different word can strand the rest of a short ending.
  // Locate the ending by two independent first choices and restore
  // only strong literal matches. Never move an existing attempt.
  private recoverEnding(tokens: TimedToken[]): PassageAligner {
    const after = this.lastCommittedMatch;
    if (after < 1 || this.matchedCount < 2 || this.committedInsertions.length < 3) return this;
    const extras = this.committedInsertions.filter(t => t.afterMatchableIndex === after);
    const n = extras.length;
    const start = this.totalMatchable - n;
    const gap = start - after - 1;
    const anchor = this.timeline[after];
    if (n < 3 || n > 5 || gap < 2 || gap > ALIGNMENT_LOOKAHEAD ||
        this.refForms[start - 1] === this.refForms[after] ||
        anchor?.endMsInSegment == null || anchor.alternativeOnly) return this;

    const spoken = tokens.slice(-n);
    const forms = spoken.map(spokenToken);
    if (new Set(forms).size !== n || new Set(this.refForms.slice(start)).size !== n) return this;
    let end = anchor.endMsInSegment;
    const strong: number[] = [];
    let different = 0;
    for (const [i, extra] of extras.entries()) {
      const t = spoken[i];
      if (t.reranked || extra.substitution || extra.filler || extra.discourseMarker || extra.alternativeOnly ||
          extra.norm !== t.norm || extra.startMsInSegment !== t.startMs || extra.endMsInSegment !== t.endMs ||
          t.startMs < end || t.startMs - end >= PAUSE_MIN_MS) return this;
      end = t.endMs;
      if (forms[i] !== this.refForms[start + i]) {
        if (++different > 1 || this.refForms.slice(after).includes(forms[i])) return this;
        continue;
      }
      if (t.confidence == null || !(t.confidence >= 0.5 && t.confidence <= 1)) return this;
      if (t.confidence >= 0.75 && /^[a-z']+$/.test(forms[i]) &&
          !this.refForms.slice(after, start).includes(forms[i])) strong.push(i);
    }
    if (strong.length < 2 || !strong.some(i => forms[i].length >= 4)) return this;
    // Even a partial earlier ending can repeat the anchors. Start the
    // search at the first strong word, ignoring the disputed position.
    const first = strong[0];
    const ambiguous = (words: string[]) => words.some((_, j) => j < words.length - n + first &&
      strong.every(i => words[j + i - first] === forms[i]));
    if (ambiguous(this.refForms) || ambiguous(tokens.map(spokenToken))) return this;
    return this.moveWords(new Map(strong.map(i => [extras[i], start + i])), start + strong.at(-1)!);
  }

  private moveWords(moves: Map<CommittedInsertion, number>, last: number): PassageAligner {
    const recovered = this.copyForScoring();
    recovered.committedMatched += moves.size;
    recovered.anchorRef = Math.max(this.anchorRef, last + 1);
    recovered.lastCommittedMatch = Math.max(this.lastCommittedMatch, last);
    for (let i = 0; i < recovered.anchorRef; i++) {
      if (recovered.committed[i] === 'unspoken') recovered.committed[i] = 'skipped';
    }
    let previous = -1;
    for (const t of this.committedInsertions) {
      const index = moves.get(t);
      if (index == null) {
        recovered.committedInsertions.push({ ...t, afterMatchableIndex: Math.max(previous, t.afterMatchableIndex) });
        continue;
      }
      previous = index;
      recovered.committed[index] = 'matched';
      recovered.timeline[index] = {
        matchableIndex: index, displayIndex: this.refDisplay[index], matchKind: 'exact',
        heardNorm: t.norm, confidence: t.confidence, segmentIndex: t.segmentIndex,
        startMsInSegment: t.startMsInSegment, endMsInSegment: t.endMsInSegment, atActiveMs: t.atActiveMs,
      };
    }
    return recovered;
  }

  // A timed first choice may have been called extra speech because
  // the next word arrived later. Require a unique, literal phrase in
  // both readings at the original timestamps. A third word can locate
  // an otherwise ambiguous short pair, as in "before you go".
  private confirmedWords(tokens: TimedToken[], use: 'opening' | 'resume' | 'assessment' = 'assessment'): Set<number> {
    const confirmed = new Set<number>();
    const heard = tokens.map(spokenToken);
    const literal = (i: number, j: number) => {
      const t = tokens[i], hit = this.timeline[j];
      return !t.reranked && t.confidence != null && t.confidence >= 0.5 && t.confidence <= 1 &&
        hit?.matchKind === 'exact' && !hit.alternativeOnly && hit.heardNorm === t.norm &&
        hit.startMsInSegment === t.startMs && hit.endMsInSegment === t.endMs;
    };
    for (const width of use === 'opening' ? [2] : [2, 3]) {
      const pairs = use === 'resume' && width === 3 ? new Set(confirmed) : null;
      const written = uniquePhrases(this.refForms, width);
      for (const [key, i] of uniquePhrases(heard, width)) {
        const j = written.get(key);
        if (i < 0 || j == null || j < 0) continue;
        const words = heard.slice(i, i + width);
        const last = words[width - 1];
        if (new Set(words).size !== width || !words.some(w => w.length >= 4) ||
            heard[i - 1] === words[0] || heard[i + width] === last ||
            this.refForms[j - 1] === words[0] || this.refForms[j + width] === last ||
            words.some((w, k) => !/^[a-z']+$/.test(w) || !literal(i + k, j + k))) continue;
        const strong = words.map((_, k) => tokens[i + k].confidence! >= 0.75);
        if (use !== 'assessment' && !strong.every(Boolean)) continue;
        // After a skip, extend an independently located pair by one
        // short word ("on the narrow", "later at the"). A repeated
        // pair or a weak word cannot supply its own location.
        if (pairs && (words[1].length >= 4 || !pairs.has(j + 1) ||
            (words[0].length >= 4 && last.length >= 4))) continue;
        if (width === 3 && strong.filter(Boolean).length < 2) continue;
        for (let k = 0; k < width; k++) {
          // Only a short connector can borrow support from both sides.
          const between = k === 1 && strong[0] && strong[2];
          if (strong[k] || (between && SHORT_CONNECTORS.has(words[k]))) confirmed.add(j + k);
        }
      }
    }
    return confirmed;
  }

  // A missed opening can leave every short final looking like an aside.
  // With no live anchor, require two disjoint, unique first-choice pairs
  // in the completed alignment. Leave any fuzzy word between them out.
  private recoverStart(joined: PassageAligner, tokens: TimedToken[]): PassageAligner {
    const extras = this.committedInsertions;
    if (joined.matchedCount < 4 || extras.length !== tokens.length ||
        extras.some(t => t.substitution || t.filler || t.discourseMarker || t.alternativeOnly) ||
        tokens.some((t, i) => i && t.startMs - tokens[i - 1].endMs >= PAUSE_MIN_MS)) return this;
    const confirmed = joined.confirmedWords(tokens, 'opening');
    if (confirmed.size < 4) return this;
    const positions = new Map(Array.from(confirmed, i => [joined.timeline[i]!.startMsInSegment, i]));
    const moves = new Map<CommittedInsertion, number>();
    let last = -1;
    for (const extra of extras) {
      const i = positions.get(extra.startMsInSegment);
      if (i == null) continue;
      const word = joined.timeline[i]!;
      if (i <= last || extra.norm !== word.heardNorm || extra.endMsInSegment !== word.endMsInSegment) return this;
      moves.set(extra, i);
      last = i;
    }
    return moves.size === confirmed.size ? this.moveWords(moves, last) : this;
  }

  /**
   * Snapshot the completed transcript for final feedback.
   * A word finalized alone may look like an insertion until the next
   * phrase supplies its right neighbour. Recheck the wording without
   * moving the cursor or reslicing audio.
   */
  assessmentEvidence() {
    const tokens = this.finalTokens;
    const first = this.finalNative;
    if (!tokens || this.interim || !this.finalBoundaries.length || first === null) return;
    const interrupted = (words: TimedToken[]) =>
      words.some((t, i) => i && t.startMs - words[i - 1].endMs >= PAUSE_MIN_MS);
    if (interrupted(tokens) || (first && interrupted(first))) return;
    const passage = this.tokenized;
    const selected = tokens.slice();
    const native = first?.slice();
    const wordAlternatives = new Map(this.finalAlternatives);
    // Only align again for unresolved attempts or detailed feedback.
    // A new take can reset the live aligner before that happens.
    return ({ checkPhrases = false } = {}) => {
      const joined = new PassageAligner(passage);
      const atActiveMs = selected.at(-1)!.endMs;
      const event = { isFinal: true, atActiveMs, ...timedTranscript(selected) };
      const top = native && { isFinal: true, atActiveMs, ...timedTranscript(native) };
      // A short callback can favour a fused spelling that hides a word.
      // Only revisit detailed evidence if the first choice wins even
      // with the full confidence bonus assigned to the live selection.
      if (!checkPhrases && native && top && joined.scoreEvent(top) > joined.scoreEvent(event, 1)) {
        const readings = new Map<number, string[]>();
        for (const [i, alternatives] of wordAlternatives) {
          const t = selected[i];
          if (!t || t.reranked) continue;
          // Inserting a word changes later offsets. Keep alternatives
          // only for the same first-choice token at the same time.
          const j = native.findIndex(w => w.startMs === t.startMs && w.endMs === t.endMs && w.norm === t.norm);
          if (j >= 0) readings.set(j, alternatives);
        }
        joined.handleEvent({ ...top, wordAlternatives: readings });
      } else {
        joined.handleEvent({ ...event, nativeTop: top, wordAlternatives });
      }
      return {
        timeline: joined.timeline, statuses: joined.refWordStatuses(), insertions: joined.committedInsertions,
        confirmed: checkPhrases ? joined.confirmedWords(selected) : undefined,
      };
    };
  }

  /** Use the completed reading only for scoring, leaving the live cursor alone. */
  forScoring(): PassageAligner {
    const tokens = this.finalTokens;
    if (!tokens || this.interim) return this;
    const start = this.singleGapStart(tokens);
    const weak = start === 0 ? tokens.flatMap((t, i) => t.confidence! < 0.75 ? [i] : []) : [];
    if (!weak.length) return this.scoreFinal(tokens, start);

    // Decide uncertain words first. A new location for the surrounding
    // phrase cannot establish what those words sounded like.
    const scored = this.scoreFinal(tokens, null);
    if (scored.fillerCount || scored.discourseMarkerCount || scored.matchedCount === tokens.length) return scored;
    const last = tokens.length - 1;
    if (weak.length > 2 || (weak.length === 2 && weak[1] !== last)) return scored;
    const joined = this.alignFinal(tokens, 0, true);
    if (joined === this) return scored;
    const gap = this.totalMatchable - tokens.length;
    if (weak[0] !== last) {
      // A weak word cannot participate in either strong pair. Its
      // immediate neighbours must each belong to their own unique pair.
      const at = gap + weak[0];
      const pairs = joined.confirmedWords(tokens, 'opening');
      if (!pairs.has(at - 1) || !pairs.has(at + 1)) return scored;
      const end = scored.timeline[gap + last];
      if (weak.length === 1 && (!end || !sameMatch(end, joined.timeline[gap + last]))) return scored;
    }

    const copy = joined.copyForScoring();
    for (const i of weak) {
      const index = gap + i;
      const prior = scored.timeline[index];
      if (prior) {
        if (!sameMatch(prior, joined.timeline[index])) return scored;
        continue;
      }
      const t = tokens[i];
      // Basic progress can credit a short connector between matches.
      // Do not create those neighbours around a disputed connector.
      if (i !== last && SHORT_CONNECTORS.has(t.norm)) return scored;
      const extra = scored.committedInsertions.find(w => w.startMsInSegment === t.startMs);
      if (!extra || extra.substitution || extra.alternativeOnly || extra.endMsInSegment !== t.endMs) return scored;
      copy.timeline[index] = null;
      copy.committed[index] = i === last ? scored.committed[index] : 'skipped';
      copy.committedMatched--;
      if (i === last) {
        copy.anchorRef = index;
        copy.lastCommittedMatch = index - 1;
      }
      copy.committedInsertions.push({ ...extra, afterMatchableIndex: index - 1 });
    }
    return copy;
  }

  private scoreFinal(tokens: TimedToken[], start: number | null): PassageAligner {
    const requireEnd = start === 0 || (start != null && !tokens.some(t => t.reranked) && this.clearEnding(tokens, start));
    const joined = this.finalBoundaries.length || requireEnd
      ? this.joinSplitFillers(this.alignFinal(tokens, start, requireEnd), tokens)
      : this;
    const scored = start == null && !this.cumulativeFinal ? joined.recoverEnding(tokens) : joined;
    if (!this.finalHesitations.size) return scored;

    // An unrelated reranking can rule out a global replay. A timed
    // split still has two independent first choices at this boundary.
    const hesitations = [...this.finalHesitations.values()].filter(({ index, timedSplit }) =>
      timedSplit && this.finalBoundaries.includes(index) && tokens[index].startMs - tokens[index - 1].endMs < PAUSE_MIN_MS);
    if (!hesitations.length) return scored;
    const exact = new Map<number, WordCommit>();
    for (const word of scored.timeline) {
      if (word?.matchKind === 'exact' && !word.alternativeOnly && word.startMsInSegment != null) {
        exact.set(word.startMsInSegment, word);
      }
    }
    const matches: AlignmentMatch[] = [];
    for (const token of tokens) {
      const word = exact.get(token.startMs);
      if (word && !token.reranked && word.heardNorm === token.norm && word.endMsInSegment === token.endMs) {
        matches.push({ token, refIdx: word.matchableIndex, kind: 'exact' });
      }
    }
    const copy = scored.copyForScoring();
    copy.committedInsertions.push(...scored.committedInsertions);
    copy.commitHesitations({ atActiveMs: tokens.at(-1)!.endMs, hesitations }, tokens, matches);
    return copy.fillerCount > scored.fillerCount ? copy : scored;
  }

  private joinSplitFillers(scored: PassageAligner, tokens: TimedToken[]): PassageAligner {
    const extras = scored.committedInsertions;
    if (extras.length < 2) return scored;

    // A final callback can split “you | know”. An unrelated recognition
    // error elsewhere need not hide two isolated extras at the same slot.
    let copy: PassageAligner | undefined;
    for (let k = 1; k < extras.length; k++) {
      const a = extras[k - 1], b = extras[k];
      const slot = a.afterMatchableIndex;
      if (b.afterMatchableIndex !== slot || extras[k - 2]?.afterMatchableIndex === slot ||
          extras[k + 1]?.afterMatchableIndex === slot || a.filler || b.filler || a.substitution || b.substitution) continue;
      const index = this.finalBoundaries.find(i => tokens[i].startMs === b.startMsInSegment);
      if (index == null) continue;
      const first = tokens[index - 1], second = tokens[index];
      if (first.reranked || second.reranked || first.norm !== a.norm || second.norm !== b.norm ||
          first.startMs !== a.startMsInSegment || first.endMs !== a.endMsInSegment ||
          second.endMs !== b.endMsInSegment || !fillerPair(first, second)) continue;
      const left = scored.timeline[slot], right = scored.timeline[slot + 1];
      if (left?.matchKind !== 'exact' || right?.matchKind !== 'exact' || left.alternativeOnly || right.alternativeOnly ||
          left.endMsInSegment == null || right.startMsInSegment == null ||
          first.startMs < left.endMsInSegment || first.startMs - left.endMsInSegment >= PAUSE_MIN_MS ||
          second.endMs > right.startMsInSegment || right.startMsInSegment - second.endMs >= PAUSE_MIN_MS) continue;
      if (!copy) {
        copy = scored.copyForScoring();
        copy.committedInsertions.push(...extras);
      }
      copy.committedInsertions[k - 1] = { ...a, filler: true };
      copy.committedInsertions[k] = { ...b, filler: true };
      copy.fillerCount++;
    }
    return copy ?? scored;
  }

  // “Eighteen forty | eight” changes the final value. Revisit only a
  // single quantity split across final callbacks. All words outside
  // that span must already be in the right place at their original times.
  private splitNumber(tokens: TimedToken[]): number {
    const width = tokens.length - this.totalMatchable + 1;
    if (width < 2 || width > 7 || this.fillerCount || this.discourseMarkerCount) return -1;
    return this.numbers.findIndex((readings, i) => {
      if (!readings || !this.finalBoundaries.some(j => j > i && j < i + width)) return false;
      return tokens.every((t, j) => {
        if (j >= i && j < i + width) {
          if (j > i && (t.startMs - tokens[j - 1].endMs >= PAUSE_MIN_MS ||
              /[.!?,;:]$/.test(tokens[j - 1].raw))) return false;
          return continuesNumber(t.norm) || (j === i && t.norm === 'a') || t.norm === 'and';
        }
        const hit = this.timeline[j < i ? j : j - width + 1];
        return hit?.matchKind === 'exact' && hit.heardNorm === t.norm &&
          hit.startMsInSegment === t.startMs && hit.endMsInSegment === t.endMs;
      });
    });
  }

  private alignFinal(tokens: TimedToken[], gapStart: number | null, requireEnd: boolean): PassageAligner {
    const stranded = this.matchedCount < this.totalMatchable &&
      this.committedInsertions.some(t => !t.filler && !t.substitution);
    const reranked = tokens.some(t => t.reranked);
    // The reader can resume after a skip even if an earlier phrase
    // used an alternative. Keep that prefix intact and require two
    // first-choice words before the gap and the whole literal ending.
    if (reranked && (!stranded || gapStart == null || !this.finalNative || this.finalHesitations.size ||
        tokens.slice(gapStart - 2).some(t => t.reranked) ||
        tokens.slice(gapStart - 2, gapStart).some(t =>
          t.confidence == null || !(t.confidence >= 0.75 && t.confidence <= 1)) ||
        !this.clearEnding(tokens, gapStart))) return stranded ? this.recoverLiteralPhrases(tokens) : this;
    const contrasts = tokens.length === this.totalMatchable ? this.splitContrasts(tokens) : null;
    const extra = tokens.length > this.totalMatchable && this.hasSplitExtra(tokens);
    const hesitations = Array.from(this.finalHesitations.values())
      .filter(({ index }) => !this.finalBoundaries.includes(index) ||
        tokens[index].startMs - tokens[index - 1].endMs < PAUSE_MIN_MS);
    const boundaryHesitation = hesitations.some(h => this.finalBoundaries.includes(h.index));
    const number = this.splitNumber(tokens);
    if (gapStart == null && number < 0 && !contrasts?.size && !extra && !stranded && !boundaryHesitation) return this;
    const joined = new PassageAligner(this.tokenized);
    joined.applyEvent({
      isFinal: true, atActiveMs: tokens.at(-1)!.endMs, ...timedTranscript(tokens),
      hesitations, wordAlternatives: this.finalAlternatives,
    }, requireEnd);
    if (number >= 0 && !!this.timeline[number] !== !!joined.timeline[number]) {
      const quantity = joined.timeline[number];
      if ((!quantity || (quantity.matchKind === 'exact' && !joined.committedInsertions.length)) &&
          joined.timeline.every((hit, i) => i === number || (hit?.matchKind === 'exact' &&
            hit.startMsInSegment === this.timeline[i]?.startMsInSegment &&
            hit.endMsInSegment === this.timeline[i]?.endMsInSegment))) return joined;
    }
    if (gapStart != null && !joined.committedInsertions.length && joined.matchedCount === tokens.length &&
        tokens.every((t, i) => {
          const hit = joined.timeline[i < gapStart ? i : i + this.totalMatchable - tokens.length];
          return hit?.matchKind === 'exact' && hit.startMsInSegment === t.startMs && hit.endMsInSegment === t.endMs;
        })) {
      if (!reranked) return joined;
      const prefix = this.timeline.slice(0, gapStart);
      if (prefix.every((t, i) => t && sameMatch(t, joined.timeline[i]))) {
        joined.timeline.splice(0, gapStart, ...prefix);
        return joined;
      }
    }
    if (reranked) return this.recoverLiteralPhrases(tokens);
    if (requireEnd) return this;
    if ((stranded || boundaryHesitation) && this.recoversPhrase(joined, boundaryHesitation)) return joined;
    if (stranded && !extra && !contrasts?.size) {
      const recovered = gapStart == null && this.recoverAfterGap(joined, tokens);
      if (recovered) return recovered;
      return this.matchedCount ? this.recoverLiteralPhrases(tokens) : this.recoverStart(joined, tokens);
    }
    if (contrasts?.size) {
      // Keep every unrelated match and previously localized replacement.
      const prior = new Map(this.committedInsertions.map(i => [i.substitutionMatchableIndex, i.norm]));
      const attempts = new Map(joined.committedInsertions.map(i => [i.substitutionMatchableIndex, i.norm]));
      if (attempts.has(undefined) || !joined.committedInsertions.some(i =>
        i.substitutionMatchableIndex != null && contrasts.has(i.substitutionMatchableIndex))) return this;
      for (const [i, token] of tokens.entries()) {
        const match = joined.timeline[i];
        if (match) {
          if (match.heardNorm !== token.norm || this.timeline[i]?.heardNorm !== token.norm) return this;
        } else if (attempts.get(i) !== token.norm || (!contrasts.has(i) && prior.get(i) !== token.norm)) {
          return this;
        }
      }
      return joined;
    }
    // Every word must be present in order. Extra tokens must be fillers
    // or copies of the immediately adjacent passage word.
    if (!extra || joined.fillerCount < this.fillerCount ||
        (joined.fillerCount === this.fillerCount && joined.matchedCount <= this.matchedCount) ||
        joined.committedInsertions.length + this.totalMatchable !== tokens.length ||
        joined.committedInsertions.some(i => i.substitution || (!i.filler &&
          i.norm !== this.refNorms[i.afterMatchableIndex] && i.norm !== this.refNorms[i.afterMatchableIndex + 1])) ||
        joined.timeline.some((t, i) => t?.matchKind !== 'exact' || t.heardNorm !== this.refNorms[i])) return this;
    return joined;
  }

  /**
   * Per-matchable-word statuses: committed alignment overlaid with the last
   * pending interim (so a stop() before the trailing final still counts what
   * was clearly heard).
   */
  refWordStatuses(): RefWordStatus[] {
    const statuses = this.committed.slice();
    for (const m of this.pending.matchedRefs) {
      if (statuses[m] === 'unspoken') statuses[m] = 'matched';
    }
    for (const s of this.pending.skippedRefs) {
      if (statuses[s] === 'unspoken') statuses[s] = 'skipped';
    }
    return statuses;
  }

  /** Push a WPM sample (~1Hz from the engine's tick loop). */
  recordWpmSample(atActiveMs: number): void {
    this.wpmSamples.push({ atMs: atActiveMs, matched: this.matchedCount });
    const cutoff = atActiveMs - WPM_WINDOW_MS - 500;
    while (this.wpmSamples.length > 0 && this.wpmSamples[0].atMs < cutoff) {
      this.wpmSamples.shift();
    }
  }

  /** Trailing-window live WPM; 0 until there's enough signal. */
  getLiveWpm(nowActiveMs: number): number {
    if (nowActiveMs < WPM_MIN_ELAPSED_MS) return 0;
    const windowStart = nowActiveMs - WPM_WINDOW_MS;
    let baseline: { atMs: number; matched: number } | null = null;
    for (const sample of this.wpmSamples) {
      if (sample.atMs >= windowStart) {
        baseline = sample;
        break;
      }
      baseline = sample; // keep the last sample before the window as the base
    }
    if (!baseline) return 0;
    const spanMs = nowActiveMs - baseline.atMs;
    if (spanMs < WPM_MIN_SPAN_MS) return 0;
    const words = this.matchedCount - baseline.matched;
    return Math.max(0, Math.round((words / spanMs) * 60_000));
  }

  reset(): void {
    this.finalTokens = [];
    this.finalNative = undefined;
    this.finalBoundaries = [];
    this.finalHesitations.clear();
    this.finalAlternatives.clear();
    this.cumulativeFinal = false;
    this.committed = new Array(this.refNorms.length).fill('unspoken');
    this.timeline.fill(null);
    this.committedInsertions.length = 0;
    this.anchorRef = 0;
    this.anchorTokens = [];
    this.committedMatched = 0;
    this.lastCommittedMatch = -1;
    this.segmentIndex = 0;
    this.pending = { ...EMPTY_PENDING };
    this.interim = false;
    this.fillerCount = 0;
    this.discourseMarkerCount = 0;
    this.wpmSamples = [];
  }
}
