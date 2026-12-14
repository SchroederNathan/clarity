import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PASSAGES } from '@/constants/passages';
import { tokenizePassage } from '@/lib/passage-text';
import response from '../fixtures/azure-phoneme-response.json';
import { buildWavHeader, sliceWav } from '@/services/wav';
import { pauseStats } from '@/services/scoring';
import { selectAppleRecognition } from './apple';
import { azureAssessor, requestBudget } from './azure';
import { loadCorpus, recordingTranscript } from './corpus';
import { judge, practice, scriptedSpeech } from './pipeline';
import { EmptySpeechError, verifyRender } from './render';
import {
  generateGapPair, generateMixedOpening, generateOmissionPair, generateOpeningPair, generateRotatedTake, generateSingleContrast,
  generateTake, generateVariedContrast, speakers,
} from './speakers';

// Apple reported "UMU" and a lower-confidence, timed "UM you" over the
// same audio. The latter also recovers a passage word ("state you had").
const timed = (segment: string, startTimeMillis: number, endTimeMillis: number) => ({
  transcript: segment, segments: [{ segment, startTimeMillis, endTimeMillis }], confidence: 0.9,
});
const start = timed('state', 0, 300);
const acronym = timed('UMU', 300, 1020);
const end = timed('had', 1020, 1200);
const alternate = {
  transcript: 'UM you', confidence: 0.54,
  segments: [...timed('UM', 300, 840).segments, ...timed('you', 840, 1020).segments],
};
const raw = timed('state UMU had', 0, 1200);
const selected = selectAppleRecognition('state you had', raw, [[start], [acronym, alternate], [end]], 1200);
assert.equal(selected.transcript, 'state UM you had');
assert.equal(selected.segments?.[2].startTimeMillis, 840);
assert.equal(selected.nativeTop, raw, 'keep the original wording for pronunciation evidence');
const replayed = practice({ ...generateTake(speakers[0], 1337, 1), reference: 'state you had' }, selected);
assert.deepEqual(replayed.base.timeline?.map(w => w?.alternativeOnly), [undefined, true, undefined],
  'only the word recovered by matching against the passage lacks independent support');
assert.equal(raw.transcript, 'state UMU had');
assert.equal(selectAppleRecognition('state you had', raw, undefined, 1200), raw, 'legacy recording');
const untimed = selectAppleRecognition('state you had', raw,
  [[start], [acronym, { ...alternate, segments: [] }], [end]], 1200);
assert.equal(untimed.transcript, 'state UM you had');
assert.deepEqual(untimed.segments, [], 'never drop the untimed phrase from alignment');

// A final alternative ends with a hesitation and the next phrase starts
// with its right-hand anchor. Never invent a time at callback arrival.
const head = timed('we', 0, 300);
const tail = timed('agree', 450, 800);
const full = timed('we agree', 0, 800);
const withExtra = selectAppleRecognition('we agree', full,
  [[head, { transcript: 'we uh', confidence: 0.3 }], [tail]], 4000);
assert.equal(withExtra.transcript, full.transcript);
assert.equal(withExtra.segments, full.segments);
const anchored = practice({ ...generateTake(speakers[0], 1337, 1), reference: 'we agree' }, withExtra).base;
assert.equal(anchored.fillerCount, 1);
assert.equal(anchored.insertions[0].afterMatchableIndex, 0);
const delayed = anchored.insertions.map(i => ({ ...i, atActiveMs: 4000 }));
assert.deepEqual(pauseStats(anchored.timeline!, [0], delayed), { pauseCount: 0, longestPauseMs: 0 });

// A one-word phrase between other phrases has no local anchors until
// the selected transcript is reassembled. Offsets count words, not phrases.
const multi = timed('Now say best again', 0, 1200);
const assembled = selectAppleRecognition('Now say west again', multi,
  [[timed('Now say', 0, 400)], [timed('best', 400, 800), timed('vest', 400, 800)], [timed('again', 800, 1200)]],
  1200);
assert.equal(assembled.transcript, multi.transcript);
assert.deepEqual([...assembled.wordAlternatives!], [[2, ['vest']]]);
const attempt = practice({ ...generateTake(speakers[0], 1337, 1), reference: 'Now say west again' }, assembled);
assert.deepEqual(attempt.base.timeline?.[2]?.alternatives, ['vest']);
assert.equal(JSON.stringify(attempt.result).includes('vest'), false, 'alternative readings stay out of session data');

const dir = mkdtempSync(join(tmpdir(), 'clarity-runner-'));
const cli = (...args: string[]) => spawnSync(process.execPath, [resolve('scripts/eval-voice.ts'), ...args],
  { cwd: dir, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, AZURE_SPEECH_KEY: 'test-only', AZURE_SPEECH_REGION: 'westus' } });
const stream = (...args: string[]) => spawnSync(process.execPath, [resolve('scripts/voice/probe-stream.ts'), ...args],
  { cwd: dir, encoding: 'utf8', timeout: 30_000 });
try {
  const batch = cli('--seed', '1337', '--sessions', '5', '--strict');
  assert.equal(batch.status, 0, batch.stderr);
  const folder = batch.stdout.match(/output\/voice-eval\/scripted-1337-\w+/)![0];
  const summary = JSON.parse(readFileSync(join(dir, folder, 'summary.json'), 'utf8'));
  assert.equal(summary.totals.sessions, 50);
  assert.equal(summary.speakers.length, 10);
  const streamed = stream(folder, '--seed', '3612671522');
  assert.equal(streamed.status, 0, streamed.stderr || streamed.stdout);
  const streamedResults = JSON.parse(streamed.stdout);
  assert.equal(streamedResults.seed, 3612671522);
  assert.equal(streamedResults.streams, 100);
  assert.ok(streamedResults.finalsPerMode > 100);
  assert.deepEqual(streamedResults.changes, []);
  assert.deepEqual(streamedResults.baseline, []);
  assert.match(stream(folder, '--seed=-1').stderr, /Usage/);
  const alex = summary.speakers.find((s: { speaker: string }) => s.speaker === 'alex');
  assert.equal(alex.profile.pace.samples, 5);
  assert.equal(alex.weakest, 'pace');
  assert(alex.recommendations.includes('drill-slow-read'));
  const replay = cli('--replay', folder, '--strict');
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), summary.totals);
  const compared = cli('--replay', folder, '--compare', '--strict');
  assert.equal(compared.status, 0, compared.stderr);
  assert.deepEqual(JSON.parse(compared.stdout), {
    legacyCasesWithoutHash: 0, before: summary.totals, after: summary.totals,
    fixed: 0, regressed: 0, reclassified: 0, changes: [],
  });
  assert.match(cli('--compare').stderr, /requires --replay/);
  const checkWords = (folder: string) => cli('--replay', folder, '--compare', '--fail-on-word-regression');
  assert.match(cli('--replay', folder, '--fail-on-word-regression').stderr, /requires --compare/);
  const stableWords = checkWords(folder);
  assert.equal(stableWords.status, 0, stableWords.stderr);
  assert.equal(stableWords.stdout, compared.stdout);
  assert.match(cli('--phrases').stderr, /requires --replay/);
  assert.match(cli('--replay', folder, '--cached').stderr, /requires --replay with --phrases/);
  assert.notEqual(cli('--replay', folder, '--phrases', '--cached', '--azure').status, 0);
  assert.match(cli('--replay', folder, '--phrases', '--compare').stderr, /without --compare/);
  assert.match(cli('--replay', folder, '--phrases').stderr, /Expected saved Apple phrases/);
  assert.notEqual(cli('--replay', folder, '--phrases', '--azure').status, 0);
  assert.notEqual(cli('--compare', '--replay', folder, '--azure').status, 0);
  assert.equal(summary.totals.pairedTargets, null);
  const paired = cli('--seed', '42', '--contrasts');
  assert.equal(paired.status, 0, paired.stderr);
  const pairedFolder = paired.stdout.match(/output\/voice-eval\/scripted-contrasts-42-\w+/)![0];
  const metrics = JSON.parse(readFileSync(join(dir, pairedFolder, 'summary.json'), 'utf8')).totals;
  assert.equal(metrics.unchangedReadings.sessions, 10);
  assert.equal(metrics.unchangedReadings.affectedRate, 0);
  assert.deepEqual(metrics.pairedTargets, {
    targets: 50, alteredOnly: metrics.flaggedAlternates, cleanOnly: 0, both: 0, neither: 50 - metrics.flaggedAlternates,
  });
  assert.deepEqual(JSON.parse(cli('--replay', pairedFolder).stdout), metrics);
  assert(!('pairedOmissions' in metrics));
  const varied = cli('--seed', '42', '--varied-contrasts', '--speaker', 'alex', '--sessions', '8');
  assert.equal(varied.status, 0, varied.stderr);
  const variedFolder = varied.stdout.match(/output\/voice-eval\/scripted-varied-contrasts-42-\w+/)![0];
  const variedMetrics = JSON.parse(readFileSync(join(dir, variedFolder, 'summary.json'), 'utf8')).totals;
  assert.equal(variedMetrics.pairedTargets.targets, 20);
  assert.deepEqual(JSON.parse(cli('--replay', variedFolder).stdout), variedMetrics);
  const single = cli('--seed', '42', '--single-contrasts', '--speaker', 'alex', '--sessions', '48', '--strict');
  assert.equal(single.status, 0, single.stderr);
  const singleFolder = single.stdout.match(/output\/voice-eval\/scripted-single-contrasts-42-\w+/)![0];
  const singleMetrics = JSON.parse(readFileSync(join(dir, singleFolder, 'summary.json'), 'utf8')).totals;
  assert.equal(singleMetrics.unchangedReadings.sessions, 24);
  assert.deepEqual(singleMetrics.pairedTargets, { targets: 24, alteredOnly: 24, both: 0, cleanOnly: 0, neither: 0 });
  assert.deepEqual(JSON.parse(cli('--replay', singleFolder).stdout), singleMetrics);
  // Simulate an older scorer flagging both versions of the same word.
  // Clearing the clean warning should gain the pair, even though the
  // altered recording itself has no changed word in the comparison.
  const control = join(singleFolder, 'alex-00001');
  const altered = join(singleFolder, 'alex-00002');
  const controlFile = join(dir, control, 'report.json');
  const prior = JSON.parse(readFileSync(controlFile, 'utf8'));
  const { take: controlTake } = JSON.parse(readFileSync(join(dir, control, 'case.json'), 'utf8'));
  const [target] = JSON.parse(readFileSync(join(dir, altered, 'report.json'), 'utf8')).judgment.alternateVerdicts;
  prior.result.words[target.index].status = 'omitted';
  prior.judgment = judge(controlTake, prior.result, prior.audio, prior.insertions);
  writeFileSync(controlFile, JSON.stringify(prior));
  const checkPair = cli('--replay', singleFolder, '--compare', '--strict');
  assert.equal(checkPair.status, 0, checkPair.stderr);
  const pairReport = JSON.parse(checkPair.stdout);
  assert.equal(pairReport.before.pairedTargets.both, 1);
  assert.equal(pairReport.after.pairedTargets.both, 0);
  assert.deepEqual(pairReport.pairedChanges, {
    gained: 1, lost: 0, changes: [
      { label: 'alternate', index: target.index, word: target.word, control, path: altered,
        before: 'both', after: 'alteredOnly' },
    ],
  });
  assert.equal(readFileSync(controlFile, 'utf8'), JSON.stringify(prior));
  assert.equal(checkWords(singleFolder).status, 0, 'a recovered pair should pass');
  assert.match(cli('--single-contrasts', '--varied-contrasts').stderr, /cannot be combined/);
  const mixedReadings = cli('--seed', '42', '--paired-mixed', '--speaker', 'alex');
  assert.equal(mixedReadings.status, 0, mixedReadings.stderr);
  const mixedFolder = mixedReadings.stdout.match(/output\/voice-eval\/scripted-mixed-42-\w+/)![0];
  const mixedMetrics = JSON.parse(readFileSync(join(dir, mixedFolder, 'summary.json'), 'utf8')).totals;
  assert.equal(mixedMetrics.sessions, 4);
  assert.equal(mixedMetrics.unchangedReadings.sessions, 1);
  const oneChange = { targets: 1, alteredOnly: 1, both: 0, cleanOnly: 0, neither: 0 };
  assert.deepEqual(mixedMetrics.mixedTargets, { withoutGap: oneChange, withGap: oneChange });
  assert.equal(mixedMetrics.pairedTargets.targets, 2);
  assert.deepEqual(mixedMetrics.pairedOmissions, { ...oneChange, targets: 12, alteredOnly: 12 });
  assert.deepEqual(JSON.parse(cli('--replay', mixedFolder).stdout), mixedMetrics);
  const alone = JSON.parse(cli('--replay', join(mixedFolder, 'alex-00004')).stdout);
  assert.equal(alone.unchangedReadings.affectedRate, null);
  assert.deepEqual(alone.mixedTargets, { withoutGap: null, withGap: null });
  assert.equal(alone.pairedOmissions, null);
  assert.match(cli('--paired-mixed', '--contrasts').stderr, /cannot be combined/);
  const mixedOpening = cli('--seed', '42', '--paired-mixed', '--opening', '--speaker', 'alex', '--sessions', '24');
  assert.equal(mixedOpening.status, 0, mixedOpening.stderr);
  const mixedOpeningFolder = mixedOpening.stdout.match(/output\/voice-eval\/scripted-mixed-opening-42-\w+/)![0];
  const mixedOpeningTotals = JSON.parse(readFileSync(join(dir, mixedOpeningFolder, 'summary.json'), 'utf8')).totals;
  assert.equal(mixedOpeningTotals.sessions, 24);
  assert.equal(mixedOpeningTotals.pairedOmissions.targets, 66);
  assert.equal(mixedOpeningTotals.mixedTargets.withoutGap.targets, 6);
  assert.equal(mixedOpeningTotals.mixedTargets.withGap.targets, 6);
  const mixedOpeningReplay = JSON.parse(cli('--replay', mixedOpeningFolder, '--compare').stdout);
  assert.deepEqual(mixedOpeningReplay.after, mixedOpeningTotals);
  assert.deepEqual(mixedOpeningReplay.changes, []);
  const mixedOpeningTake = JSON.parse(readFileSync(join(dir, mixedOpeningFolder, 'alex-00004/case.json'), 'utf8')).take;
  assert.deepEqual(mixedOpeningTake, generateMixedOpening(speakers[0], 42, 4));
  assert.equal(mixedOpeningTake.omitted[0], 0);
  assert.match(cli('--opening').stderr, /--opening requires --paired-mixed/);
  assert.match(cli('--opening', '--paired-openings').stderr, /--opening requires --paired-mixed/);
  assert.match(cli('--replay', mixedOpeningFolder, '--opening').stderr, /accepts only/);
  for (const mode of ['--contrasts', '--rotate-voices', '--paired-omissions']) {
    assert.match(cli('--varied-contrasts', mode).stderr, /cannot be combined/);
  }
  const omissions = cli('--seed', '1337', '--paired-omissions', '--strict');
  assert.equal(omissions.status, 0, omissions.stderr);
  const omissionFolder = omissions.stdout.match(/output\/voice-eval\/scripted-omissions-1337-\w+/)![0];
  const omissionMetrics = JSON.parse(readFileSync(join(dir, omissionFolder, 'summary.json'), 'utf8')).totals;
  assert.equal(omissionMetrics.sessions, 20);
  assert.deepEqual(omissionMetrics.pairedOmissions, { targets: 10, alteredOnly: 10, cleanOnly: 0, both: 0, neither: 0 });
  assert.equal(omissionMetrics.pairedTargets, null);
  assert.deepEqual(JSON.parse(cli('--replay', omissionFolder).stdout), omissionMetrics);
  assert.match(cli('--paired-omissions', '--rotate-voices', '--audio').stderr, /cannot be combined/);
  assert.match(cli('--paired-omissions', '--contrasts').stderr, /cannot be combined/);
  assert.match(cli('--paired-omissions', '--corpus', 'any.json').stderr, /only accepts --strict/);
  const gapPairs = cli('--seed', '42', '--paired-gaps', '--speaker', 'alex', '--sessions', '12', '--strict');
  assert.equal(gapPairs.status, 0, gapPairs.stderr || gapPairs.stdout);
  const gapFolder = gapPairs.stdout.match(/output\/voice-eval\/scripted-gaps-42-\w+/)![0];
  const gapMetrics = JSON.parse(readFileSync(join(dir, gapFolder, 'summary.json'), 'utf8')).totals;
  assert.equal(gapMetrics.sessions, 12);
  assert.deepEqual(gapMetrics.pairedOmissions, { targets: 33, alteredOnly: 33, cleanOnly: 0, both: 0, neither: 0 });
  assert.deepEqual(JSON.parse(cli('--replay', gapFolder).stdout), gapMetrics);
  const openings = cli('--seed', '42', '--paired-openings', '--speaker', 'alex', '--sessions', '24');
  assert.equal(openings.status, 0, openings.stderr || openings.stdout);
  const openingFolder = openings.stdout.match(/output\/voice-eval\/scripted-openings-42-\w+/)![0];
  const openingMetrics = JSON.parse(readFileSync(join(dir, openingFolder, 'summary.json'), 'utf8')).totals;
  assert.equal(openingMetrics.sessions, 24);
  assert.equal(openingMetrics.pairedOmissions.targets, 66);
  const openingReplay = JSON.parse(cli('--replay', openingFolder, '--compare').stdout);
  assert.deepEqual(openingReplay.after, openingMetrics);
  assert.deepEqual(openingReplay.changes, []);
  const singleOpening = cli('--seed', '42', '--paired-openings', '--speaker', 'alex', '--session', '17');
  const singleOpeningFolder = singleOpening.stdout.match(/output\/voice-eval\/scripted-openings-42-\w+/)![0];
  assert.equal(readFileSync(join(dir, singleOpeningFolder, 'alex-00017/case.json'), 'utf8'),
    readFileSync(join(dir, openingFolder, 'alex-00017/case.json'), 'utf8'));
  assert.equal(JSON.parse(cli('--replay', singleOpeningFolder).stdout).pairedOmissions, null);
  for (const mode of ['--paired-gaps', '--paired-endings', '--paired-mixed', '--single-contrasts']) {
    assert.match(cli('--paired-openings', mode).stderr, /cannot be combined/);
  }
  const endings = cli('--seed', '42', '--paired-endings', '--speaker', 'alex', '--sessions', '36');
  assert.equal(endings.status, 0, endings.stderr || endings.stdout);
  const endingFolder = endings.stdout.match(/output\/voice-eval\/scripted-endings-42-\w+/)![0];
  const endingMetrics = JSON.parse(readFileSync(join(dir, endingFolder, 'summary.json'), 'utf8')).totals;
  assert.equal(endingMetrics.sessions, 36);
  assert.equal(endingMetrics.pairedOmissions.targets, 99);
  const endingReplay = JSON.parse(cli('--replay', endingFolder, '--compare').stdout);
  assert.deepEqual(endingReplay.after, endingMetrics);
  assert.deepEqual(endingReplay.changes, []);
  assert.match(cli('--paired-endings', '--paired-gaps').stderr, /cannot be combined/);
  for (const mode of ['--paired-omissions', '--varied-contrasts', '--contrasts', '--rotate-voices']) {
    assert.match(cli('--paired-gaps', mode).stderr, /cannot be combined/);
    assert.match(cli('--paired-openings', mode).stderr, /cannot be combined/);
    assert.match(cli('--paired-endings', mode).stderr, /cannot be combined/);
  }
  assert.match(cli('--retranscribe', folder).stderr, /requires saved audio/);
  assert.match(cli('--retranscribe', folder, '--azure').stderr, /accepts only --strict/);
  assert.match(cli('--retranscribe', folder, '--replay', folder).stderr, /accepts only --strict/);
  assert.notEqual(cli('--speaker', 'missing').status, 0);
  assert.notEqual(cli('--sessions', '0').status, 0);
  assert.notEqual(cli('--azure', '--corpus', 'any.json').status, 0);
  assert.match(cli('--verify-render').stderr, /requires --audio/);
  assert.match(cli('--rotate-voices').stderr, /requires --audio/);
  assert.match(cli('--rotate-voices', '--audio', '--contrasts').stderr, /--contrasts cannot be combined with --rotate-voices/);
  assert.match(cli('--corpus', 'any.json', '--verify-render').stderr, /only accepts --strict/);

  // Simulate a scoring regression against a previously saved answer key.
  const first = join(dir, folder, 'olivia-00001');
  const file = join(first, 'case.json');
  const report = join(first, 'report.json');
  const savedReport = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(savedReport.caseHash, createHash('sha256').update(readFileSync(file)).digest('hex'));
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.take.tokens.shift();
  writeFileSync(file, JSON.stringify(data));
  const originalIssue = stream(first, '--seed', '0');
  assert.equal(originalIssue.status, 0, originalIssue.stderr || originalIssue.stdout);
  const streamedIssue = JSON.parse(originalIssue.stdout);
  assert.equal(streamedIssue.streams, 2);
  assert.ok(streamedIssue.baseline[0].issues.includes('false-flag'), 'report earlier errors separately');
  assert.match(cli('--replay', first, '--compare').stderr, /Changed evaluation input/);
  const failed = cli('--replay', first, '--strict');
  assert.equal(failed.status, 1);
  assert(JSON.parse(failed.stdout).judgment.issues.includes('false-flag'));
  delete savedReport.caseHash;
  writeFileSync(report, JSON.stringify(savedReport));
  const old = cli('--replay', first, '--compare', '--strict');
  assert.equal(old.status, 1, old.stderr);
  const delta = JSON.parse(old.stdout);
  assert.equal(delta.legacyCasesWithoutHash, 1);
  assert.equal(delta.regressed, 1);
  assert.equal(delta.changes[0].word, savedReport.result.words[0].word);
  assert.equal(readFileSync(report, 'utf8'), JSON.stringify(savedReport), 'comparison preserves the baseline');
  const lostWord = checkWords(first);
  assert.equal(lostWord.status, 1);
  assert.deepEqual(JSON.parse(lostWord.stdout), delta);

  // A known discrepancy can stay in a frozen batch. Two improvements
  // elsewhere should never cancel out a newly missed word.
  const current = practice(data.take, scriptedSpeech(data.take));
  const snapshot = (result: typeof current.result) => {
    const judgment = judge(data.take, result, undefined, current.base.insertions);
    writeFileSync(report, JSON.stringify({
      ...savedReport, result, judgment, insertions: current.base.insertions,
      caseHash: createHash('sha256').update(readFileSync(file)).digest('hex'),
    }));
  };
  snapshot(current.result);
  assert.equal(checkWords(first).status, 0, 'an unchanged warning passes the regression check');
  assert.equal(cli('--replay', first, '--compare', '--strict').status, 1);
  const previousWords = structuredClone(savedReport.result);
  previousWords.words[1].status = previousWords.words[2].status = 'omitted';
  snapshot(previousWords);
  const improvedTotal = checkWords(first);
  const comparison = JSON.parse(improvedTotal.stdout);
  assert.equal(comparison.fixed, 2);
  assert.equal(comparison.regressed, 1);
  assert.equal(improvedTotal.status, 1, 'reject one new error despite two fixes');
  savedReport.result.words[0].word = 'different';
  writeFileSync(report, JSON.stringify(savedReport));
  assert.match(cli('--replay', first, '--compare').stderr, /different reference/);
  rmSync(report);
  assert.match(cli('--replay', first, '--compare').stderr, /report.json/);

  const manifest = join(dir, 'manifest.json');
  const entry = { speaker: 'reader', reference: 'A clean take', file: 'one.wav' };
  writeFileSync(manifest, JSON.stringify([entry, entry]));
  assert.deepEqual(loadCorpus(manifest).map(item => item.take.session), [1, 2]);
  writeFileSync(manifest, JSON.stringify([{ ...entry, speaker: '../escape' }]));
  assert.throws(() => loadCorpus(manifest));

  const annotation = (afterMatchableIndex: number, text = 'uh') => ({ text, afterMatchableIndex });
  for (const fillers of [[annotation(-2)], [annotation(3)], [annotation(1.1)],
    [annotation(1, 'like')], [annotation(1), annotation(0)]]) {
    writeFileSync(manifest, JSON.stringify([{ ...entry, fillers }]));
    assert.throws(() => loadCorpus(manifest));
  }
  writeFileSync(manifest, JSON.stringify([
    { ...entry, reference: 'We — agree now', fillers: [annotation(0)] },
    { ...entry, reference: 'We — agree now', fillers: [annotation(-1), annotation(1), annotation(1, 'um'), annotation(2)] },
  ]));
  const [labeled, several] = loadCorpus(manifest);
  assert.equal(labeled.take.reference, 'We — agree now', 'the recognizer never sees the label');
  assert.equal(recordingTranscript(labeled.take), 'We uh — agree now');
  assert.equal(recordingTranscript(several.take), 'uh We — agree uh um now uh');
  const skipped = { ...entry, reference: 'One — two three four five', omittedMatchableIndices: [0, 2],
    fillers: [annotation(-1), annotation(1, 'um'), annotation(4)] };
  writeFileSync(manifest, JSON.stringify([skipped]));
  const [partial] = loadCorpus(manifest);
  assert.equal(partial.take.reference, skipped.reference, 'recognition still uses the complete prompt');
  assert.deepEqual(partial.take.omitted, [0, 3], 'labels map to display positions once');
  assert.equal(recordingTranscript(partial.take), 'uh — two um four five uh');
  for (const omittedMatchableIndices of [[-1], [0.5], [3], [0, 0], [1, 0], [0, 1, 2]]) {
    writeFileSync(manifest, JSON.stringify([{ ...entry, omittedMatchableIndices }]));
    assert.throws(() => loadCorpus(manifest));
  }
  writeFileSync(manifest, JSON.stringify([{ ...skipped, fillers: [annotation(2)] }]));
  assert.throws(() => loadCorpus(manifest), /spoken word/);
  const complete = { ...entry, reference: 'Count the green leaves on the branch.', omissionPair: 'leaves' };
  const missing = { ...complete, file: 'two.wav', omittedMatchableIndices: [0, 1, 2] };
  for (const invalid of [[complete], [missing, missing], [complete, complete], [complete, missing, missing],
    [complete, { ...missing, speaker: 'other' }], [complete, { ...missing, reference: 'A different passage entirely' }],
    [complete, { ...missing, file: './one.wav' }]]) {
    writeFileSync(manifest, JSON.stringify(invalid));
    assert.throws(() => loadCorpus(manifest), /omission pair/i);
  }
  writeFileSync(manifest, JSON.stringify([missing, entry, complete]));
  const [lateTake, unpaired, fullTake] = loadCorpus(manifest);
  assert.equal(lateTake.take.omissionPair, 'leaves');
  assert.equal(fullTake.take.omissionPair, 'leaves');
  assert(!('omissionPair' in unpaired.take));

  // Validate the wire request without credentials or an external call.
  const settings = { region: 'westus', key: 'test-only', cache: join(dir, 'cache') };
  const bytes = Uint8Array.of(1, 2, 3);
  const live = azureAssessor(join(dir, 'one'), settings, async (url, init) => {
    assert.equal(url.hostname, 'westus.stt.speech.microsoft.com');
    const header = new Headers(init.headers).get('Pronunciation-Assessment')!;
    const params = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    assert.equal(params.ReferenceText, 'Café');
    assert.equal(params.EnableProsodyAssessment, false);
    assert.equal(params.PhonemeAlphabet, 'IPA');
    assert.deepEqual(init.body, bytes);
    return Response.json(response);
  });
  assert.deepEqual(await live(bytes, 'Café', 'en-GB'), response);
  const saved = join(dir, 'two');
  const cached = azureAssessor(saved, settings, async () => { throw new Error('Unexpected network call'); });
  assert.deepEqual(await cached(bytes, 'Café', 'en-GB'), response);
  const offline = azureAssessor(saved);
  assert.deepEqual(await offline(bytes, 'Café', 'en-GB'), response);
  await assert.rejects(offline(bytes, 'Café', 'en-US'), /No saved/);
  await assert.rejects(offline(bytes, 'Other', 'en-GB'), /No saved/);
  await assert.rejects(offline(bytes.slice(1), 'Café', 'en-GB'), /No saved/);

  // Re-score the exact audio in a new directory. A zero-call budget makes
  // accidental submissions impossible, even with missing/corrupted inputs.
  const take = generateTake(speakers[5], 1337, 1);
  const recognition = scriptedSpeech(take);
  const wav = new Uint8Array(44 + take.tokens.at(-1)!.endMs * 32);
  wav.set(buildWavHeader({ channels: 1, sampleRate: 16000, bitsPerSample: 16 }, wav.length - 44));
  new Int16Array(wav.buffer, 44).fill(2000, 8_000);
  const input = { take, recognition, wavHash: createHash('sha256').update(wav).digest('hex'), azure: true };
  const recorded = join(dir, 'recorded');
  mkdirSync(recorded);
  writeFileSync(join(recorded, 'case.json'), JSON.stringify(input));
  assert.match(stream(recorded).stderr, /Expected a scripted reading/);
  const samples = [wav.slice(0, -2), wav, wav.slice()];
  const hashes = join(dir, 'render-hashes');
  const verified = verifyRender(take, hashes, () => samples.shift()!);
  assert.equal(verified.renderHashes.length, 3);
  assert.equal(verified.seenBefore, false);
  assert.notEqual(verified.renderHashes[0], input.wavHash);
  assert.deepEqual(verified.renderHashes.slice(1), [input.wavHash, input.wavHash]);
  assert.deepEqual(verified.wav, wav);
  const repeated = verifyRender(take, hashes, () => wav);
  assert.equal(repeated.seenBefore, true, 'the waveform recurs independently of any judgment');
  assert.equal(repeated.renderHashes.length, 1);
  assert.equal(verifyRender({ ...take, session: 99 }, hashes, () => wav).renderHashes.length, 2,
    'a different script has no prior observations');
  let renders = 0;
  assert.throws(() => verifyRender(take, hashes, () => Uint8Array.of(++renders)), /Inconsistent render/);
  assert.equal(renders, 8, 'never keep retrying inconsistent synthesis');
  let attempts = 0;
  const recovered = verifyRender({ ...take, session: 100 }, hashes, () => {
    if (++attempts <= 2) throw new EmptySpeechError('empty phrase');
    return wav;
  });
  assert.deepEqual(recovered.renderHashes, [null, null, input.wavHash, input.wavHash],
    'two empty attempts cannot count as a repeated waveform');
  attempts = 0;
  assert.throws(() => verifyRender(take, hashes, () => {
    attempts++;
    throw new EmptySpeechError('no samples');
  }), /after 8 attempts: no speech/);
  assert.equal(attempts, 8);
  assert.throws(() => verifyRender(take, hashes, () => { throw new Error('missing voice'); }), /missing voice/);
  const timeout = Object.assign(new Error('say timed out'), {
    code: 'ETIMEDOUT', path: '/usr/bin/say', spawnargs: ['-v', take.voice, '-o', 'clip.wav'],
  });
  attempts = 0;
  const interrupted = verifyRender({ ...take, session: 102 }, hashes, () => {
    if (++attempts === 2) throw timeout;
    return wav;
  });
  assert.deepEqual(interrupted.renderHashes, [input.wavHash, null, input.wavHash]);
  assert.equal(interrupted.renderTimeoutAttempt, 2);
  assert.equal(interrupted.seenBefore, false);
  attempts = 0;
  assert.throws(() => verifyRender(take, hashes, () => {
    attempts++;
    throw timeout;
  }), error => error === timeout);
  assert.equal(attempts, 2, 'a second synthesis timeout stops the take');
  attempts = 0;
  assert.throws(() => verifyRender(take, hashes, () => {
    if (++attempts === 8) throw timeout;
    return Uint8Array.of(9, attempts);
  }), error => error === timeout);
  assert.equal(attempts, 8, 'a timeout cannot extend the render budget');
  for (const other of [{ path: 'ffmpeg' }, { spawnargs: ['-v', '?'] }, { code: 'ENOENT' }]) {
    const failure = Object.assign(new Error('unrelated command failure'), timeout, other);
    attempts = 0;
    assert.throws(() => verifyRender(take, hashes, () => {
      attempts++;
      throw failure;
    }), error => error === failure);
    assert.equal(attempts, 1, 'only retry a timed-out speech render');
  }
  const calls = [0, 0];
  const phrases = verifyRender({ ...take, session: 101 }, hashes, (_, verification) => {
    const parts = [[1, 1, 3], [1, 2, 2]].map((samples, index) => {
      const confirmed = verification.confirmed.get(index);
      if (confirmed) return confirmed[0];
      const speech = Int16Array.of(samples[calls[index]++]);
      verification.observe(index, speech);
      return speech[0];
    });
    return Uint8Array.from(parts);
  });
  assert.deepEqual(calls, [2, 3], 'independently confirm each phrase, even when their first samples agree');
  assert.equal(phrases.renderHashes.length, 3, 'the complete assembly still has to repeat');
  assert.deepEqual(phrases.wav, Uint8Array.of(1, 2));

  const local = (transcript: string) => {
    const run = practice(labeled.take, { transcript, confidence: 1 }, wav);
    return judge(labeled.take, run.result,
      { spanMs: run.base.durationMs, pauseCount: 0, longestPauseMs: 0 }, run.base.insertions);
  };
  assert.equal(local('we uh agree now').events?.fillers.matched.length, 1);
  assert.equal(local('we agree now').events?.fillers.missed.length, 1);
  assert.equal(local('we um agree now').events?.fillers.extra.length, 1);
  assert.equal(local('we um agree now').events?.fillers.matched.length, 0, 'the form matters');
  assert.equal(local('we agree now uh').events?.fillers.matched.length, 0, 'the position matters');

  // Exercise the human-control probe with a local PCM fixture and a
  // known transcript. Inserting "the" has only one possible location.
  const controls = join(dir, 'controls');
  const reader = join(controls, 'reader-00001');
  mkdirSync(reader, { recursive: true });
  const probe = (seed = '42') => spawnSync(process.execPath,
    [resolve('scripts/voice/probe-omissions.ts'), controls, '--seed', seed],
    { cwd: dir, encoding: 'utf8', timeout: 10_000 });
  const swaps = (path = controls, seed = '42', ...options: string[]) => spawnSync(process.execPath,
    [resolve('scripts/voice/probe-substitutions.ts'), path, '--seed=' + seed, ...options],
    { cwd: dir, encoding: 'utf8', timeout: 10_000 });
  const gaps = (path = controls, seed = '42', ...options: string[]) => spawnSync(process.execPath,
    [resolve('scripts/voice/probe-gaps.ts'), path, '--seed=' + seed, ...options],
    { cwd: dir, encoding: 'utf8', timeout: 10_000 });
  const mixed = (path = controls, seed = '42', ...options: string[]) => spawnSync(process.execPath,
    [resolve('scripts/voice/probe-mixed.ts'), path, '--seed=' + seed, ...options],
    { cwd: dir, encoding: 'utf8', timeout: 10_000 });
  const stops = (path = controls, seed = '42') => spawnSync(process.execPath,
    [resolve('scripts/voice/probe-stops.ts'), path, '--seed=' + seed],
    { cwd: dir, encoding: 'utf8', timeout: 10_000 });
  const paceProbe = (path = controls, seed = '42') => spawnSync(process.execPath,
    [resolve('scripts/voice/probe-pace.ts'), path, '--seed=' + seed],
    { cwd: dir, encoding: 'utf8', timeout: 10_000 });
  const clockProbe = (path = controls) => spawnSync(process.execPath,
    [resolve('scripts/voice/probe-clock.ts'), path],
    { cwd: dir, encoding: 'utf8', timeout: 10_000 });
  const coverageProbe = (path: string) => spawnSync(process.execPath,
    [resolve('scripts/voice/probe-coverage.ts'), path],
    { cwd: dir, encoding: 'utf8', timeout: 10_000 });
  const fixture = (transcript: string) => writeFileSync(join(reader, 'case.json'), JSON.stringify({
    take: { ...entry, reference: 'red fox', passageId: 'corpus-1', targetWpm: 150,
      locale: 'en-US', session: 1, recording: true, omitted: [] },
    recognition: { transcript, confidence: 1 }, wavHash: input.wavHash,
  }));
  writeFileSync(join(reader, 'recording.wav'), wav);
  const annotated = { take: labeled.take, recognition: { transcript: 'we uh agree now', confidence: 1 },
    wavHash: input.wavHash };
  writeFileSync(join(reader, 'case.json'), JSON.stringify(annotated));
  const annotatedReplay = cli('--replay', reader);
  assert.equal(annotatedReplay.status, 0, annotatedReplay.stderr);
  const annotatedReport = JSON.parse(annotatedReplay.stdout);
  assert.equal(annotatedReport.recognition.wordErrorRate, 0);
  assert.equal(annotatedReport.injectedFillers, 1);
  assert.deepEqual(annotatedReport.judgment.issues, []);
  assert.match(cli('--reassess', reader, '--azure', '--max-requests', '0').stderr, /requires saved synthetic audio/);
  assert.match(probe().stderr, /Expected clean human controls/);
  assert.match(swaps().stderr, /Expected clean human controls/);
  assert.match(gaps().stderr, /Expected clean human controls/);
  assert.match(mixed().stderr, /Expected clean human controls/);
  assert.match(stops().stderr, /Expected clean human controls/);
  assert.match(clockProbe().stderr, /Expected saved Apple phrases/);
  const delayedStart = { ...entry, reference: 'Please start here we agree now', omittedMatchableIndices: [0, 1, 2] };
  writeFileSync(manifest, JSON.stringify([delayedStart]));
  const [late] = loadCorpus(manifest);
  writeFileSync(join(reader, 'case.json'), JSON.stringify({
    ...annotated, take: late.take, recognition: { transcript: 'we agree now', confidence: 1 },
  }));
  const lateReplay = cli('--replay', reader);
  assert.equal(lateReplay.status, 0, lateReplay.stderr);
  const lateReport = JSON.parse(lateReplay.stdout);
  assert.deepEqual(lateReport.recognition, { words: 3, edits: 0, wordErrorRate: 0 });
  assert.equal(lateReport.omitted, 3);
  assert.equal(lateReport.clean, 3);
  assert.equal(lateReport.unchangedReadings.sessions, 0);
  assert.deepEqual(lateReport.judgment.omissionVerdicts.map((w: { index: number }) => w.index), [0, 1, 2]);
  assert.match(gaps().stderr, /Expected clean human controls/);
  assert.match(cli('--reassess', reader, '--azure', '--max-requests', '0').stderr, /requires saved synthetic audio/);
  const pairedReaders = join(dir, 'paired-readers');
  for (const { take } of [lateTake, unpaired, fullTake]) {
    const path = join(pairedReaders, String(take.session));
    mkdirSync(path, { recursive: true });
    const transcript = recordingTranscript(take);
    const segments = transcript.split(' ').map((segment, i) => ({
      segment, startTimeMillis: i * 300, endTimeMillis: (i + 1) * 300, confidence: 1,
    }));
    const speech = { transcript, segments, confidence: 1 };
    writeFileSync(join(path, 'recording.wav'), wav);
    writeFileSync(join(path, 'case.json'), JSON.stringify({
      take, recognition: speech, recognizer: { phrases: [[speech]] }, wavHash: input.wavHash,
    }));
  }
  const humanPairs = cli('--replay', pairedReaders, '--phrases');
  assert.equal(humanPairs.status, 0, humanPairs.stderr);
  for (const style of ['whole', 'streamed']) {
    const stats = JSON.parse(humanPairs.stdout)[style];
    assert.deepEqual(stats.pairedOmissions, { targets: 3, alteredOnly: 3, both: 0, cleanOnly: 0, neither: 0 });
    assert.equal(stats.recognition.wordErrorRate, 0);
    assert.equal(stats.sessions, 3);
  }
  assert.equal(JSON.parse(cli('--replay', join(pairedReaders, '1')).stdout).pairedOmissions, null);
  const left = timed('we', 701, 1001);
  const right = timed('agree now', 1001, 1150);
  const clocks = JSON.stringify({
    ...annotated, recognition: { transcript: 'we agree now', confidence: 0.9,
      segments: [...left.segments, ...right.segments] },
    recognizer: { phrases: [[left, { transcript: 'we uh', confidence: 0.35 }], [right]] },
  });
  writeFileSync(join(reader, 'case.json'), clocks);
  const adjacent = clockProbe();
  assert.equal(adjacent.status, 0, adjacent.stderr || adjacent.stdout);
  assert.deepEqual(JSON.parse(adjacent.stdout), {
    recordings: 1, callbacks: 2, untimed: 0, segments: 2, roundoff: 1, unavailable: [], changes: [],
  }, 'replay the same hesitation across the iOS seconds conversion');
  assert.equal(clockProbe(reader).stdout, adjacent.stdout);
  assert.equal(readFileSync(join(reader, 'case.json'), 'utf8'), clocks);
  const firstPart = timed('we', 0, 300);
  const secondPart = timed('agree now', 450, 1150);
  const captured = {
    ...annotated, recognition: { transcript: 'we agree now', confidence: 0.9,
      segments: [...firstPart.segments, ...secondPart.segments] },
    recognizer: { phrases: [[firstPart, { transcript: 'we uh', confidence: 0.35 }], [secondPart]] },
  };
  writeFileSync(join(reader, 'case.json'), JSON.stringify(captured));
  const phraseReplay = cli('--replay', controls, '--phrases');
  assert.equal(phraseReplay.status, 0, phraseReplay.stderr);
  const callbacks = JSON.parse(phraseReplay.stdout);
  assert.equal(callbacks.callbacks, 2);
  assert.equal(callbacks.untimed, 0);
  assert.equal(callbacks.streamed.fillerEvents.matched, 1, 'a hesitation between callbacks survives scoring');
  assert.deepEqual(callbacks.whole, callbacks.streamed);
  assert.deepEqual(callbacks.changes, []);
  assert.match(cli('--replay', reader, '--phrases', '--cached').stderr, /saved synthetic Azure case/);
  assert.match(coverageProbe(reader).stderr, /saved synthetic Azure case/);
  assert.equal(cli('--replay', reader, '--phrases').stdout, phraseReplay.stdout);
  writeFileSync(join(reader, 'case.json'), JSON.stringify({ ...captured, recognition: annotated.recognition }));
  assert.match(cli('--replay', reader, '--phrases').stderr, /do not match/);
  const empty = { ...annotated, recognition: { transcript: '', confidence: 0, segments: [] }, recognizer: { phrases: [] } };
  writeFileSync(join(reader, 'case.json'), JSON.stringify(empty));
  const noClock = clockProbe();
  assert.equal(noClock.status, 1);
  assert.deepEqual(JSON.parse(noClock.stdout).unavailable, ['reader-00001']);
  const silent = cli('--replay', reader, '--phrases', '--strict');
  assert.equal(silent.status, 1);
  assert.equal(JSON.parse(silent.stdout).empty, 1, 'an empty transcription stays in the denominator');
  const flagged = cli('--replay', reader, '--strict');
  assert.equal(flagged.status, 1);
  assert.equal(JSON.parse(flagged.stdout).flagged, 1, 'a failed replay still emits one JSON report');
  assert.match(flagged.stderr, /Replay first finding/);
  const synthetic = { ...input, recognizer: { phrases: [[input.recognition]] } };
  writeFileSync(join(reader, 'case.json'), JSON.stringify(synthetic));
  const savedDetailed = cli('--replay', reader, '--phrases');
  assert.equal(savedDetailed.status, 0, savedDetailed.stderr);
  assert.equal(JSON.parse(savedDetailed.stdout).streamed.coverage, null, 'ignore assessment data even on Azure cases');
  assert.match(cli('--replay', reader, '--phrases', '--cached').stderr, /No saved Azure response/);
  assert.equal(readFileSync(join(reader, 'case.json'), 'utf8'), JSON.stringify(synthetic));
  assert.match(swaps().stderr, /Expected clean human controls/);
  const contrast = (word: string, transcript: string, phrases = true) => {
    const speech = timed(transcript, 0, 1200);
    writeFileSync(join(reader, 'case.json'), JSON.stringify({
      take: { ...labeled.take, reference: 'A — ' + word + '!\n\nAgain.', fillers: [] },
      recognition: speech, wavHash: input.wavHash,
      ...(phrases ? { recognizer: { phrases: [[speech]] } } : {}),
    }));
  };
  contrast('LIGHT', 'a light again');
  const contrastInput = readFileSync(join(reader, 'case.json'), 'utf8');
  const contrastResult = swaps();
  const swapped = JSON.parse(contrastResult.stdout);
  assert.equal(contrastResult.status, 1, 'forgiving a real swap is a finding');
  assert.equal(swapped.whole.neither, 1, 'preserve indistinguishable targets in the denominator');
  assert.deepEqual(swapped.trials[0].whole.baselineFlags, []);
  assert.deepEqual(swapped.trials[0].whole.editedFlags, []);
  assert.deepEqual(swapped.whole, swapped.streamed);
  assert.equal(swapped.trials[0].index, 2, 'report display positions across punctuation');
  assert.equal(swapped.trials[0].replacement, 'right');
  assert.equal(swaps(reader).stdout, contrastResult.stdout, 'the single recording reproduces its trial');
  assert.equal(readFileSync(join(reader, 'case.json'), 'utf8'), contrastInput);
  const pairFile = join(dir, 'pairs.json');
  const custom = (pairs: unknown) => {
    writeFileSync(pairFile, JSON.stringify(pairs));
    return swaps(reader, '42', '--word-pairs', pairFile);
  };
  const localPairs = [['might', 'Light'], ['think', 'drink']];
  const selected = custom(localPairs);
  const customResult = JSON.parse(selected.stdout);
  assert.equal(customResult.trials[0].replacement, 'might', 'the custom list replaces the built-in list in both directions');
  assert.equal(customResult.wordPairsHash, createHash('sha256').update(JSON.stringify(localPairs)).digest('hex'));
  assert.equal(swaps(controls, '42', '--word-pairs=' + pairFile).stdout, selected.stdout);
  assert.match(custom([['cat', 'bat']]).stderr, /No eligible/, 'never fall back to the default pairs');
  for (const invalid of [[], {}, ['bad'], [['cat']], [['cat', 'bat', 'hat']], [[3, 'hat']], [['no space', 'word']]]) {
    assert.match(custom(invalid).stderr, /Expected.*word pairs/);
  }
  assert.match(custom([['light', 'Light']]).stderr, /Ambiguous pair/);
  assert.match(custom([['light', 'right'], ['Right', 'might']]).stderr, /Ambiguous pair/);
  assert.equal(swaps().stdout, contrastResult.stdout, 'default output stays reproducible');
  contrast('think', 'a think again', false);
  const distinct = swaps();
  assert.equal(distinct.status, 0, distinct.stderr || distinct.stdout);
  assert.equal(JSON.parse(distinct.stdout).whole.alteredOnly, 1);
  assert.equal(JSON.parse(distinct.stdout).whole.editedFlags, 0, 'exclude the swapped position');
  assert.equal(JSON.parse(distinct.stdout).streamed, null, 'no invented callbacks on legacy recordings');
  contrast('think', 'a sink again');
  assert.equal(JSON.parse(swaps().stdout).whole.cleanOnly, 1);
  contrast('think', 'a horse again');
  assert.equal(JSON.parse(swaps().stdout).whole.both, 1, 'a flag on both readings earns no credit');
  contrast('think', 'a think');
  const truncated = JSON.parse(swaps().stdout);
  assert.deepEqual(truncated.trials[0].whole.baselineFlags, [3]);
  assert.deepEqual(truncated.trials[0].whole.editedFlags, [3], 'show a preexisting error on both readings');
  assert.equal(truncated.whole.baselineFlags, 1);
  assert.equal(truncated.whole.editedFlags, 1);
  assert.equal(truncated.whole.newFalseFlags, 0);
  assert.match(swaps(controls, '-1').stderr, /Usage/);
  const gapFixture = (transcript: string, phrases = true, reference = 'Red — fox jumps very high.') => {
    const speech = timed(transcript, 0, 1200);
    writeFileSync(join(reader, 'case.json'), JSON.stringify({
      take: { ...labeled.take, reference, fillers: [] }, recognition: speech, wavHash: input.wavHash,
      ...(phrases ? { recognizer: { phrases: [[speech]] } } : {}),
    }));
  };
  gapFixture('red fox jumps very high');
  const gapInput = readFileSync(join(reader, 'case.json'), 'utf8');
  const gapRun = gaps();
  const gapResult = JSON.parse(gapRun.stdout);
  const gap = gapResult.trials[0];
  assert.deepEqual(gapResult.whole, gapResult.streamed);
  assert.equal(gap.omitted[0], 3, 'locate the gap in display words including punctuation');
  assert.equal(gap.omitted.length, gap.phrase.split(' ').length);
  assert.equal(gapResult.whole.detected, gap.omitted.length);
  assert.equal(gapResult.whole.complete, 1, 'flag only the unspoken phrase');
  assert.equal(gapResult.whole.editedFlags, 0, 'exclude the entire injected gap');
  assert.equal(gapRun.status, 0);
  assert.equal(gaps(reader).stdout, gapRun.stdout);
  const sentences = PASSAGES.flatMap(p => {
    const { norms, sentences } = tokenizePassage(p.text);
    return sentences.map(s => ' ' + norms.slice(s.start, s.end).join(' ') + ' ');
  });
  function checkPassageGap(run: ReturnType<typeof gaps>) {
    assert(run.stdout, run.stderr);
    const summary = JSON.parse(run.stdout);
    assert.equal(summary.gapSource, 'passages');
    const { phrase, omitted } = summary.trials[0];
    assert.equal(omitted[0], 3, 'keep the original display coordinates');
    assert.equal(phrase.split(' ').length, omitted.length);
    assert(omitted.length >= 3 && omitted.length <= 8);
    assert(sentences.some(s => s.includes(' ' + phrase + ' ')), 'one continuous phrase in one sentence');
    assert(!/\b(fox|jumps)\b/.test(phrase), 'the inserted words cannot repeat the gap boundaries');
    return phrase;
  }
  const variedGap = gaps(controls, '42', '--passage-gaps');
  assert.equal(variedGap.stdout, gaps(reader, '42', '--passage-gaps').stdout);
  assert.notEqual(checkPassageGap(variedGap), checkPassageGap(gaps(reader, '43', '--passage-gaps')));
  assert.equal(gapResult.gapSource, undefined, 'the original six-phrase probe keeps its report format');
  assert.equal(gapResult.gapPosition, undefined);
  for (const options of [['--opening'], ['--opening', '--passage-gaps']]) {
    const attempt = gaps(controls, '42', ...options);
    assert(attempt.stdout, attempt.stderr);
    assert.equal(attempt.stdout, gaps(reader, '42', ...options).stdout);
    const report = JSON.parse(attempt.stdout);
    assert.equal(report.gapPosition, 'opening');
    assert.equal(report.gapSource, options.length === 2 ? 'passages' : undefined);
    const { phrase, omitted, streamed } = report.trials[0];
    assert.deepEqual(omitted, phrase.split(' ').map((_: string, i: number) => i));
    assert(!phrase.split(' ').includes('red'), 'the first spoken word cannot identify a slot in the gap');
    assert.equal(report.streamed.detected, omitted.length - streamed.missed.length);
    assert.deepEqual(streamed.before, []);
    assert.deepEqual(streamed.after, streamed.editedFlags, 'the original transcript had no errors');
    assert.equal(gaps().stdout, gapRun.stdout, 'older seeds keep their interior gaps');
  }
  assert.match(swaps(controls, '42', '--opening').stderr, /opening/, 'an opening requires a gap probe');
  assert.equal(readFileSync(join(reader, 'case.json'), 'utf8'), gapInput);
  const stopped = stops();
  assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout);
  assert.equal(stops(reader).stdout, stopped.stdout, 'reproduce an early stop for the same recording and seed');
  const stopping = JSON.parse(stopped.stdout);
  const stop = stopping.trials[0];
  assert.deepEqual(stopping.whole, stopping.streamed);
  assert.equal(stopping.whole.complete, 1);
  assert.equal(stopping.whole.unread, stop.appended.length);
  assert.equal(stop.appended[0], 6, 'append after the final display word including punctuation');
  assert.deepEqual(stop.whole.credited, []);
  assert.deepEqual(stop.whole.baselineFlags, []);
  assert.deepEqual(stop.whole.editedFlags, []);
  assert.equal(readFileSync(join(reader, 'case.json'), 'utf8'), gapInput);
  gapFixture('red fox jumps very high ' + stop.phrase, false);
  const overrun = stops();
  assert.equal(overrun.status, 1, 'crediting even one unread word is a finding');
  const excess = JSON.parse(overrun.stdout);
  assert.equal(excess.streamed, null);
  assert.equal(excess.whole.credited, stop.phrase.split(' ').length);
  assert.equal(excess.whole.trialsWithCredit, 1);
  assert.deepEqual(excess.trials[0].whole.credited, stop.appended.slice(0, excess.whole.credited));
  assert.match(stops(reader, '4294967296').stderr, /Usage/);
  gapFixture('red fox ' + gap.phrase + ' jumps very high', false);
  const spokenGap = gaps();
  assert.equal(spokenGap.status, 1);
  assert.deepEqual(JSON.parse(spokenGap.stdout).trials[0].whole.missed, gap.omitted,
    'score the same gap even when recognition says the missing words');
  assert.equal(JSON.parse(spokenGap.stdout).streamed, null);
  gapFixture('red fox jumps');
  const stoppedShort = JSON.parse(stops().stdout);
  assert.deepEqual(stoppedShort.trials[0].streamed.baselineFlags, [4, 5]);
  assert.deepEqual(stoppedShort.trials[0].streamed.editedFlags, [4, 5]);
  assert.equal(stoppedShort.streamed.newFalseFlags, 0, 'preserve prior flags separately from regressions');
  const lostEnding = JSON.parse(gaps().stdout);
  assert.equal(lostEnding.whole.baselineFlags, 2);
  assert.equal(lostEnding.whole.editedFlags, 3);
  assert.deepEqual(lostEnding.trials[0].whole.baselineFlags, [4, 5]);
  assert.deepEqual(lostEnding.trials[0].whole.editedFlags, [3, 4, 5],
    'count all unchanged words in the original coordinates, including existing flags');
  assert.deepEqual(lostEnding.trials[0].whole.after, [3],
    'only the newly lost word counts, at its original display position');
  assert.equal(lostEnding.whole.trialsWithNewAfter, 1);
  gapFixture('red fox jumps very high', true, 'Red fox.\n\nJumps very high.');
  assert.match(gaps().stderr, /No eligible/, 'do not split paragraph or sentence boundaries');
  assert.match(gaps(controls, '-1').stderr, /Usage/);
  const mixedPrompt = 'Red — fox jumps high THINK again.';
  gapFixture('red fox jumps high think again', true, mixedPrompt);
  const mixedInput = readFileSync(join(reader, 'case.json'), 'utf8');
  const together = mixed();
  const mixedSummary = JSON.parse(together.stdout);
  assert.deepEqual(mixedSummary.whole, mixedSummary.streamed);
  assert.equal(mixedSummary.whole.trials, 1);
  assert.equal(mixedSummary.gapPosition, undefined);
  const trial = mixedSummary.trials[0];
  assert.deepEqual([trial.omitted[0], trial.index, trial.replacement], [3, 5, 'sink'],
    'place two spoken words between the skip and the change, across punctuation');
  assert.equal(trial.whole.withoutGap, 'alteredOnly');
  assert.equal(trial.whole.withGap, 'alteredOnly');
  assert.equal(mixedSummary.whole.missedTogether, 0);
  assert(!trial.whole.combinedFlags.includes(trial.index), 'never count the target as collateral');
  assert.equal(together.status, mixedSummary.whole.complete ? 0 : 1);
  assert.equal(mixed(reader).stdout, together.stdout, 'same edits in a directory and a single take');
  const variedMixed = mixed(reader, '42', '--passage-gaps');
  assert.equal(variedMixed.stdout, mixed(controls, '42', '--passage-gaps').stdout);
  assert(!/\b(think|sink)\b/.test(checkPassageGap(variedMixed)), 'isolate both sides of the change');
  writeFileSync(pairFile, JSON.stringify(localPairs));
  const customMixed = JSON.parse(mixed(reader, '42', '--passage-gaps', '--word-pairs', pairFile).stdout);
  assert.equal(customMixed.wordPairsHash, customResult.wordPairsHash);
  assert.equal(customMixed.gapSource, 'passages');
  assert.equal(customMixed.trials[0].replacement, 'drink');
  assert(!/\b(think|drink)\b/.test(customMixed.trials[0].phrase));
  for (const extra of [[], ['--passage-gaps', '--word-pairs', pairFile]]) {
    const result = mixed(reader, '42', '--opening', ...extra);
    assert(result.stdout, result.stderr);
    assert.equal(mixed(controls, '42', '--opening', ...extra).stdout, result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.gapPosition, 'opening');
    assert.equal(report.gapSource, extra.length ? 'passages' : undefined);
    assert.equal(report.wordPairsHash, extra.length ? customResult.wordPairsHash : undefined);
    assert.deepEqual(report.whole, report.streamed);
    const { phrase, omitted, index, replacement, streamed } = report.trials[0];
    assert.deepEqual(omitted, phrase.split(' ').map((_: string, i: number) => i));
    assert(!/\b(red|think|sink|drink)\b/.test(phrase));
    assert.deepEqual([index, replacement], [5, extra.length ? 'drink' : 'sink']);
    assert.equal(streamed.withoutGap, 'alteredOnly');
    assert.equal(report.streamed.withGap[streamed.withGap], 1);
    assert(!streamed.combinedFlags.includes(index));
    assert.equal(result.status, report.streamed.complete ? 0 : 1);
  }
  assert.equal(mixed().stdout, together.stdout, 'opening trials do not change the default interior draw');
  assert.equal(readFileSync(join(reader, 'case.json'), 'utf8'), mixedInput);
  gapFixture('red fox jumps high horse again', false, mixedPrompt);
  const indistinct = mixed();
  assert.equal(indistinct.status, 1);
  assert.equal(JSON.parse(indistinct.stdout).whole.withoutGap.both, 1);
  assert.equal(JSON.parse(indistinct.stdout).streamed, null);
  gapFixture('red fox jumps high think', true, 'Red fox jumps high think.');
  assert.match(mixed().stderr, /No eligible/, 'require at least one word after the changed target');
  assert.match(mixed(reader, '42', '--opening').stderr, /No eligible/);
  gapFixture('fox think again', true, '— Fox — think again.');
  assert.match(mixed(reader, '42', '--opening').stderr, /No eligible/, 'punctuation cannot separate the edits');
  assert.match(mixed(controls, '-1').stderr, /Usage/);
  fixture('red fox');
  assert.match(swaps().stderr, /No eligible/);
  assert.match(stops().stderr, /No eligible/);
  assert.deepEqual(JSON.parse(probe().stdout), {
    seed: 42, recordings: 1, trials: 10, skipsFound: 10, newFalseFlags: 0, baselineFalseFlags: 0, errors: [],
  });
  const copy = join(controls, 'reader-00002');
  mkdirSync(copy);
  writeFileSync(join(copy, 'recording.wav'), wav);
  writeFileSync(join(copy, 'case.json'), readFileSync(join(reader, 'case.json')));
  assert.match(probe().stderr, /Duplicate recording/, 'never inflate the sample by copying a control');
  rmSync(copy, { recursive: true });
  assert.match(probe('4294967296').stderr, /Usage/);
  fixture('red the fox');
  const missed = probe();
  assert.equal(missed.status, 1);
  assert(JSON.parse(missed.stdout).errors.some((e: { word: string }) => e.word === 'the'));
  writeFileSync(join(reader, 'recording.wav'), wav.slice(0, -2));
  assert.match(probe().stderr, /Changed recording/);
  assert.match(swaps().stderr, /Changed recording/);
  assert.match(gaps().stderr, /Changed recording/);
  assert.match(mixed().stderr, /Changed recording/);
  assert.match(stops().stderr, /Changed recording/);
  assert.match(paceProbe().stderr, /Changed recording/);
  assert.match(cli('--replay', controls, '--phrases').stderr, /Changed recording/);
  writeFileSync(join(reader, 'case.json'), JSON.stringify(input));
  assert.match(probe().stderr, /Expected clean human controls/);

  // Even a saved detailed case can be stress-tested locally without
  // any provider responses. Padding never rewrites the original files.
  const basicAudio = new Uint8Array(44 + 32 * 5000);
  basicAudio.set(buildWavHeader({ channels: 1, sampleRate: 16000, bitsPerSample: 16 }, basicAudio.length - 44));
  new Int16Array(basicAudio.buffer, 44).fill(2000, 16_000, 64_000);
  const savePaceInput = () => {
    writeFileSync(join(reader, 'recording.wav'), basicAudio);
    writeFileSync(join(reader, 'case.json'), JSON.stringify({
      ...input, wavHash: createHash('sha256').update(basicAudio).digest('hex'),
    }));
  };
  savePaceInput();
  const stable = paceProbe();
  assert.equal(stable.status, 0, stable.stderr);
  assert.deepEqual(JSON.parse(stable.stdout), {
    seed: 42, recordings: 1, unstable: 0, pauseChanges: 0, unavailable: 0, errors: [],
  });
  assert.equal(paceProbe(reader).stdout, stable.stdout);
  assert.match(paceProbe(reader, '-1').stderr, /Usage/);
  assert.deepEqual(new Uint8Array(readFileSync(join(reader, 'recording.wav'))), basicAudio);
  new Int16Array(basicAudio.buffer, 44).fill(0).fill(2000, 16_000, 32_000);
  savePaceInput();
  const unstable = paceProbe();
  assert.equal(unstable.status, 1);
  assert.equal(JSON.parse(unstable.stdout).unstable, 1, 'report a short reading that kept the full clock');
  assert.equal(paceProbe(reader).stdout, unstable.stdout, 'a seed reproduces the exact edge delays');

  writeFileSync(file, JSON.stringify(input));
  writeFileSync(join(first, 'recording.wav'), wav);
  const retry = () => cli('--reassess', first, '--azure', '--max-requests', '0');
  assert.match(coverageProbe(first).stderr, /No saved Azure response/);
  assert.match(retry().stderr, /Stopped at --max-requests/);
  assert.match(cli('--reassess', first, '--azure').stderr, /requires/);
  const previous = azureAssessor(join(first, 'azure'), settings, async () => Response.json({
    RecognitionStatus: 'Success', NBest: [{ AccuracyScore: 90, PronScore: 90,
      Words: take.reference.split(/\s+/).map(Word => ({ Word, ErrorType: 'None' })) }],
  }));
  for (const chunk of practice(take, recognition, wav).chunks) {
    await previous(sliceWav(wav, chunk.startMs, chunk.endMs), chunk.referenceText, take.locale);
  }
  const rerun = retry();
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stdout, /New Azure requests: 0/);
  const destination = rerun.stdout.match(/output\/voice-eval\/reassessed-\w+/)![0];
  assert.equal(cli('--replay', destination).status, 0);
  const offlineComparison = cli('--replay', destination, '--compare');
  assert.equal(offlineComparison.status, 0, offlineComparison.stderr);
  const result = JSON.parse(offlineComparison.stdout);
  assert.equal(result.before.coverage.rate, 1);
  assert.deepEqual(result.before, result.after);
  const hidden = coverageProbe(first);
  assert.equal(hidden.status, 0, hidden.stderr);
  assert.deepEqual(JSON.parse(hidden.stdout), {
    recordings: 1, assessed: result.before.coverage.assessed, withheld: result.before.coverage.assessed,
    wordTrials: 4, clipTrials: 1, fullFallbacks: 1,
  });
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(input));

  // Detailed comparisons require the same audio and passage slice on both
  // sides. Include skipped comparisons in the output even for a single take.
  writeFileSync(file, JSON.stringify(synthetic));
  const cachedReplay = cli('--replay', first, '--phrases', '--cached');
  assert.equal(cachedReplay.status, 0, cachedReplay.stderr);
  const details = JSON.parse(cachedReplay.stdout);
  assert.equal(details.inputs, 1);
  assert.deepEqual(details.unavailable, []);
  assert.deepEqual(details.whole, result.after);
  assert.deepEqual(details.streamed, result.after);
  assert.deepEqual(details.changes, []);
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(synthetic));
  for (const prefix of ['', 'We agree. ']) {
    const reference = prefix + 'We should now set the deadline here.';
    const transcript = prefix + 'the deadline here';
    const speech = { transcript, confidence: 1, segments: [] };
    const altered = { ...take, reference };
    const phrases = transcript.split(' ').map(word => [{ ...speech, transcript: word }]);
    writeFileSync(file, JSON.stringify({ ...input, take: altered, recognition: speech, recognizer: { phrases } }));
    const saved = azureAssessor(join(first, 'azure'), settings, async () => Response.json({
      RecognitionStatus: 'Success', NBest: [{ AccuracyScore: 90, PronScore: 90,
        Words: reference.split(' ').map(Word => ({ Word, ErrorType: 'None' })) }],
    }));
    for (const chunk of practice(altered, speech, wav).chunks) {
      await saved(sliceWav(wav, chunk.startMs, chunk.endMs), chunk.referenceText, take.locale);
    }
    const skipped = cli('--replay', first, '--phrases', '--cached', '--strict');
    assert.equal(skipped.status, 1, skipped.stderr);
    const missing = JSON.parse(skipped.stdout);
    assert.equal(missing.inputs, 1);
    assert.equal(missing.callbacks, phrases.length);
    assert.equal(missing.whole.sessions, 0);
    assert.equal(missing.streamed.sessions, 0);
    assert.deepEqual(missing.unavailable, [{ path: first, reason: prefix ? 'different-chunks' : 'no-aligned-speech' }]);
  }
  const rotated = generateRotatedTake(speakers[5], 1337, 1);
  writeFileSync(file, JSON.stringify({ ...input, take: rotated }));
  assert.match(retry().stderr, /Stopped at --max-requests/, 'voice change uses its own locale');
  for (const chunk of practice(rotated, recognition, wav).chunks) {
    await previous(sliceWav(wav, chunk.startMs, chunk.endMs), chunk.referenceText, rotated.locale);
  }
  const rotatedRun = retry();
  assert.equal(rotatedRun.status, 0, rotatedRun.stderr);
  const rotatedPath = rotatedRun.stdout.match(/output\/voice-eval\/reassessed-\w+/)![0];
  const rotatedReport = JSON.parse(readFileSync(join(dir, rotatedPath, 'summary.json'), 'utf8'));
  assert.deepEqual(rotatedReport.voices, [{ voice: rotated.voice, ...rotatedReport.totals }]);
  assert.equal(rotatedReport.speakers[0].speaker, take.speaker, 'habit stays with the original profile');
  writeFileSync(file, JSON.stringify({ ...input, take: { ...rotated, voice: take.voice } }));
  assert.match(retry().stderr, /requires saved synthetic audio/);
  const challenge = generateVariedContrast(speakers[1], 42, 2);
  const challengeInput = { ...input, take: challenge, recognition: scriptedSpeech(challenge) };
  writeFileSync(file, JSON.stringify(challengeInput));
  assert.match(retry().stderr, /Stopped at --max-requests/);
  writeFileSync(file, JSON.stringify({ ...challengeInput, take: { ...challenge, variedContrasts: undefined } }));
  assert.match(retry().stderr, /requires saved synthetic audio/);
  const isolated = generateSingleContrast(speakers[1], 42, 2);
  const isolatedInput = { ...input, take: isolated, recognition: scriptedSpeech(isolated) };
  writeFileSync(file, JSON.stringify(isolatedInput));
  assert.match(retry().stderr, /Stopped at --max-requests/);
  writeFileSync(file, JSON.stringify({ ...isolatedInput, take: { ...isolated, singleContrast: undefined } }));
  assert.match(retry().stderr, /requires saved synthetic audio/);
  const skip = generateOmissionPair(speakers[1], 1337, 2);
  const omissionInput = { ...input, take: skip, recognition: scriptedSpeech(skip) };
  writeFileSync(file, JSON.stringify(omissionInput));
  assert.match(retry().stderr, /Stopped at --max-requests/, 'reassessment accepts the exact generated case');
  writeFileSync(file, JSON.stringify({ ...omissionInput, take: { ...skip, omitted: [] } }));
  assert.match(retry().stderr, /requires saved synthetic audio/);
  writeFileSync(file, JSON.stringify({ ...omissionInput, take: { ...skip, recording: true } }));
  assert.match(retry().stderr, /requires saved synthetic audio/);
  const skippedPhrase = generateGapPair(speakers[1], 42, 2);
  const phraseInput = { ...input, take: skippedPhrase, recognition: scriptedSpeech(skippedPhrase) };
  writeFileSync(file, JSON.stringify(phraseInput));
  assert.match(retry().stderr, /Stopped at --max-requests/);
  writeFileSync(file, JSON.stringify({ ...phraseInput, take: { ...skippedPhrase, pairedOmissions: true } }));
  assert.match(retry().stderr, /requires saved synthetic audio/);
  const skippedOpening = generateOpeningPair(speakers[1], 42, 2);
  const openingInput = { ...input, take: skippedOpening, recognition: scriptedSpeech(skippedOpening) };
  writeFileSync(file, JSON.stringify(openingInput));
  assert.match(retry().stderr, /Stopped at --max-requests/);
  writeFileSync(file, JSON.stringify({ ...openingInput, take: { ...skippedOpening, pairedOmissions: 'ending' } }));
  assert.match(retry().stderr, /requires saved synthetic audio/);
  const lateMixed = generateMixedOpening(speakers[1], 42, 4);
  const lateInput = { ...input, take: lateMixed, recognition: scriptedSpeech(lateMixed) };
  writeFileSync(file, JSON.stringify(lateInput));
  assert.match(retry().stderr, /Stopped at --max-requests/);
  writeFileSync(file, JSON.stringify({ ...lateInput, take: { ...lateMixed, mixedOpening: undefined } }));
  assert.match(retry().stderr, /requires saved synthetic audio/);
  writeFileSync(file, JSON.stringify({ ...input, take: { ...take, recording: true } }));
  assert.match(retry().stderr, /requires saved synthetic audio/);
  writeFileSync(file, JSON.stringify({ ...input, wavHash: 'changed' }));
  assert.match(retry().stderr, /Changed recording/);
  assert.match(cli('--retranscribe', first).stderr, /Changed recording/);
  const budget = requestBudget(0);
  await assert.rejects(budget.send(new URL('https://example.org'), {}), /Stopped at --max-requests/);
  assert.equal(budget.used, 0);
  console.log('Voice runner, history, offline replay and assessment cache passed.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
