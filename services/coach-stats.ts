/** Shared by history, coaching requests and the offline voice evaluation. */
import { normalizeToken } from '@/lib/passage-text';
import type { SpeechCoachStats } from '@/types/ai-coaching';
import { PHONEME_WEAK_MAX, type ResultWord, type SessionResult } from '@/types/session';

const MAX_CHALLENGING_WORDS = 5;

function challengePriority(word: ResultWord): number {
  if (word.status === 'mispronounced') return word.score ?? 0;
  if (word.status === 'omitted') return 101;
  return 200;
}

/** Insertions are excluded from `challengingWords` by construction. In live
 * fallback the only spliced insertions are fillers, so "um" used to surface on
 * the Home "Words to master" card while already being penalized through
 * `fillerCount` — the same word cost the user twice and was then recommended as
 * practice. `wordCounts.inserted` still carries them to the coach. */
const CHALLENGING_STATUSES = new Set(['mispronounced', 'omitted']);

/** Per-verdict counts plus the ≤5 hardest words — the summary both the AI
 * coach payload and the persisted SessionRecord keep instead of `words[]`. */
export function summarizeWords(words: readonly ResultWord[]): {
  wordCounts: SpeechCoachStats['wordCounts'];
  challengingWords: string[];
} {
  const wordCounts: SpeechCoachStats['wordCounts'] = {
    good: 0,
    mispronounced: 0,
    omitted: 0,
    inserted: 0,
  };

  // A standalone dash can inherit a skipped word's style. Leave it out
  // of counts and practice recommendations just as the aligner does.
  const matchable = words.filter(word => normalizeToken(word.word));
  for (const word of matchable) wordCounts[word.status] += 1;

  const challengingWords = matchable
    .filter((word) => CHALLENGING_STATUSES.has(word.status))
    .sort((a, b) => challengePriority(a) - challengePriority(b))
    .map((word) => word.word.trim().slice(0, 40))
    .filter((word, index, list) => word.length > 0 && list.indexOf(word) === index)
    .slice(0, MAX_CHALLENGING_WORDS);

  return { wordCounts, challengingWords };
}

const MAX_TRANSCRIPT_EXCERPT = 1_200;

/** Enough sounds to ground a tip, few enough that the prompt stays about the
 * session rather than about a table. */
const MAX_WEAK_SOUNDS = 6;

/**
 * The worst-scoring sounds across the session, worst first.
 *
 * Grouped by (word, phoneme) so a sound the reader misses repeatedly is reported
 * once, at its lowest score, instead of crowding out every other finding.
 */
function weakestSounds(words: readonly ResultWord[]): SpeechCoachStats['weakSounds'] {
  const worst = new Map<string, NonNullable<SpeechCoachStats['weakSounds']>[number]>();

  for (const word of words) {
    if (!word.phonemes) continue;
    for (const phoneme of word.phonemes) {
      if (phoneme.score == null || phoneme.score >= PHONEME_WEAK_MAX) continue;
      const heard = phoneme.heard?.[0]?.phoneme;
      const key = `${word.word.toLowerCase()}|${phoneme.phoneme}`;
      const existing = worst.get(key);
      if (existing && existing.score <= phoneme.score) continue;
      worst.set(key, {
        word: word.word,
        phoneme: phoneme.phoneme,
        ...(heard != null && heard !== phoneme.phoneme ? { heard } : {}),
        score: Math.round(phoneme.score),
      });
    }
  }

  if (worst.size === 0) return undefined;
  return [...worst.values()].sort((a, b) => a.score - b.score).slice(0, MAX_WEAK_SOUNDS);
}

/** Prosody flags as counts. Undefined when Azure raised none. */
function prosodyFlags(words: readonly ResultWord[]): SpeechCoachStats['prosodyFlags'] {
  let unexpectedBreaks = 0;
  let missingBreaks = 0;
  let monotoneWords = 0;
  for (const word of words) {
    if (word.prosody?.unexpectedBreak) unexpectedBreaks += 1;
    if (word.prosody?.missingBreak) missingBreaks += 1;
    if (word.prosody?.monotone) monotoneWords += 1;
  }
  const out: NonNullable<SpeechCoachStats['prosodyFlags']> = {};
  if (unexpectedBreaks > 0) out.unexpectedBreaks = unexpectedBreaks;
  if (missingBreaks > 0) out.missingBreaks = missingBreaks;
  if (monotoneWords > 0) out.monotoneWords = monotoneWords;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildSpeechCoachStats(result: SessionResult): SpeechCoachStats {
  const { wordCounts, challengingWords } = summarizeWords(result.words);
  const mode = result.mode ?? 'passage';
  const transcriptExcerpt =
    mode === 'freestyle' && result.transcript
      ? result.transcript.slice(0, MAX_TRANSCRIPT_EXCERPT)
      : undefined;
  const weakSounds = weakestSounds(result.words);
  const prosody = prosodyFlags(result.words);

  return {
    mode,
    ...(transcriptExcerpt != null ? { transcriptExcerpt } : {}),
    overallScore: result.overallScore,
    accuracy: result.accuracy,
    fluency: result.fluency,
    completeness: result.completeness,
    intonation: result.intonation,
    paceWpm: result.paceWpm,
    targetWpm: result.targetWpm,
    fillerCount: result.fillerCount,
    ...(result.discourseMarkerCount != null && result.discourseMarkerCount > 0
      ? { discourseMarkerCount: result.discourseMarkerCount }
      : {}),
    durationSeconds: Math.round(result.durationMs / 1000),
    // Measured all along and never sent, so the coach could not mention pauses
    // even while the results screen printed them under Flow.
    ...(result.pauseCount != null ? { pauseCount: result.pauseCount } : {}),
    ...(result.longestPauseMs != null && result.longestPauseMs > 0
      ? { longestPauseSeconds: Math.round(result.longestPauseMs / 100) / 10 }
      : {}),
    assessmentSource: result.source,
    wordCounts,
    challengingWords,
    ...(weakSounds ? { weakSounds } : {}),
    ...(prosody ? { prosodyFlags: prosody } : {}),
  };
}
