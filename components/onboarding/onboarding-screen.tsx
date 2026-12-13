import type { ReactNode } from 'react';
import { use, useState } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { KeyboardAwareScrollView, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, { interpolate, useAnimatedStyle } from 'react-native-reanimated';

import { PrimaryButton, ThemedText } from '@/components/ui';
import { CHROME_BLUR_BLEED, ProgressiveBlur } from '@/components/glass-tabs';
import { onboarding, spacing } from '@/constants/theme';
import { useScreenInsets } from '@/hooks/use-screen-insets';
import { useTheme } from '@/hooks/use-theme';
import { OnboardingHeaderHeightContext } from './header-height-context';

export type OnboardingScreenProps = {
  title: string;
  subtitle?: string;
  /** Center a short question and its input in the space between the chrome. */
  centered?: boolean;
  children: ReactNode;
  ctaTitle: string;
  onContinue: () => void;
  ctaDisabled?: boolean;
  /** Tertiary footnote under the content, for the honest caveats. */
  note?: string | null;
  /** Rendered under the CTA: a "Not now" text button, typically. */
  footer?: ReactNode;
};

/**
 * The shape every onboarding step shares: a scroll view for the question and
 * its choices, and a CTA pinned to the bottom edge. The CTA lives outside the
 * scroll view on a keyboard-driven translate, so on the name step it rides up
 * with the keyboard frame-for-frame instead of hiding behind it. The offset
 * replaces the safe-area padding with the same gap as the horizontal inset.
 *
 * At accessibility sizes the actions scroll with the question so a multi-line
 * button and its secondary action can never cover the entire viewport.
 */
export function OnboardingScreen({
  title,
  subtitle,
  centered = false,
  children,
  ctaTitle,
  onContinue,
  ctaDisabled = false,
  note,
  footer,
}: OnboardingScreenProps) {
  const { scheme } = useTheme();
  const headerHeight = use(OnboardingHeaderHeightContext);
  const insets = useScreenInsets();
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const scrollActions = fontScale >= onboarding.accessibilityFontScale;
  const centerAboveKeyboard = centered && !scrollActions;
  const sideSlack = Math.max(0, (windowWidth - onboarding.contentWidth) / 2);
  const safeLeft = Math.max(0, insets.left - sideSlack);
  const safeRight = Math.max(0, insets.right - sideSlack);
  const bottomPad = Math.max(insets.bottom, spacing.lg);
  const [ctaHeight, setCtaHeight] = useState(0);
  const overlayHeight = scrollActions ? 0 : ctaHeight;
  const keyboardOffset = scrollActions
    ? spacing.xxl
    : Math.max(0, ctaHeight - bottomPad + spacing.xxl) + CHROME_BLUR_BLEED;
  // The same math as `KeyboardStickyView` (keyboard height, negative when
  // open, plus the `opened` offset), clamped so the CTA never moves DOWN.
  // Android reports a floating keyboard, a hardware keyboard, or Gboard's
  // stylus toolbar as open with (almost) no height; unclamped, the offset then
  // had nothing to cancel and pushed the button past the screen edge.
  const { height, progress } = useReanimatedKeyboardAnimation();
  const stickyStyle = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: Math.min(
          0,
          height.value + interpolate(progress.value, [0, 1], [0, bottomPad - spacing.xxl]),
        ),
      },
    ],
  }));
  // Resize the centered viewport with the CTA so the question stays centered
  // above it while typing. Long choice screens keep keyboard-aware scrolling.
  const centeredViewportStyle = useAnimatedStyle(() => ({
    marginBottom: centerAboveKeyboard
      ? -Math.min(0, height.value + interpolate(progress.value, [0, 1], [0, bottomPad - spacing.xxl]))
      : 0,
  }));
  const actions = (
    <>
      <PrimaryButton title={ctaTitle} onPress={onContinue} disabled={ctaDisabled} multiline={scrollActions} />
      {footer}
    </>
  );
  // Fabric can reuse pre-resize text bounds on the next scroll. Recreate the
  // native layout here, below the step that owns the user's draft and choices.
  return (
    <View key={fontScale} style={styles.screen}>
      <Animated.View style={[styles.screen, centeredViewportStyle]}>
        <KeyboardAwareScrollView
          enabled={!centerAboveKeyboard}
          bottomOffset={keyboardOffset}
          contentContainerStyle={[
            styles.content,
            centered && styles.centeredContent,
            {
              paddingTop: headerHeight + (centered ? spacing.xxl : spacing.xxxl),
              paddingBottom: scrollActions ? bottomPad : ctaHeight + spacing.xxl,
              paddingLeft: safeLeft + spacing.xxl,
              paddingRight: safeRight + spacing.xxl,
            },
          ]}
          scrollIndicatorInsets={{ top: headerHeight, bottom: overlayHeight }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          showsVerticalScrollIndicator={scrollActions}>
          <View style={styles.heading}>
            <ThemedText
              variant={centered || scrollActions ? 'title' : 'largeTitle'}
              style={centered && styles.centeredText}
              accessibilityRole="header">
              {title}
            </ThemedText>
            {subtitle ? (
              <ThemedText variant="subheadProse" tone="secondary" style={styles.subtitle}>
                {subtitle}
              </ThemedText>
            ) : null}
          </View>
          {children}
          {note ? (
            <ThemedText variant="footnoteProse" tone="tertiary" style={styles.note}>
              {note}
            </ThemedText>
          ) : null}
          {scrollActions ? <View style={styles.inlineActions}>{actions}</View> : null}
        </KeyboardAwareScrollView>
      </Animated.View>
      {!scrollActions ? (
        <Animated.View pointerEvents="box-none" style={[styles.ctaOverlay, stickyStyle]}>
          <ProgressiveBlur
            direction="bottom"
            tint={scheme}
            style={[StyleSheet.absoluteFill, { top: -CHROME_BLUR_BLEED }]}
          />
          <View
            pointerEvents="box-none"
            onLayout={(event) => setCtaHeight(event.nativeEvent.layout.height)}
            style={[
              styles.cta,
              {
                paddingBottom: bottomPad,
                paddingLeft: safeLeft + spacing.xxl,
                paddingRight: safeRight + spacing.xxl,
              },
            ]}>
            {actions}
          </View>
        </Animated.View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  content: {
    width: '100%',
    maxWidth: onboarding.contentWidth,
    alignSelf: 'center',
  },
  heading: {
    gap: spacing.md,
    marginBottom: spacing.xxl,
  },
  centeredContent: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  centeredText: {
    textAlign: 'center',
  },
  subtitle: {
    flexShrink: 1,
  },
  note: {
    marginTop: spacing.md,
  },
  inlineActions: {
    marginTop: spacing.xxl,
  },
  ctaOverlay: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
  },
  cta: {
    width: '100%',
    maxWidth: onboarding.contentWidth,
    alignSelf: 'center',
    paddingTop: spacing.md,
  },
});
