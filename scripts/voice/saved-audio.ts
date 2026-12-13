import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { LiveRecognitionHypothesis } from '@/services/live-recognition';
import type { AppleRecognizer } from './apple';
import type { Recording } from './corpus';
import { measureAudio } from './render';
import type { Take } from './speakers';

export function audioPaths(root: string) {
  if (existsSync(join(root, 'case.json'))) return [root];
  const paths = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => join(root, entry.name)).sort();
  if (!paths.length) throw new Error('Expected a saved audio batch');
  return paths;
}

/** Recover the original recognition and verify the adjacent PCM before an offline probe. */
export function savedAudio(path: string) {
  const { take, recognition, recognizer, wavHash, azure }: {
    take: Recording | Take; recognition: LiveRecognitionHypothesis; recognizer?: AppleRecognizer; wavHash: string;
    azure?: boolean;
  } = JSON.parse(readFileSync(join(path, 'case.json'), 'utf8'));
  if (!wavHash || !recognition) throw new Error('Expected a saved recording with recognition in ' + path);
  const wav = readFileSync(join(path, 'recording.wav'));
  if (createHash('sha256').update(wav).digest('hex') !== wavHash) throw new Error('Changed recording in ' + path);
  return { take, recognition, recognizer, wavHash, azure, wav, audio: measureAudio(wav) };
}
