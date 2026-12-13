/// <reference types="bun" />
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const ask = { granted: false, canAskAgain: true };
const granted = { granted: true, canAskAgain: true };
const blocked = { granted: false, canAskAgain: false };
type Permission = typeof ask & { restricted?: boolean };
const read = mock(async (): Promise<Permission> => ask);
const request = mock(async (): Promise<Permission> => granted);
const available = mock(() => true);
const save = mock(() => true);
const settings = mock(async () => {});
const change = new Set<(next: string) => void>();
const foreground = () => act(async () => { change.forEach(listener => listener('active')); });
const Page = () => null;
mock.module('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  useWindowDimensions: () => ({ width: 390, fontScale: 1 }),
  View: 'View', Pressable: 'Pressable',
  Linking: { openSettings: settings },
  AppState: {
    addEventListener: (_: string, listener: (next: string) => void) => {
      change.add(listener);
      return { remove: () => change.delete(listener) };
    },
  },
}));
mock.module('expo-speech-recognition', () => ({ ExpoSpeechRecognitionModule: {
  isRecognitionAvailable: available, getPermissionsAsync: read, requestPermissionsAsync: request,
} }));
mock.module('expo-haptics', () => ({ notificationAsync() {}, NotificationFeedbackType: {} }));
mock.module('@hugeicons/react-native', () => ({ HugeiconsIcon: () => null }));
mock.module('@/components/onboarding', () => ({ OnboardingScreen: Page }));
mock.module('@/components/ui', () => ({ ThemedText: 'Text' }));
mock.module('@/hooks/use-settings', () => ({ useSetting: () => [null, save] }));
mock.module('@/hooks/use-theme', () => ({ useTheme: () => ({ colors: {} }) }));

const { default: Microphone } = await import('../../components/onboarding/pages/microphone');
let screen: ReactTestRenderer;
const mount = async (active = true) => {
  await act(async () => { screen = create(createElement(Microphone, { active })); });
};
const page = () => screen.root.findByType(Page).props;
const press = () => act(async () => page().onContinue());
const skip = () => act(async () => page().footer.props.onPress());
beforeEach(() => {
  read.mockReset().mockResolvedValue(ask);
  request.mockReset().mockResolvedValue(granted);
  available.mockReset().mockReturnValue(true);
  save.mockReset().mockReturnValue(true);
  settings.mockReset().mockResolvedValue(undefined);
});
afterEach(async () => {
  await act(async () => screen.unmount());
  expect(change.size).toBe(0);
});

test('inactive pages do not check or request permissions', async () => {
  await mount(false);
  await foreground();
  expect(read).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

test('unavailable recognition cannot promise a ready session, even with permissions', async () => {
  available.mockReturnValueOnce(false);
  read.mockResolvedValueOnce(granted);
  await mount();
  expect(page().title).toContain('unavailable');
  expect(page().ctaTitle).toBe('Continue');
  await press();
  expect(request).not.toHaveBeenCalled();
  expect(save).toHaveBeenCalledTimes(1);
});

test('a slow check never traps the user', async () => {
  read.mockReturnValueOnce(new Promise(() => {}));
  await mount();
  expect(page().ctaDisabled).toBe(true);
  await skip();
  expect(save).toHaveBeenCalledTimes(1);
});

test('a stale check cannot undo the latest result after returning from Settings', async () => {
  let resolve!: (permission: Permission) => void;
  read.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  read.mockResolvedValueOnce(granted);
  await mount();
  await foreground();
  await act(async () => { resolve(blocked); });
  expect(page().title).toBe('Your practice is ready');
});

test('requesting twice opens a single prompt and waits for explicit completion', async () => {
  await mount();
  expect(request).not.toHaveBeenCalled();
  await act(async () => {
    const submit = page().onContinue;
    await Promise.all([submit(), submit()]);
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(page().title).toBe('Your practice is ready');
  expect(save).not.toHaveBeenCalled();
  await act(async () => {
    const finish = page().onContinue;
    finish();
    finish();
  });
  expect(save).toHaveBeenCalledTimes(1);
});

test('losing recognition before tapping Enable never opens the permission sheet', async () => {
  await mount();
  available.mockReturnValueOnce(false);
  await press();
  expect(page().title).toContain('unavailable');
  expect(request).not.toHaveBeenCalled();
});

test('a grant in Settings takes effect on the next foreground check', async () => {
  read.mockResolvedValueOnce(blocked).mockResolvedValueOnce(granted);
  await mount();
  await press();
  expect(settings).toHaveBeenCalledTimes(1);
  await foreground();
  expect(page().title).toBe('Your practice is ready');
  expect(request).not.toHaveBeenCalled();
});

test('a denial offers Settings, a failed launch still permits skipping', async () => {
  request.mockResolvedValueOnce(blocked);
  settings.mockRejectedValueOnce(new Error('Unavailable'));
  await mount();
  await press();
  expect(page().ctaTitle).toBe('Open Settings');
  await press();
  expect(page().note).toContain('Settings');
  await skip();
  expect(save).toHaveBeenCalledTimes(1);
});

test('a restriction never prompts for access', async () => {
  read.mockResolvedValueOnce({ ...blocked, restricted: true });
  await mount();
  await press();
  expect(save).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
  expect(settings).not.toHaveBeenCalled();
});

test('a failed permission request explains what happened and permits a retry', async () => {
  request.mockRejectedValueOnce(new Error('Unavailable'));
  await mount();
  await press();
  expect(page().note).toBeTruthy();
  await press();
  expect(page().title).toBe('Your practice is ready');
});

test('retrying a failed completion never opens another permission prompt', async () => {
  save.mockReturnValueOnce(false);
  await mount();
  await skip();
  expect(page().note).toContain('retry');
  await press();
  expect(save).toHaveBeenCalledTimes(2);
  expect(request).not.toHaveBeenCalled();
});
