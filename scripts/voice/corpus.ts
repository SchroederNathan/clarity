import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { tokenizePassage } from '@/lib/passage-text';
import type { Take } from './speakers';

const manifest = z.array(z.object({
  speaker: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  reference: z.string().min(1).max(4000),
  file: z.string().min(1),
  targetWpm: z.number().positive().max(500).default(150),
}).strict()).min(1);

// A verbatim recording is a control for false flags. Never invent error
// locations or synthesized word timings for a human recording.
export type Recording = Pick<Take, 'speaker' | 'session' | 'passageId' | 'targetWpm' | 'reference' | 'locale'> & {
  recording: true;
  omitted: readonly number[];
};

export function loadCorpus(path: string) {
  const entries = manifest.parse(JSON.parse(readFileSync(path, 'utf8')));
  const sessions = new Map<string, number>();
  return entries.map(({ speaker, reference, file, targetWpm }, i) => {
    if (!tokenizePassage(reference).matchableIndices.length) throw new Error('Empty reference for ' + file);
    const session = (sessions.get(speaker) ?? 0) + 1;
    sessions.set(speaker, session);
    const take: Recording = {
      recording: true, speaker, session, reference, targetWpm,
      passageId: 'corpus-' + (i + 1), locale: 'en-US', omitted: [],
    };
    return { take, file: resolve(dirname(path), file) };
  });
}
