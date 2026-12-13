/// <reference types="bun" />
import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { createElement, type ReactElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { colors } from '@/constants/theme';
import { createHistoryStore, createMemoryKv } from '@/lib/history-store';
import { skillCaptions, speakingScore } from '@/lib/score';
import { summarizeWords } from '@/services/coach-stats';
import type { ResultWord } from '@/types/session';

// Render the same components as Results without native views, playback or billing.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
mock.module('react-native', () => ({
  StyleSheet: { create: (styles: object) => styles },
  Platform: { OS: 'ios' },
  FlatList: ({ data, renderItem }: { data: unknown[]; renderItem: (props: { item: unknown }) => ReactElement }) =>
    createElement('View', null, ...data.map(item => renderItem({ item }))),
  Text: 'Text', View: 'View', ScrollView: 'ScrollView', Pressable: 'Pressable', ActivityIndicator: 'ActivityIndicator',
}));
mock.module('expo-haptics', () => ({ selectionAsync: async () => {} }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ left: 0, right: 0, bottom: 0 }) }));
mock.module('@hugeicons-pro/core-stroke-rounded', () => ({
  Cancel01Icon: {}, Mic01Icon: {}, VolumeHighIcon: {}, AnalyticsUpIcon: {}, AudioWave01Icon: {},
  AiSparklesIcon: {}, ArrowDown01Icon: {}, ArrowUp01Icon: {}, BookBookmark02Icon: {},
}));
mock.module('@hugeicons/react-native', () => ({ HugeiconsIcon: 'Icon' }));
mock.module('@/hooks/use-paywall', () => ({ usePaywall: () => ({}) }));
mock.module('@/hooks/use-theme', () => ({ useTheme: () => ({ colors: colors.light }) }));
let archive: { key: string; value: unknown }[] = [];
mock.module('@/services/pro-access', () => ({
  isUpgradeError: () => false, savedFeedbackEntries: () => archive,
  saveFeedback: (key: string, value: unknown) => { archive = [{ key, value }]; },
  subscribeFeedback: () => () => {}, subscribePro: () => () => {},
}));
mock.module('@/services/word-pronunciation', () => ({ speakWord: assert.fail, playOwnAttempt: assert.fail }));
mock.module('@/components/ui', () => ({
  ThemedText: 'ThemedText', GlassSurface: 'GlassSurface', PrimaryButton: 'PrimaryButton',
}));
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
mock.module('expo-router', () => ({ Stack: { Screen: 'Screen' }, router: {} }));
mock.module('@/components/empty-state-card', () => ({ EmptyStateCard: 'EmptyStateCard' }));
mock.module('@/components/metrics', () => ({ ScoreValue: 'ScoreValue', TickBar: 'TickBar' }));
mock.module('@/components/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
mock.module('@/hooks/use-mark-interactive', () => ({ useMarkInteractive() {} }));
mock.module('@/hooks/use-now', () => ({ useNow: () => 1234 }));
mock.module('@/hooks/use-pro-access', () => ({ useProAccess: () => ({ isPro: true }) }));
mock.module('@/hooks/use-screen-insets', () => ({ useScreenInsets: () => ({ left: 0, right: 0, bottom: 0 }) }));
let records: { id: string; endedReason: 'interrupted'; completedAt: number }[] = [];
mock.module('@/hooks/use-session-history', () => ({ useSessionRecords: () => records }));
const { default: SavedFeedback } = await import('@/app/feedback');
const saved = {
  source: 'azure', mode: 'passage', durationMs: 30000, spokenWords: 15, targetWpm: 140, paceWpm: 140,
  fillerCount: 2, accuracy: 80, fluency: 90, intonation: 85, completeness: 94,
  wordCounts: { good: 2, mispronounced: 0, omitted: 1, inserted: 0 }, challengingWords: ['light'],
  words: words.map(({ word, status, score }) => ({ word, status, score })),
} as const;
async function openReport(value: unknown) {
  archive = [{ key: 'assessment/practice', value }];
  let view!: ReactTestRenderer;
  await act(async () => { view = create(createElement(SavedFeedback)); });
  return view;
}
for (const data of [saved, { ...saved, spokenWords: 9 }, { ...saved, durationMs: 7900 },
  { ...saved, intonation: saved.fluency, intonationMeasured: false }, { ...saved, intonation: 0 },
  { ...saved, endedReason: 'interrupted' as const }]) {
  records = 'endedReason' in data ? [{ id: 'practice', endedReason: data.endedReason, completedAt: 1234 }] : [];
  const view = await openReport('endedReason' in data ? saved : data);
  const expected = speakingScore(data);
  const find = (type: string) => view.root.findAll(node => String(node.type) === type);
  const labels = find('ThemedText').map(node => node.children.join(''));
  assert.equal(labels.includes('Expression'), !('intonationMeasured' in data && data.intonationMeasured === false),
    'a missing measurement cannot become an expression rating in the archive');
  assert(labels.includes('Fluency') && labels.includes('Pace'));
  assert.equal(find('ScoreValue')[0].props.value, expected, 'reopening a report preserves the session score');
  assert.deepEqual(find('TickBar').map(n => n.props.fill), expected == null ? [] : [expected / 100]);
  const label = find('Pressable')[0].props.accessibilityLabel;
  assert.ok(label.includes(expected == null ? 'unscored' : `score ${expected} out of 100`));
  await act(async () => view.unmount());
}
records = [];
// A new client stores the entire grade locally. The server sends the
// availability marker separately to keep older strict readers working.
{
  const kv = createMemoryKv();
  const history = createHistoryStore({ kv, scheduleWrite: fn => fn() });
  mock.module('@/services/kv', () => ({ kv }));
  mock.module('@/services/auth-state', () => ({ getLastSignedInUserId: () => 'fixture' }));
  mock.module('@/services/session-history', () => history);
  mock.module('@/services/ai-coaching', () => ({ summarizeWords }));
  const { saveAssessment, getPendingAssessments, applySavedAssessment } = await import('@/services/assessments');
  const grade = { ...saved, ...summarizeWords(words), words, intonation: saved.fluency,
    intonationMeasured: false, overallScore: 0, audioUri: null, waveform: [] };
  const attempt = history.recordSession({ ...grade, intonationMeasured: undefined, source: 'live', endedReason: 'completed' });
  assert(attempt.ok);
  saveAssessment(attempt.record.id, 'session', grade);
  const [{ payload }] = getPendingAssessments();
  const { intonationMeasured, ...legacy } = JSON.parse(payload);
  assert.equal(intonationMeasured, false);
  const expected = speakingScore(grade);
  assert.notEqual(expected, speakingScore(legacy));
  assert.equal(speakingScore(history.getRecords()[0]), expected);
  assert(applySavedAssessment(attempt.record.id, JSON.stringify(legacy), intonationMeasured));
  assert.equal(speakingScore(createHistoryStore({ kv }).getRecords()[0]), expected);
  const view = await openReport(archive[0].value);
  assert.equal(view.root.find(node => String(node.type) === 'ScoreValue').props.value, expected);
  await act(async () => view.unmount());
}
// The saved format has no per-word source. Reopening an unscored match
// or omission must not turn either one into a pronunciation claim.
for (const unmatched of [true, false]) {
  const view = await openReport({
    ...saved, words: saved.words.filter(w => unmatched || w.status !== 'omitted'),
    wordCounts: { ...saved.wordCounts, omitted: Number(unmatched) },
  });
  const buttons = () => view.root.findAll(node => String(node.type) === 'Pressable');
  const text = () => view.root.findAll(node => String(node.type) === 'ThemedText')
    .map(node => node.children.filter(c => typeof c === 'string').join('')).join('\n');
  assert.match(text(), /2 matched/);
  assert.doesNotMatch(text(), /clear|sharpen/i);
  await act(async () => { buttons()[0].props.onPress(); });
  if (unmatched) {
    assert.match(text(), /UNMATCHED/);
    assert.doesNotMatch(text(), /SKIPPED|Needs work/);
    assert.match(text(), /All words \(3\)/);
    await act(async () => { buttons().at(-1)!.props.onPress(); });
  }
  assert.match(text(), /again\nMATCHED/);
  assert.match(text(), /92/);
  await act(async () => view.unmount());
}
console.log('Partial coverage, live and saved feedback, score eligibility and accessibility labels passed.');
