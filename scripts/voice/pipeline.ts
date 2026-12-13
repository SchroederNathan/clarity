import { requestSchema } from '@/convex/coachPrompt';
import { FILLER_BIGRAMS } from '@/lib/fillers';
import { normalizeToken, tokenizePassage } from '@/lib/passage-text';
import { PassageAligner, type CommittedInsertion } from '@/services/alignment';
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
      segment: t.text, startTimeMillis: t.startMs, endTimeMillis: t.endMs, confidence: 1,
    })),
  };
}

function scriptDuration(take: Take | Recording) {
  if ('recording' in take) throw new Error('A human control requires a recording');
  return take.tokens.at(-1)!.endMs;
}

/** Run a single continuous recording through the same basic result builder as Practice. */
export function practice(take: Take | Recording, speech: LiveRecognitionHypothesis, wav?: Uint8Array) {
  return practiceUpdates(take, [{ hypotheses: [speech], isFinal: true }], wav);
}

export type RecognitionUpdate = {
  hypotheses: LiveRecognitionHypothesis[];
  isFinal: boolean;
  atActiveMs?: number;
};

/** Reproduce the callback sequence and the final alignment used at Stop. */
export function practiceUpdates(take: Take | Recording, updates: RecognitionUpdate[], wav?: Uint8Array) {
  const tokenized = tokenizePassage(take.reference);
  const durationMs = wav ? wavDurationMs(wav) : scriptDuration(take);
  const live = new PassageAligner(tokenized);
  live.beginSegment(0);
  for (const update of updates) {
    applyRecognition(live, update.hypotheses, update.isFinal, update.atActiveMs ?? durationMs);
  }
  const aligner = live.forScoring();
  const pauses = wav ? audioPauses(wav) : undefined;
  const assessmentEvidence = live.assessmentEvidence();
  const { statuses, paceWpm, credited } = liveProgress(aligner, durationMs, pauses?.speechSpanMs, assessmentEvidence);
  const base: ResultBuildParams = {
    tokenized, durationMs, targetWpm: take.targetWpm,
    timeline: aligner.timeline,
    assessmentEvidence,
    statuses, paceWpm,
    ...pauseStats(aligner.timeline, [0], aligner.committedInsertions),
    audioPauses: pauses,
    fillerCount: aligner.fillerCount,
    discourseMarkerCount: aligner.discourseMarkerCount,
    insertions: aligner.committedInsertions,
    audioUri: null, waveform: wav ? downsampleWaveform(wav) : [],
  };
  const chunks = buildChunks(tokenized, aligner.timeline, [durationMs], [0], base.insertions, credited);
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

type SpeechEvent = { text: string; afterMatchableIndex: number };

export function eventForm(text: string) {
  const norm = text.split(/\s+/).map(normalizeToken).join(' ');
  switch (norm) {
    case 'umm':
    case 'uhm': return 'um';
    case 'uhh': return 'uh';
    case 'you no': return 'you know';
    case 'ok': return 'okay';
    default: return norm;
  }
}

// Basic and detailed results both use the live aligner's counts. Its
// insertion flags retain locations even when Azure's word list omits them.
function observedEvents(insertions: readonly CommittedInsertion[]) {
  const fillers: SpeechEvent[] = [];
  const markers: SpeechEvent[] = [];
  for (let i = 0; i < insertions.length; i++) {
    const { norm, afterMatchableIndex, segmentIndex, filler, discourseMarker } = insertions[i];
    if (discourseMarker) markers.push({ text: norm, afterMatchableIndex });
    if (!filler) continue;
    const next = insertions[i + 1];
    let text = norm;
    if (next?.filler && next.segmentIndex === segmentIndex &&
        next.afterMatchableIndex === afterMatchableIndex &&
        FILLER_BIGRAMS.has(eventForm(norm + ' ' + next.norm))) {
      text += ' ' + next.norm;
      i++;
    }
    fillers.push({ text, afterMatchableIndex });
  }
  return { fillers, markers };
}

// Both lists are in passage order. Consume the earliest compatible event
// once so repeated hesitations cannot all claim a single detection.
function matchEvents(labels: SpeechEvent[], observed: SpeechEvent[], passage: string[]) {
  const matched: { expected: SpeechEvent; observed: SpeechEvent }[] = [];
  const missed: SpeechEvent[] = [];
  const extra = observed.slice();
  for (const expected of labels) {
    const form = eventForm(expected.text);
    const index = extra.findIndex(e => eventForm(e.text) === form &&
      Math.abs(e.afterMatchableIndex - expected.afterMatchableIndex) <= 1);
    if (index < 0) missed.push(expected);
    else matched.push({ expected, observed: extra.splice(index, 1)[0] });
  }
  // The same phrase can be inserted before or after an identical copy
  // in the passage. Annotate those discrepancies without forgiving them
  // in the location metric or letting one detection explain two misses.
  const remaining = extra.slice();
  const ambiguous = [];
  for (const expected of missed) {
    const form = eventForm(expected.text);
    const index = remaining.findIndex(candidate => {
      if (eventForm(candidate.text) !== form) return false;
      const a = expected.afterMatchableIndex;
      const b = candidate.afterMatchableIndex;
      return passage.slice(Math.min(a, b) + 1, Math.max(a, b) + 1).join(' ') === form;
    });
    if (index >= 0) ambiguous.push({ expected, observed: remaining.splice(index, 1)[0] });
  }
  return { matched, missed, extra, ambiguous };
}

/** Compare to injected labels, never to what the recognizer decided was spoken. */
export function judge(
  take: Take | Recording, result: SessionResult, audio?: AudioMeasures,
  insertions?: readonly CommittedInsertion[],
) {
  const { words, matchableIndices, norms } = tokenizePassage(take.reference);
  const reference = result.words.filter(w => w.status !== 'inserted');
  if (reference.length !== words.length || reference.some((w, i) => w.word !== words[i])) {
    throw new Error('Result lost or reordered reference words');
  }
  const tokens = 'recording' in take ? [] : take.tokens;
  const labels = (kind: 'filler' | 'marker') => tokens.filter(t => t.kind === kind).map(t => {
    // Labels use the display index of the following word. Punctuation-only
    // display tokens have no place in the aligner's matchable indices.
    const position = matchableIndices.indexOf(t.index);
    if (position < 0) throw new Error('Invalid ' + kind + ' anchor at ' + t.index);
    return { text: t.text, afterMatchableIndex: position - 1 };
  });
  const fillers = 'recording' in take ? take.fillers ?? [] : labels('filler');
  const observed = insertions && observedEvents(insertions);
  const passage = matchableIndices.map(i => norms[i]);
  const events = observed ? {
    fillers: matchEvents(fillers, observed.fillers, passage),
    markers: matchEvents(labels('marker'), observed.markers, passage),
  } : null;
  const substitutions = tokens.filter(t => t.kind === 'substitution').map(t => t.index);
  const clean = matchableIndices.filter(i => !take.omitted.includes(i) && !substitutions.includes(i));
  const describe = (index: number) => ({ index, word: words[index], verdict: reference[index].status });
  const falseFlags = clean.filter(i => reference[i].status !== 'good').map(describe);
  const omissionVerdicts = take.omitted.map(describe);
  const missedOmissions = omissionVerdicts.filter(w => w.verdict !== 'omitted');
  // A scripted alternate tests whether detailed assessment flags that word.
  // It is not a verified phoneme label. Basic feedback has no pronunciation signal.
  const alternateVerdicts = substitutions.map(describe);
  const missedAlternates = result.source === 'azure'
    ? alternateVerdicts.filter(w => w.verdict === 'good') : null;
  const pauses = tokens.filter(t => t.pauseBeforeMs >= 1500);
  const spanMs = audio?.spanMs ?? scriptDuration(take);
  const expected = {
    fillers: fillers.length,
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
  if (events?.fillers.missed.length || events?.fillers.extra.length) issues.push('filler-events');
  if (events?.markers.missed.length || events?.markers.extra.length) issues.push('marker-events');
  if (result.pauseCount !== expected.pauses) issues.push('pauses');
  if (Math.abs((result.longestPauseMs ?? 0) - expected.longestPauseMs) > 300) issues.push('pause-length');
  if (Math.abs(result.paceWpm - expected.paceWpm) > expected.paceWpm * 0.08) issues.push('pace');
  return { issues, expected, coach, falseFlags, omissionVerdicts, missedOmissions, alternateVerdicts, missedAlternates, events };
}

export type Judgment = ReturnType<typeof judge>;
