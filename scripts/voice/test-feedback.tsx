/// <reference types="bun" />
import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { createElement, type ReactElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { colors } from '@/constants/theme';
import { skillCaptions } from '@/lib/score';
import type { ResultWord } from '@/types/session';

// Render the same components as Results without native views, playback or billing.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
mock.module('react-native', () => ({
  StyleSheet: { create: (styles: object) => styles },
  Text: 'Text', View: 'View', ScrollView: 'ScrollView', Pressable: 'Pressable', ActivityIndicator: 'ActivityIndicator',
}));
mock.module('expo-haptics', () => ({ selectionAsync: async () => {} }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ left: 0, right: 0, bottom: 0 }) }));
mock.module('@hugeicons-pro/core-stroke-rounded', () => ({ Cancel01Icon: {}, Mic01Icon: {}, VolumeHighIcon: {} }));
mock.module('@hugeicons/react-native', () => ({ HugeiconsIcon: 'Icon' }));
mock.module('@/hooks/use-paywall', () => ({ usePaywall: () => ({}) }));
mock.module('@/hooks/use-theme', () => ({ useTheme: () => ({ colors: colors.light }) }));
mock.module('@/services/pro-access', () => ({ isUpgradeError: () => false }));
mock.module('@/services/word-pronunciation', () => ({ speakWord: assert.fail, playOwnAttempt: assert.fail }));
mock.module('@/components/ui', () => ({ ThemedText: 'ThemedText' }));
const { WordBreakdown } = await import('@/components/session/word-breakdown');
const { WordDetail } = await import('@/components/session/word-detail');

async function render(element: ReactElement) {
  let view!: ReactTestRenderer;
  await act(async () => { view = create(element); });
  const text = view.root.findAll(node => String(node.type) === 'ThemedText')
    .map(node => node.children.filter(c => typeof c === 'string').join('')).join('\n');
  const actions = view.root.findAll(node => node.props.accessibilityRole === 'button').map(node => node.props);
  await act(async () => view.unmount());
  return { text, actions };
}

const words: ResultWord[] = [
  { word: 'Say', status: 'good', score: 92 }, { word: '—', status: 'good' },
  { word: 'light', status: 'omitted', basicOnly: true }, { word: 'again', status: 'good', basicOnly: true },
];
let selected = -1;
const card = await render(createElement(WordBreakdown, {
  source: 'azure', words, onSelectWord: i => { selected = i; },
}));
assert.match(card.text, /2 of 3 words heard · 1 clear/);
assert.match(card.text, /Pronunciation feedback covers 1 of 3 words/);
assert.doesNotMatch(card.text, /Skipped/);
assert.deepEqual(card.actions.map(a => a.accessibilityLabel), [
  'light, Unmatched. Transcript only. Show detail.', 'again, Matched. Transcript only. Show detail.',
]);
card.actions[1].onPress();
assert.equal(selected, 3);
for (const word of words.slice(2)) {
  const detail = await render(createElement(WordDetail, { word, source: 'azure', audioUri: null, onDismiss() {} }));
  assert.match(detail.text, word.status === 'good' ? /transcript matched/ : /transcript missed/);
  assert.doesNotMatch(detail.text, /You skipped|Hear yours|\/100/);
}
const assessed: ResultWord[] = [words[0], { word: 'it', status: 'good' }];
for (const source of ['live', 'azure'] as const) {
  const summary = await render(createElement(WordBreakdown, {
    source, words: assessed, onSelectWord: () => assert.fail('No evidence to review'),
  }));
  assert.match(summary.text, source === 'live' ? /words matched/ : /words read · 2 clear/);
  assert.doesNotMatch(summary.text, /Pronunciation feedback covers/);
}
for (const framing of ['window', 'session'] as const) {
  const captions = skillCaptions({
    cleanPct: 75, avgWpm: null, targetWpm: null, fillers: null, pauses: null, longestPauseMs: null,
  }, framing);
  assert.equal(captions.accuracy, 'No flags on 75% of words');
}
console.log('Partial assessment coverage, accessibility labels and word details passed.');
