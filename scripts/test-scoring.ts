/**
 * Self-tests for assessment-to-reference anchoring and the timing-derived
 * measures. Pure JS — run with:
 *   bun scripts/test-scoring.ts
 */

import { tokenizePassage } from '@/lib/passage-text';
import { PassageAligner } from '@/services/alignment';
import { buildSpeechCoachStats, summarizeWords } from '@/services/coach-stats';
import { focusPhoneme } from '@/types/session';
import { applyRecognition, type LiveRecognitionHypothesis } from '@/services/live-recognition';
import {
  mapAssessedWords,
  type AssessedWord,
} from '@/services/assessment-mapping';
import {
  parseAssessmentResponse,
  type ChunkAssessment,
} from '@/services/azure-assessment';
import {
  buildAzureResult,
  buildChunks,
  buildLiveFallbackResult,
  paceWpmFromTimings,
  pauseStatsFromTimings,
  spokenWordCount,
} from '@/services/scoring';

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, detail?: unknown) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${label}`, detail !== undefined ? JSON.stringify(detail) : '');
  }
}

function assertEq<T>(actual: T, expected: T, label: string) {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
  );
}

function section(name: string) {
  console.log(`\n== ${name}`);
}

/** An assessed word, with the fields a test does not care about defaulted. */
const w = (
  word: string,
  accuracyScore: number | null,
  errorType: AssessedWord['errorType'] = 'None',
  extra: Partial<AssessedWord> = {},
): AssessedWord => ({ word, accuracyScore, errorType, ...extra });

/** Reference side of a mapping test, from plain passage text. */
function reference(text: string) {
  const tokenized = tokenizePassage(text);
  const refDisplayIndices: number[] = [];
  const refNorms: string[] = [];
  tokenized.words.forEach((_, d) => {
    if (tokenized.norms[d] === '') return;
    refDisplayIndices.push(d);
    refNorms.push(tokenized.norms[d]);
  });
  return { tokenized, refDisplayIndices, refNorms };
}

// ---------------------------------------------------------------------------
section('mapping: one to one');
{
  const { refDisplayIndices, refNorms } = reference('Alpha beta gamma.');
  const mapped = mapAssessedWords(refDisplayIndices, refNorms, [
    w('Alpha', 95),
    w('beta', 40, 'Mispronunciation'),
    w('gamma', null, 'Omission'),
  ]);
  assertEq(mapped.unanchored, 0, 'everything anchored');
  assertEq(mapped.words.get(0)?.verdict, 'good', 'word 0 good');
  assertEq(mapped.words.get(1)?.verdict, 'mispronounced', 'word 1 mispronounced');
  assertEq(mapped.words.get(1)?.score, 40, 'score carried');
  assertEq(mapped.words.get(2)?.verdict, 'omitted', 'word 2 omitted');
  assertEq(mapped.words.get(2)?.score, undefined, 'an omitted word gets no score');
}

// ---------------------------------------------------------------------------
section('mapping: a split compound no longer shifts its neighbours');
{
  // THE regression. Azure returns `deep` + `sea` for the single token
  // `deep-sea`. The old positional walk moved every verdict after it one word
  // to the right: the flubbed word rendered clean, the next word took its
  // orange, and the last score fell off the end.
  const { refDisplayIndices, refNorms } = reference('The deep-sea vents glow with heat.');
  const mapped = mapAssessedWords(refDisplayIndices, refNorms, [
    w('The', 98),
    w('deep', 95),
    w('sea', 93),
    w('vents', 31, 'Mispronunciation'),
    w('glow', 96),
    w('with', 97),
    w('heat', 92),
  ]);

  assertEq(mapped.unanchored, 0, 'no word left unanchored');
  assertEq(mapped.words.size, 6, 'six reference tokens mapped');
  assertEq(mapped.words.get(1)?.verdict, 'good', 'the compound itself is clean');
  assertEq(mapped.words.get(1)?.score, 93, 'compound takes the LOWEST of its parts');
  assertEq(mapped.words.get(2)?.verdict, 'mispronounced', 'the error lands on "vents"');
  assertEq(mapped.words.get(2)?.score, 31, 'with its own score');
  assertEq(mapped.words.get(3)?.verdict, 'good', '"glow" is no longer blamed');
  assertEq(mapped.words.get(5)?.score, 92, 'the last score is no longer dropped');
}

// ---------------------------------------------------------------------------
section('mapping: a mispronounced part makes the whole compound orange');
{
  const { refDisplayIndices, refNorms } = reference('A mineral-rich vent.');
  const mapped = mapAssessedWords(refDisplayIndices, refNorms, [
    w('A', 99),
    w('mineral', 90),
    w('rich', 25, 'Mispronunciation'),
    w('vent', 95),
  ]);
  assertEq(mapped.words.get(1)?.verdict, 'mispronounced', 'worst part wins the verdict');
  assertEq(mapped.words.get(1)?.score, 25, 'and the lowest score, so the two agree');
  assertEq(mapped.words.get(2)?.verdict, 'good', 'the following word is untouched');
}

// ---------------------------------------------------------------------------
section('mapping: merged reference tokens');
{
  const { refDisplayIndices, refNorms } = reference('It is an other day.');
  const mapped = mapAssessedWords(refDisplayIndices, refNorms, [
    w('It', 96),
    w('is', 97),
    w('another', 55, 'Mispronunciation'),
    w('day', 94),
  ]);
  assertEq(mapped.unanchored, 0, 'the merge anchored');
  assertEq(mapped.words.get(2)?.verdict, 'mispronounced', 'both covered tokens flagged');
  assertEq(mapped.words.get(3)?.verdict, 'mispronounced', 'second covered token too');
  assertEq(mapped.words.get(4)?.verdict, 'good', '"day" keeps its own verdict');
}

// ---------------------------------------------------------------------------
section('mapping: an unmatchable word is dropped, not consumed');
{
  const { refDisplayIndices, refNorms } = reference('Alpha beta gamma delta.');
  const mapped = mapAssessedWords(refDisplayIndices, refNorms, [
    w('Alpha', 95),
    w('zzzz', 20, 'Mispronunciation'), // anchors nowhere
    w('beta', 90),
    w('gamma', 91),
    w('delta', 92),
  ]);
  assertEq(mapped.unanchored, 1, 'the stray word is reported');
  assertEq(mapped.words.get(1)?.score, 90, '"beta" keeps its OWN score');
  assertEq(mapped.words.get(3)?.score, 92, 'and nothing downstream shifted');
}

// ---------------------------------------------------------------------------
section('mapping: insertions anchor after the last consumed word');
{
  const { refDisplayIndices, refNorms } = reference('Alpha beta gamma.');
  const mapped = mapAssessedWords(refDisplayIndices, refNorms, [
    w('um', null, 'Insertion'),
    w('Alpha', 95),
    w('beta', 90),
    w('uh', null, 'Insertion'),
    w('gamma', 91),
  ]);
  assertEq(
    mapped.insertions,
    [
      { word: 'um', afterDisplay: -1 },
      { word: 'uh', afterDisplay: 1 },
    ],
    'leading insertion before the first word, the other after "beta"',
  );
}

// ---------------------------------------------------------------------------
section('mapping: phoneme and syllable detail survives the fold');
{
  const { refDisplayIndices, refNorms } = reference('Measure it.');
  const mapped = mapAssessedWords(refDisplayIndices, refNorms, [
    w('Measure', 42, 'Mispronunciation', {
      syllables: [
        { syllable: 'mɛ', grapheme: 'mea', accuracyScore: 88, startMs: 0, durationMs: 100 },
        { syllable: 'ʒɚ', grapheme: 'sure', accuracyScore: 30, startMs: 100, durationMs: 150 },
      ],
      phonemes: [
        { phoneme: 'm', accuracyScore: 95, startMs: 0, durationMs: 40 },
        {
          phoneme: 'ʒ',
          accuracyScore: 28,
          startMs: 120,
          durationMs: 60,
          alternatives: [
            { phoneme: 'z', score: 71 },
            { phoneme: 'ʒ', score: 28 },
          ],
        },
      ],
      prosody: { monotone: true },
    }),
    w('it', 96),
  ]);

  const word = mapped.words.get(0);
  assertEq(word?.phonemes?.length, 2, 'both phonemes carried');
  assertEq(word?.phonemes?.[1].phoneme, 'ʒ', 'expected phoneme preserved');
  assertEq(word?.phonemes?.[1].score, 28, 'phoneme score preserved');
  assertEq(
    word?.phonemes?.[1].heard?.[0].phoneme,
    'z',
    'the phoneme actually heard is surfaced',
  );
  assertEq(
    word?.phonemes?.[0].heard,
    undefined,
    'no `heard` when the top candidate agrees with the reference',
  );
  assertEq(word?.syllables?.[1].grapheme, 'sure', 'syllable graphemes carried');
  assertEq(word?.prosody, { monotone: true }, 'prosody carried');
}

section('mapping: only an unambiguous sound can support a specific correction');
{
  const heard = (candidates: [string, number][]) => {
    const alternatives = candidates.map(([phoneme, score]) => ({ phoneme, score }));
    const mapped = mapAssessedWords([0], ['over'], [w('over', 42, 'Mispronunciation', {
      phonemes: [{ phoneme: 'ɚ', accuracyScore: 19, startMs: 20, durationMs: 120, alternatives }],
    })]);
    const phone = mapped.words.get(0)!.phonemes![0];
    assertEq(phone.score, 19, 'preserve phoneme accuracy');
    assertEq(alternatives.map(p => [p.phoneme, p.score]), candidates, 'leave provider order and values intact');
    return phone.heard?.[0]?.phoneme;
  };
  assertEq(heard([['ʌ', 82], ['ɚ', 92.33]]), undefined, 'higher score later in the list');
  assertEq(heard([['ʌ', 100], ['ɚ', 100]]), undefined, 'tie with expected sound');
  assertEq(heard([['ʌ', 100], ['ɚ', 12], ['ə', 100]]), undefined, 'tie with another candidate');
  assertEq(heard([['ʌ', 0]]), undefined, 'no positive support');
  assertEq(heard([['ʌ', 101]]), undefined, 'invalid score');
  assertEq(heard([['ɚ', 100], ['ʌ', 80]]), undefined, 'the expected sound leads');
  assertEq(heard([['ʌ', 100], ['ɚ', 12], ['ə', 82]]), 'ʌ', 'the first candidate uniquely leads');
}

// ---------------------------------------------------------------------------
section('pauses from word spans');
{
  // Gaps are silence BETWEEN words. The old end-to-end measure counted each
  // word's own duration as part of the gap before it.
  const stats = pauseStatsFromTimings([
    { startMs: 0, endMs: 400 },
    { startMs: 500, endMs: 900 }, // 100ms gap: a beat
    { startMs: 3000, endMs: 3400 }, // 2100ms gap: a pause
    { startMs: 3500, endMs: 3900 },
    { startMs: 7000, endMs: 7400 }, // 3100ms gap: the longest
  ]);
  assertEq(stats.pauseCount, 2, 'two pauses over the 1.5s floor');
  assertEq(stats.longestPauseMs, 3100, 'longest is the real silence, not span-to-span');

  // A word's own length must never register as a pause.
  const slow = pauseStatsFromTimings([
    { startMs: 0, endMs: 2000 },
    { startMs: 2100, endMs: 4000 },
  ]);
  assertEq(slow.pauseCount, 0, 'a long word is not a pause');

  assertEq(pauseStatsFromTimings([]).pauseCount, 0, 'empty input is safe');
}

// ---------------------------------------------------------------------------
section('pace from word spans');
{
  // Ten words spanning exactly 5s = 120wpm, regardless of dead air around them.
  const timings = Array.from({ length: 10 }, (_, i) => ({
    startMs: i * 500,
    endMs: i * 500 + 300,
  }));
  timings[9] = { startMs: 4700, endMs: 5000 };
  assertEq(paceWpmFromTimings(timings), 120, '10 words over 5s = 120wpm');

  // The same words, but the session also held 8s of silence before and after.
  // Nothing about the measurement may change: that was the old bias.
  const offset = timings.map((t) => ({ startMs: t.startMs + 8000, endMs: t.endMs + 8000 }));
  assertEq(paceWpmFromTimings(offset), 120, 'dead air outside the speech is excluded');

  assertEq(paceWpmFromTimings([{ startMs: 0, endMs: 300 }]), 0, 'one word is not a pace');
  assertEq(
    paceWpmFromTimings([
      { startMs: 0, endMs: 200 },
      { startMs: 300, endMs: 500 },
    ]),
    0,
    'too short a span is reported as unmeasured, not as a wild pace',
  );
}

// ---------------------------------------------------------------------------
section('buildAzureResult: Azure timings override the live pace and pauses');
{
  const text = 'Alpha beta gamma. Delta epsilon zeta.';
  const tokenized = tokenizePassage(text);
  const aligner = new PassageAligner(tokenized);
  aligner.beginSegment(0);
  aligner.handleEvent({
    transcript: 'alpha beta gamma delta epsilon zeta',
    isFinal: true,
    atActiveMs: 12_000,
    segments: [
      { startTimeMillis: 0, endTimeMillis: 11_500, segment: 'alpha beta gamma delta epsilon zeta' },
    ],
  });
  const chunks = buildChunks(tokenized, aligner.timeline, [13_000], [0]);
  assertEq(chunks.length, 1, 'single chunk');

  // Six words from 0ms to 4300ms (last onset 4000 + 300ms) = 84wpm, with a
  // 1700ms silence in the middle. The live pace passed in is deliberately wrong.
  const starts = [0, 500, 1000, 3000, 3500, 4000];
  const assessment: ChunkAssessment = {
    accuracyScore: 90,
    fluencyScore: 85,
    completenessScore: 100,
    prosodyScore: 80,
    pronScore: 88,
    words: ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'].map((word, i) => ({
      word,
      accuracyScore: 90,
      errorType: 'None' as const,
      startMs: starts[i],
      durationMs: 300,
    })),
  };

  const withSegments = buildAzureResult({
    tokenized,
    statuses: aligner.refWordStatuses(),
    insertions: aligner.committedInsertions,
    paceWpm: 42, // the biased live measure
    targetWpm: 120,
    fillerCount: 0,
    durationMs: 13_000,
    audioUri: 'file:///tmp/x.wav',
    waveform: [],
    pauseCount: 99,
    longestPauseMs: 99_999,
    chunks,
    assessments: [assessment],
    segments: { durationsMs: [13_000], activeStartMs: [0] },
  });

  assert(withSegments !== null, 'result built');
  // Chunk starts at 0 (lead clamped), so word offsets map straight through.
  assertEq(withSegments!.paceWpm, 84, 'pace recomputed from Azure spans, not the live 42');
  assertEq(withSegments!.pauseCount, 1, 'the one real pause, not the live 99');
  assertEq(withSegments!.longestPauseMs, 1700, 'measured silence between words');
  assertEq(withSegments!.words[0].audioStartMs, 0, 'playback offset on the first word');
  assert(
    withSegments!.words[5].audioEndMs != null,
    'playback offsets reach the last word',
  );

  // Omit the geometry and every live measure must survive untouched: a region
  // that returns no offsets changes nothing.
  const withoutSegments = buildAzureResult({
    tokenized,
    statuses: aligner.refWordStatuses(),
    insertions: aligner.committedInsertions,
    paceWpm: 42,
    targetWpm: 120,
    fillerCount: 0,
    durationMs: 13_000,
    audioUri: null,
    waveform: [],
    pauseCount: 3,
    longestPauseMs: 2_500,
    chunks,
    assessments: [assessment],
  });
  assertEq(withoutSegments!.paceWpm, 42, 'live pace kept when Azure timings are unused');
  assertEq(withoutSegments!.pauseCount, 3, 'live pause count kept');
  assertEq(withoutSegments!.words[0].audioStartMs, undefined, 'no playback offsets');

  // A lost row between timed words isn't a silence. Keep valid detail
  // and per-word playback, but measure flow over the entire reading.
  const measure = (words: ChunkAssessment['words'], useAudio = false) => buildAzureResult({
    tokenized, timeline: aligner.timeline, statuses: aligner.refWordStatuses(),
    insertions: [], paceWpm: 81, targetWpm: 120, durationMs: 13_000, fillerCount: 0,
    audioUri: null, waveform: [], pauseCount: 0, longestPauseMs: 0,
    audioPauses: useAudio ? { pauseCount: 1, longestPauseMs: 1510 } : undefined,
    chunks, assessments: [{ ...assessment, words }],
    segments: { durationsMs: [13_000], activeStartMs: [0] },
  })!;
  const missing = assessment.words.filter((_, i) => i !== 2);
  const untimed = assessment.words.map((word, i) => i === 2 ? { ...word, durationMs: null } : word);
  for (const words of [missing, untimed]) {
    const result = measure(words);
    assertEq(result.paceWpm, 81, 'missing speech times do not slow down the reading');
    assertEq(result.pauseCount, 0, 'a gap in timing data does not create a pause');
    assertEq(result.longestPauseMs, 0, 'a missing row does not lengthen a pause');
    assertEq(result.words[3].audioStartMs, 3000, 'preserve the next playback interval');
    assertEq(measure(words, true).longestPauseMs, 1510, 'prefer a measured audio gap even with partial data');
  }
  const skipped = assessment.words.map((word, i) => i === 2 ? { ...word, errorType: 'Omission' as const } : word);
  assertEq(measure(skipped).paceWpm, 70, 'a graded omission needs no speech interval');
  assertEq(measure(skipped).longestPauseMs, 2200, 'a real omission can leave a long pause');
}

// ---------------------------------------------------------------------------
section('parser: a real en-US phoneme response');
{
  // Captured from the live short-audio endpoint with the request this app now
  // sends. Two shapes in here would break a parser written from the docs alone:
  // every field sits INLINE on the word rather than under
  // `PronunciationAssessment`, and the prosody node reports
  // `MissingBreak.Confidence: 1.0` and `Intonation.ErrorTypes: ["Monotone"]` on
  // clean, non-monotone speech.
  const raw = require('./fixtures/azure-phoneme-response.json');
  const parsed = parseAssessmentResponse(raw);

  assert(parsed !== null, 'a real response parses');
  assertEq(parsed!.accuracyScore, 88, 'chunk accuracy read from the NBest root');
  assertEq(parsed!.prosodyScore, 90.8, 'prosody score read');
  assertEq(parsed!.words.length, 3, 'all words parsed');

  const [first, compound, worst] = parsed!.words;
  assertEq(first.word, 'the', 'word text');
  assertEq(first.accuracyScore, 88, 'inline AccuracyScore found');
  assertEq(first.errorType, 'None', 'inline ErrorType found');
  assertEq(first.startMs, 40, 'ticks converted to ms (400000 ticks = 40ms)');
  assertEq(first.durationMs, 90, 'duration converted to ms');
  assertEq(first.syllables?.[0].syllable, 'ðə', 'IPA syllable parsed');
  assertEq(first.syllables?.[0].grapheme, 'the', 'grapheme parsed');
  assertEq(first.phonemes?.[0].phoneme, 'ð', 'IPA phoneme parsed');
  assertEq(first.phonemes?.[0].accuracyScore, 79, 'phoneme score parsed');
  assertEq(
    first.phonemes?.[0].alternatives?.[0],
    { phoneme: 's', score: 100 },
    'NBestPhonemes parsed, best candidate first',
  );

  // Azure did NOT split this hyphenated compound: it returns one word matching
  // the reference token, which is why the text-anchored mapper is a no-op here.
  assertEq(compound.word, 'deep-sea', 'hyphenated compound returned whole');

  // The prosody traps. Neither must fire on this speech.
  assertEq(
    parsed!.words.filter((w) => w.prosody?.monotone).length,
    0,
    'Intonation.ErrorTypes ["Monotone"] with 0.0 confidence is NOT monotone',
  );
  assertEq(
    parsed!.words.filter((w) => w.prosody?.missingBreak).length,
    0,
    'MissingBreak.Confidence 1.0 with ErrorTypes ["None"] is NOT a missing break',
  );
  assertEq(worst.word, 'northern', 'the low-scoring word is present');
  assertEq(worst.accuracyScore, 26, 'and keeps its low score');
}

section('parser: preserve evidence and position when word fields are absent');
{
  const parse = (Words: object[]) => parseAssessmentResponse({
    RecognitionStatus: 'Success', NBest: [{ AccuracyScore: 99, PronScore: 99, Words }],
  });
  assertEq(parse([{ Word: 'say' }, { Word: 'thin', ErrorType: 'Unknown' }]), null,
    'chunk scores and text alone provide no word assessments');
  const parsed = parse([
    { Word: 'say', ErrorType: null, AccuracyScore: null },
    { Word: 'say', PronunciationAssessment: { ErrorType: 'Omission' } },
    { Word: 'deep', AccuracyScore: 95 }, { Word: 'sea' },
    { Word: 'another', ErrorType: 'Unknown', Offset: 0, Duration: 0 },
    { Word: 'time', Offset: 0, Duration: 2000000 },
    { Word: 'and', PronunciationAssessment: { AccuracyScore: 0 } },
    { Word: 'then', Phonemes: [{ Phoneme: '', AccuracyScore: 70 }] },
    { Word: 'again', ErrorType: 'None' },
  ])!;
  const { refDisplayIndices, refNorms } = reference('say say deep-sea an other time and then again');
  const mapped = mapAssessedWords(refDisplayIndices, refNorms, parsed.words);
  assertEq([...mapped.words.keys()], [1, 5, 6, 7, 8],
    'missing, partial and merged placeholders leave gaps without shifting scored words');
  assertEq(mapped.words.get(1)?.verdict, 'omitted', 'explicit omission on the second repeat needs no timing');
  assertEq(mapped.words.get(5)?.endMs, 200, 'a real span can start at zero');
  assertEq(mapped.words.get(6)?.score, 0, 'zero is a real score');
  assertEq(mapped.words.get(7)?.soundScores, [70], 'non-US scores survive absent symbols');
  assertEq(mapped.words.get(8)?.verdict, 'good', 'an explicit clean judgment needs no score');
}

section('punctuation has a display verdict only');
{
  const result = buildLiveFallbackResult({
    tokenized: tokenizePassage('— Ready — set — go!'),
    statuses: ['matched', 'skipped', 'matched'], insertions: [],
    paceWpm: 60, targetWpm: 120, durationMs: 3000,
    fillerCount: 0, audioUri: null, waveform: [],
  });
  assertEq(result.words.length, 6, 'keep all display tokens');
  assertEq(result.spokenWords, 2, 'a dash cannot earn credit for speech');
  assertEq(summarizeWords(result.words), {
    wordCounts: { good: 2, mispronounced: 0, omitted: 1, inserted: 0 },
    challengingWords: ['set'],
  }, 'a dash cannot be a practice recommendation');
  const attempted = [
    { word: 'wait', status: 'mispronounced' },
    { word: '—', status: 'mispronounced' },
    { word: 'um', status: 'inserted' },
  ] as const;
  assertEq(spokenWordCount(attempted), 1, 'only the unclear word was attempted');
  assertEq(summarizeWords(attempted).wordCounts, { good: 0, mispronounced: 1, omitted: 0, inserted: 1 },
    'the coach still sees the extra spoken word');
}

section('basic word matching keeps confident word changes separate from cursor progress');
{
  function attempt(expected: string, heard: string, confidence = 0.75, after = 'again') {
    const tokenized = tokenizePassage('Say ' + expected + ' ' + after);
    const aligner = new PassageAligner(tokenized);
    const transcript = 'say ' + heard + ' ' + after;
    const segments = transcript.split(' ').map((segment, i) => ({
      segment, startTimeMillis: i * 300, endTimeMillis: (i + 1) * 300, confidence: i === 1 ? confidence : 0.5,
    }));
    applyRecognition(aligner, [{ transcript, confidence, segments }], true, 1200);
    return {
      tokenized, timeline: aligner.timeline, statuses: aligner.refWordStatuses(), insertions: aligner.committedInsertions,
      paceWpm: 150, targetWpm: 150, durationMs: 1200, fillerCount: 0, audioUri: null, waveform: [],
    };
  }
  const take = attempt('light', 'right');
  const result = buildLiveFallbackResult(take);
  assertEq(result.words.map(w => w.status), ['good', 'omitted', 'good'], 'do not credit a different word');
  assertEq(result.completeness, 67, 'base the score on recognized reference words');
  assertEq(result.paceWpm, 150, 'reading another word is still speech');
  assertEq(take.statuses, ['matched', 'matched', 'matched'], 'no change to the cursor or assessment input');
  assertEq(take.timeline[1]?.heardNorm, 'right', 'retain the actual attempt for detailed assessment');
  const chunks = buildChunks(take.tokenized, take.timeline, [1200], [0]);
  const partial = (middle: AssessedWord[]) => buildAzureResult({
    ...take, chunks,
    assessments: [{
      accuracyScore: 94, fluencyScore: 92, completenessScore: 100, pronScore: 91, prosodyScore: null,
      words: [w('say', 95), ...middle, w('again', 93)].map(word => ({
        ...word, startMs: null, durationMs: null,
      })),
    }],
  })!;
  const missing = partial([]);
  assertEq(missing.words.map(word => word.status), result.words.map(word => word.status),
    'a missing assessment keeps the basic verdict even when the cursor accepted a similar word');
  assertEq(missing.completeness, result.completeness, 'a response gap cannot give extra credit');
  assertEq(missing.words.map(word => !!word.basicOnly), [false, true, false],
    'identify only the word with no assessment');
  const accepted = partial([w('light', 100)]);
  assertEq(accepted.words[1].status, 'good', 'an actual word judgment overrides the transcript');
  assertEq(accepted.words[1].basicOnly, undefined, 'a scored word has detailed feedback');
  const explicit = partial([w('light', null, 'Omission')]);
  assertEq(explicit.words[1].basicOnly, undefined, 'an explicit omission without a score is still assessed');
  const match = (input: typeof take) => buildLiveFallbackResult(input).words.filter(w => w.status !== 'inserted')[1].status;
  assertEq(match(attempt('could', 'would')), 'omitted', 'the mismatch does not depend on a drill vocabulary');
  for (const [first, second] of [
    ['pray', 'play'], ['fresh', 'flesh'], ['sit', 'seat'], ['slip', 'sleep'],
    ['sock', 'shock'], ['tin', 'thin'],
    ['brick', 'trick'], ['flame', 'blame'], ['brave', 'grave'],
    ['bud', 'bun'], ['fin', 'fit'], ['map', 'mat'], ['bad', 'bag'],
  ]) {
    for (const [expected, heard] of [[first, second], [second, first]]) {
      const input = attempt(expected, heard);
      assertEq(input.timeline[1]?.matchKind, 'fuzzy', 'the cursor can follow ' + heard);
      assertEq(match(input), 'omitted', 'distinguish ' + expected + ' from ' + heard);
      assertEq(match(attempt(expected, heard, 0.749)), 'good', 'uncertain difference in ' + heard);
      Object.assign(input.timeline[1]!, { alternativeOnly: true });
      assertEq(match(input), 'good', 'an alternative alone cannot establish ' + heard);
    }
  }
  for (const [first, second] of [
    ['sure', 'shure'], ['tom', 'thom'], ['thai', 'tai'], ['whey', 'wey'],
    ['cup', 'cap'], ['pen', 'pin'], ['cab', 'cap'], ['bad', 'bat'], ['sum', 'sun'],
  ]) {
    assertEq(match(attempt(first, second)), 'good', 'keep spelling tolerance for ' + second);
    assertEq(match(attempt(second, first)), 'good', 'keep spelling tolerance for ' + first);
  }
  assertEq(match(attempt('tin', 'thin', 0.98, 'then thin')), 'good', 'a neighbouring word can explain thin');
  assertEq(match(attempt('map', 'mat', 0.97, 'a mat')), 'good', 'a nearby repeat can explain a final consonant');
  const finalStop = attempt('bag', 'bad');
  Object.assign(finalStop.timeline[0]!, { confidence: 0.49 });
  assertEq(match(finalStop), 'good', 'an uncertain neighbour cannot confirm a different ending');
  const untimed = attempt('sock', 'shock');
  Object.assign(untimed.timeline[1]!, { endMsInSegment: null });
  assertEq(match(untimed), 'good', 'the initial consonant needs its own timing');
  assertEq(match({ ...untimed, timeline: [] }), 'good', 'no spelling decision with only cursor statuses');
  assertEq(match(attempt('been', 'bin')), 'good', 'allow a common vowel reduction');
  assertEq(match(attempt('seat', 'sit', 0.98, 'then sit')), 'good', 'an echo could explain the vowel');
  const separated = attempt('pray', 'play');
  Object.assign(separated.timeline[2]!, { startMsInSegment: 2100, endMsInSegment: 2400 });
  assertEq(match(separated), 'good', 'a pause interrupts the supporting phrase');
  assertEq(match(attempt('light', 'right', 0.749)), 'good', 'low confidence keeps spelling tolerance');
  assertEq(match(attempt('light', 'right', 1.1)), 'good', 'unusable confidence');
  assertEq(match(attempt('cell', 'sell')), 'good', 'different spellings for the same sound');
  assertEq(match(attempt('batter', 'matter')), 'good', 'leave longer words alone');
  assertEq(match(attempt('lock', 'rock', 0.95, 'near rock')), 'good', 'possible echo of a neighbouring word');
  for (const index of [0, 1, 2]) {
    for (const change of [{ alternativeOnly: true as const }, { confidence: undefined },
      { segmentIndex: 1 }, { startMsInSegment: null }, { endMsInSegment: 0 }]) {
      const input = attempt('like', 'bike');
      Object.assign(input.timeline[index]!, change);
      assertEq(match(input), 'good', 'three independent words on one valid clock are required');
    }
  }
  const delayed = attempt('like', 'bike');
  Object.assign(delayed.timeline[2]!, { startMsInSegment: 2100, endMsInSegment: 2400 });
  assertEq(match(delayed), 'good', 'a long pause separates attempts');
  const interrupted = attempt('like', 'bike');
  interrupted.insertions.push({
    raw: 'um', norm: 'um', filler: true, discourseMarker: false, segmentIndex: 0,
    atActiveMs: 300, endMsInSegment: null, afterMatchableIndex: 0,
  });
  assertEq(match(interrupted), 'good', 'extra words between the anchors break the pattern');
}

section('a weak extension at the end of a lower-ranked transcript');
{
  function stop({
    extra = 'he', confidence = 0.02, end = 520, split = false, more = false, native = false,
  } = {}) {
    const tokenized = tokenizePassage('that she stayed');
    const aligner = new PassageAligner(tokenized);
    const first = { segment: 'that', startTimeMillis: 0, endTimeMillis: 400, confidence: 0.8 };
    const plain = { transcript: 'that', confidence: 0.8, segments: [first] };
    const startTimeMillis = split ? 250 : 400;
    const extended = {
      transcript: 'that ' + extra, confidence: 0.35, segments: [
        { ...first, endTimeMillis: startTimeMillis },
        { segment: extra, startTimeMillis, endTimeMillis: end, confidence },
      ],
    };
    applyRecognition(aligner, native ? [extended] : [plain, extended], true, end);
    if (more) applyRecognition(aligner, [{ transcript: 'stayed', confidence: 1 }], true, 900);
    const result = buildLiveFallbackResult({
      tokenized, timeline: aligner.timeline, statuses: aligner.refWordStatuses(),
      insertions: aligner.committedInsertions, paceWpm: 120, targetWpm: 120, durationMs: 1500,
      fillerCount: 0, audioUri: null, waveform: [],
    });
    return { matched: aligner.refWordStatuses()[1], status: result.words[1].status };
  }
  assertEq(stop(), { matched: 'matched', status: 'omitted' },
    'a weak fuzzy addition can advance the cursor without earning final credit');
  assertEq(stop({ extra: 'she', end: 400 }).status, 'omitted', 'a zero-length extra has no audio');
  for (const options of [
    { native: true }, { more: true }, { split: true }, { confidence: 0.9 },
    { extra: 'she' }, { extra: 'she', confidence: 0.85, end: 400 },
  ]) assertEq(stop(options).status, 'good', 'preserve an independently supported ending');
}

section('detailed scoring cross-checks recognition and sound evidence');
{
  const tokenized = tokenizePassage('Say thin again.');
  function result(
    transcript: string, middle: object[], reference = tokenized, confidence?: number,
    first?: string, alternatives: string[] = [],
  ) {
    const tokenized = reference;
    const aligner = new PassageAligner(tokenized);
    aligner.beginSegment(0);
    const segments = confidence != null ? transcript.split(' ').map((segment, i) => ({
      segment, startTimeMillis: 1000 * i, endTimeMillis: 1000 * (i + 1), confidence,
    })) : undefined;
    const hypotheses: LiveRecognitionHypothesis[] = [{ transcript, confidence: confidence ?? 0, segments }];
    if (first) hypotheses.unshift({ transcript: first, confidence: 0.95, segments: undefined });
    for (const transcript of alternatives) hypotheses.push({ transcript, confidence: 0 });
    applyRecognition(aligner, hypotheses, true, 3000);
    const assessment = parseAssessmentResponse({
      RecognitionStatus: 'Success',
      NBest: [{ AccuracyScore: 80, PronScore: 75, Words: [
        { Word: 'say', Offset: 0, Duration: 4000000 },
        ...middle,
        { Word: 'again', Offset: 18000000, Duration: 5000000 },
      ] }],
    });
    return buildAzureResult({
      tokenized, timeline: aligner.timeline, statuses: aligner.refWordStatuses(),
      insertions: aligner.committedInsertions, paceWpm: 60, targetWpm: 120, durationMs: 3000,
      fillerCount: 0, audioUri: null, waveform: [], assessments: [assessment],
      chunks: buildChunks(tokenized, aligner.timeline, [3000], [0]),
      segments: { durationsMs: [3000], activeStartMs: [0] },
    })!;
  }
  const omitted = { Word: 'thin', ErrorType: 'Omission' };
  const extra = { Word: 'sin', ErrorType: 'Insertion', Offset: 6000000, Duration: 3500000 };
  for (const pair of [[omitted, extra], [extra, omitted]]) {
    const speech = result('Say sin again', pair);
    assertEq(speech.words.length, 3, 'replacement is not counted as a second error');
    assertEq(speech.words[1].status, 'mispronounced', 'corroborated replacement is an attempt');
    assertEq(speech.words[1].audioStartMs, 600, 'replay the actual attempt');
    assertEq(speech.spokenWords, 3, 'spoken replacement contributes to pace');
  }
  assertEq(result('Say again', [omitted, extra]).words[1].status, 'omitted', 'no live corroboration');
  assertEq(result('Say again', [omitted]).words[1].status, 'omitted', 'real skip stays omitted');
  const brief = { Word: 'thin', ErrorType: 'None', AccuracyScore: 69, Offset: 6000000, Duration: 800000,
    Phonemes: [5, 24, 0].map(AccuracyScore => ({ Phoneme: '', AccuracyScore })) };
  const gap = result('Say again', [brief]);
  assertEq(gap.words[1].status, 'omitted', 'isolated skip with no well-supported sound');
  assertEq(gap.words[1].audioStartMs, undefined, 'no spurious audio replay');
  const fast = result('Say thin again', [brief]);
  assertEq(fast.words[1].status, 'good', 'fast reductions alone are not omissions');
  assertEq(fast.words[1].phonemes, undefined, 'unnamed phonemes stay out of feedback');
  assertEq(result('Say again', [{ ...brief, Duration: 2500000 }]).words[1].status, 'good', 'longer speech');
  assertEq(result('Say again', [{ ...brief, Phonemes: [{ AccuracyScore: 90 }, ...brief.Phonemes] }])
    .words[1].status, 'good', 'one strong sound contradicts the skip');
  assertEq(result('Say again', [{ ...brief, Phonemes: [] }]).words[1].status, 'good', 'absent evidence');

  const ship = tokenizePassage('Say ship again.');
  const vowel = { Phoneme: 'ɪ', AccuracyScore: 67,
    NBestPhonemes: [{ Phoneme: 'i', Score: 100 }, { Phoneme: 'ɪ', Score: 23 }] };
  const assessed = { Word: 'ship', ErrorType: 'None', AccuracyScore: 94, Offset: 6000000, Duration: 4000000,
    Phonemes: [{ Phoneme: 'ʃ', AccuracyScore: 100 }, vowel, { Phoneme: 'p', AccuracyScore: 53 }] };
  const check = (spoken: string, data: object) => result('Say ' + spoken + ' again', [data], ship).words[1];
  assertEq(check('sheep', assessed).status, 'mispronounced', 'live and acoustic vowel change despite a high word score');
  assertEq(focusPhoneme(check('sheep', assessed))?.phoneme, 'ɪ', 'the disputed vowel takes priority over a lower final /p/ score');
  assertEq(focusPhoneme(check('sheep', assessed))?.heard?.[0].phoneme, 'i', 'name only the corroborated alternative');
  assertEq(focusPhoneme(check('ship', assessed)), null, 'a passing word does not receive a specific correction');
  const coached = result('Say sheep again', [assessed], ship);
  assertEq(buildSpeechCoachStats(coached).weakSounds, [{ word: 'ship', phoneme: 'ɪ', heard: 'i', score: 67 }],
    'coaching focuses on the same vowel and preserves its score');
  assertEq(buildSpeechCoachStats({ ...coached, source: 'live' }).weakSounds, undefined,
    'basic feedback has no sound claims even if given word details');
  assertEq(buildSpeechCoachStats(result('Say ship again', [assessed], ship)).weakSounds, undefined,
    'an accepted word cannot become a sound correction through coaching');
  const unclear = { ...assessed, ErrorType: 'Mispronunciation', AccuracyScore: 35 };
  assertEq(focusPhoneme(check('ship', unclear))?.phoneme, 'p', 'ordinary provider flag with one weak sound');
  assertEq(focusPhoneme(check('ship', { ...unclear, Phonemes: [
    { Phoneme: 'ʃ', AccuracyScore: 53 }, vowel, { Phoneme: 'p', AccuracyScore: 53 },
  ] })), null, 'two equally weak sounds cannot identify one target');
  assertEq(check('ship', assessed).status, 'good', 'a phoneme alternative alone is inconclusive');
  assertEq(check('shop', assessed).status, 'good', 'wrong vowel alternative cannot corroborate the live word');
  // The recognizer can disagree on the ending, yet both engines can
  // independently identify the same change at the start of a word.
  const peak = tokenizePassage('Say peak again.');
  const initialP = { Phoneme: 'p', AccuracyScore: 28,
    NBestPhonemes: [{ Phoneme: 'b', Score: 98 }, { Phoneme: 'p', Score: 12 }] };
  const peakAudio = { ...assessed, Word: 'peak', Offset: 11_000_000, Duration: 7_000_000,
    Syllables: [{ Syllable: 'pik', Grapheme: 'peak', AccuracyScore: 80 }],
    Phonemes: [initialP, { Phoneme: 'i', AccuracyScore: 94 }, { Phoneme: 'k', AccuracyScore: 82 }] };
  const beginning = (data: object, confidence = 0.8, first?: string, spoken = 'beaks') =>
    result('Say ' + spoken + ' again', [data], peak, confidence, first).words[1];
  const disputed = beginning(peakAudio);
  assertEq(disputed.status, 'mispronounced', 'isolated replacement with a corroborated initial consonant');
  assertEq(disputed.score, 94, 'retain the original assessment');
  assertEq(disputed.contrastIndex, 0, 'the correction only identifies the first consonant');
  assertEq(focusPhoneme(disputed)?.heard?.[0].phoneme, 'b', 'the named first choice agrees with the replacement');
  assertEq(beginning(peakAudio, 0.8, undefined, 'peak').status, 'good', 'an unchanged control stays clear');
  assertEq(beginning(peakAudio, 0.8, undefined, 'leaks').status, 'good', 'different first consonant');
  assertEq(beginning(peakAudio, 0.8, undefined, 'baking').status, 'good', 'do not infer a longer word from its onset');
  assertEq(beginning(peakAudio, 0.49).status, 'good', 'uncertain live replacement');
  assertEq(beginning(peakAudio, 0.8, 'Say peak again').status, 'good', 'only a reranked replacement');
  assertEq(result('Say beaks again', [peakAudio], peak, 0.95, undefined, ['Say peak again']).words[1].status,
    'good', 'the expected word survives among the other readings');
  assertEq(beginning(peakAudio, 0.8, 'They beaks again').status, 'good', 'only a reranked anchor');
  assertEq(beginning({ ...peakAudio, Offset: 3_000_000 }).status, 'good', 'unrelated audio interval');
  assertEq(beginning({ ...peakAudio, Duration: 0 }).status, 'good', 'untimed sound');
  assertEq(beginning({ ...peakAudio, Syllables: [] }).status, 'good', 'no syllable evidence');
  assertEq(beginning({ ...peakAudio, Syllables: [...peakAudio.Syllables, ...peakAudio.Syllables] }).status,
    'good', 'do not infer a multisyllable word from its onset');
  for (const [name, first] of [
    ['strong sound', { ...initialP, AccuracyScore: 80 }],
    ['narrow margin', { ...initialP, NBestPhonemes: [{ Phoneme: 'b', Score: 98 }, { Phoneme: 'p', Score: 65 }] }],
    ['tied alternatives', { ...initialP, NBestPhonemes: [{ Phoneme: 'b', Score: 98 }, { Phoneme: 'f', Score: 98 }] }],
    ['no symbol', { ...initialP, Phoneme: '' }],
  ] as const) {
    assertEq(beginning({ ...peakAudio, Phonemes: [first, ...peakAudio.Phonemes.slice(1)] }).status,
      'good', 'an ambiguous beginning stays clear with ' + name);
  }
  assertEq(beginning({ ...peakAudio, Phonemes: [initialP, { Phoneme: 'i', AccuracyScore: 28 }, peakAudio.Phonemes[2]] })
    .status, 'good', 'two equally weak sounds cannot localize a change');
  const unnamed = { ...assessed, Phonemes: assessed.Phonemes.map(p => ({ AccuracyScore: p.AccuracyScore })) };
  assertEq(check('sheep', unnamed).status, 'good', 'a fuzzy match plus unnamed sounds cannot identify the vowel');
  assertEq(result('Say sheep again', [unnamed], ship, 0.9).words[1].status,
    'mispronounced', 'a confident alternative and a weak sound agree on a localized vowel contrast');
  assertEq(result('Say sheep again', [unnamed], ship, 0.2).words[1].status,
    'good', 'weak live evidence with no named sound cannot create a new flag');
  assertEq(check('sheep', { ...unnamed, Phonemes: [100, 100, 100].map(AccuracyScore => ({ AccuracyScore })) })
    .status, 'good', 'strong sounds without named disagreement stay clear');
  // The right-hand word was not recognized. Center timing must still
  // overlap the same acoustic event and the disagreement must be clear.
  const aligned = { ...assessed, Offset: 11_000_000, Duration: 7_000_000 };
  const partial = (data: object, confidence = 0.9, first?: string) =>
    result('Say sheep', [data], ship, confidence, first).words[1].status;
  assertEq(partial(aligned), 'mispronounced', 'one exact anchor plus matching time and named evidence');
  assertEq(partial(assessed), 'good', 'adjacent speech does not overlap');
  assertEq(partial({ ...aligned, Duration: 0 }), 'good', 'a point is not a word interval');
  assertEq(partial({ ...aligned, Duration: 2_000_000 }), 'good', 'insufficient overlap on the longer interval');
  assertEq(partial({ ...aligned, Phonemes: unnamed.Phonemes }), 'good', 'missing IPA still needs two anchors');
  assertEq(partial(aligned, 0.6), 'good', 'weak recognition cannot substitute for an anchor');
  assertEq(partial(aligned, 0.9, 'Say shop'), 'good', 'reranking does not supply a missing anchor');
  assertEq(partial({ ...aligned, Phonemes: [aligned.Phonemes[0], { ...vowel,
    NBestPhonemes: [{ Phoneme: 'i', Score: 100 }, { Phoneme: 'ɪ', Score: 90 }] }, aligned.Phonemes[2]] }),
    'good', 'a narrow margin needs both anchors');

  const reranked = (first: string, data = assessed) =>
    result('Say ship again', [data], ship, 0.45, first).words[1];
  assertEq(reranked('Say sheep again').status, 'mispronounced',
    'named evidence can confirm the first-choice contrast hidden by passage selection');
  assertEq(reranked('Say shop again').status, 'good', 'a different first-choice vowel stays clear');
  assertEq(reranked('They sheep again').status, 'good', 'both anchors must have independent support');
  assertEq(result('Say ship again', [unnamed], ship, 0.45, 'Say sheep again').words[1].status,
    'good', 'without names the preferred transcript stands');
  const back = tokenizePassage('Say back again.');
  const bag = { ...assessed, Word: 'back', Phonemes: [
    { Phoneme: 'b', AccuracyScore: 100 }, { Phoneme: 'æ', AccuracyScore: 66 },
    { Phoneme: 'k', AccuracyScore: 42, NBestPhonemes: [{ Phoneme: 'g', Score: 100 }, { Phoneme: 'k', Score: 36 }] },
  ] };
  assertEq(result('Say back again', [bag], back, 0.4, 'Say bag again').words[1].status,
    'mispronounced', 'a single first-choice replacement is anchored even without a fuzzy match');
  assertEq(result('Say back again', [bag], back, 0.4, 'Say bag please again').words[1].status,
    'good', 'a longer aside has no unique first-choice word');

  const west = tokenizePassage('Say west again.');
  const sound = { ...assessed, Word: 'west', AccuracyScore: 67, Phonemes: [
    { Phoneme: 'w', AccuracyScore: 26, NBestPhonemes: [{ Phoneme: 'v', Score: 100 }, { Phoneme: 'w', Score: 28 }] },
    ...['ɛ', 's', 't'].map(Phoneme => ({ Phoneme, AccuracyScore: 93 })),
  ] };
  const withOption = (confidence: number | undefined, ...choices: string[]) =>
    result('Say best again', [sound], west, confidence, undefined, choices).words[1];
  const supported = withOption(0.42, 'Say vest again');
  assertEq(supported.status, 'mispronounced', 'another reading and the named first sound agree');
  assertEq(supported.contrastIndex, 0, 'preserve an initial consonant contrast at slot zero');
  assertEq(focusPhoneme(supported)?.phoneme, 'w', 'an alternative can also identify the sound to practice');
  const ambiguous = { ...sound, Phonemes: [
    ...sound.Phonemes.slice(0, 2),
    { Phoneme: 's', AccuracyScore: 20, NBestPhonemes: [{ Phoneme: 'n', Score: 99 }] },
    sound.Phonemes[3],
  ] };
  assertEq(result('Say best again', [ambiguous], west, 0.42, undefined,
    ['Say went again']).words[1].contrastIndex, 2, 'an alternative on a different sound in the same word');
  assertEq(result('Say best again', [ambiguous], west, 0.42, undefined,
    ['Say vest again', 'Say went again']).words[1].status, 'good', 'conflicting alternatives cannot pick a sound');
  assertEq([supported.score, supported.audioStartMs, supported.audioEndMs], [67, 600, 1000],
    'an alternative never replaces the score or acoustic span');
  for (const confidence of [undefined, -1, 0, 0.75, 0.99]) {
    assertEq(withOption(confidence, 'Say vest again').status, 'good',
      'only measured uncertainty allows evidence from a different reading');
  }
  for (const other of [[], ['Say rest again'], ['They vest again'], ['Say vest again', 'Say west again']]) {
    assertEq(withOption(0.42, ...other).status, 'good', 'no unambiguous corroborating reading');
  }
  assertEq(result('Say west again', [sound], west, 0.4, undefined, ['Say vest again']).words[1].status,
    'good', 'a different reading cannot overturn an independently recognized reference word');
  assertEq(result('Say best again', [sound], west, 0.4, 'They best again', ['Say vest again']).words[1].status,
    'good', 'an alternative cannot supply its own left anchor');
  const numericOption = (scores: number[]) =>
    result('Say sing again', [{ ...assessed, Word: 'thin',
      Phonemes: scores.map(AccuracyScore => ({ AccuracyScore })) }],
    tokenized, 0.4, undefined, ['Say sin again']).words[1].status;
  assertEq(numericOption([32, 71, 98]), 'mispronounced', 'an isolated replacement with one weak consonant');
  assertEq(numericOption([32, 32, 98]), 'good', 'a tied sound cannot localize a replacement');
  assertEq(numericOption([65, 71, 98]), 'good', 'a marginal sound cannot confirm a secondary reading');
  const tempo = { ...assessed, Word: 'tempo', Phonemes: [
    ...['t', 'ɛ', 'm', 'p'].map(Phoneme => ({ Phoneme, AccuracyScore: 95 })),
    { Phoneme: 'oʊ', AccuracyScore: 58, NBestPhonemes: [{ Phoneme: 'l', Score: 100 }] },
  ] };
  assertEq(result('Say tempo again', [tempo], tokenizePassage('Say tempo again.'), 0.55,
    'Say temple again').words[1].status, 'good', 'a change of syllable structure is not a single contrast');

  const marginal = { ...unnamed, ErrorType: 'Mispronunciation', AccuracyScore: 55 };
  assertEq(check('ship', marginal).status, 'good', 'exact recognition with support resolves a borderline flag');
  assertEq(check('ship', marginal).score, 55, 'retain the measured word score');
  assertEq(result('Say ship again', [marginal], ship, 0.05).words[1].status,
    'mispronounced', 'an uncertain transcript cannot dismiss a pronunciation flag');
  assertEq(result('Say ship again', [marginal], ship, 0.95).words[1].status,
    'good', 'a confident word may corroborate the sound evidence');
  assertEq(result('Say ship again', [marginal], ship, 0.55, 'Say sheep again').words[1].status,
    'mispronounced', 'choosing a reference-matching alternative is not independent agreement');
  assertEq(result('Say ship again', [marginal], ship, 0.55, 'They say ship again').words[1].status,
    'good', 'an earlier insertion does not invalidate an independently heard word');
  const even = { ...marginal, Phonemes: [52, 55, 52].map(AccuracyScore => ({ AccuracyScore })) };
  assertEq(result('Say ship again', [even], ship, 0.96).words[1].status, 'good',
    'independent confident recognition between two exact neighbours resolves even marginal support');
  assertEq(result('Say ship again', [even], ship, 0.65).words[1].status, 'mispronounced',
    'ordinary confidence still needs at least one well supported sound');
  assertEq(result('Say ship again', [even], ship, 0.99, 'Say shop again').words[1].status, 'mispronounced',
    'a selected alternative cannot provide independent agreement');
  assertEq(result('Say ship again', [even], ship, 0.99, 'They ship again').words[1].status, 'mispronounced',
    'both local anchors must also come from the first choice');
  assertEq(result('Say ship again', [{ ...even, AccuracyScore: 6 }], ship, 0.99).words[1].status, 'mispronounced',
    'an exact transcript cannot dismiss a severe pronunciation rating');
  assertEq(result('Say ship again', [{ ...even, Phonemes: [{ AccuracyScore: 0 }, ...even.Phonemes.slice(1)] }],
    ship, 0.99).words[1].status, 'mispronounced', 'a failed sound remains visible');
  const uniform = { ...marginal, AccuracyScore: 44,
    Phonemes: [44, 44, 44].map(AccuracyScore => ({ AccuracyScore })) };
  assertEq(result('Say ship again', [uniform], ship, 0.98).words[1].status, 'good',
    'independent recognition and consistent support across all sounds');
  assertEq(result('Say ship again', [uniform], ship, 0.83).words[1].status, 'mispronounced',
    'uniform scores alone are inconclusive');
  assertEq(result('Say ship again', [uniform], ship, 0.98, 'Say shop again').words[1].status, 'mispronounced',
    'reference-aware reranking cannot supply independent recognition');
  const uneven = { ...uniform, Phonemes: [44, 24, 44].map(AccuracyScore => ({ AccuracyScore })) };
  assertEq(result('Say ship again', [uneven], ship, 0.98).words[1].status, 'mispronounced',
    'a localized weak sound remains visible');
  const energy = tokenizePassage('Say energy again.');
  const rhotic = { ...marginal, Word: 'energy', AccuracyScore: 40,
    Syllables: ['en', 'er', 'gy'].map(Grapheme => ({ Grapheme, AccuracyScore: 50 })),
    Phonemes: [
      { Phoneme: 'ɛ', AccuracyScore: 90 }, { Phoneme: 'n', AccuracyScore: 40 },
      { Phoneme: 'ɝ', AccuracyScore: 35, NBestPhonemes: [{ Phoneme: 'ɚ', Score: 99 }] },
      { Phoneme: 'dʒ', AccuracyScore: 95 }, { Phoneme: 'i', AccuracyScore: 50 },
    ] };
  const reduced = result('Say energy again', [rhotic], energy, 0.98).words[1];
  assertEq(reduced.status, 'good', 'a reduced rhotic vowel in a multisyllabic word');
  assertEq(focusPhoneme(reduced), null, 'retain the raw scores without contradicting the cleared verdict');
  assertEq(buildSpeechCoachStats({ ...coached, words: [reduced] }).weakSounds, undefined,
    'a cleared reduction stays clear in the coach request');
  assertEq(reduced.phonemes?.[2].heard?.[0].phoneme, 'ɚ', 'keep the measured vowel');
  assertEq(reduced.score, 40, 'the numeric rating is unchanged');
  assertEq(result('Say energy again', [rhotic], energy, 0.6).words[1].status, 'mispronounced',
    'weak live support cannot dismiss a sound conflict');
  assertEq(result('Say energy again', [{ ...rhotic, Syllables: [{ Grapheme: 'energy' }] }],
    energy, 0.98).words[1].status, 'mispronounced', 'missing evidence of multiple syllables');
  const conflict = { ...rhotic, Phonemes: [...rhotic.Phonemes.slice(0, -1),
    { Phoneme: 'i', AccuracyScore: 40, NBestPhonemes: [{ Phoneme: 'ɪ', Score: 99 }] }] };
  assertEq(result('Say energy again', [conflict], energy, 0.98).words[1].status, 'mispronounced',
    'a second, unrelated sound conflict still matters');
  const thin = { ...unnamed, Word: 'thin', Phonemes: [65, 100, 100].map(AccuracyScore => ({ AccuracyScore })) };
  assertEq(result('Say sin again', [thin], tokenized, 0.05).words[1].status, 'good',
    'an uncertain replacement cannot establish a specific change from unnamed sounds');
  assertEq(result('Say sin again', [thin], tokenized, 0.9).words[1].status, 'mispronounced',
    'a confident direct replacement can corroborate the weak sound');
  const consonant = (expected: string, heard: string, scores: number[], confidence = 0.9) =>
    result('Say ' + heard + ' again', [{ ...unnamed, Word: expected,
      Phonemes: scores.map(AccuracyScore => ({ AccuracyScore })) }],
    tokenizePassage('Say ' + expected + ' again.'), confidence).words[1].status;
  for (const [first, second, scores] of [
    ['seat', 'sheet', [36, 100, 100]], ['right', 'light', [78, 100, 100]],
    ['berry', 'very', [57, 81, 92, 80]],
  ] as [string, string, number[]][]) {
    for (const [written, spoken] of [[first, second], [second, first]]) {
      assertEq(consonant(written, spoken, scores), 'mispronounced', 'a confirmed change in the initial sound');
      assertEq(consonant(written, spoken, scores.map(() => 100)), 'good', 'spelling alone gives no evidence');
      assertEq(consonant(written, written, scores), 'good', 'the matching clean control stays clear');
    }
  }
  assertEq(consonant('seat', 'sheet', [43, 66, 100]), 'good', 'the vowel also needs support');
  assertEq(consonant('seat', 'sheep', [43, 100, 100]), 'good', 'two changed consonants');
  assertEq(consonant('beat', 'beet', [100, 40, 100]), 'good', 'overlapping vowel spellings');
  assertEq(consonant('seat', 'sheet', [100, 100, 32]), 'good', 'a weak final sound cannot confirm an onset');
  assertEq(consonant('right', 'light', [33, 60, 100, 100]), 'good', 'unexpected phone count');
  const fan = tokenizePassage('Say fan again.');
  const van = (scores: number[], confidence?: number, first?: string) =>
    result('Say van again', [{ ...unnamed, Word: 'fan',
      Phonemes: scores.map(AccuracyScore => ({ AccuracyScore })) }], fan, confidence, first).words[1].status;
  assertEq(van([60, 72, 100], 0.42), 'mispronounced',
    'two independent anchors and a uniquely weak consonant support a tentative change');
  assertEq(van([60, 72, 100], 0.42, 'They van again'), 'good',
    'a rescored neighbour cannot anchor a tentative change');
  assertEq(van([60, 72, 100]), 'good', 'absent confidence is not a measured fuzzy choice');
  assertEq(van([60, 60, 100], 0.42), 'good', 'a tied minimum is not localized');
  assertEq(van([60, 55, 100], 0.42), 'good', 'a below-average sound alone is insufficient');
  assertEq(van([65, 90, 100], 0.42), 'good', 'a moderately supported sound needs a stronger live word');
  const weakFan = { ...unnamed, Word: 'fan',
    Phonemes: [42, 80, 90].map(AccuracyScore => ({ AccuracyScore })) };
  for (const reverse of [false, true]) {
    const other = [{ Word: 'van' }, { Word: 'and' }];
    const middle = reverse ? [...other, weakFan] : [weakFan, ...other.reverse()];
    const phrase = tokenizePassage(reverse ? 'Say van and fan again.' : 'Say fan and van again.');
    const echo = result('Say van and van again', middle, phrase, 0.42);
    assertEq(echo.words[reverse ? 3 : 1].status, 'good',
      'a tentative echo of a nearby word is not independent consonant evidence');
    const selected = reverse ? 'Say van and man again' : 'Say man and van again';
    assertEq(result(selected, middle, phrase, 0.42, undefined, ['Say van and van again'])
      .words[reverse ? 3 : 1].status, 'good', 'a secondary reading can also echo a neighbour');
  }
  const weakVowel = { ...unnamed, Phonemes: [90, 20, 100].map(AccuracyScore => ({ AccuracyScore })) };
  assertEq(result('Say sheep again', [weakVowel], ship, 0.42).words[1].status,
    'good', 'a uniquely weak vowel cannot confirm a tentative spelling');
  assertEq(check('sheep', marginal).status, 'mispronounced', 'fuzzy matches cannot clear flags');
  assertEq(check('ship', { ...marginal, Phonemes: assessed.Phonemes }).status, 'mispronounced', 'clear acoustic conflict remains');
  assertEq(check('ship', { ...marginal, AccuracyScore: 18 }).status, 'mispronounced', 'severe score remains');
  assertEq(check('ship', { ...marginal, Phonemes: [] }).status, 'mispronounced', 'no guessing when detail is absent');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
