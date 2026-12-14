/** Can basic feedback distinguish the same recording against two similar passages? */
import { createHash } from 'node:crypto';
import { tokenizePassage } from '@/lib/passage-text';
import { humanControls, referenceFlags } from './human-controls';
import { swapChoices, swapWord } from './reference-edits';

function counts() {
  return { targets: 0, alteredOnly: 0, cleanOnly: 0, both: 0, neither: 0,
    baselineFlags: 0, editedFlags: 0, newFalseFlags: 0 };
}

const { seed, recordings, controls, replacements, wordPairsHash } =
  humanControls('probe-substitutions.ts', { allowWordPairs: true });
const whole = counts(), streamed = counts();
const trials = [];
for (const control of controls) {
  const { name, take, wavHash } = control;
  // Select by text and waveform identity before examining either verdict.
  const passage = tokenizePassage(take.reference);
  const candidates = swapChoices(passage, replacements);
  if (!candidates.length) continue;
  const hash = createHash('sha256').update(seed + '/' + wavHash).digest();
  const { index, replacement } = candidates[hash.readUInt32LE() % candidates.length];
  const reference = swapWord(take.reference, { index, replacement });
  const compare = (stats: ReturnType<typeof counts>, flags: (reference: string) => Set<number>) => {
    const before = flags(take.reference), after = flags(reference);
    const clean = before.has(index), altered = after.has(index);
    const outcome = altered ? clean ? 'both' : 'alteredOnly' : clean ? 'cleanOnly' : 'neither';
    const baselineFlags = [...before].filter(i => i !== index);
    const editedFlags = [...after].filter(i => i !== index);
    const extra = editedFlags.filter(i => !before.has(i));
    stats.targets++;
    stats[outcome]++;
    stats.baselineFlags += baselineFlags.length;
    stats.editedFlags += editedFlags.length;
    stats.newFalseFlags += extra.length;
    return { outcome, baselineFlags, editedFlags, extra };
  };
  const score = referenceFlags(control);
  trials.push({
    name, index, spoken: passage.norms[index], replacement,
    whole: compare(whole, score.whole),
    streamed: score.streamed && compare(streamed, score.streamed),
  });
}
if (!trials.length) throw new Error('No eligible word contrasts in the supplied recordings');
console.log(JSON.stringify({
  seed, wordPairsHash, recordings, ineligible: recordings - trials.length, whole, streamed: streamed.targets ? streamed : null, trials,
}, null, 2));
if ([whole, streamed].some(c => c.targets !== c.alteredOnly || c.newFalseFlags)) process.exitCode = 1;
