/** Withhold parts of a saved assessment. No provider configuration or network access. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { mapAssessedWords } from '@/services/assessment-mapping';
import { parseAssessmentResponse, type ChunkAssessment } from '@/services/azure-assessment';
import { buildAzureResult } from '@/services/scoring';
import type { SessionResult } from '@/types/session';
import { selectAppleRecognition } from './apple';
import { azureAssessor } from './azure';
import { assess, practice } from './pipeline';
import { audioPaths, savedAudio } from './saved-audio';

const { positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true });
if (positionals.length !== 1) throw new Error('Usage: bun scripts/voice/probe-coverage.ts <saved synthetic Azure run or take>');
const paths = audioPaths(positionals[0]);
const reference = (result: SessionResult) => result.words.filter(w => w.status !== 'inserted');
const totals = { recordings: paths.length, assessed: 0, withheld: 0, wordTrials: 0, clipTrials: 0, fullFallbacks: 0 };
for (const path of paths) {
  const { take, recognition, recognizer, wav, audio, azure } = savedAudio(path);
  if (!azure || 'recording' in take) throw new Error('Expected a saved synthetic Azure case in ' + path);
  const speech = selectAppleRecognition(take.reference, recognition, recognizer?.phrases, audio.durationMs);
  const run = practice(take, speech, wav);
  const { chunks, base } = run;
  const { matchableIndices, norms } = base.tokenized;
  const saved = azureAssessor(join(path, 'azure'));
  const responses: ChunkAssessment[] = [];
  const complete = await assess(run, wav, take.locale, async (...args) => {
    const raw = await saved(...args);
    const parsed = parseAssessmentResponse(raw);
    assert(parsed, 'Invalid assessment in ' + path);
    responses.push(parsed);
    return raw;
  });
  const basic = reference(run.result);
  const detailed = reference(complete.result);
  const withheld = new Set<number>();
  const segments = { durationsMs: [base.durationMs], activeStartMs: [0] };
  const check = (assessments: (ChunkAssessment | null)[]) => {
    const covered = new Set<number>();
    for (const [i, response] of assessments.entries()) {
      if (!response) continue;
      const { matchableStart, matchableEnd } = chunks[i];
      const ids = matchableIndices.slice(matchableStart, matchableEnd);
      const mapped = mapAssessedWords(ids, ids.map(j => norms[j]), response.words);
      for (const j of mapped.words.keys()) covered.add(j);
    }
    const result = buildAzureResult({ ...base, chunks, assessments, segments });
    assert.equal(!!result, covered.size > 0, 'Wrong fallback mode in ' + path);
    if (!result) totals.fullFallbacks++;
    const words = reference(result ?? run.result);
    for (const j of matchableIndices) {
      const missing = !covered.has(j);
      if (missing && !complete.coverage.missing.includes(j)) withheld.add(j);
      const expected = missing ? basic[j] : detailed[j];
      assert.equal(words[j].status, expected.status, path + ' word ' + j);
      assert.equal(!!words[j].basicOnly, !!result && missing, path + ' source at ' + j);
      if (missing) assert.deepEqual(words[j], result ? { ...expected, basicOnly: true } : expected);
    }
    if (result && matchableIndices.some((j, i) => !covered.has(j) && base.statuses[i] !== 'unspoken')) {
      for (const key of ['paceWpm', 'pauseCount', 'longestPauseMs'] as const) {
        assert.equal(result[key], run.result[key], path + ' ' + key);
      }
    }
  };
  // Preserve the text to keep repeated words and compounds anchored.
  // Rotate through four groups so every graded row is hidden once.
  for (let phase = 0; phase < 4; phase++) {
    check(responses.map(response => ({
      ...response,
      words: response.words.map((word, i) => i % 4 === phase && word.errorType !== 'Insertion'
        ? { word: word.word, errorType: null, accuracyScore: null, startMs: null, durationMs: null }
        : word),
    })));
    totals.wordTrials++;
  }
  assert.equal(withheld.size, complete.coverage.assessed, 'Not every assessed position was tested in ' + path);
  for (const i of responses.keys()) {
    check(responses.map((response, j) => i === j ? null : response));
    totals.clipTrials++;
  }
  totals.assessed += complete.coverage.assessed;
  totals.withheld += withheld.size;
}
console.log(JSON.stringify(totals, null, 2));
