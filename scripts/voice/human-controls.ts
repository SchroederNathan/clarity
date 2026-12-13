import { createHash, randomInt } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import type { LiveRecognitionHypothesis } from '@/services/live-recognition';
import type { AppleRecognizer } from './apple';
import type { Recording } from './corpus';
import { measureAudio } from './render';

/** Both probes edit only the reference text of a saved verbatim read. */
export function humanControls(script: string) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2), options: { seed: { type: 'string' } }, allowPositionals: true,
  });
  const seed = values.seed === undefined ? randomInt(2 ** 32) : Number(values.seed);
  if (positionals.length !== 1 || !Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 ||
      (values.seed !== undefined && !/^\d+$/.test(values.seed))) {
    throw new Error(`Usage: bun scripts/voice/${script} <human run or take> [--seed N]`);
  }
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
  return { seed, recordings: paths.length, controls: read() };
}
