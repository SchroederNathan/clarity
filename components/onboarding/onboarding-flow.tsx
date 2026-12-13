import ArrowLeft01Icon from '@hugeicons-pro/core-stroke-rounded/ArrowLeft01Icon';
import { HugeiconsIcon } from '@hugeicons/react-native';
import * as Haptics from 'expo-haptics';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { BackHandler, Keyboard, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import Animated, { cubicBezier, useReducedMotion } from 'react-native-reanimated';

import { CHROME_BLUR_BLEED, ProgressiveBlur } from '@/components/glass-tabs';
import { GlassSurface } from '@/components/ui';
import { motion, onboarding, radius, spacing } from '@/constants/theme';
import { useMarkInteractive } from '@/hooks/use-mark-interactive';
import { useScreenInsets } from '@/hooks/use-screen-insets';
import { useTheme } from '@/hooks/use-theme';
import { OnboardingHeaderHeightContext } from './header-height-context';
import AccentStep from './pages/accent';
import GoalStep from './pages/goal';
import MicrophoneStep from './pages/microphone';
import NameStep from './pages/name';
import PriorityStep from './pages/priority';
import { ONBOARDING_STEPS } from './steps';

const PAGES = { name: NameStep, accent: AccentStep, goal: GoalStep, priority: PriorityStep, microphone: MicrophoneStep };

// Commit the destination with the active page and its accessibility state.
// Animating only the change keeps a later native commit from restoring an
// old page transform or a partially filled progress bar.
const slide = {
  transitionProperty: 'transform',
  transitionDuration: motion.slow,
  transitionTimingFunction: cubicBezier(...motion.easeOut),
} as const;

export default function OnboardingFlow() {
  useMarkInteractive();
  const { colors, scheme } = useTheme();
  const insets = useScreenInsets();
  const { width } = useWindowDimensions();
  const transition = useReducedMotion() ? undefined : slide;
  const sideSlack = Math.max(0, (width - onboarding.contentWidth) / 2);
  const safeLeft = Math.max(0, insets.left - sideSlack);
  const safeRight = Math.max(0, insets.right - sideSlack);
  const [headerHeight, setHeaderHeight] = useState(0);
  const [{ index, furthest }, setPage] = useState({ index: 0, furthest: 0 });
  const current = useRef(0);
  const acceptTouchesAt = useRef(0);

  const goTo = useCallback((next: number) => {
    if (next < 0 || next >= ONBOARDING_STEPS.length || next === current.current) return;
    current.current = next;
    // The incoming button can receive the second tap of a double tap. Catch
    // it before it can write an answer or accept/skip the permission prompt.
    // Back lives outside this viewport and can still interrupt the slide.
    acceptTouchesAt.current = performance.now() + (transition?.transitionDuration ?? motion.base);
    Keyboard.dismiss();
    setPage((previous) => ({ index: next, furthest: Math.max(previous.furthest, next) }));
  }, [transition]);

  const back = useCallback(() => {
    if (current.current === 0) return false;
    void Haptics.selectionAsync();
    goTo(current.current - 1);
    return true;
  }, [goTo]);

  useFocusEffect(useCallback(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', back);
    return () => subscription.remove();
  }, [back]));

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <OnboardingHeaderHeightContext
        value={headerHeight || insets.top + spacing.sm + onboarding.backSize + spacing.sm}>
        <View
          style={styles.viewport}
          onStartShouldSetResponderCapture={() => performance.now() < acceptTouchesAt.current}>
          {ONBOARDING_STEPS.map((step, pageIndex) => {
            // Have the next question ready before it slides in. Keep visited
            // questions mounted for Back. Only the active step may check
            // permissions, receive touches, or appear to a screen reader.
            if (pageIndex > furthest + 1) return null;
            const Page = PAGES[step];
            const active = pageIndex === index;
            return (
              <Animated.View
                key={step}
                style={[
                  StyleSheet.absoluteFill,
                  transition,
                  { transform: [{ translateX: `${(pageIndex - index) * 100}%` }] },
                ]}
                pointerEvents={active ? 'auto' : 'none'}
                accessibilityElementsHidden={!active}
                importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}>
                <Page
                  active={active}
                  onContinue={() => {
                    // Ignore a second tap or submit from the departing page.
                    if (current.current === pageIndex) goTo(pageIndex + 1);
                  }}
                />
              </Animated.View>
            );
          })}
        </View>
      </OnboardingHeaderHeightContext>
      <View
        pointerEvents="box-none"
        style={styles.headerOverlay}
        onLayout={(event) => setHeaderHeight(event.nativeEvent.layout.height)}>
        <ProgressiveBlur
          direction="top"
          tint={scheme}
          style={[StyleSheet.absoluteFill, { bottom: -CHROME_BLUR_BLEED }]}
        />
        <View
          pointerEvents="box-none"
          style={[
            styles.header,
            {
              paddingTop: insets.top + spacing.sm,
              paddingLeft: safeLeft + spacing.xxl,
              paddingRight: safeRight + spacing.xxl,
            },
          ]}>
          {index > 0 ? (
            <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={back}>
              <GlassSurface radius="full" interactive style={styles.backCircle}>
                <HugeiconsIcon icon={ArrowLeft01Icon} size={onboarding.iconSize} color={colors.foreground} strokeWidth={onboarding.iconStroke} />
              </GlassSurface>
            </Pressable>
          ) : <View style={styles.spacer} />}
          <View
            accessible
            accessibilityRole="progressbar"
            accessibilityLabel="Setup progress"
            accessibilityValue={{ min: 0, max: ONBOARDING_STEPS.length, now: index + 1, text: `Step ${index + 1} of ${ONBOARDING_STEPS.length}` }}
            style={styles.progressTrack}>
            {ONBOARDING_STEPS.map((step, pageIndex) => (
              <View key={step} style={[styles.segment, { backgroundColor: colors.track }]}>
                <Animated.View
                  style={[
                    StyleSheet.absoluteFill,
                    transition,
                    {
                      backgroundColor: colors.accent,
                      transform: [{ translateX: pageIndex <= index ? '0%' : '-100%' }],
                    },
                  ]}
                />
              </View>
            ))}
          </View>
          <View style={styles.spacer} />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  viewport: { flex: 1, overflow: 'hidden' },
  headerOverlay: { position: 'absolute', top: 0, left: 0, right: 0 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: spacing.sm,
    gap: spacing.lg,
    width: '100%',
    maxWidth: onboarding.contentWidth,
    alignSelf: 'center',
  },
  backCircle: {
    width: onboarding.backSize,
    height: onboarding.backSize,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spacer: { width: onboarding.backSize, height: onboarding.backSize },
  progressTrack: { flex: 1, flexDirection: 'row', gap: spacing.xs },
  segment: { flex: 1, height: onboarding.progressHeight, borderRadius: radius.full, overflow: 'hidden' },
});
