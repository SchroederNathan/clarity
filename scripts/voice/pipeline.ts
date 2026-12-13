import { requestSchema } from '@/convex/coachPrompt';
import { normalizeToken, tokenizePassage } from '@/lib/passage-text';
import { PassageAligner } from '@/services/alignment';
import { audioPauses } from '@/services/audio-pauses';
import { mapAssessedWords } from '@/services/assessment-mapping';
import { parseAssessmentResponse } from '@/services/azure-assessment';
import { buildSpeechCoachStats } from '@/services/coach-stats';
import { applyRecognition, liveProgress, type LiveRecognitionHypothesis } from '@/services/live-recognition';
import {
  buildAzureResult, buildChunks, buildLiveFallbackResult, pauseStats, type ResultBuildParams,
} from '@/services/scoring';
import { downsampleWaveform, sliceWav, wavDurationMs } from '@/services/wav';
import type { SessionResult } from '@/types/session';
import type { Recording } from './corpus';
import type { Take } from './speakers';

export function scriptedSpeech(take: Take): LiveRecognitionHypothesis {
  return {
    confidence: 1,
    transcript: take.tokens.map(t => t.text).join(' '),
    segments: take.tokens.map(t => ({
      segment: t.text, startTimeMillis: t.startMs, endTimeMillis: t.endMs,
    })),
  };
}

function scriptDuration(take: Take | Recording) {
  if ('recording' in take) throw new Error('A human control requires a recording');
  return take.tokens.at(-1)!.endMs;
}

/** Run a single continuous recording through the same basic result builder as Practice. */
export function practice(take: Take | Recording, speech: LiveRecognitionHypothesis, wav?: Uint8Array) {
  const tokenized = tokenizePassage(take.reference);
  const durationMs = wav ? wavDurationMs(wav) : scriptDuration(take);
  const aligner = new PassageAligner(tokenized);
  aligner.beginSegment(0);
  applyRecognition(aligner, [speech], true, durationMs);
  const base: ResultBuildParams = {
    tokenized, durationMs, targetWpm: take.targetWpm,
    timeline: aligner.timeline,
    ...liveProgress(aligner, durationMs),
    ...pauseStats(aligner.timeline, [0], aligner.committedInsertions),
    audioPauses: wav ? audioPauses(wav) : undefined,
    fillerCount: aligner.fillerCount,
    discourseMarkerCount: aligner.discourseMarkerCount,
    insertions: aligner.committedInsertions,
    audioUri: null, waveform: wav ? downsampleWaveform(wav) : [],
  };
  const chunks = buildChunks(tokenized, aligner.timeline, [durationMs], [0], base.insertions);
  const result = buildLiveFallbackResult(base);
  result.mode = take.passageId.startsWith('drill-') ? 'drill' : 'passage';
  return { base, chunks, result };
}

export type Practice = ReturnType<typeof practice>;
export type AssessChunk = (bytes: Uint8Array, reference: string, locale: string) => Promise<unknown>;

/** Fail visibly on bad provider data. A live fallback must never pass as detailed feedback. */
export async function assess(run: Practice, wav: Uint8Array, locale: string, assessChunk: AssessChunk) {
  const { chunks, base } = run;
  if (!chunks.length || !run.result.spokenWords) throw new Error('No aligned speech to assess');
  const assessments = [];
  const covered = new Set<number>();
  let unanchored = 0;
  for (const chunk of chunks) {
    const bytes = sliceWav(wav, chunk.startMs, chunk.endMs);
    const response = await assessChunk(bytes, chunk.referenceText, locale);
    const parsed = parseAssessmentResponse(response);
    if (!parsed?.words.length) throw new Error('Missing word assessment for ' + chunk.referenceText);
    // The app retains live verdicts where detailed mapping fails. Track those
    // positions independently so they cannot count as successful assessments.
    const { matchableIndices, norms } = base.tokenized;
    const indices = matchableIndices.slice(chunk.matchableStart, chunk.matchableEnd);
    const mapped = mapAssessedWords(indices, indices.map(i => norms[i]), parsed.words);
    if (!mapped.words.size) throw new Error('No assessed words matched ' + chunk.referenceText);
    for (const index of mapped.words.keys()) covered.add(index);
    unanchored += mapped.unanchored;
    assessments.push(parsed);
  }
  const segments = { durationsMs: [base.durationMs], activeStartMs: [0] };
  const result = buildAzureResult({ ...base, chunks, assessments, segments });
  if (!result) throw new Error('Detailed scoring failed');
  result.mode = run.result.mode;
  const missing = base.tokenized.matchableIndices.filter(i => !covered.has(i));
  return { result, coverage: { assessed: covered.size, missing, unanchored } };
}

// Levenshtein distance between what was scripted (including mistakes) and
// what was recognized. Independent of Clarity's fuzzy reference aligner.
export function recognitionEdits(script: string, transcript: string) {
  const words = (value: string) => value.split(/\s+/).map(normalizeToken).filter(Boolean);
  const expected = words(script);
  const observed = words(transcript);
  let row = Array.from({ length: observed.length + 1 }, (_, i) => i);
  for (const [i, word] of expected.entries()) {
    const next = [i + 1];
    for (const [j, heard] of observed.entries()) {
      next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + Number(word !== heard)));
    }
    row = next;
  }
  return { words: expected.length, edits: row[observed.length] };
}

type AudioMeasures = { pauseCount: number; longestPauseMs: number; spanMs: number };

/** Compare to injected labels, never to what the recognizer decided was spoken. */
export function judge(take: Take | Recording, result: SessionResult, audio?: AudioMeasures) {
  const { words, matchableIndices } = tokenizePassage(take.reference);
  const reference = result.words.filter(w => w.status !== 'inserted');
  if (reference.length !== words.length || reference.some((w, i) => w.word !== words[i])) {
    throw new Error('Result lost or reordered reference words');
  }
  const tokens = 'recording' in take ? [] : take.tokens;
  const substitutions = tokens.filter(t => t.kind === 'substitution').map(t => t.index);
  const clean = matchableIndices.filter(i => !take.omitted.includes(i) && !substitutions.includes(i));
  const describe = (index: number) => ({ index, word: words[index], verdict: reference[index].status });
  const falseFlags = clean.filter(i => reference[i].status !== 'good').map(describe);
  const missedOmissions = take.omitted.filter(i => reference[i].status !== 'omitted').map(describe);
  // A scripted alternate tests whether detailed assessment flags that word.
  // It is not a verified phoneme label. Basic feedback has no pronunciation signal.
  const alternateVerdicts = substitutions.map(describe);
  const missedAlternates = result.source === 'azure'
    ? alternateVerdicts.filter(w => w.verdict === 'good') : null;
  const pauses = tokens.filter(t => t.pauseBeforeMs >= 1500);
  const spanMs = audio?.spanMs ?? scriptDuration(take);
  const expected = {
    fillers: tokens.filter(t => t.kind === 'filler').length,
    markers: tokens.filter(t => t.kind === 'marker').length,
    pauses: audio?.pauseCount ?? pauses.length,
    longestPauseMs: audio?.longestPauseMs ?? Math.max(0, ...pauses.map(t => t.pauseBeforeMs)),
    // Clarity measures progress through the passage, excluding inserted material.
    paceWpm: Math.round((clean.length + substitutions.length) * 60_000 / spanMs),
    clean: clean.length, omitted: take.omitted.length, alternates: substitutions.length,
  };
  const coach = requestSchema.parse({ stats: buildSpeechCoachStats(result) }).stats;
  const issues: string[] = [];
  if (falseFlags.length) issues.push('false-flag');
  if (missedOmissions.length) issues.push('missed-omission');
  if (missedAlternates?.length) issues.push('missed-alternate');
  if (result.fillerCount !== expected.fillers) issues.push('fillers');
  if ((result.discourseMarkerCount ?? 0) !== expected.markers) issues.push('markers');
  if (result.pauseCount !== expected.pauses) issues.push('pauses');
  if (Math.abs((result.longestPauseMs ?? 0) - expected.longestPauseMs) > 300) issues.push('pause-length');
  if (Math.abs(result.paceWpm - expected.paceWpm) > expected.paceWpm * 0.08) issues.push('pace');
  return { issues, expected, coach, falseFlags, missedOmissions, alternateVerdicts, missedAlternates };
}

export type Judgment = ReturnType<typeof judge>;
