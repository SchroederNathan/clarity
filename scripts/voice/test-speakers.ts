import assert from 'node:assert/strict';

import { normalizeToken, tokenizePassage } from '@/lib/passage-text';
import {
  generateContrast, generateEndingPair, generateGapPair, generateOmissionPair, generateRotatedTake, generateTake,
  generateMixedOpening, generateMixedReading, generateOpeningPair, generateSingleContrast, generateVariedContrast, readingPairs, speakers,
} from './speakers';

assert.equal(new Set(speakers.map((speaker) => speaker.id)).size, 10);
for (const seed of [0, 42, 2 ** 32 - 1]) {
  const voices = new Set(speakers.map(s => s.voice));
  for (const speaker of speakers) {
    const cycle = speakers.map((_, i) => generateRotatedTake(speaker, seed, i + 1));
    assert.deepEqual(new Set(cycle.map(t => t.voice)), voices);
    for (const take of cycle) {
      const { voice, locale, rotatedVoice, ...script } = take;
      assert.equal(rotatedVoice, true);
      assert.equal(locale, speakers.find(s => s.voice === voice)?.locale);
      assert.deepEqual({ ...script, voice: speaker.voice, locale: speaker.locale },
        generateTake(speaker, seed, take.session), 'only voice and locale can change');
    }
  }
  assert.deepEqual(new Set(speakers.map(s => generateRotatedTake(s, seed, 7).voice)), voices);
}
for (const speaker of speakers) {
  const { id, rate } = speaker;
  const sample = generateTake(speaker, 42, 1);
  assert.notDeepEqual(generateTake(speaker, 43, 1), { ...sample, seed: 43 });
  assert.notDeepEqual(generateTake(speaker, 42, 2), { ...sample, session: 2 });
  assert.deepEqual(generateTake(speaker, 42, 1), sample, 'replay after other takes');

  const events = new Set<string>();
  let early = 0;
  let late = 0;
  for (let session = 1; session <= 100; session++) {
    const take = generateTake(speaker, 42, session);
    assert.equal(take.speaker, id);
    assert.equal(take.voice, speaker.voice);
    assert.equal(take.locale, speaker.locale);
    assert(take.wpm >= rate[0] && take.wpm <= rate[1]);
    if (take.noiseDb != null) {
      assert(take.noiseDb >= -45 && take.noiseDb <= -28);
      events.add('noise');
    }

    const { words, norms, matchableIndices } = tokenizePassage(take.reference);
    assert(words.length >= 35 && words.length <= 75);
    const spoken = take.tokens.filter((t) => t.kind === 'word' || t.kind === 'substitution');
    assert.deepEqual(spoken.map((t) => t.index), matchableIndices.filter((i) => !take.omitted.includes(i)));
    if (take.omitted.length) events.add('omission');
    assert.equal(spoken.length + take.omitted.length, matchableIndices.length);
    let clock = 0;
    for (const [position, token] of take.tokens.entries()) {
      const { kind, text, index, pauseBeforeMs, startMs, endMs } = token;
      assert.equal(clock + pauseBeforeMs, startMs);
      assert(endMs > startMs);
      clock = endMs;
      if (pauseBeforeMs) {
        assert(pauseBeforeMs >= 1650 && pauseBeforeMs <= 2600);
        events.add('pause');
      }
      if (kind === 'word') assert.equal(text, words[index]);
      else {
        events.add(kind);
        if (kind === 'substitution') assert.notEqual(text, words[index]);
        else assert.equal(take.tokens[position + 1].index, index, 'insertion precedes its anchor');
        if (kind === 'repeat') assert.equal(text, norms[index]);
        if (kind === 'filler') assert(['um', 'uh', 'you know'].includes(text));
      }
      if (kind !== 'word' || pauseBeforeMs) {
        if (index < words.length / 2) early++;
        else late++;
      }
    }
  }
  const expected = {
    alex: ['omission'], sarah: ['filler'], james: ['substitution'], emma: ['pause'],
    marcus: ['repeat'], olivia: [], daniel: ['filler', 'pause'], sophia: ['noise'],
    maya: ['filler', 'pause'], liam: ['marker'],
  };
  assert.deepEqual([...events].sort(), expected[id], id);
  if (id === 'daniel') assert(late > early, 'fatigue');
  if (id === 'maya') assert(early > late, 'warming up');
}
for (const speaker of speakers) {
  const clean = generateContrast(speaker, 42, 1);
  const altered = generateContrast(speaker, 42, 2);
  assert.equal(clean.reference, altered.reference);
  assert.equal(clean.wpm, altered.wpm);
  assert.notEqual(generateContrast(speaker, 43, 1).reference, clean.reference);
  assert.deepEqual(generateContrast(speaker, 42, 2), altered);
  assert.equal(clean.tokens.map(t => t.text).join(' '), clean.reference);
  assert.equal(altered.tokens.filter(t => t.kind === 'substitution').length, 5);
  for (const token of altered.tokens) {
    const original = clean.tokens[token.index];
    assert.equal(token.text !== original.text, token.kind === 'substitution');
    assert.equal(token.startMs, original.startMs);
  }
}
const originalVocabulary = new Set<string>();
for (const speaker of speakers) {
  for (let session = 2; session <= 100; session += 2) {
    const t = generateContrast(speaker, 42, session);
    const ref = tokenizePassage(t.reference);
    for (const word of t.tokens.filter(w => w.kind === 'substitution')) {
      originalVocabulary.add(ref.norms[word.index]);
      originalVocabulary.add(normalizeToken(word.text));
    }
  }
}
assert.equal(originalVocabulary.size, 32);
for (const speaker of speakers) {
  for (const seed of [0, 42, 2 ** 32 - 1]) {
    const vocabulary = new Set<string>();
    const patterns = new Set<string>();
    for (let session = 2; session <= 8; session += 2) {
      const clean = generateVariedContrast(speaker, seed, session - 1);
      const changed = generateVariedContrast(speaker, seed, session);
      assert.deepEqual(generateVariedContrast(speaker, seed, session), changed);
      assert.equal(clean.variedContrasts, true);
      assert.equal(changed.reference, clean.reference);
      assert.equal(clean.tokens.map(t => t.text).join(' '), clean.reference);
      assert.equal(changed.tokens.filter(t => t.kind === 'substitution').length, 5);
      patterns.add(changed.tokens.map(t => t.kind === 'substitution' ? '*' : t.text).join(' '));
      for (const word of changed.tokens) {
        const prior = clean.tokens[word.index];
        assert.equal(prior.startMs, word.startMs);
        assert.equal(prior.endMs, word.endMs);
        if (word.kind === 'substitution') {
          for (const token of [word, prior]) {
            const norm = normalizeToken(token.text);
            assert(!originalVocabulary.has(norm));
            vocabulary.add(norm);
          }
        } else assert.deepEqual(word, prior);
      }
    }
    assert.equal(vocabulary.size, 40);
    assert.equal(patterns.size, 4);
  }
}
for (const seed of [0, 42, 2 ** 32 - 1]) {
  for (const start of [1, 49]) {
    const directions = new Map<string, number>();
    for (const speaker of speakers) {
      const words = new Set<string>();
      const sentences = new Map<string, number>();
      for (let i = start; i < start + 48; i += 2) {
        const changed = generateSingleContrast(speaker, seed, i + 1);
        const clean = generateSingleContrast(speaker, seed, i);
        assert.deepEqual(generateSingleContrast(speaker, seed, i + 1), changed);
        assert.equal(clean.singleContrast, true);
        assert.equal(clean.tokens.map(t => t.text).join(' '), clean.reference);
        assert(clean.tokens.every(t => t.kind === 'word'));
        const edits = changed.tokens.filter(t => t.kind === 'substitution');
        assert.equal(edits.length, 1);
        const edit = edits[0];
        const prior = clean.tokens[edit.index];
        const frame = clean.tokens.map(t => t.index === edit.index ? '*' : t.text).join(' ');
        assert(edit.index > 0 && edit.index + 1 < clean.tokens.length);
        for (const term of [prior.text, edit.text]) {
          assert(!tokenizePassage(frame).norms.includes(term), 'keep both target words out of the context');
          words.add(term);
        }
        assert.deepEqual(changed, {
          ...clean, session: i + 1,
          tokens: clean.tokens.map(t => t === prior ? { ...t, text: edit.text, kind: 'substitution' } : t),
        }, 'only the target word changes, with identical timing and voice');
        const key = prior.text + ' ' + edit.text;
        directions.set(key, (directions.get(key) ?? 0) + 1);
        sentences.set(frame, (sentences.get(frame) ?? 0) + 1);
      }
      assert.equal(words.size, 48);
      assert.equal(sentences.size, 12);
      assert([...sentences.values()].every(count => count === 2));
    }
    assert.equal(directions.size, 48);
    for (const [change, count] of directions) {
      assert.equal(count, 5, change);
      assert.equal(directions.get(change.split(' ').reverse().join(' ')), 5);
    }
  }
}
assert.notEqual(generateSingleContrast(speakers[0], 42, 1).reference,
  generateSingleContrast(speakers[0], 43, 1).reference);

let perfectReads = 0;
for (let pair = 1; pair <= 100; pair++) {
  const original = generateTake(speakers[0], 1337, pair);
  if (!original.omitted.length) perfectReads++;
  const altered = generateOmissionPair(speakers[0], 1337, pair * 2);
  if (original.omitted.length) {
    assert.deepEqual(altered.omitted, original.omitted);
    assert.deepEqual(altered.tokens, original.tokens);
  } else assert.equal(altered.omitted.length, 1);
  for (const speaker of speakers) {
    const first = generateOmissionPair(speaker, 1337, pair * 2 - 1);
    const second = generateOmissionPair(speaker, 1337, pair * 2);
    assert.deepEqual(first.omitted, []);
    assert.deepEqual(second.omitted, altered.omitted);
    assert.equal(first.voice, speaker.voice);
    assert.equal(second.locale, speaker.locale);
    assert.equal(first.reference, original.reference);
    assert.equal(second.reference, first.reference);
    assert.equal(first.wpm, original.wpm);
    assert.equal(second.wpm, first.wpm);
    assert.deepEqual(second.tokens, altered.tokens);
    const durations = (take: typeof first) => take.tokens.filter(t => !second.omitted.includes(t.index))
      .map(t => [t.index, t.text, t.endMs - t.startMs]);
    assert.deepEqual(durations(first), durations(second));
    assert.deepEqual(first.tokens.map(t => t.index), tokenizePassage(first.reference).matchableIndices);
  }
}
assert.ok(perfectReads > 0, 'exercise the fallback for an unaltered script');
for (const speaker of speakers) {
  const lengths = new Set<number>();
  for (let pair = 0; pair < 60; pair++) {
    const clean = generateGapPair(speaker, 42, 2 * pair + 1);
    const skip = generateGapPair(speaker, 42, 2 * pair + 2);
    assert.deepEqual(skip, generateGapPair(speaker, 42, skip.session));
    assert.deepEqual(clean.omitted, []);
    assert.equal(skip.reference, clean.reference);
    assert.equal(skip.wpm, clean.wpm);
    assert(skip.wpm >= speaker.rate[0] && skip.wpm <= speaker.rate[1]);
    const { words, matchableIndices } = tokenizePassage(skip.reference);
    assert.deepEqual(clean.tokens.map(t => t.index), matchableIndices);
    const { omitted } = skip;
    assert(omitted.every((index, i) => index === omitted[0] + i && !/[.!?]/.test(words[index])));
    assert(matchableIndices.indexOf(omitted[0]) >= 4);
    assert(matchableIndices.indexOf(omitted.at(-1)!) < matchableIndices.length - 4);
    for (const take of [clean, skip]) {
      assert(take.tokens.every((t, i) => t.startMs === (take.tokens[i - 1]?.endMs ?? 0)));
    }
    const durations = (take: typeof skip) => take.tokens.map(t => [t.index, t.text, t.endMs - t.startMs]);
    assert.deepEqual(durations(skip), durations(clean).filter((_, i) => !omitted.includes(matchableIndices[i])));
    lengths.add(omitted.length);
    if (pair % 6 === 5) {
      assert.deepEqual([...lengths].sort(), [3, 4, 5, 6, 7, 8]);
      lengths.clear();
    }
  }
}
for (const speaker of speakers) {
  for (const seed of [0, 42, 2 ** 32 - 1]) {
    for (const start of [1, 25]) {
      const seen = new Set<string>();
      const combinations = new Set<string>();
      for (let i = start; i < start + 24; i += 2) {
        const skip = generateOpeningPair(speaker, seed, i + 1);
        const clean = generateOpeningPair(speaker, seed, i);
        assert.deepEqual(skip, generateOpeningPair(speaker, seed, i + 1));
        assert.equal(skip.pairedOmissions, 'opening');
        assert.equal(clean.pairedOmissions, 'opening');
        assert.equal(clean.reference, skip.reference);
        assert.equal(clean.wpm, skip.wpm);
        assert.equal(skip.voice, speaker.voice);
        assert(skip.wpm >= speaker.rate[0] && skip.wpm <= speaker.rate[1]);
        assert.deepEqual(clean.omitted, []);
        const { words, norms, sentences } = tokenizePassage(clean.reference);
        assert.equal(sentences.length, 1);
        assert.equal(clean.tokens.length, words.length);
        const width = skip.omitted.length;
        assert(width >= 3 && width <= 8);
        assert(skip.omitted.every((index, j) => index === j && norms[index] !== norms[width]));
        assert(skip.tokens.length >= 4 && words.length <= 25);
        const shift = clean.tokens[width].startMs;
        assert.deepEqual(skip.tokens, clean.tokens.slice(width).map(t => ({
          ...t, startMs: t.startMs - shift, endMs: t.endMs - shift,
        })));
        seen.add(clean.reference);
        combinations.add(width + '/' + (skip.tokens.length <= 8 ? 'short' : 'long'));
      }
      assert.equal(seen.size, 12, 'each pair uses a different sentence');
      assert.equal(combinations.size, 12, 'each gap length leaves both short and long readings');
    }
  }
}
for (const speaker of speakers) {
  for (const seed of [0, 42, 2 ** 32 - 1]) {
    const combinations = new Set<string>();
    for (let pair = 0; pair < 18; pair++) {
      const clean = generateEndingPair(speaker, seed, 2 * pair + 1);
      const skip = generateEndingPair(speaker, seed, 2 * pair + 2);
      assert.deepEqual(skip, generateEndingPair(speaker, seed, skip.session));
      assert.equal(skip.pairedOmissions, 'ending');
      assert.equal(skip.reference, clean.reference);
      assert.equal(skip.wpm, clean.wpm);
      assert.deepEqual(clean.omitted, []);
      const { words, norms, sentences } = tokenizePassage(clean.reference);
      const first = skip.omitted[0], end = first + skip.omitted.length;
      assert.equal(sentences.length, 1);
      assert(first >= 3 && skip.omitted.length >= 3 && skip.omitted.length <= 8);
      assert(skip.omitted.every((index, i) => index === first + i &&
        norms[index] !== norms[first - 1] && norms[index] !== norms[end]));
      const remaining = words.length - end;
      assert(remaining >= 3 && remaining <= 5);
      combinations.add(skip.omitted.length + '/' + remaining);
      const durations = (take: typeof clean) => take.tokens.map(t => [t.index, t.text, t.endMs - t.startMs]);
      assert.deepEqual(durations(skip), durations(clean).filter((_, i) => !skip.omitted.includes(i)));
    }
    assert.equal(combinations.size, 18);
  }
}
function checkMixedReadings(speaker: (typeof speakers)[number], generate: typeof generateMixedReading) {
  for (const seed of [0, 42, 2 ** 32 - 1]) {
    const lengths = new Set<number>();
    for (let group = 0; group < 6; group++) {
      const readings = Array.from({ length: 4 }, (_, i) => generate(speaker, seed, 4 * group + i + 1));
      const [clean, change, skip, both] = readings;
      const { words, norms, matchableIndices } = tokenizePassage(clean.reference);
      const swaps = both.tokens.filter(t => t.kind === 'substitution');
      assert.equal(swaps.length, 1);
      const target = swaps[0];
      const gapEnd = both.omitted.at(-1)! + 1;
      const atStart = generate === generateMixedOpening;
      const start = atStart ? 0 : 3;
      assert.deepEqual(both.omitted, Array.from({ length: gapEnd - start }, (_, i) => start + i));
      if (atStart) {
        assert(!norms.slice(0, gapEnd).includes(norms[gapEnd]));
        const interior = generateMixedReading(speaker, seed, both.session);
        assert.equal(interior.wpm, both.wpm);
        assert.equal(interior.omitted.length, both.omitted.length);
        const other = interior.tokens.find(t => t.kind === 'substitution')!;
        assert.equal(other.index, target.index);
        assert.equal(other.text, target.text);
        assert.equal(other.endMs - other.startMs, target.endMs - target.startMs);
        assert.equal(tokenizePassage(interior.reference).norms[target.index], norms[target.index]);
      }
      assert(target.index >= gapEnd + 3 && target.index < words.length - 2);
      assert(readingPairs.some(pair => pair.includes(words[target.index]) && pair.includes(target.text)));
      assert.notEqual(words[target.index], target.text);
      lengths.add(both.omitted.length);
      for (const take of readings) {
        assert.deepEqual(take, generate(speaker, seed, take.session));
        assert.equal(take.reference, clean.reference);
        assert.equal(take.pairedOmissions, 'mixed');
        assert.equal(take.mixedOpening, atStart ? true : undefined);
        assert.equal(take.voice, speaker.voice);
        assert.equal(take.wpm, clean.wpm);
        assert.deepEqual(take.omitted, take === clean || take === change ? [] : skip.omitted);
        assert.deepEqual(take.tokens.map(t => t.index), matchableIndices.filter(i => !take.omitted.includes(i)));
        for (const [i, t] of take.tokens.entries()) {
          const replaced = (take === both || take === change) && t.index === target.index;
          assert.equal(t.text, replaced ? target.text : words[t.index]);
          assert.equal(t.kind, replaced ? 'substitution' : 'word');
          assert.equal(t.startMs, take.tokens[i - 1]?.endMs ?? 0);
          const original = clean.tokens[t.index];
          assert.equal(t.endMs - t.startMs, original.endMs - original.startMs);
        }
      }
    }
    assert.deepEqual([...lengths].sort(), [3, 4, 5, 6, 7, 8]);
  }
}
for (const speaker of speakers) {
  checkMixedReadings(speaker, generateMixedReading);
  checkMixedReadings(speaker, generateMixedOpening);
}
console.log('Voice profiles passed (10 speakers, 1,000 seeded takes, 1,440 single changes, 10 contrast, 1,000 omission, 600 gap, 720 opening and 540 ending pairs, 360 mixed groups).');
