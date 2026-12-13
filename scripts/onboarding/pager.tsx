/// <reference types="bun" />
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { createElement, useEffect, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

// Leave the pager and permission step intact. The native transition itself
// runs on device. Here we check the destinations React actually commits.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let reducedMotion = false;
let hardwareBack: () => boolean;
const checkAccess = mock(async () => ({ granted: false, canAskAgain: true }));
const Frame = ({ children }: { children: ReactNode }) => children;
const Question = () => null;
const remove = () => {};
mock.module('react-native', () => ({
  StyleSheet: { create: (value: unknown) => value, absoluteFill: {} },
  View: 'View', Pressable: 'Pressable', Linking: {}, Keyboard: { dismiss() {} },
  AppState: { addEventListener: () => ({ remove }) },
  BackHandler: { addEventListener: (_: string, back: () => boolean) => {
    hardwareBack = back;
    return { remove };
  } },
  useWindowDimensions: () => ({ width: 390, fontScale: 1 }),
}));
mock.module('react-native-reanimated', () => ({
  default: { View: Frame }, cubicBezier: () => 'ease-out', useReducedMotion: () => reducedMotion,
}));
mock.module('expo-router', () => ({ useFocusEffect: (effect: () => () => void) => useEffect(effect, [effect]) }));
mock.module('expo-haptics', () => ({ selectionAsync() {} }));
mock.module('expo-speech-recognition', () => ({ ExpoSpeechRecognitionModule: {
  isRecognitionAvailable: () => true, getPermissionsAsync: checkAccess,
} }));
mock.module('@hugeicons-pro/core-stroke-rounded', () => ({
  ArrowLeft01Icon: [], Mic01Icon: [], Shield01Icon: [], Tick02Icon: [], VoiceIcon: [],
}));
mock.module('@hugeicons/react-native', () => ({ HugeiconsIcon: () => null }));
mock.module('@/components/glass-tabs', () => ({ CHROME_BLUR_BLEED: 0, ProgressiveBlur: () => null }));
mock.module('@/components/ui', () => ({ GlassSurface: 'View', ThemedText: 'Text' }));
mock.module('@/hooks/use-mark-interactive', () => ({ useMarkInteractive() {} }));
mock.module('@/hooks/use-screen-insets', () => ({ useScreenInsets: () => ({ left: 0, right: 0, top: 0 }) }));
mock.module('@/hooks/use-theme', () => ({ useTheme: () => ({ colors: {} }) }));
mock.module('@/hooks/use-settings', () => ({ useSetting: () => [null, () => true] }));
mock.module('@/components/onboarding', () => ({ OnboardingScreen: () => null }));
for (const step of ['name', 'accent', 'goal', 'priority']) {
  mock.module(`@/components/onboarding/pages/${step}`, () => ({ default: Question }));
}
const { default: Flow } = await import('@/components/onboarding/onboarding-flow');
let screen: ReactTestRenderer;
const current = () => screen.root.findAllByType(Question).find(step => step.props.active)!;
const advance = () => act(async () => { current().props.onContinue(); });
const frames = () => screen.root.findAllByType(Frame);

function expectStep(step: number) {
  const pages = frames().filter(frame => frame.props.pointerEvents != null);
  const fills = frames().filter(frame => frame.props.pointerEvents == null);
  const progress = screen.root.findByProps({ accessibilityRole: 'progressbar' });
  expect(progress.props.accessibilityValue.now).toBe(step);
  expect(pages.filter(frame => frame.props.pointerEvents === 'auto')).toEqual([pages[step - 1]]);
  expect(fills.map(frame => Object.assign({}, ...frame.props.style).transform[0].translateX)).toEqual(
    Array.from({ length: 5 }, (_, i) => i < step ? '0%' : '-100%'),
  );
  pages.forEach(({ props }, i) => {
    const active = i === step - 1;
    expect(Object.assign({}, ...props.style).transform[0].translateX).toBe(`${(i - step + 1) * 100}%`);
    expect(props.accessibilityElementsHidden).toBe(!active);
    expect(props.importantForAccessibility).toBe(active ? 'auto' : 'no-hide-descendants');
  });
}

beforeEach(async () => {
  checkAccess.mockClear();
  reducedMotion = false;
  await act(async () => { screen = create(createElement(Flow)); });
});
afterEach(async () => { await act(async () => screen.unmount()); });

test('prepare the next page without checking permissions early or skipping on double submit', async () => {
  expectStep(1);
  expect(screen.root.findAllByType(Question)).toHaveLength(2);
  const submit = current().props.onContinue;
  await act(async () => { submit(); submit(); });
  expectStep(2);
  await advance();
  expectStep(3);
  await advance();
  expectStep(4);
  expect(checkAccess).not.toHaveBeenCalled();
  await advance();
  expectStep(5);
  expect(checkAccess).toHaveBeenCalledTimes(1);
  await act(async () => { screen.root.findByProps({ accessibilityLabel: 'Back' }).props.onPress(); });
  expectStep(4);
});

test('Android Back can interrupt Continue and reduced motion keeps the same destinations', async () => {
  expect(hardwareBack()).toBe(false);
  await advance();
  await act(async () => {
    current().props.onContinue();
    expect(hardwareBack()).toBe(true);
  });
  expectStep(2);
  reducedMotion = true;
  await advance();
  expectStep(3);
  for (const frame of frames()) {
    expect(Object.assign({}, ...frame.props.style).transitionProperty).toBeUndefined();
  }
});

test('a second touch cannot activate a newly mounted question or skip speech access', async () => {
  const now = spyOn(performance, 'now').mockReturnValue(1000);
  const tap = async () => {
    const viewport = screen.root.find(node => !!node.props.onStartShouldSetResponderCapture);
    if (viewport.props.onStartShouldSetResponderCapture()) return false;
    await advance();
    return true;
  };
  try {
    await advance();
    await advance();
    now.mockReturnValue(2000);
    expect(await tap()).toBe(true);
    now.mockReturnValue(2095);
    expect(await tap()).toBe(false);
    // A second press can also arrive near the end of the iOS slide.
    now.mockReturnValue(2320);
    expect(await tap()).toBe(false);
    expectStep(4);
    expect(checkAccess).not.toHaveBeenCalled();
    now.mockReturnValue(2410);
    expect(await tap()).toBe(true);
    now.mockReturnValue(2505);
    expect(await tap()).toBe(false);
    expectStep(5);
  } finally {
    now.mockRestore();
  }
});
