import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { tokenizePassage } from '@/lib/passage-text';
import type { Take } from './speakers';

const filler = z.object({
  text: z.enum(['uh', 'um']),
  afterMatchableIndex: z.number().int().min(-1),
}).strict();

const manifest = z.array(z.object({
  speaker: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  reference: z.string().min(1).max(4000),
  file: z.string().min(1),
  fillers: z.array(filler).optional(),
  omittedMatchableIndices: z.array(z.number().int().nonnegative()).optional(),
  targetWpm: z.number().positive().max(500).default(150),
}).strict()).min(1);

// Keep annotations separate from the passage used for hints and alignment.
// A verbatim recording with no labels is a control for false flags.
export type Recording = Pick<Take, 'speaker' | 'session' | 'passageId' | 'targetWpm' | 'reference' | 'locale'> & {
  recording: true;
  omitted: readonly number[];
  fillers?: z.infer<typeof filler>[];
};

// Word error rate compares against what was actually said, including
// labeled hesitations and skips. Only the evaluator sees this transcript.
export function recordingTranscript(take: Recording) {
  if (!take.fillers?.length && !take.omitted.length) return take.reference;
  const { words, matchableIndices } = tokenizePassage(take.reference);
  // Keep the original display positions until every filler is in place.
  for (const index of take.omitted) words[index] = '';
  for (const { text, afterMatchableIndex } of (take.fillers ?? []).slice().reverse()) {
    const position = afterMatchableIndex === -1 ? 0 : matchableIndices[afterMatchableIndex] + 1;
    words.splice(position, 0, text);
  }
  return words.filter(Boolean).join(' ');
}

export function loadCorpus(path: string) {
  const entries = manifest.parse(JSON.parse(readFileSync(path, 'utf8')));
  const sessions = new Map<string, number>();
  return entries.map(({ speaker, reference, file, targetWpm, fillers, omittedMatchableIndices = [] }, i) => {
    const { matchableIndices } = tokenizePassage(reference);
    const count = matchableIndices.length;
    if (!count) throw new Error('Empty reference for ' + file);
    if (omittedMatchableIndices.length >= count || omittedMatchableIndices.some((at, j) =>
      at >= count || (j > 0 && at <= omittedMatchableIndices[j - 1]))) {
      throw new Error('List skipped words once in passage order and leave at least one spoken word in ' + file);
    }
    if (fillers?.some(({ afterMatchableIndex: at }, j) => at >= count ||
        omittedMatchableIndices.includes(at) ||
        (j > 0 && at < fillers[j - 1].afterMatchableIndex))) {
      throw new Error('Filler labels must follow passage order and refer to a spoken word or the start of ' + file);
    }
    const session = (sessions.get(speaker) ?? 0) + 1;
    sessions.set(speaker, session);
    const take: Recording = {
      recording: true, speaker, session, reference, targetWpm,
      passageId: 'corpus-' + (i + 1), locale: 'en-US', omitted: omittedMatchableIndices.map(at => matchableIndices[at]),
      ...(fillers?.length ? { fillers } : {}),
    };
    return { take, file: resolve(dirname(path), file) };
  });
}
