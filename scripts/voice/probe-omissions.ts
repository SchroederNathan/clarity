/** Exercise omissions on previously recognized human controls, entirely offline. */
import { createHash, randomInt } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { tokenizePassage } from '@/lib/passage-text';
import type { LiveRecognitionHypothesis } from '@/services/live-recognition';
import { selectAppleRecognition, type AppleRecognizer } from './apple';
import type { Recording } from './corpus';
import { judge, practice } from './pipeline';
import { measureAudio } from './render';

const additions = ['a', 'the', 'and', 'or', 'in', 'to', 'have', 'on', 'at', 'from'];
const { values, positionals } = parseArgs({
  args: process.argv.slice(2), options: { seed: { type: 'string' } }, allowPositionals: true,
});
const seed = values.seed === undefined ? randomInt(2 ** 32) : Number(values.seed);
if (positionals.length !== 1 || !Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 ||
    (values.seed !== undefined && !/^\d+$/.test(values.seed))) {
  throw new Error('Usage: bun scripts/voice/probe-omissions.ts <human run directory> [--seed N]');
}
const root = positionals[0];
const dirs = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory());
if (!dirs.length) throw new Error('Expected a saved human batch');

let trials = 0;
let skipsFound = 0;
let baselineFalseFlags = 0;
let newFalseFlags = 0;
const errors = [];
for (const { name } of dirs) {
  const path = join(root, name);
  const input: {
    take: Recording; recognition: LiveRecognitionHypothesis; recognizer?: AppleRecognizer; wavHash: string;
  } = JSON.parse(readFileSync(join(path, 'case.json'), 'utf8'));
  const { take, recognition, recognizer } = input;
  if (!take.recording || take.omitted.length || take.fillers?.length || !recognition) throw new Error('Expected clean human controls');
  const wav = readFileSync(join(path, 'recording.wav'));
  if (createHash('sha256').update(wav).digest('hex') !== input.wavHash) {
    throw new Error('Changed recording in ' + path);
  }
  const audio = measureAudio(wav);
  // Freeze native hypotheses. The app's selector may still pick a different
  // alternative when given the new reference. Never edit recognized speech.
  function score(control: Recording) {
    const speech = selectAppleRecognition(control.reference, recognition, recognizer?.phrases, audio.durationMs);
    const run = practice(control, speech, wav);
    return judge(control, run.result, audio, run.base.insertions);
  }
  const baseline = new Set(score(take).falseFlags.map(f => f.index));
  baselineFalseFlags += baseline.size;
  const { words, norms, matchableIndices } = tokenizePassage(take.reference);
  for (const word of additions) {
    // Inserting a duplicate next to itself makes the skipped position ambiguous.
    const eligible = matchableIndices.filter((index, i) => i > 0 &&
      norms[matchableIndices[i - 1]] !== word && norms[index] !== word);
    if (!eligible.length) continue;
    const hash = createHash('sha256').update(String(seed) + name + word).digest();
    const index = eligible[hash.readUInt32LE(0) % eligible.length];
    const reference = [...words.slice(0, index), word, ...words.slice(index)].join(' ');
    const result = score({ ...take, reference, omitted: [index] });
    const extra = result.falseFlags.filter(f => !baseline.has(f.index > index ? f.index - 1 : f.index));
    trials++;
    if (!result.missedOmissions.length) skipsFound++;
    newFalseFlags += extra.length;
    if (result.missedOmissions.length || extra.length) {
      errors.push({ name, index, word, missed: result.missedOmissions.length, extra: extra.length });
    }
  }
}
if (!trials) throw new Error('No unambiguous interior positions to test');
console.log(JSON.stringify({
  seed, recordings: dirs.length, trials, skipsFound, newFalseFlags, baselineFalseFlags, errors,
}, null, 2));
if (errors.length) process.exitCode = 1;
