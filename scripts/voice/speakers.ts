import { createHash } from 'node:crypto';

import { getDrill } from '@/constants/drills';
import { PASSAGES } from '@/constants/passages';
import { tokenizePassage } from '@/lib/passage-text';

export const speakers = [
  { id: 'alex', voice: 'Reed (English (US))', locale: 'en-US', rate: [175, 220] },
  { id: 'sarah', voice: 'Samantha', locale: 'en-US', rate: [125, 155] },
  { id: 'james', voice: 'Daniel', locale: 'en-GB', rate: [105, 130] },
  { id: 'emma', voice: 'Karen', locale: 'en-AU', rate: [100, 120] },
  { id: 'marcus', voice: 'Eddy (English (US))', locale: 'en-US', rate: [130, 160] },
  { id: 'olivia', voice: 'Tara', locale: 'en-IN', rate: [140, 160] },
  { id: 'daniel', voice: 'Aman', locale: 'en-IN', rate: [145, 175] },
  { id: 'sophia', voice: 'Flo (English (US))', locale: 'en-US', rate: [130, 165] },
  { id: 'maya', voice: 'Shelley (English (UK))', locale: 'en-GB', rate: [120, 150] },
  { id: 'liam', voice: 'Rishi', locale: 'en-IN', rate: [135, 170] },
] as const;

type Speaker = (typeof speakers)[number];

export type Take = {
  speaker: string;
  seed: number;
  session: number;
  voice: string;
  locale: string;
  rotatedVoice?: true;
  pairedOmissions?: true | 'phrase' | 'opening' | 'ending' | 'mixed';
  mixedOpening?: true;
  variedContrasts?: true;
  singleContrast?: true;
  passageId: string;
  reference: string;
  targetWpm: number;
  wpm: number;
  /** Peak dBFS of added noise, if any. */
  noiseDb?: number;
  omitted: number[];
  tokens: {
    text: string;
    kind: 'word' | 'filler' | 'marker' | 'repeat' | 'substitution';
    /** Reference display index. Insertions come immediately before this word. */
    index: number;
    pauseBeforeMs: number;
    /** Synthetic clock for transcript replay. Real TTS has its own timing. */
    startMs: number;
    endMs: number;
  }[];
};

// A take must replay independently of which other speakers or sessions ran.
function randomFor(id: string, seed: number, session: number) {
  let state = createHash('sha256').update(`${id}/${seed}/${session}`).digest().readUInt32LE();
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const extracts = PASSAGES.flatMap(({ id, targetWpm, text }) =>
  text.split('\n\n').map((reference) => ({ passageId: id, targetWpm, reference })),
).filter(({ reference }) => {
  const { words, sentences } = tokenizePassage(reference);
  return words.length >= 35 && words.length <= 75 && sentences.every((s) => s.end - s.start <= 25);
});

// Real words that a synthesizer can say consistently. These probe substitutions,
// without claiming that a generated voice produced a particular IPA realization.
const alternates: Record<string, string> = {
  three: 'Tree', thread: 'Tread', thirst: 'First', think: 'Sink', thank: 'Sank', path: 'Pass',
};

export function generateTake(speaker: Speaker, seed: number, session: number): Take {
  const { id, voice, locale, rate } = speaker;
  const random = randomFor(id, seed, session);
  const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
  const pick = <T>(items: readonly T[]) => items[int(0, items.length - 1)];
  let extract = pick(extracts);
  if (id === 'james') {
    const drill = getDrill('drill-minimal-pairs')!;
    const start = int(1, 2); // Include the /θ/ paragraph with either neighbor.
    const reference = drill.text.split('\n\n').slice(start, start + 2).join('\n\n');
    extract = { passageId: drill.id, targetWpm: drill.targetWpm, reference };
  }

  const { words, norms, matchableIndices } = tokenizePassage(extract.reference);
  const wpm = int(rate[0], rate[1]);
  const difficulty = 0.5 + random(); // A good or bad day affects the entire take.
  const tokens: Take['tokens'] = [];
  const omitted: number[] = [];
  let clock = 0;
  let lastChange = -10;
  for (const index of matchableIndices) {
    const text = words[index];
    const norm = norms[index];
    const boundary = /[.!?,:]$/.test(words[index - 1] ?? '');
    const progress = index / words.length;
    const room = index > 0 && index < words.length - 1 && index - lastChange > 1;
    const speak = (word: string, kind: Take['tokens'][number]['kind'], pauseBeforeMs = 0) => {
      const startMs = clock + pauseBeforeMs;
      const beats = word.split(' ').length;
      clock = startMs + Math.round((60_000 / wpm) * beats * (0.8 + random() * 0.4));
      tokens.push({ text: word, kind, index, pauseBeforeMs, startMs, endMs: clock });
      if (kind !== 'word' || pauseBeforeMs) lastChange = index;
    };

    if (id === 'james' && alternates[norm] && random() < 0.32 * difficulty) {
      speak(text.replace(/[a-z]+/i, alternates[norm]), 'substitution');
      continue;
    }
    let pause = 0;
    if (room) {
      const chance = random() / difficulty;
      const hardWord = norm.length >= 8;
      if (id === 'alex' && norm.length <= 4 && !boundary && chance < 0.12) {
        omitted.push(index);
        lastChange = index;
        continue;
      }
      if (id === 'sarah' || id === 'daniel' || id === 'maya') {
        // Sarah hesitates in bursts. Daniel tires, while Maya warms up.
        const tendency = id === 'sarah' ? (index - lastChange <= 6 ? 0.13 : 0.036)
          : 0.12 * (id === 'daniel' ? progress : 1 - progress);
        if (chance < tendency * (hardWord || boundary ? 1.7 : 1)) {
          if (id !== 'sarah' && random() < 0.4) pause = int(1650, 2600);
          else speak(pick(['um', 'uh', 'you know']), 'filler');
        }
      } else if (id === 'emma' && chance < (boundary || hardWord ? 0.22 : 0.025)) {
        pause = int(1650, 2600);
      } else if (id === 'marcus' && chance < (hardWord ? 0.15 : 0.046) && norm !== 'so') {
        // A repeated “so” in Tongue Twisters would also be a discourse marker.
        speak(norm, 'repeat');
      } else if (id === 'liam' && chance < (boundary ? 0.34 : 0.025)) {
        speak(pick(['well', 'like', 'so']), 'marker');
      }
    }
    speak(text, 'word', pause);
  }

  // Olivia is a clean control. Sophia reads cleanly in variable background noise.
  return {
    speaker: id, seed, session, voice, locale, ...extract, wpm, omitted, tokens,
    ...(id === 'sophia' ? { noiseDb: int(-45, -28) } : {}),
  };
}

/** Separate the reading habit from the synthesizer. Each session uses
 * each voice once, and every ten sessions cover all voice/profile pairs.
 * Changing the voice must not change the passage, mistakes or pace. */
export function generateRotatedTake(speaker: Speaker, seed: number, session: number): Take {
  const take = generateTake(speaker, seed, session);
  const index = speakers.findIndex(s => s.id === speaker.id);
  const { voice, locale } = speakers[(index + seed + session - 1) % speakers.length];
  return { ...take, voice, locale, rotatedVoice: true };
}

/** All voices read the same passage at the same requested pace. Restore
 * skipped words for odd sessions without changing other word durations. */
export function generateOmissionPair(speaker: Speaker, seed: number, session: number): Take {
  const pair = Math.ceil(session / 2);
  const profile = speakers.find(s => s.id === 'alex')!;
  const base = generateTake(profile, seed, pair);
  const { words, norms, matchableIndices } = tokenizePassage(base.reference);
  const omitted = session % 2 ? [] : [...base.omitted];
  if (session % 2 === 0 && !omitted.length) {
    // An ordinary read can have a perfect day. A paired test needs a
    // difference or the two identical takes would be a false control.
    const candidates = matchableIndices.slice(1, -1).filter(i =>
      norms[i].length <= 4 && norms[i] !== norms[i - 1] && norms[i] !== norms[i + 1]);
    if (!candidates.length) throw new Error('No interior word available for the omission pair');
    const random = randomFor('omission', seed, pair);
    omitted.push(candidates[Math.floor(random() * candidates.length)]);
  }
  const durations = new Map(base.tokens.map(t => [t.index, t.endMs - t.startMs]));
  let clock = 0;
  const tokens: Take['tokens'] = [];
  for (const index of matchableIndices) {
    if (omitted.includes(index)) continue;
    const startMs = clock;
    clock += durations.get(index) ?? Math.round(60_000 / base.wpm);
    tokens.push({ text: words[index], kind: 'word', index, pauseBeforeMs: 0, startMs, endMs: clock });
  }
  return {
    ...base, session, speaker: speaker.id, voice: speaker.voice, locale: speaker.locale,
    pairedOmissions: true, tokens, omitted,
  };
}

/** A reader loses their place and resumes several words later. Each six
 * pairs cover skips of three through eight words at this speaker's pace. */
export function generateGapPair(speaker: Speaker, seed: number, session: number): Take {
  const pair = Math.floor((session - 1) / 2);
  const order = randomFor('gap-order/' + speaker.id, seed, 0);
  const width = 3 + (pair + Math.floor(order() * 6)) % 6;
  const extract = extracts[(pair + Math.floor(order() * extracts.length)) % extracts.length];
  const { words, norms, matchableIndices } = tokenizePassage(extract.reference);
  // Leave at least four spoken words on both sides. Avoid punctuation-only
  // positions, sentence breaks and ambiguous repeated words at either edge.
  const starts = matchableIndices.filter((index, i) => {
    if (i < 4 || i + width > matchableIndices.length - 4 ||
        !norms[index - 1] || matchableIndices[i + width] !== index + width) return false;
    const span = norms.slice(index, index + width);
    return !span.includes(norms[index - 1]) && !span.includes(norms[index + width]) &&
      !words.slice(index, index + width).some(w => /[.!?]/.test(w));
  });
  if (!starts.length) throw new Error('No unambiguous phrase to skip in ' + extract.passageId);
  const random = randomFor('gap/' + speaker.id, seed, pair);
  const start = starts[Math.floor(random() * starts.length)];
  return gapReading(speaker, seed, session, extract, start, width, 'phrase', random);
}

const passageSentences = PASSAGES.flatMap(({ id, targetWpm, text }) => {
  const { words, sentences } = tokenizePassage(text);
  return sentences.map(({ start, end }) => {
    const reference = words.slice(start, end).join(' ');
    return { extract: { passageId: id, targetWpm, reference }, passage: tokenizePassage(reference) };
  });
});

const openingSentences = passageSentences.filter(({ passage: { words } }) =>
  words.length <= 25 && words.every(w => /^[a-z]+[.,!?;:]*$/i.test(w)));

/** Start reading late. Every twelve pairs cross six opening lengths with
 * both short (4–8 words) and longer remaining phrases. */
export function generateOpeningPair(speaker: Speaker, seed: number, session: number): Take {
  const pair = Math.floor((session - 1) / 2);
  const order = randomFor('opening-order/' + speaker.id, seed, Math.floor(pair / 12));
  const offset = Math.floor(order() * 6);
  const side = Math.floor(order() * 2);
  const used = new Set<string>();
  function choose(index: number) {
    const width = 3 + (index + offset) % 6;
    const long = (index + Math.floor(index / 6) + side) % 2 === 1;
    const options = openingSentences.filter(({ extract, passage: { words, norms } }) => {
      const remaining = words.length - width;
      return remaining >= 4 && (remaining > 8) === long && !used.has(extract.reference) &&
        !norms.slice(0, width).includes(norms[width]);
    });
    if (!options.length) throw new Error('No unambiguous opening for this gap');
    const { extract } = options[Math.floor(order() * options.length)];
    used.add(extract.reference);
    return { extract, width };
  }
  // Recreate only this block's earlier picks so a single session can replay alone.
  for (let i = 0; i < pair % 12; i++) choose(i);
  const { extract, width } = choose(pair % 12);
  return gapReading(speaker, seed, session, extract, 0, width, 'opening', randomFor('opening/' + speaker.id, seed, pair));
}

/** A short ending gives the aligner little evidence to resume after a
 * skip. Every 18 pairs cross all six gap widths with all three endings. */
export function generateEndingPair(speaker: Speaker, seed: number, session: number): Take {
  const pair = Math.floor((session - 1) / 2);
  const order = randomFor('ending-order/' + speaker.id, seed, 0);
  const width = 3 + (pair + Math.floor(order() * 6)) % 6;
  const remaining = 3 + (pair + Math.floor(pair / 6) + Math.floor(order() * 3)) % 3;
  const options = passageSentences.filter(({ passage: { words, norms, matchableIndices } }) => {
    const start = words.length - remaining - width;
    if (start < 3 || words.length > 25 || words.length !== matchableIndices.length) return false;
    const gap = norms.slice(start, start + width);
    return !gap.includes(norms[start - 1]) && !gap.includes(norms[start + width]);
  });
  if (!options.length) throw new Error('No unambiguous ending for this gap');
  const random = randomFor('ending/' + speaker.id, seed, pair);
  const { extract, passage } = options[Math.floor(random() * options.length)];
  return gapReading(speaker, seed, session, extract, passage.words.length - remaining - width, width, 'ending', random);
}

function gapReading(
  speaker: Speaker, seed: number, session: number, extract: (typeof extracts)[number],
  start: number, width: number, kind: 'phrase' | 'opening' | 'ending' | 'mixed', random: () => number,
): Take {
  const { words, matchableIndices } = tokenizePassage(extract.reference);
  const skip = kind === 'mixed' ? (session - 1) % 4 >= 2 : session % 2 === 0;
  const omitted = skip ? Array.from({ length: width }, (_, i) => start + i) : [];
  const wpm = Math.round(speaker.rate[0] + random() * (speaker.rate[1] - speaker.rate[0]));
  let clock = 0;
  const tokens: Take['tokens'] = [];
  for (const index of matchableIndices) {
    const duration = Math.round((60_000 / wpm) * (0.8 + random() * 0.4));
    if (omitted.includes(index)) continue;
    const startMs = clock;
    clock += duration;
    tokens.push({ text: words[index], kind: 'word', index, pauseBeforeMs: 0, startMs, endMs: clock });
  }
  return {
    speaker: speaker.id, voice: speaker.voice, locale: speaker.locale, seed, session,
    ...extract, wpm, pairedOmissions: kind, omitted, tokens,
  };
}

// Vary place, manner, voicing and vowel quality across all ten voices. Use
// real words with neutral carrier phrases so either half makes sense. These
// are word substitutions, never ground truth about an individual phoneme.
const contrasts = [
  ['ship', 'sheep'], ['back', 'bag'], ['light', 'right'], ['thin', 'sin'],
  ['coat', 'goat'], ['cap', 'cab'], ['fan', 'van'], ['chest', 'jest'],
  ['seat', 'sheet'], ['lock', 'rock'], ['bet', 'bat'], ['west', 'vest'],
  ['sip', 'zip'], ['rice', 'rise'], ['berry', 'very'], ['hill', 'heel'],
];

// A second vocabulary and different carrier sentences catch rules that
// only work on the original drill. Each block of four pairs covers every
// contrast once, with one from each group in each recording.
const contrastGroups = [
  [['fit', 'feet'], ['bin', 'bean'], ['pen', 'pan'], ['men', 'man']],
  [['fine', 'vine'], ['peach', 'beach'], ['tuck', 'duck'], ['came', 'game']],
  [['pick', 'pig'], ['safe', 'save'], ['rope', 'robe'], ['hat', 'had']],
  [['sick', 'thick'], ['sell', 'shell'], ['seal', 'zeal'], ['cheer', 'jeer']],
  [['load', 'road'], ['bent', 'vent'], ['veil', 'wail'], ['grass', 'glass']],
];

/** Reuse the scripted vocabulary when testing recordings of real readers. */
export const readingPairs: readonly (readonly string[])[] = [
  ...contrasts, ...contrastGroups.flat(),
  ...Object.entries(alternates).map(([a, b]) => [a, b.toLowerCase()]),
];

const leadIns = [
  'for a moment', 'beside the open window', 'near the front of class',
  'while the other children found seats', 'as the group settled into their seats',
  'until the room was quiet enough to hear',
];
// Match the six interior lengths without repeating the first word of
// any frame. Both versions use the same target, voice and pace per seed.
const openingLeadIns = [
  'One early morning,', 'Just before lessons began,', 'In a quiet study room,',
  'After a few minutes of silence,', 'Once everyone was ready for another example,',
  'While a few more students found empty seats,',
];
const readingFrames = [
  ['The teacher paused', 'and then wrote', 'on the board.'],
  ['My friend waited', 'and read the word', 'from the last card.'],
  ['Our tutor stopped', 'before pointing to', 'in the margin.'],
  ['The volunteer stood', 'before reading the word', 'to the group.'],
];

/** Four recordings of one prompt isolate the effect of a skip on a
 * later word change. Choose every randomized detail before either edit. */
export function generateMixedReading(speaker: Speaker, seed: number, session: number): Take {
  return mixedReading(speaker, seed, session, false);
}

export function generateMixedOpening(speaker: Speaker, seed: number, session: number): Take {
  return mixedReading(speaker, seed, session, true);
}

function mixedReading(speaker: Speaker, seed: number, session: number, atStart: boolean): Take {
  const group = Math.floor((session - 1) / 4);
  const order = randomFor('mixed-order/' + speaker.id, seed, 0);
  const phrases = atStart ? openingLeadIns : leadIns;
  const phrase = phrases[(group + Math.floor(order() * phrases.length)) % phrases.length];
  const random = randomFor('mixed/' + speaker.id, seed, group);
  const [opening, bridge, ending] = readingFrames[Math.floor(random() * readingFrames.length)];
  const context = tokenizePassage([opening, phrase, bridge, ending].join(' ')).norms;
  const choices = readingPairs.filter(pair => pair.every(word => !context.includes(word)));
  const pair = choices[Math.floor(random() * choices.length)];
  const side = Math.floor(random() * 2);
  const prefix = atStart ? [phrase, opening.toLowerCase()] : [opening, phrase];
  const reference = [...prefix, bridge, pair[side], ending].join(' ');
  const take = gapReading(speaker, seed, session, { reference, passageId: 'drill-mixed', targetWpm: 150 },
    atStart ? 0 : opening.split(' ').length, phrase.split(' ').length, 'mixed', random);
  if (atStart) take.mixedOpening = true;
  if (session % 2 === 0) {
    const target = take.tokens.find(t => t.text === pair[side])!;
    target.text = pair[1 - side];
    target.kind = 'substitution';
  }
  return take;
}

const sentences = [
  'The list starts with * and ends with *. Between them I wrote * followed by * and finally * today.',
  'I circled * near the top. Below * I found * and *. The last word was * again.',
  'Read * aloud. Now write * beside * on the page. Check * and * before you finish.',
  'The first card says * and the next says *. I put * before * and * after it.',
];

function shuffled<T>(items: readonly T[], random: () => number) {
  const choices = items.slice();
  for (let i = choices.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [choices[i], choices[j]] = [choices[j], choices[i]];
  }
  return choices;
}

export function generateVariedContrast(speaker: Speaker, seed: number, session: number): Take {
  const pair = Math.floor((session - 1) / 2);
  const slot = pair % sentences.length;
  const random = randomFor('varied/' + speaker.id, seed, Math.floor(pair / sentences.length));
  const template = sentences[(slot + Math.floor(random() * sentences.length)) % sentences.length];
  const pool = contrastGroups.map(group => shuffled(group, random)[slot]);
  return { ...contrastTake(speaker, seed, session, template, pool), variedContrasts: true };
}

// Separate from readingPairs so existing seeds keep generating the same cases.
const singleContrasts = [
  ['flock', 'block'], ['grade', 'trade'], ['brain', 'drain'], ['glare', 'flare'],
  ['track', 'crack'], ['grate', 'crate'], ['brush', 'crush'], ['breeze', 'freeze'],
  ['tin', 'tip'], ['ram', 'rat'], ['sun', 'sub'], ['man', 'mat'],
  ['pin', 'pig'], ['ban', 'bad'], ['pun', 'pup'], ['gun', 'gut'],
  ['cat', 'cab'], ['big', 'bid'], ['bag', 'bat'], ['hit', 'hip'],
  ['bed', 'beg'], ['tap', 'tag'], ['lap', 'lag'], ['bud', 'bug'],
];

const singleSentences = [
  'Please read the word * once more for me.', 'Can you spell * for us this afternoon?',
  'Nora found * near the top of the page.', 'Your list starts with * in the first column.',
  'The new card says * just above the picture.', 'I heard * clearly over the telephone.',
  'The answer was * in the first round.', 'You can find * at the very end.',
  'They put * beside the blue mark.', 'We circled * in our notebooks.',
  'Our teacher wrote * on the board again.', 'We chose * for the last example.',
];

/** Isolate one word change. Each voice covers all pairs in 48 sessions.
 * For each pair five voices read in each direction, even when a single
 * speaker or session is regenerated on its own. */
export function generateSingleContrast(speaker: Speaker, seed: number, session: number): Take {
  const pair = Math.floor((session - 1) / 2);
  const block = Math.floor(pair / singleContrasts.length);
  const random = randomFor('single/' + speaker.id, seed, block);
  const words = shuffled(singleContrasts, random)[pair % singleContrasts.length];
  const template = shuffled(singleSentences, random)[pair % singleSentences.length];
  const order = randomFor('direction/' + words[0], seed, block);
  const side = shuffled(speakers, order).findIndex(s => s.id === speaker.id) % 2;
  return { ...contrastTake(speaker, seed, session, template, [words], side), singleContrast: true };
}

export function generateContrast(speaker: Speaker, seed: number, session: number): Take {
  const template = 'I heard the word *. Next came * and then *. Please write down * before you say * again.';
  return contrastTake(speaker, seed, session, template, contrasts.slice());
}

function contrastTake(
  speaker: Speaker, seed: number, session: number, template: string, pool: string[][], fixedSide?: number,
): Take {
  const { id, voice, locale, rate } = speaker;
  const random = randomFor('contrast/' + id, seed, Math.ceil(session / 2));
  const wpm = Math.round(rate[0] + random() * (rate[1] - rate[0]));
  const tokens: Take['tokens'] = [];
  const words: string[] = [];
  let clock = 0;
  for (const text of template.split(' ')) {
    let word = text;
    let spoken = text;
    if (text.startsWith('*')) {
      const [pair] = pool.splice(Math.floor(random() * pool.length), 1);
      const side = fixedSide ?? (random() < 0.5 ? 0 : 1);
      word = text.replace('*', pair[side]);
      spoken = session % 2 ? word : text.replace('*', pair[1 - side]);
    }
    const startMs = clock;
    clock += Math.round((60_000 / wpm) * (0.8 + random() * 0.4));
    tokens.push({ text: spoken, kind: word === spoken ? 'word' : 'substitution',
      index: words.length, pauseBeforeMs: 0, startMs, endMs: clock });
    words.push(word);
  }
  return { speaker: id, seed, session, voice, locale, wpm, targetWpm: 140,
    passageId: 'drill-contrast', reference: words.join(' '), tokens, omitted: [] };
}
