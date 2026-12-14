/** Exercise omissions on previously recognized human controls, entirely offline. */
import { createHash } from 'node:crypto';
import { tokenizePassage } from '@/lib/passage-text';
import { selectAppleRecognition } from './apple';
import type { Recording } from './corpus';
import { humanControls } from './human-controls';
import { judge, practice } from './pipeline';

const additions = ['a', 'the', 'and', 'or', 'in', 'to', 'have', 'on', 'at', 'from'];
const { seed, recordings, controls } = humanControls('probe-omissions.ts');

let trials = 0;
let skipsFound = 0;
let baselineFalseFlags = 0;
let newFalseFlags = 0;
const errors = [];
for (const { name, take, recognition, recognizer, wav, audio } of controls) {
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
  seed, recordings, trials, skipsFound, newFalseFlags, baselineFalseFlags, errors,
}, null, 2));
if (errors.length) process.exitCode = 1;
