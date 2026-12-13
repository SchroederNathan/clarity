/// <reference types="bun" />
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

// The native Clerk hooks resolve a dismissal with the original, mutable
// resources and no session. A new attempt can also finish without a session.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __DEV__: false });
const reportError = mock(() => {});
const setActive = mock(async (_: { session: string }) => {});
type Attempt = { id?: string; status: string | null };
const client: { signIn: Attempt; signUp: Attempt } = { signIn: { status: null }, signUp: { status: null } };
const dismissed = () => ({ createdSessionId: null as string | null, setActive, ...client });
const start = mock(async () => dismissed());
let loaded = true;
const Button = () => null;
mock.module('@/assets/brand/google-g.png', () => ({ default: 1 }));
mock.module('@clerk/expo', () => ({
  useClerk: () => ({ client, loaded }),
  useSignIn: () => ({ signIn: client.signIn }),
}));
mock.module('@clerk/expo/apple', () => ({ useSignInWithApple: () => ({ startAppleAuthenticationFlow: start }) }));
mock.module('@clerk/expo/google', () => ({ useSignInWithGoogle: () => ({ startGoogleAuthenticationFlow: start }) }));
mock.module('expo-observe', () => ({ Observe: { reportError } }));
mock.module('expo-constants', () => ({ default: { expoConfig: { extra: {
  EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID: 'test.example.com',
  EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME: 'com.example.test',
} } } }));
mock.module('expo-status-bar', () => ({ StatusBar: () => null }));
mock.module('react-native', () => ({
  Platform: { OS: 'ios' }, Pressable: 'Pressable', View: 'View', ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles }, useWindowDimensions: () => ({ width: 390 }),
}));
mock.module('@/components/onboarding/welcome-hero', () => ({ WelcomeHero: () => null }));
mock.module('@/components/ui', () => ({ PrimaryButton: Button, ThemedText: 'Text' }));
mock.module('@/hooks/use-theme', () => ({ useTheme: () => ({ colors: {} }) }));
mock.module('@/hooks/use-mark-interactive', () => ({ useMarkInteractive() {} }));
mock.module('@/hooks/use-screen-insets', () => ({ useScreenInsets: () => ({ left: 0, right: 0, bottom: 0 }) }));
const { default: SignIn } = await import('../../app/(auth)/sign-in');
let screen: ReactTestRenderer;
const button = (provider: string) => screen.root.findByProps({ title: 'Continue with ' + provider });
const failure = () => JSON.stringify(screen.toJSON()).includes('Could not sign in');
beforeEach(async () => {
  loaded = true;
  client.signIn = { status: null };
  client.signUp = { status: null };
  start.mockClear();
  setActive.mockClear();
  reportError.mockClear();
  await act(async () => { screen = create(createElement(SignIn)); });
});
afterEach(async () => { await act(async () => screen.unmount()); });

for (const provider of ['Apple', 'Google']) {
  test(provider + ' dismissal stays quiet and allows another sign-in', async () => {
    await act(async () => button(provider).props.onPress());
    expect(reportError).not.toHaveBeenCalled();
    expect(failure()).toBe(false);
    expect(setActive).not.toHaveBeenCalled();
    expect(button(provider).props.disabled).toBe(false);
    start.mockResolvedValueOnce({ ...dismissed(), createdSessionId: 'accepted' });
    await act(async () => button(provider).props.onPress());
    expect(setActive).toHaveBeenCalledWith({ session: 'accepted' });
  });
}

test('a new incomplete attempt reports a failure, dismissing a retry does not', async () => {
  start.mockImplementationOnce(async () => {
    Object.assign(client.signUp, { id: 'partial', status: 'missing_requirements' });
    return dismissed();
  });
  await act(async () => button('Apple').props.onPress());
  expect(failure()).toBe(true);
  expect(reportError).toHaveBeenCalledTimes(1);
  await act(async () => button('Apple').props.onPress());
  expect(failure()).toBe(false);
  expect(reportError).toHaveBeenCalledTimes(1);
});

test('provider errors stay visible and thrown cancellations stay quiet', async () => {
  start.mockRejectedValueOnce(new Error('Unavailable'));
  await act(async () => button('Google').props.onPress());
  expect(failure()).toBe(true);
  start.mockRejectedValueOnce({ code: 'ERR_REQUEST_CANCELED' });
  await act(async () => button('Apple').props.onPress());
  expect(failure()).toBe(false);
  expect(reportError).toHaveBeenCalledTimes(1);
});

test('a second factor and a failed activation are not dismissals', async () => {
  start.mockImplementationOnce(async () => {
    Object.assign(client.signIn, { id: 'partial', status: 'needs_second_factor' });
    return dismissed();
  });
  await act(async () => button('Google').props.onPress());
  expect(failure()).toBe(true);
  expect(setActive).not.toHaveBeenCalled();
  start.mockResolvedValueOnce({ ...dismissed(), createdSessionId: 'accepted' });
  setActive.mockRejectedValueOnce(new Error('Could not activate'));
  await act(async () => button('Google').props.onPress());
  expect(failure()).toBe(true);
  expect(reportError).toHaveBeenCalledTimes(2);
  expect(button('Apple').props.disabled).toBe(false);
});

test('only one provider can start, even before React disables the buttons', async () => {
  await act(async () => {
    button('Google').props.onPress();
    button('Apple').props.onPress();
  });
  expect(start).toHaveBeenCalledTimes(1);
});

test('sign-in waits for Clerk to load', async () => {
  loaded = false;
  await act(async () => screen.update(createElement(SignIn)));
  expect(button('Google').props.disabled).toBe(true);
  expect(button('Apple').props.disabled).toBe(true);
});
