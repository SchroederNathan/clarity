import { normalizeToken, type TokenizedPassage } from '@/lib/passage-text';
import {
  PassageAligner,
  tokenizeTranscript,
  type AlignerEvent,
  type AlternativeHesitation,
  type CommittedInsertion,
  type TranscriptSegmentTiming,
  type WordCommit,
} from '@/services/alignment';

export type LiveRecognitionHypothesis = {
  transcript: string;
  confidence: number;
  segments?: TranscriptSegmentTiming[];
  /** File replay can supply the top result separately after per-phrase selection. */
  nativeTop?: AlignerEvent['nativeTop'];
  /** File replay can also assemble evidence across final phrase boundaries. */
  hesitations?: AlternativeHesitation[];
  wordAlternatives?: AlignerEvent['wordAlternatives'];
};

/**
 * Words too common to be worth a hint. Both recognizers already predict these
 * perfectly, and every slot one of them takes is a slot denied to the rare word
 * that actually needs help. The list is deliberately short: only words that are
 * frequent AND phonetically unremarkable.
 */
const UNHELPFUL_HINTS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from', 'had',
  'has', 'have', 'he', 'her', 'his', 'i', 'in', 'is', 'it', 'its', 'not', 'of',
  'on', 'or', 'she', 'that', 'the', 'their', 'them', 'then', 'there', 'they',
  'this', 'to', 'was', 'we', 'were', 'what', 'when', 'which', 'who', 'will',
  'with', 'you', 'your',
]);

/** How far past the frontier a hint is still about the near future. Beyond this
 * the reader has not arrived yet, and by the time they do the hints will have
 * been rebuilt. */
const HINT_HORIZON_WORDS = 60;

/**
 * Bias the generic platform recognizer toward the known passage. Both Apple
 * and Android expect short phrases, so this sends the upcoming bigrams and the
 * upcoming distinctive words rather than the passage as one long string.
 *
 * Ordering is the whole point, and it used to be wrong. The old version emitted
 * EVERY remaining unigram before its first bigram, so on any passage over ~100
 * words the 100-slot budget was spent before a single phrase was reached, and it
 * filled with `the`, `through`, `once`. Measured on the five built-in passages,
 * four of them got zero bigrams at the start of a read.
 *
 * Now the budget is spent near the frontier and phrase-first:
 *   1. bigrams inside the horizon, in reading order (phrases bias best);
 *   2. distinctive unigrams inside the horizon;
 *   3. distinctive unigrams beyond it, if room remains.
 */
export function buildContextualStrings(
  tokenized: TokenizedPassage,
  fromDisplayIndex: number,
  limit = 100,
): string[] {
  const words = tokenized.norms;
  const start = Math.max(0, Math.min(fromDisplayIndex, words.length));
  const horizon = Math.min(words.length, start + HINT_HORIZON_WORDS);

  const unique: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string): boolean => {
    if (candidate.length < 2 || seen.has(candidate)) return true;
    seen.add(candidate);
    unique.push(candidate);
    return unique.length < limit;
  };

  const distinctive = (index: number): boolean => {
    const word = words[index];
    return word.length >= 2 && !UNHELPFUL_HINTS.has(word);
  };

  for (let i = start; i + 1 < horizon; i++) {
    if (!words[i] || !words[i + 1]) continue;
    if (!add(`${words[i]} ${words[i + 1]}`)) return unique;
  }
  for (let i = start; i < horizon; i++) {
    if (distinctive(i) && !add(words[i])) return unique;
  }
  for (let i = horizon; i < words.length; i++) {
    if (distinctive(i) && !add(words[i])) return unique;
  }
  return unique;
}

/**
 * How much a hypothesis that carries word timings is worth.
 *
 * Timings are not a nicety. Azure's assessment needs an audio window that
 * actually contains the sentence being graded, and the window is cut from these
 * timestamps; without them the engine falls back to recognition-event arrival
 * times, which lag the audio and can hand Azure the wrong seconds entirely.
 *
 * A recognizer may time only the first alternative, so preferring a
 * rescored alternative can silently discard those timings. This bonus
 * is small enough that a clearly better transcript still wins,
 * and large enough that a near-tie keeps the timings.
 */
const TIMED_HYPOTHESIS_BONUS = 3.5;

function hasUsableTimings(hypothesis: LiveRecognitionHypothesis): boolean {
  return (hypothesis.segments ?? []).some((s) => s.segment.trim().length > 0);
}

/**
 * Rerank all native hypotheses against the known passage. Native confidence
 * is only a tie-breaker because confidence is absent/zero on many interims.
 */
export function selectBestHypothesis(
  hypotheses: LiveRecognitionHypothesis[],
  aligner: PassageAligner,
  isFinal: boolean,
  atActiveMs: number,
): LiveRecognitionHypothesis | null {
  let best: LiveRecognitionHypothesis | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const hypothesis of hypotheses) {
    const event: AlignerEvent = {
      transcript: hypothesis.transcript,
      isFinal,
      atActiveMs,
      segments: hypothesis.segments,
    };
    const score =
      aligner.scoreEvent(event, hypothesis.confidence) +
      (hasUsableTimings(hypothesis) ? TIMED_HYPOTHESIS_BONUS : 0);
    if (score > bestScore) {
      best = hypothesis;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Reattach the first alternative's timings to a rescored one, when doing so is
 * demonstrably safe.
 *
 * Safe means the two hypotheses tokenize to the same words. That happens more
 * often than it sounds: alternatives frequently differ only in punctuation or
 * casing, which `normalizeToken` erases. When the words match, the timed spans
 * describe the same audio and carry over exactly; when they do not, this returns
 * the hypothesis untouched rather than pinning one utterance's timestamps onto
 * another's words.
 */
export function withBorrowedTimings(
  chosen: LiveRecognitionHypothesis,
  hypotheses: readonly LiveRecognitionHypothesis[],
): LiveRecognitionHypothesis {
  if (hasUsableTimings(chosen)) return chosen;

  const norms = (text: string) =>
    text.split(/\s+/).map(normalizeToken).filter(Boolean).join(' ');
  const target = norms(chosen.transcript);

  for (const candidate of hypotheses) {
    if (candidate === chosen || !hasUsableTimings(candidate)) continue;
    if (norms(candidate.transcript) === target) {
      return { ...chosen, segments: candidate.segments };
    }
  }
  return chosen;
}

// A second reading can split the first or last word into a hesitation
// and that same word. Require two independently timed parts covering
// exactly the selected word. A phrase average cannot establish a split.
function timedHesitation(
  chosen: LiveRecognitionHypothesis, alternative: LiveRecognitionHypothesis, other: string[], at: number,
) {
  if (other.length < 2 || (at !== 0 && at !== other.length - 1) ||
      alternative.segments?.length !== other.length || chosen.segments?.length !== other.length - 1) return false;
  const parts = tokenizeTranscript(alternative.transcript, alternative.segments);
  const original = tokenizeTranscript(chosen.transcript, chosen.segments);
  if (parts.length !== other.length || original.length !== other.length - 1 ||
      parts.some((t, i) => t.norm !== other[i] || t.startMs == null || t.endMs == null ||
        !Number.isFinite(t.endMs) || !(t.endMs > t.startMs) || t.startMs < (parts[i - 1]?.endMs ?? 0))) return false;
  const extra = parts[at];
  const i = at === 0 ? 0 : at - 1;
  return extra.confidence != null && extra.confidence >= 0.15 && extra.confidence <= 1 &&
    extra.endMs! - extra.startMs! >= 120 && parts[i].startMs === original[i].startMs &&
    parts[i].endMs === parts[i + 1].startMs && parts[i + 1].endMs === original[i].endMs;
}

/**
 * Keep only a single insertion or replacement that leaves the rest of
 * the selected phrase unchanged. Never transfer timings between readings.
 */
export function alternativeEvidence(
  selected: LiveRecognitionHypothesis,
  choices: LiveRecognitionHypothesis[],
  phrases: LiveRecognitionHypothesis[][],
): Pick<AlignerEvent, 'hesitations' | 'wordAlternatives'> {
  const words = (text: string) => text.split(/\s+/).map(normalizeToken).filter(Boolean);
  const candidates = new Map<number, AlternativeHesitation['form'] | null>();
  const splits = new Set<number>();
  const wordAlternatives = new Map<number, string[]>();
  let offset = 0;
  for (const [n, chosen] of choices.entries()) {
    const plain = words(chosen.transcript);
    const positions = new Set<number>();
    for (const alternative of phrases[n]) {
      if (alternative === chosen) continue;
      const other = words(alternative.transcript);
      const at = other.findIndex((word, i) => word !== plain[i]);
      if (other.length === plain.length && at >= 0 && other.every((s, i) => i === at || s === plain[i])) {
        const variants = wordAlternatives.get(offset + at) ?? [];
        if (!variants.includes(other[at])) variants.push(other[at]);
        wordAlternatives.set(offset + at, variants);
        continue;
      }
      if (other.length !== plain.length + 1) continue;
      const extra = other[at];
      const form = /^(um|umm|uhm)$/.test(extra) ? 'um' : /^(uh|uhh)$/.test(extra) ? 'uh' : null;
      if (!form || plain.some((word, i) => word !== other[i < at ? i : i + 1])) continue;
      const index = offset + at;
      positions.add(index);
      if (chosen === phrases[n][0] && timedHesitation(chosen, alternative, other, at)) splits.add(index);
      candidates.set(index, candidates.has(index) && candidates.get(index) !== form ? null : form);
    }
    // Two incompatible readings of one phrase do not prove two sounds.
    if (positions.size > 1) for (const index of positions) candidates.set(index, null);
    offset += plain.length;
  }
  if (!candidates.size && !wordAlternatives.size) return {};
  // Recognizers can supply a partial segment list. The aligner follows
  // those segments, so a text offset is unsafe unless the words agree.
  const tokens = tokenizeTranscript(selected.transcript, selected.segments);
  const norms = words(selected.transcript);
  if (tokens.length !== norms.length || tokens.some((t, i) => t.norm !== norms[i])) return {};
  const result: AlternativeHesitation[] = [];
  for (const [index, form] of candidates) {
    if (form && !candidates.has(index - 1) && !candidates.has(index + 1)) {
      result.push(splits.has(index) ? { index, form, timedSplit: true } : { index, form });
    }
  }
  return {
    ...(result.length ? { hesitations: result } : {}),
    ...(wordAlternatives.size ? { wordAlternatives } : {}),
  };
}

/** One native recognition callback, shared by the practice hook and file replay. */
export function applyRecognition(
  aligner: PassageAligner,
  hypotheses: LiveRecognitionHypothesis[],
  isFinal: boolean,
  atActiveMs: number,
): boolean {
  const chosen = selectBestHypothesis(hypotheses, aligner, isFinal, atActiveMs);
  if (!chosen) return false;
  const selected = withBorrowedTimings(chosen, hypotheses);
  const { transcript, segments } = selected;
  const first = chosen.nativeTop ?? hypotheses[0];
  const nativeTop = isFinal && first.transcript !== transcript ? first : undefined;
  const { hesitations, wordAlternatives } = isFinal && hypotheses.length > 1
    ? alternativeEvidence(selected, [chosen], [hypotheses])
    : chosen;
  aligner.handleEvent({ transcript, segments, nativeTop, hesitations, wordAlternatives, isFinal, atActiveMs });
  return true;
}

type CompletedSpeech = ReturnType<PassageAligner['assessmentEvidence']>;

/** A word finalized before its right neighbour can look like an extra.
 * Count that audio once toward pace if the complete reading locates it.
 * Only a confirmed literal first choice can also repair the returned
 * status. Retain its original time for assessment without moving the cursor. */
function recoverAttempts(
  aligner: PassageAligner, attempts: number, completed: CompletedSpeech,
) {
  const { timeline, committedInsertions } = aligner;
  const unchanged = { attempted: attempts, credited: [] as WordCommit[] };
  if (!completed || attempts >= timeline.length) return unchanged;
  const extras = new Map<number, CommittedInsertion>();
  const occupied = new Set<number>();
  for (const t of committedInsertions) {
    if (t.substitutionMatchableIndex != null) occupied.add(t.substitutionMatchableIndex);
    if (t.substitution || t.filler || t.discourseMarker || t.alternativeOnly || t.startMsInSegment == null ||
        t.norm === timeline[t.afterMatchableIndex]?.heardNorm ||
        t.norm === timeline[t.afterMatchableIndex + 1]?.heardNorm) continue;
    extras.set(t.startMsInSegment, t);
  }
  if (!extras.size) return unchanged;

  const { timeline: words, insertions, confirmed } = completed({ checkPhrases: true });
  const credit: WordCommit[] = [];
  const replacements = new Map<number, CommittedInsertion>();
  const asides = new Set<number>();
  for (const t of insertions) {
    if (t.substitutionMatchableIndex != null && !t.filler && !t.discourseMarker) {
      replacements.set(t.substitutionMatchableIndex, t);
    } else {
      asides.add(t.afterMatchableIndex);
    }
  }
  let stable = 0;
  let recovered = 0;
  let total = 0;
  for (const [i, word] of words.entries()) {
    const replacement = replacements.get(i);
    const hit = word ?? replacement;
    if (!hit) continue;
    total++;
    const old = timeline[i];
    if (old?.matchKind === 'exact' && word?.matchKind === 'exact' && old.heardNorm === word.heardNorm &&
        old.startMsInSegment === word.startMsInSegment && old.endMsInSegment === word.endMsInSegment) stable++;
    if (old || occupied.has(i) || hit.startMsInSegment == null) continue;
    const extra = extras.get(hit.startMsInSegment);
    if (!extra || extra.endMsInSegment !== hit.endMsInSegment ||
        extra.norm !== (word?.heardNorm ?? replacement?.norm)) continue;
    const left = words[i - 1], right = words[i + 1];
    if (extra.norm === left?.heardNorm || extra.norm === right?.heardNorm ||
        (left?.matchKind !== 'exact' && right?.matchKind !== 'exact')) continue;
    // Without a literal match, both neighbours must place the attempt.
    if (word?.matchKind !== 'exact' && (!left || !right)) continue;
    if (replacement && (asides.has(i - 1) || asides.has(i))) continue;
    recovered++;
    // The original insertion must still lie between the same committed
    // words. Never move credit across an intervening live match.
    const after = extra.afterMatchableIndex;
    if (word && confirmed?.has(i) && after < i && !timeline.slice(after + 1, i).some(Boolean)) credit.push(word);
  }
  // Never combine incompatible alignments into more words than either heard.
  if (total <= attempts) return unchanged;
  // A noisy opening can leave no earlier pair in common. Keep only
  // independently timed runs of four literal first choices, with two
  // distinctive words. Do not count surrounding extras as attempts.
  if (stable < 2) {
    if (credit.length < 4) return unchanged;
    const strong = credit.filter(w => w.confidence != null && w.confidence >= 0.75 && w.confidence <= 1);
    const located = new Set<WordCommit>();
    for (let i = 0; i + 4 <= strong.length; i++) {
      const run = strong.slice(i, i + 4);
      const start = run[0].matchableIndex;
      const middle = start + 2;
      const split = run[2].matchableIndex === middle + 1;
      if (run.some((w, j) => w.matchableIndex !== start + j + (split && j >= 2 ? 1 : 0) ||
          (j && asides.has(w.matchableIndex - 1)))) continue;
      const forms = run.map(w => w.heardNorm!);
      if (new Set(forms).size < 4 || forms.filter(w => w.length >= 4).length < 2) continue;
      if (split) {
        // Each pair must identify itself. A single timed but disputed
        // word between them never receives credit from this check.
        const gap = words[middle] ?? replacements.get(middle);
        if (!gap || asides.has(middle - 1) || gap.startMsInSegment == null || gap.endMsInSegment == null ||
            gap.startMsInSegment < run[1].endMsInSegment! || gap.endMsInSegment > run[2].startMsInSegment! ||
            run[3].matchableIndex === words.length - 1 ||
            !forms.slice(0, 2).some(w => w.length >= 4) || !forms.slice(2).some(w => w.length >= 4)) continue;
      }
      for (const w of run) located.add(w);
    }
    if (!located.size || located.size > total - attempts) return unchanged;
    return { attempted: attempts + located.size, credited: [...located] };
  }
  return {
    attempted: Math.min(total, attempts + recovered),
    credited: credit.length <= total - attempts ? credit : [],
  };
}

/** Count a spoken replacement toward pace, without marking the word correct.
 * Extra material (fillers, repeats) and silent skips don't advance the read. */
export function liveProgress(
  aligner: PassageAligner, durationMs: number, speechSpanMs?: number, completed?: CompletedSpeech,
) {
  const replacements = aligner.committedInsertions.filter(
    i => i.substitution && !i.filler && !i.discourseMarker,
  ).length;
  const statuses = aligner.refWordStatuses();
  const { attempted, credited } = recoverAttempts(aligner, aligner.matchedCount + replacements, completed);
  for (const word of credited) statuses[word.matchableIndex] = 'matched';
  const paceMs = attempted >= 2 && speechSpanMs != null && speechSpanMs >= 2000 && speechSpanMs < durationMs
    ? speechSpanMs : durationMs;
  return {
    statuses,
    credited,
    paceWpm: attempted > 0 && durationMs >= 1_000
      ? Math.round(attempted / (paceMs / 60_000))
      : 0,
  };
}
