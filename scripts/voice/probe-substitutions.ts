/** Can basic feedback distinguish the same recording against two similar passages? */
import { createHash } from 'node:crypto';
import { tokenizePassage } from '@/lib/passage-text';
import { appleUpdates, selectAppleRecognition } from './apple';
import type { Recording } from './corpus';
import { humanControls } from './human-controls';
import { practice, practiceUpdates, type Practice } from './pipeline';
import { readingPairs } from './speakers';

// Include common connected speech outside the synthetic drill vocabulary.
// Only the test runner sees this list. No phoneme labels are inferred.
const replacements = new Map<string, string>();
for (const [a, b] of [
  ...readingPairs, ['thing', 'sing'], ['free', 'flee'], ['they', 'day'], ['then', 'den'],
  ['like', 'bike'], ['well', 'bell'], ['just', 'dust'], ['this', 'miss'], ['can', 'tan'],
  ['could', 'good'], ['will', 'fill'], ['time', 'dime'], ['turn', 'burn'], ['see', 'tea'],
  ['now', 'how'], ['might', 'night'], ['say', 'pay'], ['more', 'door'], ['same', 'name'],
  ['talk', 'walk'], ['look', 'book'], ['get', 'pet'], ['make', 'take'],
]) {
  if (a === b || replacements.has(a) || replacements.has(b)) throw new Error('Ambiguous pair ' + a + '/' + b);
  replacements.set(a, b);
  replacements.set(b, a);
}

function counts() {
  return { targets: 0, alteredOnly: 0, cleanOnly: 0, both: 0, neither: 0, newFalseFlags: 0 };
}

const { seed, recordings, controls } = humanControls('probe-substitutions.ts');
const whole = counts(), streamed = counts();
const trials = [];
for (const { name, take, recognition, recognizer, wav, wavHash, audio } of controls) {
  // Select by text and waveform identity before examining either verdict.
  // Avoid immediate repetitions where a skipped copy is ambiguous.
  const { words, norms, matchableIndices } = tokenizePassage(take.reference);
  const candidates = matchableIndices.filter((index, i) => {
    const other = replacements.get(norms[index]);
    if (!other || !/^[a-z]+[.,!?;:]*$/i.test(words[index])) return false;
    return [i - 1, i + 1].every(j => {
      const adjacent = norms[matchableIndices[j]];
      return adjacent !== other && adjacent !== norms[index];
    });
  });
  if (!candidates.length) continue;
  const hash = createHash('sha256').update(seed + '/' + wavHash).digest();
  const index = candidates[hash.readUInt32LE() % candidates.length];
  const replacement = replacements.get(norms[index])!;
  let position = 0;
  const reference = take.reference.replace(/\S+/g, raw => position++ !== index ? raw :
    raw.replace(/^[a-z]+/i, word => {
      if (word === word.toUpperCase()) return replacement.toUpperCase();
      return /^[A-Z]/.test(word) ? replacement[0].toUpperCase() + replacement.slice(1) : replacement;
    }));
  const edited = { ...take, reference };
  const compare = (stats: ReturnType<typeof counts>, score: (read: Recording) => Practice) => {
    const flags = (read: Recording) => {
      const words = score(read).result.words.filter(w => w.status !== 'inserted');
      return new Set(matchableIndices.filter(i => words[i].status !== 'good'));
    };
    const before = flags(take), after = flags(edited);
    const clean = before.has(index), altered = after.has(index);
    const outcome = altered ? clean ? 'both' : 'alteredOnly' : clean ? 'cleanOnly' : 'neither';
    const extra = [...after].filter(i => i !== index && !before.has(i));
    stats.targets++;
    stats[outcome]++;
    stats.newFalseFlags += extra.length;
    return { outcome, extra };
  };
  const phrases = recognizer?.phrases;
  const updates = phrases && appleUpdates(recognition, phrases, audio.durationMs).updates;
  trials.push({
    name, index, spoken: norms[index], replacement,
    whole: compare(whole, read => {
      const speech = selectAppleRecognition(read.reference, recognition, phrases, audio.durationMs);
      return practice(read, speech, wav);
    }),
    streamed: updates && compare(streamed, read => practiceUpdates(read, updates, wav)),
  });
}
if (!trials.length) throw new Error('No eligible word contrasts in the supplied recordings');
console.log(JSON.stringify({
  seed, recordings, ineligible: recordings - trials.length, whole, streamed: streamed.targets ? streamed : null, trials,
}, null, 2));
if ([whole, streamed].some(c => c.targets !== c.alteredOnly || c.newFalseFlags)) process.exitCode = 1;
