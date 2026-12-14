import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { tokenizePassage } from '@/lib/passage-text';
import { PassageAligner } from '@/services/alignment';
import {
  alternativeEvidence, buildContextualStrings, selectBestHypothesis, type LiveRecognitionHypothesis,
} from '@/services/live-recognition';

type Hypothesis = LiveRecognitionHypothesis;
export type AppleRecognizer = { locale: string; hints: string[]; phrases?: Hypothesis[][] };

export function compileApple(output: string) {
  const binary = join(output, 'apple-speech');
  execFileSync('swiftc', [join(import.meta.dir, 'apple-speech.swift'), '-o', binary], { timeout: 90_000 });
  return binary;
}

function combine(phrases: Hypothesis[]): Hypothesis {
  const transcript = phrases.map(p => p.transcript).join(' ');
  // Partial timings would cause tokenizeTranscript to silently discard
  // whole words. Untimed phrases still participate in passage alignment.
  const segments = phrases.every(p => p.segments?.length) ? phrases.flatMap(p => p.segments!) : [];
  let total = 0;
  let weight = 0;
  for (const phrase of phrases) {
    const count = phrase.segments?.length || 1;
    total += phrase.confidence * count;
    weight += count;
  }
  return { transcript, segments, confidence: weight ? total / weight : 0 };
}

export function captureApple(binary: string, file: string, reference: string) {
  // Practice always requests en-US. The selected accent is for Azure only.
  const locale = 'en-US';
  const hints = buildContextualStrings(tokenizePassage(reference), 0);
  const json = execFileSync(binary, [file, locale, JSON.stringify(hints)],
    { encoding: 'utf8', timeout: 90_000, maxBuffer: 8_000_000 });
  const phrases: Hypothesis[][] = JSON.parse(json);
  // Save Apple's top result separately so raw WER never benefits from
  // comparison with the passage. Save the alternatives for offline replay.
  return { recognition: combine(phrases.map(row => row[0])), recognizer: { locale, hints, phrases } };
}

/** Replay one final callback per saved phrase. The recognizer does not
 * expose callback arrival times for files, so use the last timed word.
 * Count any estimates separately. Never invent a word timestamp. */
export function appleUpdates(raw: Hypothesis, phrases: Hypothesis[][], durationMs: number) {
  if (phrases.some(row => !row.length) || !isDeepStrictEqual(combine(phrases.map(row => row[0])), raw)) {
    throw new Error('Saved Apple phrases do not match the original recognition');
  }
  let untimed = 0;
  const updates = phrases.map((hypotheses, i) => {
    const end = hypotheses[0].segments?.at(-1)?.endTimeMillis;
    if (end == null) untimed++;
    return { hypotheses, isFinal: true, atActiveMs: end ?? (i + 1) * durationMs / phrases.length };
  });
  return { updates, untimed };
}

/** SpeechTranscriber supplies alternatives per final phrase. Use the same
 * selection as Practice and retain each winner's own timings. Comparing the
 * assembled result with Apple's original also catches poor early choices. */
export function selectAppleRecognition(
  reference: string, raw: Hypothesis, phrases: Hypothesis[][] | undefined, durationMs: number,
) {
  if (!phrases?.some(row => row.length > 1)) return raw;
  const passage = tokenizePassage(reference);
  const aligner = new PassageAligner(passage);
  const choices = phrases.map((row, i) => {
    // Each phrase starts a fresh transcript, even if the speaker repeated
    // a word. Only the reference frontier should carry over to the next one.
    aligner.beginSegment(i);
    const chosen = selectBestHypothesis(row, aligner, true, durationMs);
    if (!chosen) throw new Error('Missing Apple recognition choice');
    aligner.handleEvent({ ...chosen, isFinal: true, atActiveMs: durationMs });
    return chosen;
  });
  const selected = selectBestHypothesis([raw, combine(choices)], new PassageAligner(passage), true, durationMs);
  const winner = selected && selected !== raw ? { ...selected, nativeTop: raw } : raw;
  const sources = winner === raw ? phrases.map(row => row[0]) : choices;
  const evidence = alternativeEvidence(winner, sources, phrases);
  return evidence.hesitations || evidence.wordAlternatives ? { ...winner, ...evidence } : winner;
}
