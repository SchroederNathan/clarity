import { normalizeToken } from '@/lib/passage-text';
import type { MappedAssessment, MappedWord } from './assessment-mapping';
import type { ResultBuildParams, SentenceChunk } from './scoring';

// Common English spellings of a single consonant or vowel. This only locates
// a possible contrast. We also require acoustic support at that position.
function soundSlots(word: string): string[] {
  return word.replace(/^wr/, 'r').replace(/ck/g, 'k').replace(/ph/g, 'f')
    .replace(/ch/g, 'tʃ').replace(/sh/g, 'ʃ').replace(/th/g, 'θ')
    .replace(/c(?=[aou])/g, 'k').replace(/j/g, 'dʒ').replace(/r/g, 'ɹ')
    .replace(/([^aeiou])\1/g, '$1').replace(/([^aeiou])e$/, '$1')
    .match(/dʒ|tʃ|igh(?=t)|[aeiou]+|./g) ?? [];
}

const vowelSymbols: Record<string, readonly string[]> = {
  a: ['æ', 'ɑ', 'eɪ'], e: ['ɛ', 'e'], i: ['ɪ', 'aɪ'], igh: ['aɪ'], o: ['ɑ', 'ɒ', 'oʊ'],
  u: ['ʌ', 'ʊ', 'u'], ee: ['i', 'iː'], ea: ['i', 'iː', 'ɛ'], oa: ['oʊ', 'əʊ'],
};

const consonantFamilies = [
  ['p', 'b'], ['t', 'd'], ['k', 'g'], ['f', 'v'], ['s', 'z', 'ʃ'], ['tʃ', 'dʒ'],
  ['l', 'ɹ'], ['v', 'w'], ['v', 'b'], ['θ', 's', 't', 'f'],
];

function consonantContrast(from: string, to: string) {
  return from !== to && consonantFamilies.some(group => group.includes(from) && group.includes(to));
}

// An isolated replacement may include an extra ending, as in "beaks"
// for "peak". Only name the initial consonant when both engines agree
// on that change and it is the single weakest sound in one syllable.
function namedInitial(word: MappedWord, expected: string, heard: string) {
  const sounds = word.phonemes;
  if (word.syllables?.length !== 1 || !sounds || sounds.length < 3 ||
      sounds.length !== word.soundScores?.length) return false;
  const first = sounds[0], best = first.heard?.[0];
  const score = first.score;
  if (score == null || score < 0 || score >= 80 || !best || best.score < 80 ||
      !sounds.slice(1).every(s => s.score != null && s.score > score && s.score <= 100)) return false;
  const prior = first.heard?.find(p => p.phoneme === first.phoneme);
  if (best.score - (prior?.score ?? 0) < 40 || !consonantContrast(first.phoneme, best.phoneme)) return false;
  const initial = (text: string) => {
    if (!/^[a-z]{3,}$/.test(text)) return;
    const [sound, vowel, ...ending] = soundSlots(text.replace(/^wh(?=[aei])/, 'w'));
    if (vowel && /^[aeiou]/.test(vowel) && !ending.some(s => /^[aeiou]/.test(s))) return sound;
  };
  return initial(expected) === first.phoneme && initial(heard) === best.phoneme;
}

// Return the position that explains the verdict. A different sound in
// the same word can have a lower numeric score (ship → sheep, weak /p/).
function contrastSlot(
  word: MappedWord, expected: string, heard: string,
  { tentative, anchoredFuzzy }: { tentative: boolean; anchoredFuzzy: boolean },
): number | undefined {
  if (expected.length < 3 || heard.length < 3 || !/^[a-z]+$/.test(expected + heard)) return;
  const left = soundSlots(expected);
  const right = soundSlots(heard);
  if (left.length !== right.length || left.length !== word.soundScores?.length) return;
  const slot = left.findIndex((s, i) => s !== right[i]);
  if (slot < 0) return;
  // An initial consonant contrast can share a long E despite different
  // spelling (seat/sheet). Require support for the unchanged vowel.
  const sharedVowel = slot === 0 && !vowelSymbols[left[0]] && !vowelSymbols[right[0]] &&
    ((left[1] === 'ee' && right[1] === 'ea') || (left[1] === 'ea' && right[1] === 'ee')) &&
    (word.soundScores[1] ?? 0) >= 80;
  if (left.some((s, i) => i !== slot && !(i === 1 && sharedVowel) && s !== right[i])) return;
  const from = left[slot];
  const to = right[slot];
  // A vowel aligned to a consonant can reflect a different syllable
  // structure (“tempo” vs “temple”), not a one-sound substitution.
  if (!!vowelSymbols[from] !== !!vowelSymbols[to]) return;
  // Named N-best candidates can confirm a change even when Azure gives
  // the scripted word a high score. Top candidates alone are noisy.
  if (word.phonemes) {
    if (word.phonemes.length !== left.length) return;
    const phone = word.phonemes[slot];
    const top = phone.heard?.[0];
    if (!top || top.score < 80) return;
    const original = phone.heard?.find(candidate => candidate.phoneme === phone.phoneme);
    if (tentative && top.score - (original?.score ?? 0) < 40) return;
    const symbols = (s: string) => vowelSymbols[s] ?? [s];
    return symbols(from).includes(phone.phoneme) && symbols(to).includes(top.phoneme) ? slot : undefined;
  }
  // Some accents have numeric scores without IPA. Only consider a common
  // contrast if the disputed sound itself is weak. Silence, additions and
  // changed spelling alone are not evidence of a pronunciation problem.
  const score = word.soundScores[slot];
  if (score == null || score >= 80) return;
  const consonant = consonantContrast(from, to);
  if (tentative) {
    // Without IPA a tentative live change needs a consonant contrast at
    // the single weakest sound. A tie cannot pinpoint the change.
    return anchoredFuzzy && consonant && score < 65 && left.length >= 2 &&
      word.soundScores.every((other, i) => i === slot || (other != null && other > score)) ? slot : undefined;
  }
  const supported = consonant ||
    (!!vowelSymbols[from] && !!vowelSymbols[to] &&
      !vowelSymbols[from].some(s => vowelSymbols[to].includes(s)));
  return supported ? slot : undefined;
}

function clearSoundConflict(word: MappedWord, confident: boolean) {
  return word.phonemes?.some(p => {
    const best = p.heard?.[0];
    // The stressed and unstressed rhotic vowels differ in stress. In a
    // multisyllabic word that alone need not mean a different sound.
    if (confident && (word.syllables?.length ?? 0) > 1 &&
        ((p.phoneme === 'ɝ' && best?.phoneme === 'ɚ') || (p.phoneme === 'ɚ' && best?.phoneme === 'ɝ'))) {
      return false;
    }
    const expected = p.heard?.find(c => c.phoneme === p.phoneme);
    return best && best.score >= 80 && best.score - (expected?.score ?? 0) >= 40;
  });
}

// When a neighbour is missing, the two recognizers must still describe
// the same utterance. Shared padding or a point timestamp is not enough.
function overlapsAttempt(word: MappedWord, start: number, end: number, offset: number) {
  if (word.startMs == null || word.endMs == null || word.startMs >= word.endMs || start >= end) return false;
  const overlap = Math.min(word.endMs + offset, end) - Math.max(word.startMs + offset, start);
  return overlap >= Math.max(word.endMs - word.startMs, end - start) / 2;
}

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
    const substitute = !live && statuses[m] === 'skipped'
      ? insertions.find(i => i.segmentIndex === chunk.segmentIndex &&
          i.substitutionMatchableIndex === m && !i.filler && !i.discourseMarker)
      : undefined;
    const heard = live?.matchKind === 'fuzzy' && live.segmentIndex === chunk.segmentIndex
      ? live.heardNorm : substitute?.norm;

    if (word.verdict === 'omitted') {
      // Some responses encode a spoken replacement as two events, e.g.
      // omitted "thin" + inserted "sin". Require both engines to have
      // independently heard the same other word at this exact position.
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

    const scores = word.soundScores;
    const anchored = timeline[m - 1]?.segmentIndex === chunk.segmentIndex &&
      timeline[m + 1]?.segmentIndex === chunk.segmentIndex &&
      timeline[m - 1]?.matchKind === 'exact' && timeline[m + 1]?.matchKind === 'exact';
    // In connected speech a word can have middling support on every
    // sound. Only lower the peak requirement when the native first choice
    // independently supports the word and both neighbours. Keep severe
    // word scores, individual sound failures and named conflicts intact.
    const independentAnchors = anchored && !timeline[m - 1]?.alternativeOnly && !timeline[m + 1]?.alternativeOnly;
    const confident = independentAnchors &&
      live?.confidence != null && live.confidence >= 0.9 && live.confidence <= 1;
    if (word.verdict === 'mispronounced' && live?.matchKind === 'exact' && !live.alternativeOnly &&
        live.segmentIndex === chunk.segmentIndex && live.heardNorm === norms[display] &&
        (live.confidence == null || live.confidence === -1 || (live.confidence >= 0.5 && live.confidence <= 1)) &&
        word.score != null && word.score >= 30 && scores && scores.length >= 2 &&
        !scores.some(s => s == null || s < 15) && !clearSoundConflict(word, confident) &&
        (scores.some(s => s != null && s >= (confident ? 50 : 70)) ||
         (confident && word.score >= 40 && scores.every(s => s != null && s >= 40)))) {
      // Avoid a categorical correction for a marginal rating contradicted
      // by exact recognition. Keep the original score and all sound detail.
      mapped.words.set(display, { ...word, verdict: 'good' });
      continue;
    }
    // A fuzzy spelling alone is particularly unreliable in continuous
    // reading. Unknown confidence still requires a clear named change.
    const tentative = live?.matchKind === 'fuzzy'
      ? live.alternativeOnly || !(live.confidence != null && live.confidence >= 0.75 && live.confidence <= 1)
      : substitute?.confidence != null && substitute.confidence !== -1 &&
        !(substitute.confidence >= 0.5 && substitute.confidence <= 1);
    // Recognizers sometimes echo a close neighbour, especially across
    // a short connector ("fan and van" heard as "van and van"). A weak
    // numeric sound cannot distinguish that echo from a real replacement.
    const anchoredFuzzy = independentAnchors && live?.matchKind === 'fuzzy' &&
      live.confidence != null && live.confidence >= 0 && live.confidence < 0.75 &&
      ![-2, -1, 1, 2].some(offset => norms[matchableIndices[m + offset]] === heard);
    // A missing neighbour needs a timed first choice and a strong, named
    // acoustic disagreement. Numeric evidence still needs both anchors.
    const timedContrast = !anchored && !!word.phonemes && live?.matchKind === 'fuzzy' &&
      live.segmentIndex === chunk.segmentIndex && live.confidence != null &&
      live.confidence >= 0.75 && live.confidence <= 1 && !live.alternativeOnly &&
      live.startMsInSegment != null && live.endMsInSegment != null &&
      overlapsAttempt(word, live.startMsInSegment, live.endMsInSegment, chunk.startMs) &&
      [timeline[m - 1], timeline[m + 1]].some(w =>
        w?.segmentIndex === chunk.segmentIndex && w.matchKind === 'exact' && !w.alternativeOnly);
    // Selection for passage progress may hide the original spoken word.
    // Only restore its contrast when both neighbours are independent and
    // the named acoustic alternative agrees with that specific change.
    const original = independentAnchors && word.phonemes && live?.segmentIndex === chunk.segmentIndex &&
      live.matchKind === 'exact' && live.alternativeOnly ? live.firstChoiceNorm : undefined;
    const disputed = heard ?? original;
    if (word.verdict === 'good' && disputed && (anchored || timedContrast)) {
      let slot = contrastSlot(word, norms[display], disputed, {
        tentative: tentative || timedContrast || !!original, anchoredFuzzy,
      });

      // A single alternative can confirm a different word. When several
      // readings point to different sounds, none can localize the error.
      const attempt = live ?? substitute;
      if (slot == null && independentAnchors && heard && heard !== norms[display] &&
          attempt?.segmentIndex === chunk.segmentIndex && attempt.confidence != null &&
          attempt.confidence > 0 && attempt.confidence < 0.75 && attempt.alternatives) {
        const slots = new Set<number>();
        for (const alt of attempt.alternatives) {
          if ([-2, -1, 1, 2].some(offset => norms[matchableIndices[m + offset]] === alt)) continue;
          const candidate = contrastSlot(word, norms[display], alt, { tentative: true, anchoredFuzzy: true });
          if (candidate != null) slots.add(candidate);
        }
        if (slots.size > 1) continue;
        if (slots.size === 1) slot = slots.values().next().value;
      }
      if (slot == null && independentAnchors && substitute?.firstChoiceReplacement &&
          substitute.confidence != null && substitute.confidence >= 0.5 && substitute.confidence <= 1 &&
          substitute.startMsInSegment != null && substitute.endMsInSegment != null &&
          overlapsAttempt(word, substitute.startMsInSegment, substitute.endMsInSegment, chunk.startMs) &&
          ![-2, -1, 1, 2].some(offset => norms[matchableIndices[m + offset]] === disputed) &&
          namedInitial(word, norms[display], disputed)) slot = 0;
      if (slot != null) {
        mapped.words.set(display, {
          ...word, verdict: 'mispronounced', ...(word.phonemes ? { contrastIndex: slot } : {}),
        });
        continue;
      }
    }

    // A decoder can fit a skipped word into the release of its neighbour.
    // Require an isolated live skip between two matches, no extra speech,
    // a very short alignment and uniformly poor acoustic support. A fast
    // or reduced word alone is insufficient evidence of an omission.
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
