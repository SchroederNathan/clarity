/**
 * Session scoring: sentence-based audio chunking for Azure's 30s cap,
 * word-count-weighted aggregation of chunk assessments, per-word verdict
 * mapping back onto the passage's display tokens, and the live-fallback
 * result builder used when Azure is unavailable or fails.
 *
 * PURE module (types only from azure-assessment, itself pure): runs under bun
 * for the self-test scripts.
 */

import { normalizeToken, type TokenizedPassage } from '@/lib/passage-text';
import { clampScore, fillerScore, paceScore, PAUSE_MIN_MS, speakingScore } from '@/lib/score';
import type {
  ResultPhoneme,
  ResultSyllable,
  ResultWord,
  SessionResult,
  WordVerdict,
} from '@/types/session';
import { mapAssessedWords, type MappedAssessment } from './assessment-mapping';
import { reconcileAssessment } from './assessment-evidence';
import type { CommittedInsertion, RefWordStatus, WordCommit } from './alignment';
import type { AzureWordResult, ChunkAssessment } from './azure-assessment';

/** The bundler injects `__DEV__`; bun does not, and this module runs there for
 * the self-tests. */
const IS_DEV = typeof __DEV__ !== 'undefined' && __DEV__;

/** Azure short-audio caps assessment audio at 30s — pack chunks to 28s. */
export const MAX_CHUNK_MS = 28_000;
/**
 * Padding around a chunk's audio span.
 *
 * Both were far tighter (150/350) and clipped boundary words. A chunk begins
 * where the previous one's last word was timed to end, and that timestamp
 * carries real error: interpolated across an utterance when the recognizer gave
 * only span timings, and lagging the audio outright when it gave none. Too
 * little lead cuts the first word's onset consonant off, and Azure grades a
 * beheaded word as a mispronunciation. Overlapping into a neighbour is cheap by
 * comparison: `EnableMiscue` reports the intruding word as an Insertion, which
 * we can match to its timed occurrence in the adjacent chunk.
 */
export const CHUNK_LEAD_MS = 400;
const CHUNK_TAIL_MS = 600;

export type SentenceChunk = {
  /** Recording segment (pause/resume cycle) the audio lives in. */
  segmentIndex: number;
  /** Audio span within that segment. */
  startMs: number;
  endMs: number;
  /** Display-token range covered ([start, end)). */
  displayStart: number;
  displayEnd: number;
  /** Matchable-word range covered ([start, end)). */
  matchableStart: number;
  matchableEnd: number;
  referenceText: string;
  /** Matchable word count (aggregation weight). */
  matchableCount: number;
};

type TimedInsertion = CommittedInsertion & { startMsInSegment: number; endMsInSegment: number };

// Short callbacks can leave the live cursor a sentence behind the words
// credited at Stop. Check their exact times against the trailing audio.
function creditedEnding(
  credited: readonly WordCommit[], start: number, tail: TimedInsertion[], passage: TokenizedPassage,
) {
  if (!credited.length || tail.length < 2) return false;
  const matches = (t: TimedInsertion, word: WordCommit) =>
    word.matchKind === 'exact' && !word.alternativeOnly && word.displayIndex >= start &&
    word.confidence != null && word.confidence >= 0.75 && word.confidence <= 1 &&
    word.segmentIndex === t.segmentIndex && word.heardNorm === t.norm &&
    t.endMsInSegment > t.startMsInSegment && word.startMsInSegment === t.startMsInSegment &&
    word.endMsInSegment === t.endMsInSegment;
  // A second credited word can be replaced by a distinct, confident
  // ending at exactly the expected distance. This only locates audio.
  const last = tail.at(-1)!;
  const endpoint = last.norm.length >= 4 && last.confidence != null && last.confidence >= 0.9 &&
    last.confidence <= 1 && last.endMsInSegment > last.startMsInSegment &&
    passage.norms.indexOf(last.norm) === passage.matchableIndices.at(-1) &&
    tail.find(t => t.norm === last.norm) === last;
  return credited.some((word, i) => {
    const k = tail.findIndex(t => matches(t, word));
    if (k < 0 || k + 1 >= tail.length) return false;
    const next = credited[i + 1];
    if (next?.matchableIndex === word.matchableIndex + 1 && matches(tail[k + 1], next)) return true;
    return endpoint && tail.length - k === passage.matchableIndices.length - word.matchableIndex;
  });
}

/** In a closing "X and Y" the unstressed connector can sound like a
 * final n. Require both complete stems and the same ending sound
 * (as in "stay and grey" transcribed as "stain gray"). This only
 * extends the audio submitted for assessment, never live credit. */
function supportsJoinedPair(
  expected: string[], previous: string[], heard: TimedInsertion[], duration: number,
) {
  if (expected.length !== 3 || expected[1] !== 'and' || heard.length !== 2) return false;
  const [first, last] = heard;
  if (first.substitution || last.substitution || /[.!?]$/.test(first.raw) ||
      first.endMsInSegment <= first.startMsInSegment || last.endMsInSegment <= last.startMsInSegment ||
      last.endMsInSegment - first.startMsInSegment < 450 ||
      last.endMsInSegment > duration || duration - last.endMsInSegment > CHUNK_TAIL_MS) return false;
  if (expected[0].length < 4 || expected[2].length < 4 || previous.includes(expected[2]) ||
      previous.includes(last.norm) || !/n$/.test(first.norm)) return false;
  const stem = first.norm.slice(0, -1).replace(/ai$/, 'ay');
  const ending = (word: string) => word.replace(/ey$/, 'ay');
  return ending(stem) === ending(expected[0]) && ending(last.norm) === ending(expected[2]);
}

/** After a recognition dropout a whole final sentence can be left over.
 * Require two separate clause boundaries at nearly the expected positions.
 * A distinctive stem must survive at the first, and part of the preceding
 * word plus a confident exact word at the second. Used only to decide
 * which audio to assess, never to mark individual words correct. */
function supportsFinalClauses(
  tokenized: TokenizedPassage, start: number, previous: string[], heard: TimedInsertion[],
) {
  const count = tokenized.matchableIndices.length - start;
  if (count < 8 || Math.abs(count - heard.length) > 1 ||
      heard.at(-1)!.endMsInSegment - heard[0].startMsInSegment < count * 150 ||
      heard.some((w, i) => w.endMsInSegment <= w.startMsInSegment ||
        (i > 0 && w.startMsInSegment < heard[i - 1].endMsInSegment) ||
        (i < heard.length - 1 && /[.!?]$/.test(w.raw)))) return false;
  let first = -1;
  for (let i = 1; i < count; i++) {
    const before = tokenized.matchableIndices[start + i - 1];
    if (!/[,;:]$/.test(tokenized.words[before])) continue;
    const expected = tokenized.norms[tokenized.matchableIndices[start + i]];
    for (let j = Math.max(1, i - 1); j <= Math.min(i + 1, heard.length - 1); j++) {
      if (!/[,;:]$/.test(heard[j - 1].raw)) continue;
      const { norm, confidence } = heard[j];
      if (first < 0 && expected.length >= 6 && !previous.includes(expected) &&
          norm.startsWith(expected) && /^(s|ed|ing)?$/.test(norm.slice(expected.length))) {
        first = j;
      } else if (first >= 0 && j - first >= 3 && expected.length >= 3 && norm === expected &&
          confidence != null && confidence >= 0.8 && confidence <= 1 &&
          tokenized.norms[before].length >= 3 && heard[j - 1].norm.endsWith(tokenized.norms[before].slice(-2))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Build <=28s assessment chunks by greedy-packing read sentences, using the
 * aligner's commit timestamps. Split a sentence at a recording boundary or
 * when it cannot fit in one request. A trailing sentence needs evidence
 * of an attempt to be included in the assessment.
 *
 * @param segmentDurationsMs Audio duration per recording segment (0 = unknown).
 * @param segmentActiveStartMs Active-session ms at each segment's start, used
 *   to convert wall-clock commit times into within-segment offsets when the
 *   recognizer gave no timings.
 * @param insertions Timed unmatched speech from the same alignment.
 * @param credited First-choice words the completed reading located at Stop.
 */
export function buildChunks(
  tokenized: TokenizedPassage,
  timeline: (WordCommit | null)[],
  segmentDurationsMs: number[],
  segmentActiveStartMs: number[],
  insertions: readonly CommittedInsertion[] = [],
  credited: readonly WordCommit[] = [],
): SentenceChunk[] {
  // A replacement after a resume belongs to the new recording even when
  // its preceding match is in the old one. Use its position to split the
  // audio and reference, leaving the live verdict and timeline untouched.
  const attempts = timeline.slice();
  for (const word of insertions) {
    const index = word.substitutionMatchableIndex;
    const prior = timeline[word.afterMatchableIndex];
    if (index == null || attempts[index] || !prior || prior.segmentIndex === word.segmentIndex) continue;
    attempts[index] = { ...word, matchableIndex: index, displayIndex: tokenized.matchableIndices[index] };
  }
  const anchors = attempts.flatMap(commit => {
    if (!commit) return [];
    const segmentStart = segmentActiveStartMs[commit.segmentIndex] ?? 0;
    const arrival = Math.max(0, commit.atActiveMs - segmentStart);
    const duration = segmentDurationsMs[commit.segmentIndex] ?? 0;
    const timed = commit.endMsInSegment;
    const endMsInSegment = timed != null && Number.isFinite(timed) && timed > 0 ? timed : null;
    const endMs = endMsInSegment ?? arrival;
    return [{ ...commit, endMsInSegment, endMs: duration > 0 ? Math.min(endMs, duration) : endMs }];
  });
  if (!anchors.length) return [];

  const paddedStart = (ms: number) => Math.max(0, ms - CHUNK_LEAD_MS);
  const fits = (start: number, end: number) => end + CHUNK_TAIL_MS - paddedStart(start) <= MAX_CHUNK_MS;

  // When an untimed final covers more than one clip, all its words carry
  // the same arrival time. Interpolate only that event, between its previous
  // anchor and arrival, so the last clip doesn't get the entire reference.
  for (let i = 0; i < anchors.length;) {
    const first = anchors[i];
    if (first.endMsInSegment != null) {
      i++;
      continue;
    }
    let next = i + 1;
    while (
      next < anchors.length &&
      anchors[next].segmentIndex === first.segmentIndex &&
      anchors[next].endMsInSegment == null &&
      anchors[next].atActiveMs === first.atActiveMs
    ) next++;
    const prior = anchors[i - 1];
    const start = prior?.segmentIndex === first.segmentIndex ? prior.endMs : 0;
    if (!fits(start, first.endMs)) {
      const step = (first.endMs - start) / (next - i);
      for (let j = i; j < next; j++) anchors[j].endMs = start + step * (j - i + 1);
    }
    i = next;
  }

  // The recognizer may mishear the end of an attempted sentence. Its final
  // unmatched words can run well past the padding on the last match. Keep
  // that continuous speech for assessment without claiming any new matches.
  const last = anchors[anchors.length - 1];
  const sentenceIndex = tokenized.sentences.findIndex(s => s.end > last.displayIndex);
  const lastSentence = tokenized.sentences[sentenceIndex];
  const nextDisplay = tokenized.matchableIndices[last.matchableIndex + 1];
  if (lastSentence && nextDisplay != null) {
    const trailing: TimedInsertion[] = [];
    let spokenUntil = last.endMs;
    for (const word of insertions) {
      if (word.segmentIndex !== last.segmentIndex || word.afterMatchableIndex !== last.matchableIndex) continue;
      const { startMsInSegment: start, endMsInSegment: end } = word;
      // Android supplies the onset twice for the last word in a result.
      if (start == null || end == null || !Number.isFinite(start) || !Number.isFinite(end) || end < start) break;
      if (start - spokenUntil >= PAUSE_MIN_MS) break;
      spokenUntil = Math.max(spokenUntil, end);
      if (!word.filler && !word.discourseMarker) {
        trailing.push({ ...word, startMsInSegment: start, endMsInSegment: end });
      }
    }
    // If just the last word was misheard, one timed replacement can
    // finish this sentence. The rest must support the next one on its own.
    const unfinished = nextDisplay < lastSentence.end;
    const reserved = unfinished ? 1 : 0;
    const first = trailing[reserved];
    const final = trailing[trailing.length - 1];
    const duration = segmentDurationsMs[last.segmentIndex] ?? 0;
    const boundary = unfinished && trailing.length ? trailing[0].endMsInSegment : last.endMs;
    const canFinish = !unfinished || (tokenized.matchableIndices[last.matchableIndex + 2] >= lastSentence.end &&
      trailing.length >= 3 && trailing[0].startMsInSegment >= last.endMs && boundary > trailing[0].startMsInSegment);
    if (canFinish && trailing.length - reserved >= 2 && last.endMsInSegment != null &&
        first.startMsInSegment >= boundary && final.startMsInSegment >= first.endMsInSegment &&
        final.endMsInSegment > first.startMsInSegment &&
        (duration <= 0 || final.startMsInSegment < duration) && fits(boundary, final.endMsInSegment)) {
      const sentenceWords = (offset: number) => {
        const s = tokenized.sentences[sentenceIndex + offset];
        return s ? tokenized.norms.slice(s.start, s.end).filter(Boolean) : [];
      };
      // A recognizer can fuse the start of a short phrase into one token.
      const previous = sentenceWords(0);
      const supports = (expected: string[]) => expected.length >= 2 &&
        Math.abs(expected.length - (trailing.length - reserved)) <= 1 &&
        expected[0].length >= 3 && first.norm.startsWith(expected[0].slice(0, 2)) &&
        final.norm.length >= 4 && final.norm === expected.at(-1) && !previous.includes(final.norm);
      let expected = sentenceWords(1);
      let index = last.matchableIndex + reserved;
      const prior = timeline[last.matchableIndex - 1];
      if (!unfinished && !supports(expected) && last.matchKind === 'fuzzy' && last.heardNorm &&
          last.heardNorm.length >= 4 && last.heardNorm === expected.at(-1) &&
          !previous.includes(last.heardNorm) && !expected.includes(final.norm) &&
          expected.length >= 2 && expected.length <= 4 &&
          last.startMsInSegment != null && last.startMsInSegment >= 0) {
        // A single long token can absorb a short sentence. Sometimes the
        // recognizer attaches that time to a connector shared by both
        // endings. Require an exact, immediately adjacent connector and
        // independent evidence of the phrase that follows.
        const following = sentenceWords(2);
        const shared = prior?.matchKind === 'exact' && !prior.alternativeOnly &&
          prior.segmentIndex === last.segmentIndex && prior.displayIndex >= lastSentence.start &&
          prior.heardNorm && prior.heardNorm.length <= 3 && prior.heardNorm === expected.at(-2) &&
          prior.startMsInSegment != null && prior.startMsInSegment >= 0 &&
          prior.endMsInSegment === last.startMsInSegment
          ? last.startMsInSegment - prior.startMsInSegment : 0;
        const span = Math.max(shared, last.endMs - last.startMsInSegment);
        const tailMs = final.endMsInSegment - first.startMsInSegment;
        if (supports(following) && span >= Math.max(PAUSE_MIN_MS, tailMs * expected.length / following.length)) {
          index += expected.length;
          anchors.push({ ...last, matchableIndex: index, displayIndex: tokenized.matchableIndices[index] });
          expected = following;
        }
      }
      const finalSentence = !unfinished && sentenceIndex + 2 === tokenized.sentences.length &&
        last.matchKind === 'exact' && !last.alternativeOnly && prior?.matchKind === 'exact' &&
        !prior.alternativeOnly && prior.segmentIndex === last.segmentIndex &&
        (supportsFinalClauses(tokenized, index + 1, previous, trailing) ||
         supportsJoinedPair(expected, previous, trailing, duration));
      if (supports(expected) || finalSentence) {
        last.endMs = boundary;
        index += expected.length;
        anchors.push({
          ...final, matchableIndex: index, displayIndex: tokenized.matchableIndices[index],
          startMsInSegment: first.startMsInSegment, endMs: final.endMsInSegment,
        });
      }
    }
    const closing = tokenized.sentences[sentenceIndex + 1];
    if (closing && sentenceIndex + 2 === tokenized.sentences.length && anchors.at(-1) === last &&
        final && last.endMsInSegment != null && final.startMsInSegment < duration &&
        final.endMsInSegment <= duration && fits(0, final.endMsInSegment) &&
        creditedEnding(credited, closing.start, trailing, tokenized)) {
      const index = tokenized.matchableIndices.length - 1;
      anchors.push({
        ...final, matchableIndex: index, displayIndex: tokenized.matchableIndices[index], endMs: final.endMsInSegment,
      });
    }
    if (unfinished && final && anchors.at(-1) === last) {
      last.endMs = Math.max(last.endMs, final.endMsInSegment);
    }
  }

  // Prefer whole sentences. Only split inside one when a recording boundary
  // or the duration cap requires it. Unmatched words between anchors remain
  // in the reference, including a skipped sentence before speech resumes.
  const spans: Omit<SentenceChunk, 'referenceText' | 'matchableCount'>[] = [];
  let cursor = 0;
  let displayStart = 0;
  let matchableStart = 0;
  for (const sentence of tokenized.sentences) {
    if (cursor === anchors.length) break;
    while (cursor < anchors.length && anchors[cursor].displayIndex < sentence.end) {
      const first = anchors[cursor++];
      const { segmentIndex } = first;
      const prior = spans[spans.length - 1];
      let startMs = prior?.segmentIndex === segmentIndex ? prior.endMs : 0;
      let endMs = first.endMs;
      // Keep the word after a long silence. Without an onset, position
      // the window near arrival.
      if (!fits(startMs, endMs)) {
        const onset = first.startMsInSegment;
        startMs = Math.max(
          startMs,
          onset != null && onset <= endMs ? onset : 0,
          endMs - MAX_CHUNK_MS + CHUNK_LEAD_MS + CHUNK_TAIL_MS,
        );
      }
      while (cursor < anchors.length) {
        const next = anchors[cursor];
        if (next.displayIndex >= sentence.end || next.segmentIndex !== segmentIndex ||
          !fits(startMs, next.endMs)) break;
        endMs = Math.max(endMs, next.endMs);
        cursor++;
      }

      const next = anchors[cursor];
      const displayEnd = next && next.displayIndex < sentence.end ? next.displayIndex : sentence.end;
      let matchableEnd = matchableStart;
      while (matchableEnd < tokenized.matchableIndices.length &&
        tokenized.matchableIndices[matchableEnd] < displayEnd) matchableEnd++;
      if (prior?.segmentIndex === segmentIndex && fits(prior.startMs, endMs)) {
        prior.endMs = Math.max(prior.endMs, endMs);
        prior.displayEnd = displayEnd;
        prior.matchableEnd = matchableEnd;
      } else {
        spans.push({ segmentIndex, startMs, endMs, displayStart, displayEnd, matchableStart, matchableEnd });
      }
      displayStart = displayEnd;
      matchableStart = matchableEnd;
    }
  }

  return spans.flatMap(span => {
    const duration = segmentDurationsMs[span.segmentIndex] ?? 0;
    const startMs = paddedStart(span.startMs);
    const endMs = Math.min(
      span.endMs + CHUNK_TAIL_MS,
      startMs + MAX_CHUNK_MS,
      duration > 0 ? duration : Infinity,
    );
    if (endMs <= startMs) return [];
    return [{
      ...span,
      startMs,
      endMs,
      referenceText: tokenized.words.slice(span.displayStart, span.displayEnd).join(' '),
      matchableCount: span.matchableEnd - span.matchableStart,
    }];
  });
}

/** Re-exported so existing call sites keep importing scoring primitives from
 * here; the definitions live in `lib/score.ts`, which sits below this module. */
export { fillerScore, paceScore };

/**
 * Words the recognizer actually heard: those assessed as spoken, clean or not.
 * Omissions were never uttered and insertions are fillers, so neither counts.
 *
 * This is what separates a real attempt from silence, and it rides on the
 * `SessionResult` so the results screen's eligibility gate sees the same measure
 * the persisted record is judged by.
 */
export function spokenWordCount(words: readonly ResultWord[]): number {
  // Standalone punctuation inherits the preceding verdict for display.
  return words.filter(w =>
    (w.status === 'good' || w.status === 'mispronounced') && normalizeToken(w.word),
  ).length;
}

/**
 * Every committed spoken token interrupts silence, even a filler or a
 * substitution. Prefer recognizer spans and use event arrival as a point
 * estimate only where that token has no timing. Both use active time so a
 * mic-off pause between recording segments doesn't count.
 */
export function pauseStats(
  timeline: readonly (WordCommit | null)[],
  segmentActiveStartMs: readonly number[],
  insertions: readonly CommittedInsertion[] = [],
): { pauseCount: number; longestPauseMs: number } {
  const spans: WordTiming[] = [];
  for (const word of [...timeline, ...insertions]) {
    // An extra hesitation inferred from another transcript has no time
    // of its own. Its callback may arrive long after the last spoken word.
    if (!word || ('filler' in word && word.alternativeOnly)) continue;
    const base = segmentActiveStartMs[word.segmentIndex] ?? 0;
    const endMs = word.endMsInSegment == null ? word.atActiveMs : base + word.endMsInSegment;
    const startMs = word.startMsInSegment == null ? endMs : base + word.startMsInSegment;
    spans.push({ startMs, endMs });
  }
  return pauseStatsFromTimings(spans);
}

/** A spoken word's span on the session's active-ms timeline. */
export type WordTiming = { startMs: number; endMs: number };

/** Count silence between non-overlapping spans, excluding word durations. */
export function pauseStatsFromTimings(timings: readonly WordTiming[]): {
  pauseCount: number;
  longestPauseMs: number;
} {
  const sorted = [...timings].sort((a, b) => a.startMs - b.startMs);
  let pauseCount = 0;
  let longestPauseMs = 0;
  let lastEnd = sorted[0]?.endMs ?? 0;
  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i].startMs - lastEnd;
    lastEnd = Math.max(lastEnd, sorted[i].endMs);
    if (gap >= PAUSE_MIN_MS) {
      pauseCount += 1;
      longestPauseMs = Math.max(longestPauseMs, gap);
    }
  }
  return { pauseCount, longestPauseMs };
}

/** A pace measurement needs a span this long to mean anything. */
const MIN_PACE_SPAN_MS = 2_000;

/**
 * Words per minute over the span actually spent speaking: first word's onset to
 * last word's release.
 *
 * The old measure divided matched words by the WHOLE active session, which was
 * biased low twice over. Time before the first word and after the last one is
 * not reading time, and it went straight into the denominator: three seconds of
 * getting settled on a 20-second read cost 15% of the measured pace. And the
 * numerator counted only words live alignment matched, so every word the
 * recognizer missed made the reader look slower than they were. `paceScore`
 * reaches zero at 0.4x target, so neither bias was cosmetic.
 *
 * Returns 0 when there is not enough signal, which callers already treat as
 * "pace was not measured" rather than as a bad pace.
 */
export function paceWpmFromTimings(timings: readonly WordTiming[]): number {
  if (timings.length < 2) return 0;
  let earliest = Infinity;
  let latest = -Infinity;
  for (const t of timings) {
    earliest = Math.min(earliest, t.startMs);
    latest = Math.max(latest, t.endMs);
  }
  const spanMs = latest - earliest;
  if (!Number.isFinite(spanMs) || spanMs < MIN_PACE_SPAN_MS) return 0;
  return Math.round(timings.length / (spanMs / 60_000));
}

/**
 * Everything known about one display token before it becomes a `ResultWord`.
 * Carries the whole Azure detail tier, not just a verdict and a score, so the
 * phoneme data survives assembly instead of being dropped on the floor.
 */
type VerdictCell = Omit<ResultWord, 'word' | 'status'> & { verdict: WordVerdict };

/**
 * Base per-display-token verdicts from live alignment. Punctuation-only
 * tokens inherit their preceding word's verdict so omitted runs render
 * contiguously.
 */
function baseVerdicts(
  tokenized: TokenizedPassage,
  statuses: RefWordStatus[],
): VerdictCell[] {
  const displayToMatchable = new Map<number, number>();
  tokenized.matchableIndices.forEach((displayIdx, matchableIdx) => {
    displayToMatchable.set(displayIdx, matchableIdx);
  });
  const out: VerdictCell[] = [];
  let previous: WordVerdict = 'good';
  for (let d = 0; d < tokenized.words.length; d++) {
    const m = displayToMatchable.get(d);
    if (m == null) {
      out.push({ verdict: previous });
      continue;
    }
    const verdict: WordVerdict = statuses[m] === 'matched' ? 'good' : 'omitted';
    out.push({ verdict });
    previous = verdict;
  }
  return out;
}

/** Assemble ResultWord[] from per-display verdicts plus spliced insertions. */
function assembleWords(
  tokenized: TokenizedPassage,
  verdicts: VerdictCell[],
  insertionsAfterDisplay: Map<number, ResultWord[]>,
): ResultWord[] {
  const out: ResultWord[] = [];
  const leading = insertionsAfterDisplay.get(-1);
  if (leading) out.push(...leading);
  tokenized.words.forEach((word, d) => {
    const { verdict, ...detail } = verdicts[d];
    out.push({ word, status: verdict, ...detail });
    const after = insertionsAfterDisplay.get(d);
    if (after) out.push(...after);
  });
  return out;
}

function insertionSpliceMap(
  tokenized: TokenizedPassage,
  insertions: CommittedInsertion[],
  filter: (i: CommittedInsertion) => boolean,
): Map<number, ResultWord[]> {
  const map = new Map<number, ResultWord[]>();
  for (const ins of insertions) {
    if (!filter(ins)) continue;
    const displayIdx =
      ins.afterMatchableIndex >= 0 ? tokenized.matchableIndices[ins.afterMatchableIndex] : -1;
    const list = map.get(displayIdx) ?? [];
    list.push({ word: ins.raw, status: 'inserted' });
    map.set(displayIdx, list);
  }
  return map;
}

export type ResultBuildParams = {
  tokenized: TokenizedPassage;
  statuses: RefWordStatus[];
  /** Final live matches, indexed by matchable word, when available. */
  timeline?: readonly (WordCommit | null)[];
  /** Recheck assessed words against the completed reading. Basic statuses already include confirmed attempts. */
  assessmentEvidence?: () => Pick<ResultBuildParams, 'timeline' | 'statuses' | 'insertions'>;
  insertions: CommittedInsertion[];
  /** Live-derived pace, used when Azure supplied no word timings. */
  paceWpm: number;
  targetWpm: number;
  fillerCount: number;
  discourseMarkerCount?: number;
  durationMs: number;
  audioUri: string | null;
  waveform: number[];
  pauseCount?: number;
  longestPauseMs?: number;
  /** Measured from a continuous, high-contrast recording when available. */
  audioPauses?: { pauseCount: number; longestPauseMs: number };
};

/**
 * Where each recording segment sits, so a word's offset inside an assessed chunk
 * can be placed on two other timelines: the session's active-ms clock (for pace
 * and pauses) and the concatenated playback WAV (for replaying one word).
 */
export type SegmentGeometry = {
  /** Audio duration of each segment; 0 where the file was missing. Segments are
   * concatenated in index order, so the durations before segment N are exactly
   * its offset in the playable WAV. */
  durationsMs: readonly number[];
  /** Active-session ms at each segment's start. */
  activeStartMs: readonly number[];
};

type ClipWord = WordTiming & { segmentIndex: number };
type ClipInsertions = { chunk: SentenceChunk; insertions: MappedAssessment['insertions'] };

function sameAudio(a: ClipWord, b: ClipWord) {
  if (a.segmentIndex !== b.segmentIndex) return false;
  const shorter = Math.min(a.endMs - a.startMs, b.endMs - b.startMs);
  const overlap = Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs);
  return shorter > 0 && overlap >= shorter / 2;
}

/** Leading and trailing padding can contain the neighbouring clip's
 * speech. Drop only the same word at the same time. Keep repetitions,
 * untimed extras, and new utterances after pausing the microphone. */
function assessmentInsertions(
  tokenized: TokenizedPassage,
  groups: ClipInsertions[],
  spoken: Map<number, ClipWord>,
) {
  const result = new Map<number, ResultWord[]>();
  const seen = new Map<number, { clip: SentenceChunk; norm: string; time: ClipWord }[]>();
  for (const { chunk, insertions } of groups) {
    for (const { word, afterDisplay, startMs, endMs } of insertions) {
      // -1 denotes the start of this clip, which can be mid-passage.
      const after = afterDisplay < 0 ? chunk.displayStart - 1 : afterDisplay;
      if (startMs != null && endMs != null) {
        const time = {
          segmentIndex: chunk.segmentIndex, startMs: chunk.startMs + startMs, endMs: chunk.startMs + endMs,
        };
        const norm = normalizeToken(word);
        const neighbor = tokenized.matchableIndices[
          afterDisplay < 0 ? chunk.matchableStart - 1 : chunk.matchableEnd
        ];
        const adjacent = spoken.get(neighbor);
        if (adjacent && norm === tokenized.norms[neighbor] && sameAudio(time, adjacent)) continue;
        const prior = seen.get(after) ?? [];
        if (prior.some(p => p.clip !== chunk && p.norm === norm && sameAudio(p.time, time))) continue;
        prior.push({ clip: chunk, norm, time });
        seen.set(after, prior);
      }
      const list = result.get(after) ?? [];
      list.push({ word, status: 'inserted' });
      result.set(after, list);
    }
  }
  return result;
}

/**
 * Aggregate Azure chunk assessments into a SessionResult. Returns null when
 * every chunk failed (caller then uses the live fallback). Chunks that
 * individually failed keep their live verdicts.
 */
export function buildAzureResult(
  params: ResultBuildParams & {
    chunks: SentenceChunk[];
    assessments: (ChunkAssessment | null)[];
    /** Omit to keep the live pace and pause measures. */
    segments?: SegmentGeometry;
  },
): SessionResult | null {
  const { tokenized, chunks, assessments, segments } = params;

  const succeeded: { chunk: SentenceChunk; assessment: ChunkAssessment }[] = [];

  // Only mapped words may replace the actual basic feedback. The cursor
  // can advance on a fuzzy match that basic scoring did not accept.
  const verdicts = baseVerdicts(tokenized, basicStatuses(params));
  for (const d of tokenized.matchableIndices) verdicts[d].basicOnly = true;
  let evidence: ResultBuildParams | undefined;
  const extras: ClipInsertions[] = [];
  const spoken = new Map<number, ClipWord>();
  /** Spoken-word spans on the active-ms clock, for pace and pauses. */
  const timings: WordTiming[] = [];
  let unanchored = 0;

  for (const [i, chunk] of chunks.entries()) {
    const assessment = assessments[i];
    if (!assessment) continue;
    // Reference tokens this chunk covers, punctuation-only tokens excluded.
    const refDisplayIndices: number[] = [];
    const refNorms: string[] = [];
    for (let d = chunk.displayStart; d < chunk.displayEnd; d++) {
      if (tokenized.norms[d] === '') continue;
      refDisplayIndices.push(d);
      refNorms.push(tokenized.norms[d]);
    }

    // Anchored by TEXT: Azure and the tokenizer disagree about compounds, and a
    // positional walk silently shifted every verdict after the first
    // disagreement onto the wrong word.
    const mapped = mapAssessedWords(refDisplayIndices, refNorms, assessment.words);
    unanchored += mapped.unanchored;
    // An insertion-only response or an unrelated transcript can still
    // carry aggregate scores. Neither graded a single passage word.
    if (!mapped.words.size) continue;
    succeeded.push({ chunk, assessment });
    evidence ??= params.assessmentEvidence ? { ...params, ...params.assessmentEvidence() } : params;
    reconcileAssessment(mapped, chunk, evidence);

    // A word's chunk-relative offset, placed on the two timelines that matter.
    const activeBase = (segments?.activeStartMs[chunk.segmentIndex] ?? 0) + chunk.startMs;
    const playbackBase =
      (segments?.durationsMs.slice(0, chunk.segmentIndex).reduce((sum, d) => sum + d, 0) ?? 0) +
      chunk.startMs;

    for (const [displayIndex, word] of mapped.words) {
      const cell: VerdictCell = { verdict: word.verdict };
      if (word.score != null) cell.score = clampScore(word.score);
      if (word.phonemes) cell.phonemes = word.phonemes;
      if (word.contrastIndex != null) cell.contrastIndex = word.contrastIndex;
      if (word.syllables) cell.syllables = word.syllables;
      if (word.prosody) cell.prosody = word.prosody;
      if ((displayIndex === refDisplayIndices[0] || displayIndex === refDisplayIndices[refDisplayIndices.length - 1]) &&
          word.startMs != null && word.endMs != null) {
        spoken.set(displayIndex, {
          segmentIndex: chunk.segmentIndex,
          startMs: chunk.startMs + word.startMs, endMs: chunk.startMs + word.endMs,
        });
      }
      // Azure's offsets are the only accurate word timings in the pipeline. The
      // recognizer's are interpolated across an utterance at best and event
      // arrival times at worst, so prefer these for playback, pace, and pauses.
      if (segments && word.startMs != null && word.endMs != null) {
        cell.audioStartMs = playbackBase + word.startMs;
        cell.audioEndMs = playbackBase + word.endMs;
        timings.push({ startMs: activeBase + word.startMs, endMs: activeBase + word.endMs });
      }
      verdicts[displayIndex] = cell;
    }

    extras.push({ chunk, insertions: mapped.insertions });
  }

  if (IS_DEV && unanchored > 0) {
    console.warn(
      `[scoring] ${unanchored} assessed word(s) anchored to no reference token. ` +
        'Their detail is dropped; surrounding verdicts are unaffected.',
    );
  }

  if (!succeeded.length) return null;

  // Re-run punctuation inheritance now that Azure adjusted verdicts.
  let previous: WordVerdict = 'good';
  for (let d = 0; d < tokenized.words.length; d++) {
    if (tokenized.norms[d] === '') verdicts[d] = { ...verdicts[d], verdict: previous };
    else previous = verdicts[d].verdict;
  }

  const words = assembleWords(tokenized, verdicts, assessmentInsertions(tokenized, extras, spoken));

  // Word-count-weighted aggregation.
  const totalWeight = succeeded.reduce((sum, c) => sum + c.chunk.matchableCount, 0);
  const weighted = (pick: (a: ChunkAssessment) => number) =>
    succeeded.reduce((sum, c) => sum + pick(c.assessment) * c.chunk.matchableCount, 0) /
    totalWeight;

  const accuracy = clampScore(weighted((a) => a.accuracyScore));
  const fluency = clampScore(weighted((a) => a.fluencyScore));

  const prosodyChunks = succeeded.filter(({ assessment: { prosodyScore } }) =>
    prosodyScore != null && prosodyScore >= 0 && prosodyScore <= 100);
  const prosodyWeight = prosodyChunks.reduce((sum, c) => sum + c.chunk.matchableCount, 0);
  // Older clients require a numeric field. Exclude its fallback from
  // grades and skill history whenever no usable clip measured prosody.
  const intonation =
    prosodyWeight > 0
      ? clampScore(
          prosodyChunks.reduce(
            (sum, c) => sum + c.assessment.prosodyScore! * c.chunk.matchableCount,
            0,
          ) / prosodyWeight,
        )
      : fluency;

  // Completeness: Azure judged only the chunks it saw; cap by how much of the
  // whole passage was actually spoken (good or mispronounced = attempted).
  const azureCompleteness = weighted((a) => a.completenessScore);
  const totalRefWords = tokenized.matchableIndices.length;
  const attempted = tokenized.matchableIndices.filter(
    (d) => verdicts[d].verdict === 'good' || verdicts[d].verdict === 'mispronounced',
  ).length;
  const completeness = clampScore(
    Math.min(azureCompleteness, (100 * attempted) / Math.max(1, totalRefWords)),
  );

  // A preview, failed clip or untimed word can leave holes in the middle
  // of speech. Counting only the surviving spans understates pace and
  // mistakes missing data for silence. A graded omission needs no time.
  const completeTiming = timings.length === attempted &&
    timings.every(t => t.endMs > t.startMs) &&
    !tokenized.matchableIndices.some((d, i) => verdicts[d].basicOnly && params.statuses[i] !== 'unspoken');
  const azurePace = completeTiming ? paceWpmFromTimings(timings) : 0;
  const paceWpm = azurePace > 0 ? azurePace : params.paceWpm;
  const azurePauses = completeTiming && timings.length >= 2 ? pauseStatsFromTimings(timings) : null;
  const pauses = params.audioPauses ?? azurePauses;
  const pauseCount = pauses?.pauseCount ?? params.pauseCount ?? null;
  const longestPauseMs = pauses?.longestPauseMs ?? params.longestPauseMs ?? null;

  // The score is the mean of the five skills below it (see lib/score.ts), so
  // the hero number always reconciles with the skill rows the UI prints.
  const scored = {
    accuracy,
    fluency,
    completeness,
    intonation,
    ...(prosodyWeight > 0 ? {} : { intonationMeasured: false }),
    paceWpm,
    targetWpm: params.targetWpm,
    fillerCount: params.fillerCount,
    durationMs: params.durationMs,
    source: 'azure',
  } as const;

  return {
    ...scored,
    overallScore: speakingScore(scored) ?? 0,
    discourseMarkerCount: params.discourseMarkerCount,
    words,
    spokenWords: spokenWordCount(words),
    audioUri: params.audioUri,
    waveform: params.waveform,
    pauseCount,
    longestPauseMs,
  };
}

// In short words a single edit can change the word itself. Only
// distinguish these spellings when the live transcript has independent,
// timed support. This says nothing about which sound the reader made.
function differentWord(expected: string, heard: string): boolean {
  if (expected === heard) return false;
  const short = /^[bcdfghjklmnprstvwz][aeiou][a-z]{1,3}$/;
  if (short.test(expected) && short.test(heard) && expected.slice(1) === heard.slice(1)) {
    // Some initial spellings are interchangeable (cell/sell, cat/kat).
    return !/^(ck|kc|cs|sc|gj|jg)$/.test(expected[0] + heard[0]);
  }
  // Keep the rest of a consonant cluster fixed, e.g. "brick"/"trick".
  const blend = /^[bcdfgpt][lr][aeiou][a-z]{1,3}$/;
  if (blend.test(expected) && blend.test(heard) && expected.slice(1) === heard.slice(1)) return true;

  // Short words can differ at the end too, e.g. "bud"/"bun" or
  // "bag"/"bad" with different stops. A voicing change alone is
  // ambiguous, as is a change between the two nasal endings.
  const cvc = /^[bcdfghjklmnprstvwz][aeiou][bdgkmnpt]$/;
  if (cvc.test(expected) && cvc.test(heard) && expected.slice(0, 2) === heard.slice(0, 2)) {
    return !['bp', 'dt', 'gk', 'mn'].some(group => group.includes(expected[2]) && group.includes(heard[2]));
  }

  // Initial consonant clusters such as "play" and "pray".
  const cluster = /^[bcfgp][lr][aeiou][a-z]{1,3}$/;
  if (cluster.test(expected) && cluster.test(heard) &&
      expected[0] === heard[0] && expected.slice(2) === heard.slice(2)) return true;

  const [a, b] = expected.length < heard.length ? [expected, heard] : [heard, expected];
  // Inserting h changes the onset in common words such as sock/shock
  // and tin/thin. Keep familiar spelling variants and names together.
  if (/^[st][aeiou][a-z]{1,4}$/.test(a) && a[0] + 'h' + a.slice(1) === b) {
    return !/^(sinn|sure|tai|teresa|tom|toma|tomas|tomson)$/.test(a);
  }

  // A short i and an ee/ea spelling before the same voiceless ending
  // ("sit" and "seat"). Avoid reductions like "been" and "bin".
  return /^[bcdfghjklmnprstvwz]{1,2}i(?:p|t|ff|ss|st|ft|sh|ch)$/.test(a) &&
    (a.replace('i', 'ee') === b || a.replace('i', 'ea') === b);
}

// Following the cursor through “turn light here” is useful even when the
// passage says “turn right here”. Basic feedback should still distinguish
// those words. Preserve the original attempt for pace and detailed scoring.
function basicStatuses({ tokenized, statuses, timeline, insertions }: ResultBuildParams): RefWordStatus[] {
  if (!timeline) return statuses;
  const ref = (i: number) => tokenized.norms[tokenized.matchableIndices[i]];
  const reliable = (w: WordCommit | null, threshold: number) =>
    w && !w.alternativeOnly && w.confidence != null && w.confidence >= threshold && w.confidence <= 1 &&
    w.startMsInSegment != null && w.startMsInSegment >= 0 && w.endMsInSegment != null &&
    w.endMsInSegment > w.startMsInSegment;
  const close = (a: WordCommit, b: WordCommit) => {
    const gap = b.startMsInSegment! - a.endMsInSegment!;
    return a.segmentIndex === b.segmentIndex && gap >= 0 && gap < PAUSE_MIN_MS;
  };
  return statuses.map((status, i) => {
    const word = timeline[i];
    if (status !== 'matched' || !word) return status;
    // Don't extend the read into an unheard suffix on a weak spelling
    // guess or a word with no time of its own. Later speech can confirm it.
    if (word.alternativeOnly && word.unconfirmedExtension &&
        statuses.slice(i + 1).every(s => s === 'unspoken') &&
        !insertions.some(t => t.afterMatchableIndex >= i)) return 'skipped';
    if (word.matchKind !== 'fuzzy' || !reliable(word, 0.75)) return status;
    const expected = ref(i), heard = word.heardNorm;
    if (!heard || !differentWord(expected, heard) ||
        [-2, -1, 1, 2].some(k => ref(i + k) === heard)) return status;
    const left = timeline[i - 1], right = timeline[i + 1];
    if (left?.matchKind !== 'exact' || right?.matchKind !== 'exact' ||
        !reliable(left, 0.5) || !reliable(right, 0.5) || !close(left, word) || !close(word, right) ||
        insertions.some(t => t.afterMatchableIndex === i - 1 || t.afterMatchableIndex === i)) return status;
    return 'skipped';
  });
}

/** Basic feedback reports which reference words the recognizer matched.
 * Only the detailed assessment can describe individual sounds. */
export function buildLiveFallbackResult(params: ResultBuildParams): SessionResult {
  const { tokenized } = params;
  const statuses = basicStatuses(params);
  const verdicts = baseVerdicts(tokenized, statuses);
  // Splice only filler insertions in live mode — raw recognition noise would
  // clutter the breakdown without Azure's judgment to back it.
  const insertions = insertionSpliceMap(tokenized, params.insertions, (i) => i.filler);
  const words = assembleWords(tokenized, verdicts, insertions);

  const totalRefWords = Math.max(1, tokenized.matchableIndices.length);
  const matched = statuses.filter((s) => s === 'matched').length;
  const matchedRatio = matched / totalRefWords;

  const pace = paceScore(params.paceWpm, params.targetWpm);

  // Proxies: without Azure there is no pronunciation signal, so accuracy
  // leans on how reliably the recognizer matched the reference, fluency on
  // pace steadiness, and intonation is a neutral 70.
  const completeness = clampScore(100 * matchedRatio);
  const accuracy = Math.min(95, clampScore(70 + 25 * matchedRatio));
  const fluency = Math.min(95, clampScore(0.6 * pace + 0.4 * accuracy));
  const intonation = 70;

  // `source: 'live'` makes sessionSkills drop intonation, so the placeholder 70
  // above never reaches the score — it scores on Articulation, Flow, Pacing,
  // and Fillers.
  const scored = {
    accuracy,
    fluency,
    completeness,
    intonation,
    paceWpm: params.paceWpm,
    targetWpm: params.targetWpm,
    fillerCount: params.fillerCount,
    durationMs: params.durationMs,
    source: 'live',
  } as const;

  return {
    ...scored,
    overallScore: speakingScore(scored) ?? 0,
    discourseMarkerCount: params.discourseMarkerCount,
    words,
    spokenWords: spokenWordCount(words),
    audioUri: params.audioUri,
    waveform: params.waveform,
    pauseCount: params.audioPauses?.pauseCount ?? params.pauseCount ?? null,
    longestPauseMs: params.audioPauses?.longestPauseMs ?? params.longestPauseMs ?? null,
  };
}

/** Conversational default when no reference text sets a target. */
export const FREESTYLE_TARGET_WPM = 150;

export type FreestyleResultParams = {
  transcript: string;
  paceWpm: number;
  fillerCount: number;
  discourseMarkerCount?: number;
  durationMs: number;
  audioUri: string | null;
  waveform: number[];
};

/**
 * Freestyle (no reference text) result. Azure's scripted assessment doesn't
 * apply, so the scores are documented live proxies: pace vs a conversational
 * 150wpm, filler rate, and a fluency blend of the two. Accuracy/completeness
 * are 0 and intonation the neutral 70 — the results UI hides all three in
 * freestyle mode.
 */
export function buildFreestyleResult(params: FreestyleResultParams): SessionResult {
  const pace = paceScore(params.paceWpm, FREESTYLE_TARGET_WPM);
  const filler = fillerScore(params.fillerCount, params.durationMs);
  const fluency = clampScore(0.55 * pace + 0.45 * filler);

  // `mode: 'freestyle'` plus `source: 'live'` makes sessionSkills drop both
  // accuracy and intonation, so the 0 and the placeholder 70 below never reach
  // the score — freestyle scores on Flow, Pacing, and Fillers alone.
  const scored = {
    mode: 'freestyle',
    accuracy: 0,
    fluency,
    completeness: 0,
    intonation: 70,
    paceWpm: params.paceWpm,
    targetWpm: FREESTYLE_TARGET_WPM,
    fillerCount: params.fillerCount,
    durationMs: params.durationMs,
    source: 'live',
  } as const;

  return {
    ...scored,
    overallScore: speakingScore(scored) ?? 0,
    discourseMarkerCount: params.discourseMarkerCount,
    transcript: params.transcript,
    words: [],
    // No reference text, so the committed transcript is the only evidence of
    // what was actually said.
    spokenWords: params.transcript.trim().split(/\s+/).filter(Boolean).length,
    audioUri: params.audioUri,
    waveform: params.waveform,
    // Freestyle keeps only per-utterance finals, with no per-word commits, so
    // there is no honest pause resolution. Null degrades the Flow caption away
    // rather than inventing a measure.
    pauseCount: null,
    longestPauseMs: null,
  };
}
