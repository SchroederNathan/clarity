import { PREVIEW_MS } from '@/convex/proPolicy';
import type { TokenizedPassage } from '@/lib/passage-text';
import type { WordCommit } from './alignment';
import { CHUNK_LEAD_MS, type SentenceChunk } from './scoring';

// sliceWav rounds both boundaries down to PCM frames. Convex charges
// the exact frame count of each 16 kHz upload, including repeated audio.
const SAMPLE_RATE = 16_000;
const frameAt = (ms: number) => Math.floor((ms / 1000) * SAMPLE_RATE);

/** Share the preview allowance across requests. Shrink overlapping padding
 * around each word boundary before cutting into any unique audio. */
export function previewChunks(
  chunks: readonly SentenceChunk[],
  tokenized: TokenizedPassage,
  timeline: readonly (WordCommit | null)[],
  activeStartMs: readonly number[],
): SentenceChunk[] {
  const clips = chunks.map(chunk => ({ ...chunk }));
  const total = clips.reduce((sum, clip) => sum + clip.endMs - clip.startMs, 0);
  // Rounding the two ends independently can add up to one frame per
  // clip. Reserve it out of overlap to keep the final word intact.
  const trim = total - PREVIEW_MS + clips.length * 1000 / SAMPLE_RATE;
  if (trim > 0) {
    const seams = clips.flatMap((right, i) => {
      const left = clips[i - 1];
      if (left?.segmentIndex !== right.segmentIndex || left.endMs <= right.startMs) return [];
      return [{ left, right, overlap: left.endMs - right.startMs }];
    });
    const overlap = seams.reduce((sum, seam) => sum + seam.overlap, 0);
    const keep = overlap > 0 ? Math.max(0, 1 - trim / overlap) : 0;
    for (const { left, right } of seams) {
      const boundary = Math.min(left.endMs, right.startMs + CHUNK_LEAD_MS);
      left.endMs = boundary + keep * (left.endMs - boundary);
      right.startMs = boundary - keep * (boundary - right.startMs);
    }
  }

  let remaining = frameAt(PREVIEW_MS);
  const result: SentenceChunk[] = [];
  for (const clip of clips) {
    const offset = activeStartMs[clip.segmentIndex];
    if (!Number.isFinite(offset) || offset < 0) continue;
    if (!Number.isFinite(clip.startMs) || !Number.isFinite(clip.endMs) || clip.startMs < 0) continue;
    const start = frameAt(clip.startMs);
    if (frameAt(clip.endMs) <= start) continue;
    const limit = Math.min(start + remaining, frameAt(PREVIEW_MS - offset));
    if (limit <= start) break;
    if (frameAt(clip.endMs) > limit) {
      // A delayed automatic stop can leave actual speech outside the grant.
      // Only request words known to fit. The rest keep their live verdicts.
      clip.endMs = (limit * 1000) / SAMPLE_RATE;
      let last: WordCommit | null = null;
      for (let i = clip.matchableStart; i < clip.matchableEnd; i++) {
        const word = timeline[i];
        if (!word || word.segmentIndex !== clip.segmentIndex) continue;
        const onset = word.startMsInSegment;
        if (onset != null && frameAt(onset) >= frameAt(clip.endMs)) break;
        const timed = word.endMsInSegment;
        const end = timed != null && timed > 0 ? timed : word.atActiveMs - offset;
        if (!Number.isFinite(end) || frameAt(end) > frameAt(clip.endMs)) break;
        last = word;
      }
      if (!last) break;
      clip.displayEnd = last.displayIndex + 1;
      clip.matchableEnd = last.matchableIndex + 1;
      clip.matchableCount = clip.matchableEnd - clip.matchableStart;
      clip.referenceText = tokenized.words.slice(clip.displayStart, clip.displayEnd).join(' ');
    }
    remaining -= frameAt(clip.endMs) - start;
    result.push(clip);
  }
  return result;
}
