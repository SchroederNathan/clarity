import { createHash, randomInt } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import type { LiveRecognitionHypothesis } from '@/services/live-recognition';
import { appleUpdates, selectAppleRecognition, type AppleRecognizer } from './apple';
import type { Recording } from './corpus';
import { practice, practiceUpdates, type Practice } from './pipeline';
import { wordReplacements } from './reference-edits';
import { measureAudio } from './render';

/** The probes edit only the reference text of a saved verbatim read. */
export function humanControls(script: string, {
  allowPassageGaps = false, allowOpening = false, allowWordPairs = false,
} = {}) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: {
      seed: { type: 'string' },
      ...(allowPassageGaps && { 'passage-gaps': { type: 'boolean' as const } }),
      ...(allowOpening && { opening: { type: 'boolean' as const } }),
      ...(allowWordPairs && { 'word-pairs': { type: 'string' as const } }),
    },
  });
  const seed = values.seed === undefined ? randomInt(2 ** 32) : Number(values.seed);
  if (positionals.length !== 1 || !Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 ||
      (values.seed !== undefined && !/^\d+$/.test(values.seed))) {
    throw new Error(`Usage: bun scripts/voice/${script} <human run or take> [--seed N]` +
      (allowPassageGaps ? ' [--passage-gaps]' : '') + (allowOpening ? ' [--opening]' : '') +
      (allowWordPairs ? ' [--word-pairs FILE]' : ''));
  }
  const pairs = typeof values['word-pairs'] === 'string' ? readFileSync(values['word-pairs']) : undefined;
  const replacements = pairs && wordReplacements(JSON.parse(pairs.toString('utf8')));
  const wordPairsHash = pairs && createHash('sha256').update(pairs).digest('hex');
  const root = positionals[0];
  const paths = existsSync(join(root, 'case.json')) ? [root] : readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => join(root, entry.name)).sort();
  if (!paths.length) throw new Error('Expected a saved human batch');
  function* read() {
    const seen = new Set<string>();
    for (const path of paths) {
      const { take, recognition, recognizer, wavHash, azure }: {
        take: Recording; recognition: LiveRecognitionHypothesis; recognizer?: AppleRecognizer;
        wavHash: string; azure?: boolean;
      } = JSON.parse(readFileSync(join(path, 'case.json'), 'utf8'));
      if (!take.recording || take.omitted.length || take.fillers?.length || !recognition || azure) {
        throw new Error('Expected clean human controls');
      }
      const wav = readFileSync(join(path, 'recording.wav'));
      if (createHash('sha256').update(wav).digest('hex') !== wavHash) throw new Error('Changed recording in ' + path);
      if (seen.has(wavHash)) throw new Error('Duplicate recording in ' + path);
      seen.add(wavHash);
      yield { name: basename(path), take, recognition, recognizer, wavHash, wav, audio: measureAudio(wav) };
    }
  }
  return {
    seed, recordings: paths.length, controls: read(), passageGaps: !!values['passage-gaps'],
    opening: !!values.opening, replacements, wordPairsHash,
  };
}

/** Score different passages against exactly the same audio and hypotheses.
 * Every position is a display index in the passage being scored. */
export function referenceFlags({ take, recognition, recognizer, wav, audio }: {
  take: Recording; recognition: LiveRecognitionHypothesis; recognizer?: AppleRecognizer;
  wav: Uint8Array; audio: { durationMs: number };
}) {
  const flags = ({ base, result }: Practice) => {
    const words = result.words.filter(w => w.status !== 'inserted');
    return new Set(base.tokenized.matchableIndices.filter(i => words[i].status !== 'good'));
  };
  const phrases = recognizer?.phrases;
  const updates = phrases && appleUpdates(recognition, phrases, audio.durationMs).updates;
  return {
    whole: (reference: string) => {
      const speech = selectAppleRecognition(reference, recognition, phrases, audio.durationMs);
      return flags(practice({ ...take, reference }, speech, wav));
    },
    streamed: updates && ((reference: string) => flags(practiceUpdates({ ...take, reference }, updates, wav))),
  };
}
