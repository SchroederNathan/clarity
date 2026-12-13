/// <reference types="bun" />
import { strict as assert } from 'node:assert';
import { mock, spyOn, test } from 'bun:test';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { createElement, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { createMemoryKv } from '@/lib/history-store';
import { DEFAULT_SETTINGS } from '@/lib/settings-store';
import type { RemoteSettings } from '@/lib/sync-plan';

// Mount the real root guards, account boundary, sync bridge, and settings store.
// Keep a trace of *every* enabled route group, even if it unmounts in the same act.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __DEV__: false });
const groups: string[] = [];
const childrenOnly = ({ children }: { children: ReactNode }) => children;
const Stack = Object.assign(childrenOnly, {
  Protected: ({ guard, children }: { guard: boolean; children: ReactNode }) => guard ? children : null,
  Screen: ({ name }: { name: string }) => {
    if (name.startsWith('(')) groups.push(name);
    return null;
  },
});
let userId: string | null = null;
let loaded = true;
let authenticated = false;
let settings: RemoteSettings | null | undefined;
const completed: RemoteSettings = {
  ...DEFAULT_SETTINGS,
  displayName: 'Avery',
  onboardingCompletedAt: 1234,
  stamps: { displayName: 1234, onboardingCompletedAt: 1234, goalMinutes: 0, accentLocale: 0, prioritySkill: 0, improveClarity: 0 },
};
const noop = () => {};
const SplashOverlay = () => null;
const AccountLoading = () => null;
const subscribe = () => noop;
const push = async () => null;
const kv = createMemoryKv();
mock.module('@/services/kv', () => ({ kv }));
mock.module('@clerk/expo', () => ({
  ClerkProvider: childrenOnly,
  useAuth: () => ({ isLoaded: loaded, isSignedIn: loaded && !!userId, userId }),
}));
mock.module('@clerk/expo/token-cache', () => ({ tokenCache: {} }));
mock.module('@clerk/expo/resource-cache', () => ({ resourceCache: {} }));
mock.module('convex/react-clerk', () => ({ ConvexProviderWithClerk: childrenOnly }));
mock.module('convex/react', () => ({
  ConvexReactClient: class { close() {} },
  useConvexAuth: () => ({ isAuthenticated: authenticated }),
  useMutation: () => push,
  useQuery: (ref: FunctionReference<'query'>) => getFunctionName(ref) === 'settings:get' ? settings : undefined,
}));
mock.module('@/services/purchases', () => ({ forgetPurchaser: push }));
mock.module('@/services/pro-access', () => ({ clearPremiumData: noop, applyProStatus: noop, saveFeedback: noop }));
mock.module('@/services/session-history', () => ({
  clearAccountHistory: noop, getBaseRecords: () => [], subscribe, applyWordVerdicts: noop,
  getWordDeltas: noop, importHistory: noop, removeWordDeltas: noop,
}));
mock.module('@/services/assessments', () => ({
  getPendingAssessments: () => [], subscribeAssessments: subscribe, applySavedAssessment: noop, acknowledgeAssessment: noop,
}));
mock.module('@/services/user-passages', () => ({
  clearCustomPassages: noop, subscribe, applyRemotePassages: noop, getCustomPassages: () => [],
}));
mock.module('@/components/auth-bridge', () => ({ AuthBridge: () => null }));
mock.module('@/components/onboarding/account-loading', () => ({ AccountLoading }));
mock.module('@/components/glass-tabs', () => ({ ProgressiveBlur: () => null }));
mock.module('@/components/observe-error-fallback', () => ({ ObserveErrorFallback: () => null }));
mock.module('@/hooks/use-subscription', () => ({ SubscriptionProvider: childrenOnly }));
mock.module('@/components/splash', () => ({ IntroRevealProvider: childrenOnly, SplashOverlay }));
mock.module('@/hooks/use-mark-interactive', () => ({ AppReadyProvider: childrenOnly }));
mock.module('react-native', () => ({ Platform: { OS: 'ios' }, useColorScheme: () => 'light' }));
mock.module('react-native-gesture-handler', () => ({ GestureHandlerRootView: childrenOnly }));
mock.module('react-native-keyboard-controller', () => ({ KeyboardProvider: childrenOnly }));
mock.module('expo-font', () => ({ useFonts: () => [true, null] }));
mock.module('expo-status-bar', () => ({ StatusBar: () => null }));
mock.module('expo-system-ui', () => ({ setBackgroundColorAsync: noop }));
mock.module('expo-observe', () => ({
  Observe: { configure: noop }, ObserveRoot: { wrap: (value: unknown) => value }, ObserveErrorBoundary: childrenOnly,
}));
mock.module('expo-router', () => ({ ThemeProvider: childrenOnly, DarkTheme: {}, DefaultTheme: { colors: {} } }));
mock.module('expo-router/stack', () => ({ Stack }));

const { default: Root } = await import('../../app/_layout');
const { getSettings, setSetting } = await import('@/services/settings');
let renderer!: ReactTestRenderer;
const render = () => act(async () => renderer.update(createElement(Root)));
const splash = () => renderer.root.findByType(SplashOverlay);
const loading = () => renderer.root.findByType(AccountLoading);

test('route every login using that account’s restored settings, even after the splash', async () => {
  loaded = true;
  authenticated = false;
  userId = null;
  settings = undefined;
  groups.length = 0;
  const timers = spyOn(globalThis, 'setTimeout');
  async function expireWait() {
    const timer = timers.mock.calls.findLast(([, delay]) => delay === 3000);
    assert.ok(timer, 'The splash wait must be bounded');
    await act(async () => { timer[0](); });
    timers.mockClear();
  }
  await act(async () => { renderer = create(createElement(Root)); });
  assert.equal(splash().props.hold, false);
  assert.equal(groups.at(-1), '(auth)');
  await act(async () => splash().props.onDone());

  groups.length = 0;
  userId = 'returning';
  await render();
  authenticated = true;
  await render();
  assert.deepEqual(groups, [], 'After login the name page must wait for account settings');
  assert.equal(loading().props.onSetupOffline, undefined);
  await expireWait();
  assert.equal(typeof loading().props.onSetupOffline, 'function');
  assert.deepEqual(groups, [], 'Slow settings must not silently start setup');
  settings = completed;
  await render();
  assert.deepEqual([...new Set(groups)], ['(tabs)'], 'Only Home rendered for the returning user');
  assert.equal(getSettings().displayName, 'Avery');

  await act(async () => renderer.unmount());
  groups.length = 0;
  loaded = authenticated = false;
  settings = undefined;
  await act(async () => { renderer = create(createElement(Root)); });
  assert.equal(splash().props.hold, false);
  assert.equal(groups[0], '(tabs)', 'The same account opens Home on the first frame offline');
  await act(async () => splash().props.onDone());

  loaded = true;
  userId = null;
  await render();
  assert.equal(groups.at(-1), '(auth)');
  assert.equal(getSettings().onboardingCompletedAt, null);
  groups.length = 0;
  userId = 'new';
  authenticated = true;
  await render();
  assert.deepEqual(groups, [], 'A second login must resolve independently');
  settings = null;
  await render();
  assert.equal(groups.at(-1), '(onboarding)', 'An explicit null document starts setup');
  await act(async () => { setSetting('onboardingCompletedAt', 5678); });
  assert.equal(groups.at(-1), '(tabs)', 'Finishing locally opens Home immediately');

  groups.length = 0;
  userId = 'unfinished';
  settings = undefined;
  await render();
  assert.deepEqual(groups, [], 'Switching accounts discards the previous decision');
  settings = { ...completed, onboardingCompletedAt: null };
  await render();
  assert.equal(groups.at(-1), '(onboarding)', 'An unfinished account still sees setup');
  assert.equal(getSettings().displayName, 'Avery');
  await act(async () => renderer.unmount());

  // Cold launch with a cached identity, but no local completion and no network.
  authenticated = loaded = false;
  settings = undefined;
  groups.length = 0;
  timers.mockClear();
  await act(async () => { renderer = create(createElement(Root)); });
  assert.equal(splash().props.hold, true);
  await expireWait();
  assert.equal(splash().props.hold, false);
  await act(async () => splash().props.onDone());
  assert.deepEqual(groups, []);
  await act(async () => loading().props.onSetupOffline());
  assert.equal(groups.at(-1), '(onboarding)', 'Setup is available offline by choice');
  authenticated = loaded = true;
  settings = completed;
  await render();
  assert.equal(groups.at(-1), '(tabs)', 'A late completion still restores Home');
  await act(async () => renderer.unmount());
  timers.mockRestore();
});

test('a completed account still opens Home if the device cannot cache the completion', async () => {
  loaded = authenticated = true;
  userId = 'storage-full';
  settings = completed;
  groups.length = 0;
  const write = kv.set;
  const storage = spyOn(kv, 'set').mockImplementation((key, value) => {
    if (key === 'set/onboardingCompletedAt') throw new Error('Storage full');
    write(key, value);
  });
  try {
    await act(async () => { renderer = create(createElement(Root)); });
    assert.equal(getSettings().onboardingCompletedAt, null, 'The completion was not persisted');
    assert.equal(getSettings().displayName, 'Avery', 'Other fields can still be restored');
    assert.deepEqual([...new Set(groups)], ['(tabs)'], 'Setup must never render for this account');
    groups.length = 0;
    userId = 'another-account';
    settings = null;
    await render();
    assert.deepEqual([...new Set(groups)], ['(onboarding)'], 'The decision stays with its account');
  } finally {
    storage.mockRestore();
    await act(async () => renderer.unmount());
  }
});

test('an invalid restored completion cannot skip setup', async () => {
  loaded = authenticated = true;
  for (const timestamp of [0, -1, NaN, Infinity]) {
    userId = `invalid-${timestamp}`;
    settings = { ...completed, onboardingCompletedAt: timestamp };
    groups.length = 0;
    await act(async () => { renderer = create(createElement(Root)); });
    assert.deepEqual([...new Set(groups)], ['(onboarding)'], `Invalid completion: ${timestamp}`);
    await act(async () => renderer.unmount());
  }
});
