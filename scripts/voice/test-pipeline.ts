import assert from 'node:assert/strict';
import { coachingMeasurements } from '@/convex/coachPrompt';
import { audioPauses } from '@/services/audio-pauses';
import { buildWavHeader, wavDurationMs } from '@/services/wav';
import response from '../fixtures/azure-phoneme-response.json';
import { assess, judge, practice, practiceUpdates, recognitionEdits, scriptedSpeech } from './pipeline';
import { historyRecord, pairedChanges, summarize, wordChanges } from './report';
import { generateTake, speakers } from './speakers';

// Pin the actual labels as well as the seed. Removing the injections shouldn't
// turn these regression tests into a green suite of exclusively clean reads.
const expected = [
  // omissions, fillers, markers, pauses, substitutions
  [1, 0, 0, 0, 0], [0, 3, 0, 0, 0], [0, 0, 0, 0, 1], [0, 0, 0, 3, 0],
  [0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 4, 0, 1, 0], [0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0], [0, 0, 2, 0, 0],
];
for (const [i, speaker] of speakers.entries()) {
  const take = generateTake(speaker, 1337, 1);
  const run = practice(take, scriptedSpeech(take));
  const { expected: e, issues, missedAlternates, coach, events } = judge(take, run.result, undefined, run.base.insertions);
  assert.equal(coach.mode, speaker.id === 'james' ? 'drill' : 'passage');
  assert.deepEqual([e.omitted, e.fillers, e.markers, e.pauses, e.alternates], expected[i], speaker.id);
  assert.deepEqual(issues, [], speaker.id);
  assert.equal(events?.fillers.matched.length, e.fillers);
  assert.equal(events?.markers.matched.length, e.markers);
  assert.equal(missedAlternates, null, 'basic scoring never evaluates pronunciation');
  assert(run.chunks.length && run.chunks.every(c => c.endMs - c.startMs <= 28_000));
  if (speaker.id === 'emma') assert.equal(run.chunks.length, 2);
}

// Sarah said "there [you know] it is" without a break. The matched words
// were 1.6 s apart. The phrase in the middle must not be scored as silence.
const continuous = generateTake(speakers[1], 42, 5);
const flow = practice(continuous, scriptedSpeech(continuous)).result;
assert.equal(flow.fillerCount, 3);
assert.equal(flow.pauseCount, 0);
const emma = generateTake(speakers[3], 1337, 1);
assert.equal(practice(emma, scriptedSpeech(emma)).result.longestPauseMs, 2188);

const james = generateTake(speakers[2], 42, 38);
const { result: replacements, base: paired } = practice(james, scriptedSpeech(james));
assert.equal(replacements.paceWpm, 124, 'spoken substitutions contribute to pace');
assert.deepEqual(paired.insertions.map(i => [i.substitutionMatchableIndex, i.norm]), [
  [6, 'first'], [9, 'sink'], [12, 'sank'], [15, 'pass'],
], 'all four substituted words stay anchored, including first for thirst');
assert.equal(replacements.spokenWords, 32, 'four substitutions in 36 words');

// A marker-shaped word used in place of a target is still a spoken
// attempt. Keep it available to cross-check a matching assessment insertion.
for (const [reference, spoken, index] of [
  ['light and right', 'right and right', 0],
  ['like and bike', 'like and like', 2],
] as const) {
  const tokens = spoken.split(' ').map((text, i) => ({
    text, index: i, kind: i === index ? 'substitution' as const : 'word' as const,
    startMs: i * 1000, endMs: (i + 1) * 1000, pauseBeforeMs: 0,
  }));
  const pair = { ...james, reference, tokens };
  const speech = scriptedSpeech(pair);
  const segments = speech.segments!.map(s => ({ ...s, confidence: 0.95 }));
  const bytes = new Uint8Array(44 + 32_000 * 3);
  bytes.set(buildWavHeader({ channels: 1, sampleRate: 16000, bitsPerSample: 16 }, bytes.length - 44));
  const reading = practice(pair, { ...speech, segments }, bytes);
  assert.equal(reading.result.discourseMarkerCount, 0);
  assert.equal(reading.result.paceWpm, 60);
  assert.equal(reading.base.insertions[0].substitutionMatchableIndex, index);
  const verified = await assess(reading, bytes, pair.locale, async () => ({
    RecognitionStatus: 'Success', NBest: [{ AccuracyScore: 80, PronScore: 80,
      Words: reference.split(' ').flatMap((Word, i) => i === index ? [
        { Word, ErrorType: 'Omission' }, { Word: tokens[i].text, ErrorType: 'Insertion' },
      ] : [{ Word, ErrorType: 'None' }]),
    }],
  }));
  assert.equal(verified.result.words[index].status, 'mispronounced');
  assert.equal(verified.result.words.length, 3, 'corroborated replacement consumed once');
  const record = historyRecord(pair, verified.result, judge(pair, verified.result));
  assert.equal(record.intonationMeasured, false, 'a provider response without prosody has no expression sample');
  assert.equal(summarize([{ speaker: pair.speaker, session: 1, path: 'trial', record,
    judgment: judge(pair, verified.result) }]).speakers[0].profile.intonation.samples, 0);
}

const alex = generateTake(speakers[0], 1337, 1);
const script = scriptedSpeech(alex);
const dropped = { transcript: script.transcript.split(' ').slice(1).join(' '), confidence: 1 };
const basic = practice(alex, dropped);
const basicGrade = judge(alex, basic.result);
assert.equal(basicGrade.falseFlags[0].index, 0, 'localize a falsely omitted word');
assert.equal(basicGrade.coach.assessmentSource, 'live');
assert.equal(basicGrade.coach.wordCounts.omitted, alex.omitted.length + 1, 'recognition gaps and actual skips look alike');
assert.equal(basicGrade.coach.wordCounts.mispronounced, 0);
assert.equal(basicGrade.coach.weakSounds, undefined);
const liveCoach = coachingMeasurements(basicGrade.coach);
assert('wordCounts' in liveCoach && liveCoach.wordCounts.omitted === alex.omitted.length + 1);
assert.equal(liveCoach.paceWpm, basicGrade.coach.paceWpm);
for (const key of ['overallScore', 'intonation', 'accuracy', 'fluency', 'completeness', 'weakSounds', 'prosodyFlags']) {
  assert(!(key in liveCoach), 'live coaching excludes ' + key);
}
const freeCoach = coachingMeasurements({
  ...basicGrade.coach, mode: 'freestyle', transcriptExcerpt: 'Today we', pauseCount: 0, durationSeconds: 1,
});
assert('transcriptExcerpt' in freeCoach && freeCoach.transcriptExcerpt === 'Today we');
assert.equal(freeCoach.pauseCount, 0);
assert(!('overallScore' in freeCoach || 'wordCounts' in freeCoach || 'challengingWords' in freeCoach));
assert.equal(recognitionEdits(script.transcript, dropped.transcript).edits, 1);
const hallucinated = { transcript: alex.reference, confidence: 1 };
assert.deepEqual(judge(alex, practice(alex, hallucinated).result).missedOmissions.map(w => w.index), alex.omitted);
const sarah = generateTake(speakers[1], 1337, 1);
const clean = { transcript: sarah.reference, confidence: 1 };
assert(judge(sarah, practice(sarah, clean).result).issues.includes('fillers'));
assert.deepEqual(recognitionEdits('Testing, one two.', 'testing two too'), { words: 3, edits: 2 });

// One duplicate near the start and one missing hesitation near the end.
// Counts alone would clear this case. A one-word boundary shift is fine.
const shifted = scriptedSpeech(sarah).transcript
  .replace('some you know butter,', 'some butter, you know')
  .replace('she uh said', 'she uhh uh said')
  .replace('batter uh better', 'batter better');
const shiftedRun = practice(sarah, { transcript: shifted, confidence: 1 });
const shiftedGrade = judge(sarah, shiftedRun.result, undefined, shiftedRun.base.insertions);
assert.deepEqual(shiftedGrade.issues, ['filler-events']);
assert.equal(shiftedGrade.events?.fillers.matched.length, 2, 'a bigram counts once and uhh matches uh');
assert.deepEqual(shiftedGrade.events?.fillers.extra, [{ text: 'uh', afterMatchableIndex: 6 }]);
assert.deepEqual(shiftedGrade.events?.fillers.missed, [{ text: 'uh', afterMatchableIndex: 34 }]);
const liam = generateTake(speakers[9], 1337, 1);
const markerRun = practice(liam, {
  transcript: scriptedSpeech(liam).transcript.replace('well', 'so'), confidence: 1,
});
const markerGrade = judge(liam, markerRun.result, undefined, markerRun.base.insertions);
assert.deepEqual(markerGrade.issues, ['marker-events'], 'the wrong marker at the correct position is a miss');
const eventSummary = summarize([
  { speaker: sarah.speaker, session: 1, judgment: shiftedGrade, path: 'sarah',
    record: historyRecord(sarah, shiftedRun.result, shiftedGrade) },
  { speaker: liam.speaker, session: 1, judgment: markerGrade, path: 'liam',
    record: historyRecord(liam, markerRun.result, markerGrade) },
]);
assert.deepEqual(eventSummary.totals.fillerEvents,
  { matched: 2, missed: 1, extra: 1, ambiguousLocations: 0, precision: 2 / 3, recall: 2 / 3 });
assert.deepEqual(eventSummary.totals.markerEvents,
  { matched: 1, missed: 1, extra: 1, ambiguousLocations: 0, precision: 0.5, recall: 0.5 });
assert.deepEqual(eventSummary.totals.fillerForms, {
  'you know': { matched: 1, missed: 0, extra: 0 }, uh: { matched: 1, missed: 1, extra: 1 },
}, 'a multi-word filler counts once and a spelling variant stays in the same group');
assert.equal(eventSummary.totals.markerForms?.so.extra, 1, 'unexpected forms remain visible');
assert.equal(eventSummary.totals.markerForms?.well.missed, 1);
assert.deepEqual(eventSummary.speakers[1].fillerForms, {});
assert.equal(eventSummary.speakers[0].markerEvents?.recall, null);
assert.equal(eventSummary.speakers[1].fillerEvents?.precision, null);
assert.equal(eventSummary.totals.coverage, null, 'basic feedback has no detailed coverage');
assert.equal(eventSummary.totals.assessedOnly, null);

// Strict location checks stay active even for adjacent identical phrases.
for (const session of [7, 130]) {
  const repeat = generateTake(speakers[1], 1864797693, session);
  const reading = practice(repeat, scriptedSpeech(repeat));
  const report = judge(repeat, reading.result, undefined, reading.base.insertions);
  assert.deepEqual(report.issues, ['filler-events']);
  assert.equal(report.events?.fillers.ambiguous.length, 1);
  assert.equal(report.events?.fillers.missed.length, 1);
  assert.equal(report.events?.fillers.extra.length, 1);
  assert.equal(report.coach.fillerCount, report.expected.fillers);
  const summary = summarize([{ speaker: repeat.speaker, session, judgment: report, path: 'repeat',
    record: historyRecord(repeat, reading.result, report) }]);
  assert.equal(summary.totals.fillerForms?.['you know'].missed, 1, 'an ambiguous location stays a miss');
}

// Replay a captured provider response through slicing, parsing, anchoring and coaching.
const reference = 'the deep-sea northern';
const wav = new Uint8Array(44 + 32_000 * 4);
wav.set(buildWavHeader({ channels: 1, sampleRate: 16000, bitsPerSample: 16 }, wav.length - 44));
// A later callback locates "before" after an alignment gap. Credit is
// local to the feedback. The timing used to slice recorded audio stays put.
{
  const sample = { ...alex, reference: 'we walk past many streets before you finish' };
  function read(confidence: number) {
    let ms = 0;
    return practiceUpdates(sample, ['we walk', 'ah', 'before', 'you', 'stop'].map(transcript => {
      const segments = transcript.split(' ').map(segment => ({
        segment, startTimeMillis: ms, endTimeMillis: ms += 250,
        confidence: segment === 'before' ? confidence : segment === 'you' ? 0.5 : 0.96,
      }));
      return { isFinal: true, atActiveMs: ms, hypotheses: [{ transcript, confidence: 0.96, segments }] };
    }), wav);
  }
  const weak = read(0.49), confirmed = read(0.95);
  assert.deepEqual(confirmed.chunks, weak.chunks);
  assert.deepEqual(confirmed.base.timeline, weak.base.timeline);
  assert.equal(confirmed.result.paceWpm, 60);
  assert.equal(confirmed.result.paceWpm, weak.result.paceWpm);
  assert.equal(confirmed.result.fillerCount, 1);
  assert.equal(weak.result.spokenWords, 2);
  assert.equal(confirmed.result.spokenWords, 3);
  assert.deepEqual(confirmed.result.words.filter(w => w.status === 'good').map(w => w.word), ['we', 'walk', 'before']);
}

// With no live anchor, unrelated opening noise can rule out rescoring
// the whole transcript. The following first choices still have their own times.
{
  const reference = 'We visited a mountain town on Monday. Gold leaves covered several winding paths today.';
  function read(ending: string, confidence = 0.75, pause = 0, ref = reference) {
    let ms = 0;
    return practiceUpdates({ ...alex, reference: ref }, ['side story', ...ending.split(' ')].map((text, i) => {
      if (text === 'several') ms += pause;
      const start = ms;
      ms += i ? 300 : 600;
      const speech = (transcript: string, score: number) => ({
        transcript, confidence: score,
        segments: transcript.split(' ').map((segment, k, words) => ({
          segment, confidence: score,
          startTimeMillis: start + (ms - start) * k / words.length,
          endTimeMillis: start + (ms - start) * (k + 1) / words.length,
        })),
      });
      const chosen = speech(text, text === 'several' ? confidence : 0.93);
      return { isFinal: true, atActiveMs: ms, hypotheses: i ? [chosen] : [speech('under bright stars', 0.35), chosen] };
    }), wav);
  }
  const words = 'gold leaves covered several winding paths today';
  const clear = read(words);
  assert(clear.base.timeline?.every(t => !t), 'the cursor never found a live match');
  assert.deepEqual(clear.chunks, [], 'no assessment slice without a live anchor');
  assert.deepEqual(clear.result.words.map(w => w.status), [...Array(7).fill('omitted'), ...Array(7).fill('good')]);
  assert.equal(clear.result.spokenWords, 7, 'only the confirmed words count');
  assert.equal(clear.result.paceWpm, 105, 'count the overlapping groups once, excluding opening noise');
  // A single timed attempt separates two independent pairs. It can
  // sound uncertain or be a different word. Credit neither the attempt
  // nor the unsupported words at the ends of the reading.
  for (const partial of [
    read(words, 0.749), read('gold leaves covered some winding paths today'),
    read('gold leaves covered several winding paths yesterday', 0.749),
  ]) {
    assert.deepEqual(partial.result.words.filter(w => w.status === 'good').map(w => w.word),
      ['leaves', 'covered', 'winding', 'paths']);
    assert.equal(partial.result.spokenWords, 4);
    assert.equal(partial.result.paceWpm, 60);
    assert.deepEqual(partial.base.timeline, clear.base.timeline, 'keep the original live positions');
    assert.deepEqual(partial.chunks, [], 'word credit alone cannot anchor an assessment');
  }
  for (const uncertain of [
    read('gold leaves covered'), read(words, 0.98, 1500), read(words, 0.749, 1500),
    read(words, 0.749, 0, reference + ' Gold leaves covered several winding paths today.'),
    read('gold leaves covered um several winding paths today', 0.749),
    read('gold leaves covered several winding paths', 0.749, 0, reference.replace(' paths today.', ' paths.')),
    read('gold leaves covered several winding leaves today', 0.749, 0, reference.replace('winding paths', 'winding leaves')),
    read(words, 0.98, 0, reference + ' Gold leaves covered several winding paths today.'),
    read('gold leaves covered winding paths today'), read('gold leaves covered um several winding paths'),
  ]) assert.equal(uncertain.result.spokenWords, 0, 'a gap, hesitation or ambiguous phrase cannot supply four words');
  const changed = read('gold leaves covered several winding paths yesterday');
  assert.equal(changed.result.spokenWords, 6);
  assert.equal(changed.result.words.at(-1)?.status, 'omitted', 'a different last word stays unmatched');
}

// Four independently timed first choices locate the entire ending.
// Include the skipped opening in the reference, never in the word count.
{
  const sample = { ...alex, reference: 'We passed an empty office near the pier. Several lamps shone brightly.' };
  const updates = 'several lamps shone brightly'.split(' ').map((segment, i) => ({
    isFinal: true, atActiveMs: 320 * (i + 1),
    hypotheses: [{ transcript: segment, confidence: 0.9, segments: [{
      segment, startTimeMillis: i * 320, endTimeMillis: (i + 1) * 320, confidence: 0.9,
    }] }],
  }));
  const ending = practiceUpdates(sample, updates, wav);
  const statuses = [...Array(8).fill('omitted'), ...Array(4).fill('good')];
  assert.deepEqual(ending.result.words.map(w => w.status), statuses);
  assert.equal(ending.result.spokenWords, 4);
  assert.equal(ending.result.paceWpm, 60);
  assert.equal(ending.chunks.length, 1);
  const response = await assess(ending, wav, sample.locale, async (bytes, text) => {
    assert.equal(text, sample.reference);
    assert.equal(wavDurationMs(bytes), 1880, 'include the ending and normal trailing padding');
    return { RecognitionStatus: 'Success', NBest: [{ PronScore: 67, AccuracyScore: 98, Words: text.split(' ').map((Word, i) => ({
      Word, ErrorType: i < 8 ? 'Omission' : 'None', AccuracyScore: i < 8 ? 0 : 98,
    })) }] };
  });
  assert.deepEqual(response.coverage, { assessed: 12, missing: [], unanchored: 0 });
  assert.deepEqual(response.result.words.map(w => w.status), statuses);
  assert.deepEqual(practiceUpdates(sample, updates.slice(0, -1), wav).chunks, []);
}

// The live cursor stopped in the first sentence. A later final can
// establish where the reader continued without approving "stop" for "finish".
{
  const sample = { ...alex, reference: 'We walk past many streets. Before you finish.' };
  function read(confidence: number, last = 'stop', pause = 0, ending?: {
    text: string; confidence?: number; reference?: string;
  }) {
    let ms = 0;
    const phrases = ['we walk', 'ah', 'before', 'you', last];
    if (ending) phrases.push(ending.text);
    const reading = ending ? { ...sample, reference: ending.reference ??
      'We walk past many streets. Before you pack again.' } : sample;
    return practiceUpdates(reading, phrases.map((transcript, i) => {
      if (transcript === 'before') ms += pause;
      const segments = transcript.split(' ').map(segment => ({
        segment, startTimeMillis: ms, endTimeMillis: ms += 300,
        confidence: segment === 'you' ? confidence : i === 5 ? ending?.confidence ?? 0.98 : 0.98,
      }));
      return { isFinal: true, atActiveMs: ms, hypotheses: [{ transcript, confidence: 0.96, segments }] };
    }), wav);
  }
  const confirmed = read(0.75), single = read(0.74);
  assert.deepEqual(confirmed.base.timeline, single.base.timeline, 'keep the live anchors');
  const timings = (run: typeof confirmed) => run.base.insertions.map(t =>
    [t.norm, t.afterMatchableIndex, t.startMsInSegment, t.endMsInSegment, t.atActiveMs]);
  assert.deepEqual(timings(confirmed), timings(single), 'keep original insertion and event times');
  assert.equal(confirmed.result.words.at(-1)?.status, 'omitted');
  assert.equal(confirmed.result.fillerCount, 1);
  assert.equal(confirmed.chunks.length, 1);
  assert.equal(confirmed.chunks[0].referenceText, sample.reference);
  assert.equal(confirmed.chunks[0].endMs, 2400, 'include the disputed ending and the usual padding');
  for (const held of [single, read(0.49), read(0.98, 'stop', 1500)]) {
    assert.equal(held.chunks[0].matchableEnd, 5, 'one isolated match or a pause leaves the clip alone');
  }
  const endpoint = read(0.65, 'back', 0, { text: 'again', confidence: 0.9 });
  assert.equal(endpoint.chunks[0].matchableEnd, 9, 'a confirmed word and the independent last word locate the sentence');
  assert.equal(endpoint.result.words.at(-1)?.status, 'omitted', 'audio coverage alone gives no word credit');
  assert.equal(endpoint.result.words.at(-2)?.status, 'omitted', 'keep the disputed pack/back position');
  for (const ending of [
    { text: 'again', confidence: 0.899 }, { text: 'later' }, { text: 'again again' },
    { text: 'again', reference: 'We walk past many streets. Before you pack this again.' },
    { text: 'again', reference: 'We walk again past streets. Before you pack again.' },
  ]) {
    assert.equal(read(0.65, 'back', 0, ending).chunks[0].matchableEnd, 5,
      'the independent ending must be confident, literal, unique and at the expected distance');
  }
  const response = await assess(confirmed, wav, sample.locale, async (bytes, text) => {
    assert.equal(wavDurationMs(bytes), 2400);
    assert.equal(text, sample.reference);
    return { RecognitionStatus: 'Success', NBest: [{ PronScore: 86, AccuracyScore: 89, Words: text.split(' ').map((Word, i) => ({
      Word, ErrorType: i === 7 ? 'Mispronunciation' : 'None', AccuracyScore: i === 7 ? 21 : 99,
    })) }] };
  });
  assert.equal(response.coverage.assessed, 8);
  assert.equal(response.result.words.at(-1)?.status, 'mispronounced', 'the final verdict comes from assessment');
}

// The recognizer finalized “jest” before “again” located the substitution.
// Detailed feedback can now check that sound without changing the basic
// result, the audio slice, or the fallback on an unassessed word.
{
  const sample = { ...alex, reference: 'now say chest again' };
  const segments = 'now say jest again'.split(' ').map((segment, i) => ({
    segment, confidence: 0.93, startTimeMillis: i * 300, endTimeMillis: (i + 1) * 300,
  }));
  const whole = practice(sample, { transcript: 'now say jest again', confidence: 0.93, segments }, wav);
  const split = practiceUpdates(sample, segments.map(s => ({
    isFinal: true, atActiveMs: s.endTimeMillis,
    hypotheses: [{ transcript: s.segment, segments: [s], confidence: s.confidence }],
  })), wav);
  assert.deepEqual(split.chunks, whole.chunks);
  assert.equal(split.base.insertions[0].substitution, false);
  assert.equal(split.result.paceWpm, 60, 'all four words were attempted over four seconds');
  assert.equal(split.result.paceWpm, whole.result.paceWpm);
  assert.equal(split.result.words.find(w => w.word === 'chest')?.status, 'omitted');
  const basic = structuredClone(split.result);
  const provider = (scores?: number[], missing = false) => async (_: Uint8Array, text: string) => {
    assert.equal(text, sample.reference);
    return { RecognitionStatus: 'Success', NBest: [{ AccuracyScore: 90, PronScore: 90,
      Words: text.split(' ').map((Word, i) => ({
        Word, ErrorType: 'None', AccuracyScore: 90, Offset: i * 3_000_000, Duration: 3_000_000,
        Phonemes: i === 2 ? scores?.map(AccuracyScore => ({ Phoneme: '', AccuracyScore })) : undefined,
      })).filter((_, i) => !missing || i !== 2),
    }] };
  };
  const confirmed = provider([32, 90, 90, 90]);
  const combined = await assess(whole, wav, sample.locale, confirmed);
  const revised = await assess(split, wav, sample.locale, confirmed);
  assert.deepEqual(revised.result.words, combined.result.words);
  assert.equal(revised.result.words[2].status, 'mispronounced');
  const prior = { ...split, base: { ...split.base, assessmentEvidence: undefined } };
  assert.equal((await assess(prior, wav, sample.locale, confirmed)).result.words[2].status, 'good');
  for (const weak of [provider(), provider([95, 32, 90, 90])]) {
    assert.equal((await assess(split, wav, sample.locale, weak)).result.words[2].status, 'good',
      'the spelling alone cannot establish a weak first sound');
  }
  const incomplete = await assess(split, wav, sample.locale, provider(undefined, true));
  assert.deepEqual(incomplete.coverage.missing, [2]);
  assert.equal(incomplete.result.words[2].status, 'omitted', 'uncovered words keep their original live verdict');
  assert.deepEqual(split.result, basic);

  const read = (speech: string, delay = 0) => practiceUpdates(sample, speech.split(' ').map((segment, i) => {
    const startTimeMillis = i * 300 + (segment === 'again' ? delay : 0);
    const endTimeMillis = startTimeMillis + 300;
    return { isFinal: true, atActiveMs: endTimeMillis, hypotheses: [{
      transcript: segment, confidence: 0.93, segments: [{ segment, startTimeMillis, endTimeMillis }],
    }] };
  }), wav).result;
  for (const words of ['now say again', 'now say say again', 'now say um again', 'now say well again',
    'now say four five again', 'now say jest jest again']) {
    assert.equal(read(words).paceWpm, 45, 'no extra attempt for ' + words);
  }
  assert.equal(read('now say jest again', 1500).paceWpm, 45, 'a pause separates the possible attempt');
  assert.equal(read('now say chest chest again').paceWpm, 60, 'a repeat cannot exceed the passage length');
}
const take = { ...alex, omitted: [], reference, tokens: reference.split(' ').map((text, index) => ({
  text, index, kind: 'word' as const, startMs: 1000 * index, endMs: 1000 * (index + 1), pauseBeforeMs: 0,
})) };
const run = practice(take, scriptedSpeech(take), wav);
const { result: detailed, coverage } = await assess(run, wav, take.locale, async (bytes, text) => {
  assert.equal(text, reference);
  assert.equal(wavDurationMs(bytes), 3600);
  return response;
});
assert.deepEqual(coverage, { assessed: 3, missing: [], unanchored: 0 });
// The recognizer spans the entire gap with a word. The recording contains
// one real two-second hesitation with a click halfway through.
const pcm = new Int16Array(wav.buffer, 44);
assert.equal(audioPauses(wav), undefined, 'silence has no reliable edges');
pcm.fill(2000);
assert.equal(audioPauses(wav), undefined, 'steady noise is not a fluent read');
pcm.fill(0, 16_000, 48_000);
pcm.fill(30000, 31_984, 32_016); // 2 ms click straddling a frame boundary
const acoustic = practice(take, scriptedSpeech(take), wav);
assert.equal(acoustic.result.pauseCount, 1);
assert.equal(acoustic.result.longestPauseMs, 2000);
const reassessed = await assess(acoustic, wav, take.locale, async () => response);
assert.equal(reassessed.result.longestPauseMs, 2000);
pcm.fill(2000, 39_680, 48_000);
assert.equal(audioPauses(wav)?.pauseCount, 0, '1.48 seconds is below the pause threshold');
pcm.fill(0, 39_680, 40_000);
assert.equal(audioPauses(wav)?.longestPauseMs, 1500);
pcm.fill(0, 0, 16_000);
assert.equal(audioPauses(wav)?.pauseCount, 0, 'leading silence is not a pause');

// The reader starts 1.2 seconds after recording starts and stops well
// before tapping Stop. Only the two quiet edges can be removed from pace.
const padded = new Uint8Array(44 + 32 * 7610);
padded.set(buildWavHeader({ channels: 1, sampleRate: 16000, bitsPerSample: 16 }, padded.length - 44));
const samples = new Int16Array(padded.buffer, 44);
samples.fill(2000, 16 * 1200, 16 * 2700);
samples.fill(2000, 16 * 4700, 16 * 5800);
const spoken = scriptedSpeech(take);
const delayed = { ...spoken, segments: spoken.segments!.map((s, i) => ({
  ...s, startTimeMillis: [1200, 2000, 4700][i], endTimeMillis: [2000, 2700, 5800][i],
})) };
const timed = practice(take, delayed, padded);
assert.equal(audioPauses(padded)?.speechSpanMs, 4720, 'preserve quiet consonant margins');
assert.equal(timed.result.durationMs, 7610, 'full recording length is still available');
assert.equal(timed.result.paceWpm, 38, 'keep the internal two-second pause in reading pace');
assert.equal(timed.result.longestPauseMs, 2000);
assert.equal(timed.result.pauseCount, 1);
assert.equal(timed.result.spokenWords, 3);
assert.equal(practice(take, { transcript: 'the', confidence: 1 }, padded).result.paceWpm, 8,
  'one word is insufficient for a shorter pace interval');
samples[samples.length - 1] = -80;
assert.equal(audioPauses(padded)?.speechSpanMs, 6470, 'even the last partial frame can contain speech');
samples.fill(0);
samples.fill(2000, 16 * 2000, 16 * 3600);
assert.equal(audioPauses(padded)?.speechSpanMs, undefined, 'avoid a rate from under two seconds of speech');
samples.fill(0);
samples.fill(2000, 16 * 480, 16 * 2400);
samples.fill(2000, 16 * 4000, 16 * 7200);
assert.equal(audioPauses(padded)?.speechSpanMs, undefined, 'brief delays do not shorten the measurement');

// The same 1.5 second hesitation must survive a start delay that moves
// both words off the recorder's frame boundaries. Quiet edges cover
// over 90% of this clip when combined with the pause.
for (const delay of [1800, 2111]) {
  samples.fill(24);
  samples.fill(320, 16 * delay, 16 * (delay + 300));
  samples.fill(320, 16 * (delay + 1800), 16 * (delay + 2100));
  assert.deepEqual(audioPauses(padded), { pauseCount: 1, longestPauseMs: 1500, speechSpanMs: 2220 });
}
samples.fill(55);
samples.fill(180, 16 * 1500, 16 * 5000);
assert.equal(audioPauses(padded), undefined, 'measured background is too loud for a reliable edge');

const partial = structuredClone(response);
partial.NBest[0].Words.pop();
const incomplete = await assess(run, wav, take.locale, async () => partial);
assert.deepEqual(incomplete.coverage.missing, [2]);
assert.equal(incomplete.result.words.filter(w => w.status !== 'inserted')[2].basicOnly, true,
  'the live match at the uncovered position has no pronunciation judgment');
const skipped = { ...take, omitted: [1], tokens: take.tokens.filter(t => t.index !== 1) };
const liveSkip = practice(skipped, scriptedSpeech(skipped), wav);
const placeholder = await assess(liveSkip, wav, take.locale, async () => ({
  RecognitionStatus: 'Success', NBest: [{ AccuracyScore: 99, PronScore: 99, Words: [
    { Word: 'the', ErrorType: 'None' }, { Word: 'deep-sea' }, { Word: 'northern', AccuracyScore: 95 },
  ] }],
}));
assert.deepEqual(placeholder.coverage, { assessed: 2, missing: [1], unanchored: 0 });
assert.equal(placeholder.result.words[1].status, 'omitted', 'text alone cannot clear a live skip');
assert.equal(placeholder.result.words[1].basicOnly, true, 'an ungraded placeholder retains transcript attribution');
partial.NBest[0].Words = [{ ...partial.NBest[0].Words[0], Word: 'unrelated' }];
await assert.rejects(assess(run, wav, take.locale, async () => partial), /No assessed words matched/);
const graded = judge(take, detailed, undefined, run.base.insertions);
const azureSummary = summarize([{ result: detailed, coverage }, incomplete].map((item, i) => {
  const judgment = judge(take, item.result, undefined, run.base.insertions);
  return { speaker: take.speaker, session: i + 1, path: 'fixture-' + i, judgment, coverage: item.coverage,
    basic: judge(take, run.result, undefined, run.base.insertions), record: historyRecord(take, item.result, judgment) };
}));
assert.deepEqual(azureSummary.totals.coverage,
  { sessions: 2, assessed: 5, reference: 6, missing: 1, unanchored: 0, rate: 5 / 6 });
assert.equal(azureSummary.totals.falseMispronunciations, 1);
assert.equal(azureSummary.totals.falseOmissions, 0);
assert.equal(azureSummary.totals.basicFlaggedAlternates, 0);
assert.deepEqual(graded.falseFlags, [{ index: 2, word: 'northern', verdict: 'mispronounced' }]);
assert.deepEqual(graded.coach.challengingWords, ['northern']);
assert.equal(graded.coach.weakSounds, undefined, 'a weak word does not imply any particular weak sound');
const measuredCoach = coachingMeasurements({ ...graded.coach, durationSeconds: 1, overallScore: 87,
  prosodyFlags: { unexpectedBreaks: 1 }, weakSounds: [{ word: 'northern', phoneme: 'n', score: 25 }] });
assert(!('overallScore' in measuredCoach || 'intonation' in measuredCoach));
assert('accuracy' in measuredCoach && measuredCoach.accuracy === graded.coach.accuracy);
assert.deepEqual(measuredCoach.weakSounds, [{ word: 'northern', phoneme: 'n', score: 25 }]);
assert.deepEqual(measuredCoach.prosodyFlags, { unexpectedBreaks: 1 });
assert.equal(detailed.words[0].phonemes?.[0].heard?.[0].phoneme, 's');
await assert.rejects(assess(run, wav, take.locale, async () => ({})), /Missing word assessment/);

// A live skip can flag a swap or detect an omission even when Azure never
// assessed the target. Check missing positions independently on both reads.
async function targetCase(
  session: number, change: 'word' | 'substitution' | 'skip', error: 'None' | 'Mispronunciation' | 'Omission' | null,
) {
  const reference = 'say thin again';
  const tokens = take.tokens.map(t => ({ ...t, text: reference.split(' ')[t.index] }))
    .filter(t => t.index !== 1 || change !== 'skip')
    .map(t => t.index === 1 && change === 'substitution' ? { ...t, text: 'sin', kind: change } : t);
  const sample = { ...take, session, reference, tokens, omitted: change === 'skip' ? [1] : [] };
  const reading = practice(sample, scriptedSpeech(sample), wav);
  const { result, coverage } = await assess(reading, wav, sample.locale, async () => ({
    RecognitionStatus: 'Success', NBest: [{ AccuracyScore: 95, PronScore: 95, Words: [
      { Word: 'say', ErrorType: 'None' }, ...(error ? [{ Word: 'thin', ErrorType: error }] : []),
      { Word: 'again', ErrorType: 'None' },
    ] }],
  }));
  const judgment = judge(sample, result, undefined, reading.base.insertions);
  return { speaker: sample.speaker, session, path: String(session), judgment, coverage,
    contrastPair: change === 'skip' ? undefined : String(Math.ceil(session / 2)),
    record: historyRecord(sample, result, judgment) };
}
const pairs = await Promise.all([
  targetCase(1, 'word', 'None'), targetCase(2, 'substitution', null),
  targetCase(3, 'word', null), targetCase(4, 'substitution', 'Mispronunciation'),
  targetCase(5, 'word', null), targetCase(6, 'substitution', null),
  targetCase(7, 'word', 'None'), targetCase(8, 'substitution', 'Mispronunciation'),
  targetCase(9, 'word', 'None'), targetCase(10, 'substitution', 'None'),
  targetCase(11, 'skip', null), targetCase(12, 'skip', 'Omission'), targetCase(13, 'skip', 'None'),
]);
const targetMetrics = summarize(pairs).totals;
assert.deepEqual(targetMetrics.pairedTargets, { targets: 5, alteredOnly: 4, cleanOnly: 0, both: 0, neither: 1 });
assert.equal(targetMetrics.flaggedAlternates, 4);
assert.equal(targetMetrics.omissionRecall, 2 / 3);
assert.deepEqual(targetMetrics.assessedOnly, {
  omissions: { assessed: 2, detected: 1, missing: 1, recall: 0.5 },
  alternates: { assessed: 3, flagged: 2, missing: 2 },
  pairedTargets: { targets: 2, alteredOnly: 1, cleanOnly: 0, both: 0, neither: 1,
    missingCleanOnly: 1, missingAlteredOnly: 1, missingBoth: 1 },
});
assert.equal(summarize(pairs.slice(0, 2)).totals.assessedOnly?.pairedTargets?.targets, 0);
assert.equal(summarize([pairs[10]]).totals.assessedOnly?.omissions.recall, null);
assert.equal(summarize([pairs[1]]).totals.assessedOnly?.pairedTargets, null, 'no control recording');

const skips = (await Promise.all([
  targetCase(1, 'word', 'None'), targetCase(2, 'skip', 'Omission'),
  targetCase(3, 'word', 'None'), targetCase(4, 'skip', 'Mispronunciation'),
  targetCase(5, 'word', 'Mispronunciation'), targetCase(6, 'skip', 'Omission'),
  targetCase(7, 'word', 'Mispronunciation'), targetCase(8, 'skip', 'None'),
  targetCase(9, 'word', null), targetCase(10, 'skip', 'Omission'),
  targetCase(11, 'word', 'None'), targetCase(12, 'skip', null),
  targetCase(13, 'word', null), targetCase(14, 'skip', null),
])).map(row => ({ ...row, contrastPair: undefined, omissionPair: String(Math.ceil(row.session / 2)) }));
const skipMetrics = summarize(skips).totals;
assert.equal(skipMetrics.pairedTargets, null);
assert.deepEqual(skipMetrics.unchangedReadings, {
  sessions: 7, withFalseFlags: 2, affectedRate: 2 / 7, words: 21, falseFlags: 2,
});
// Two word warnings on the same control affect one reading. An unrelated
// timing issue on a different control should not raise the warning rate.
const cleanTake = skips[0];
const flaggedTake = skips[4];
const warnings = summarize([
  { ...cleanTake, judgment: { ...cleanTake.judgment, issues: ['pace'] } },
  { ...flaggedTake, judgment: { ...flaggedTake.judgment, falseFlags: [
    ...flaggedTake.judgment.falseFlags, { index: 2, word: 'again', verdict: 'omitted' },
  ] } },
  skips[1], pairs[1],
]);
assert.deepEqual(warnings.totals.unchangedReadings, {
  sessions: 2, withFalseFlags: 1, affectedRate: 0.5, words: 6, falseFlags: 2,
});
assert.deepEqual(warnings.speakers[0].unchangedReadings, warnings.totals.unchangedReadings);
assert.deepEqual(summarize([pairs[1], skips[1]]).totals.unchangedReadings, {
  sessions: 0, withFalseFlags: 0, affectedRate: null, words: 0, falseFlags: 0,
});
assert.deepEqual(skipMetrics.pairedOmissions, {
  targets: 7, alteredOnly: 4, cleanOnly: 1, both: 1, neither: 1,
}, 'flagging a skipped word as mispronounced does not identify the omission');
assert.deepEqual(skipMetrics.assessedOnly?.pairedOmissions, {
  targets: 4, alteredOnly: 1, cleanOnly: 1, both: 1, neither: 1,
  missingCleanOnly: 1, missingAlteredOnly: 1, missingBoth: 1,
});
assert.equal(summarize([skips[0], skips[3]]).totals.pairedOmissions, null, 'separate pairs never match');
assert.equal(summarize([skips[1]]).totals.assessedOnly?.pairedOmissions, null);
assert.equal(summarize(skips.slice(-2)).totals.assessedOnly?.pairedOmissions?.targets, 0);

// One newly flagged control can cancel a gain on a different pair.
// The changed recordings in the first pair have identical verdicts.
const oldPairs = pairs.slice(6, 10);
const newPairs = await Promise.all([
  targetCase(7, 'word', 'Mispronunciation'), targetCase(8, 'substitution', 'Mispronunciation'),
  targetCase(9, 'word', 'None'), targetCase(10, 'substitution', 'Omission'),
]);
assert.equal(summarize(oldPairs).totals.pairedTargets!.alteredOnly,
  summarize(newPairs).totals.pairedTargets!.alteredOnly);
assert.deepEqual(pairedChanges([...oldPairs].reverse(), newPairs), {
  gained: 1, lost: 1, changes: [
    { label: 'alternate', index: 1, word: 'thin', control: '7', path: '8', before: 'alteredOnly', after: 'both' },
    { label: 'alternate', index: 1, word: 'thin', control: '9', path: '10', before: 'neither', after: 'alteredOnly' },
  ],
});
assert.equal(pairedChanges(oldPairs, oldPairs), undefined);
assert.equal(pairedChanges([oldPairs[3]], [newPairs[3]]), undefined, 'no control, no paired gain');
const reclassified = await targetCase(8, 'substitution', 'Omission');
assert.equal(pairedChanges(oldPairs, [oldPairs[0], reclassified, ...oldPairs.slice(2)]), undefined);
const missedSkip = [{ ...skips[0] }, { ...skips[1], judgment: skips[3].judgment }];
assert.deepEqual(pairedChanges(missedSkip, skips.slice(0, 2)), {
  gained: 1, lost: 0, changes: [
    { label: 'omission', index: 1, word: 'thin', control: '1', path: '2', before: 'neither', after: 'alteredOnly' },
  ],
});
assert.throws(() => pairedChanges(oldPairs, newPairs.slice(1)), /different paired targets/);

// Equal totals can conceal movement in both directions. Insertions are
// separate from the display indices in the answer key.
const before = { ...detailed, words: [
  { word: 'say', status: 'good' }, { word: 'um', status: 'inserted' },
  { word: 'thin', status: 'omitted' }, { word: 'again', status: 'mispronounced' },
] } satisfies typeof detailed;
const after = { ...detailed, words: [
  { word: 'say', status: 'omitted' }, { word: 'thin', status: 'mispronounced' }, { word: 'again', status: 'good' },
] } satisfies typeof detailed;
assert.deepEqual(wordChanges(before, after, pairs[1].judgment).map(c => [c.index, c.label, c.outcome]), [
  [0, 'clean', 'regressed'], [1, 'alternate', 'reclassified'], [2, 'clean', 'fixed'],
]);
assert.equal(wordChanges(before, after, skips[1].judgment)[1].outcome, 'regressed');
assert.equal(wordChanges(after, before, skips[1].judgment)[1].outcome, 'fixed');
// A standalone dash inherits a display status. It is not a spoken word,
// but the answer key still uses the display index of the following word.
const punctuated = { ...before, words: before.words.map(w =>
  w.word === 'thin' ? { ...w, word: '—' } : w) };
const revised = { ...after, words: after.words.map(w =>
  w.word === 'thin' ? { ...w, word: '—' } : w) };
const labels = { ...pairs[1].judgment,
  alternateVerdicts: pairs[1].judgment.alternateVerdicts.map(w => ({ ...w, index: 2 })) };
assert.deepEqual(wordChanges(punctuated, revised, labels).map(c => [c.index, c.label, c.outcome]), [
  [0, 'clean', 'regressed'], [2, 'alternate', 'regressed'],
]);
assert.throws(() => wordChanges(before, { ...after, words: after.words.slice(1) }, skips[1].judgment),
  /different reference/);
console.log('Voice regression, recognition errors and detailed feedback replay passed.');
