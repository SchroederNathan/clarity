import { StyleSheet, TextInput, useWindowDimensions, type TextInputProps } from 'react-native';

import { onboarding, spacing, type } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

/** Large, unfilled answer field for a single onboarding question. */
export function OnboardingInput({ style, ...props }: TextInputProps) {
  const { colors } = useTheme();
  const { fontScale } = useWindowDimensions();

  return (
    <TextInput
      placeholderTextColor={colors.tertiary}
      selectionColor={colors.accent}
      {...props}
      style={[
        styles.input,
        fontScale >= onboarding.accessibilityFontScale ? type.title : type.largeTitle,
        { color: colors.foreground },
        style,
      ]}
    />
  );
}

const styles = StyleSheet.create({
  input: {
    textAlign: 'center',
    width: '100%',
    paddingVertical: spacing.xxl,
  },
});
