/** Change only the recognition boundaries of saved scripted readings. */
import { createHash, randomInt } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { judge, practice, practiceUpdates, scriptedSpeech, type Practice, type RecognitionUpdate } from './pipeline';
import type { Take } from './speakers';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2), options: { seed: { type: 'string' } }, allowPositionals: true,
});
const seed = values.seed === undefined ? randomInt(2 ** 32) : Number(values.seed);
if (positionals.length !== 1 || !Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 ||
    (values.seed !== undefined && !/^\d+$/.test(values.seed))) {
  throw new Error('Usage: bun scripts/voice/probe-stream.ts <scripted run or take> [--seed N]');
}
const root = positionals[0];
const paths = existsSync(join(root, 'case.json')) ? [root] : readdirSync(root, { withFileTypes: true })
  .filter(entry => entry.isDirectory()).map(entry => join(root, entry.name)).sort();
if (!paths.length) throw new Error('Expected a saved scripted batch');

// A single case gets the same cuts as in the batch. Reuse them across
// different script seeds so edits to the generator can be tested too.
function boundaries({ speaker, session, tokens }: Take) {
  let state = createHash('sha256').update(seed + '/' + speaker + '/' + session).digest().readUInt32LE();
  const cuts = [];
  for (let i = 0; i < tokens.length;) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    i = Math.min(tokens.length, i + 2 + Math.floor(state / 2 ** 32 * 9));
    cuts.push(i);
  }
  return cuts;
}

function updates(take: Take, cuts: number[], cumulative: boolean) {
  const all = scriptedSpeech(take).segments!;
  const events: RecognitionUpdate[] = [];
  let last = 0;
  function emit(end: number, isFinal: boolean, provisional = false) {
    const segments = all.slice(cumulative ? 0 : last, end);
    const tail = segments.at(-1)!;
    if (provisional) segments[segments.length - 1] = { ...tail, segment: 'finished' };
    const transcript = segments.map(s => s.segment).join(' ');
    events.push({ hypotheses: [{ transcript, segments, confidence: 1 }], isFinal, atActiveMs: tail.endTimeMillis });
  }
  for (const end of cuts) {
    // Start with a bad interim and then correct it. Final tokens, word
    // timings and confidence remain identical to the complete transcript.
    emit(last + 1, false, true);
    if (end - last > 2) emit(end - 1, false);
    emit(end, true);
    last = end;
  }
  return events;
}

function judgments(take: Take, { result, base }: Practice) {
  const { issues, events } = judge(take, result, undefined, base.insertions);
  // Either adjacent copy of an identical word may be the insertion.
  // Compare event errors using the runner's usual location tolerance.
  const { fillers, markers } = events!;
  return {
    issues,
    words: result.words.filter(w => w.status !== 'inserted').map(w => w.status),
    replacements: base.insertions.filter(i => i.substitution).map(i => [i.substitutionMatchableIndex, i.norm]),
    fillers: [result.fillerCount, fillers.missed, fillers.extra],
    markers: [result.discourseMarkerCount, markers.missed, markers.extra],
    pace: result.paceWpm, pauses: [result.pauseCount, result.longestPauseMs],
  };
}

const baseline = [];
const changes = [];
let finalsPerMode = 0;
for (const path of paths) {
  const { take, recognition, wavHash } = JSON.parse(readFileSync(join(path, 'case.json'), 'utf8'));
  if (!take?.tokens?.length || recognition || wavHash) throw new Error('Expected a scripted reading in ' + path);
  const name = basename(path);
  const cuts = boundaries(take);
  finalsPerMode += cuts.length;
  const before = judgments(take, practice(take, scriptedSpeech(take)));
  if (before.issues.length) baseline.push({ name, issues: before.issues });
  for (const mode of ['incremental', 'cumulative']) {
    const after = judgments(take, practiceUpdates(take, updates(take, cuts, mode === 'cumulative')));
    const changed = (Object.keys(before) as (keyof typeof before)[]).filter(k => !isDeepStrictEqual(before[k], after[k]));
    if (changed.length) changes.push({
      name, mode, cuts, differences: changed.map(key => ({ key, before: before[key], after: after[key] })),
    });
  }
}
console.log(JSON.stringify({ seed, readings: paths.length, streams: paths.length * 2, finalsPerMode, baseline, changes }, null, 2));
if (changes.length) process.exitCode = 1;
