import { normalizeToken } from '@/lib/passage-text';
import type { MappedAssessment } from './assessment-mapping';
import type { ResultBuildParams, SentenceChunk } from './scoring';

/**
 * Cross-check Azure's reference-constrained decoding against the final live
 * transcript. Only the fresh map is modified. Never rewrite the provider
 * response, which is also used for the numeric skill scores.
 */
export function reconcileAssessment(
  mapped: MappedAssessment,
  chunk: SentenceChunk,
  { timeline, tokenized, insertions, statuses }: ResultBuildParams,
) {
  if (!timeline || mapped.unanchored) return;
  const { matchableIndices, norms } = tokenized;
  for (let m = chunk.matchableStart; m < chunk.matchableEnd; m++) {
    const display = matchableIndices[m];
    const word = mapped.words.get(display);
    if (!word) continue;
    const live = timeline[m];
    const preceding = m === chunk.matchableStart ? -1 : matchableIndices[m - 1];

    if (word.verdict === 'omitted') {
      // Some responses encode a spoken replacement as two events, e.g.
      // omitted "thin" + inserted "sin". Require both engines to have
      // independently heard the same other word at this exact position.
      const substitute = !live && statuses[m] === 'skipped'
        ? insertions.find(i => i.segmentIndex === chunk.segmentIndex &&
            i.afterMatchableIndex === m - 1 && i.substitution && !i.filler && !i.discourseMarker)
        : undefined;
      const heard = live?.matchKind === 'fuzzy' && live.segmentIndex === chunk.segmentIndex
        ? live.heardNorm : substitute?.norm;
      if (!heard || heard === norms[display]) continue;
      const candidates = mapped.insertions.filter(i =>
        (i.afterDisplay === preceding || i.afterDisplay === display) && normalizeToken(i.word) === heard);
      if (candidates.length !== 1) continue;
      const replacement = candidates[0];
      const attempt = live ?? substitute;
      // Adjacent clips overlap. Don't consume a repeated neighbour from the
      // padding when both engines place it outside the live attempt.
      if (attempt?.startMsInSegment != null && attempt.endMsInSegment != null &&
          replacement.startMs != null && replacement.endMs != null &&
          (chunk.startMs + replacement.endMs < attempt.startMsInSegment - 200 ||
           chunk.startMs + replacement.startMs > attempt.endMsInSegment + 200)) continue;
      mapped.words.set(display, {
        verdict: 'mispronounced', startMs: replacement.startMs, endMs: replacement.endMs,
      });
      mapped.insertions.splice(mapped.insertions.indexOf(replacement), 1);
      continue;
    }

    // A decoder can fit a skipped word into the release of its neighbour.
    // Require an isolated live skip between two matches, no extra speech,
    // a very short alignment and uniformly poor acoustic support. A fast
    // or reduced word alone is insufficient evidence of an omission.
    const scores = word.soundScores;
    if (word.verdict === 'good' && !live && statuses[m] === 'skipped' &&
        timeline[m - 1]?.segmentIndex === chunk.segmentIndex &&
        timeline[m + 1]?.segmentIndex === chunk.segmentIndex &&
        word.startMs != null && word.endMs != null &&
        word.endMs > word.startMs && word.endMs - word.startMs <= 100 &&
        scores && scores.length >= 2 && scores.every(s => s != null && s <= 30) &&
        !insertions.some(i => i.afterMatchableIndex === m - 1) &&
        !mapped.insertions.some(i => i.afterDisplay === preceding || i.afterDisplay === display)) {
      mapped.words.set(display, { verdict: 'omitted' });
    }
  }
}
