import Mic01Icon from '@hugeicons-pro/core-stroke-rounded/Mic01Icon';
import Shield01Icon from '@hugeicons-pro/core-stroke-rounded/Shield01Icon';
import VoiceIcon from '@hugeicons-pro/core-stroke-rounded/VoiceIcon';
import Tick02Icon from '@hugeicons-pro/core-stroke-rounded/Tick02Icon';
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react-native';
import * as Haptics from 'expo-haptics';
import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';
import { useEffect, useRef, useState } from 'react';
import { AppState, Linking, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';

import { OnboardingScreen } from '@/components/onboarding';
import { ThemedText } from '@/components/ui';
import { onboarding, spacing } from '@/constants/theme';
import { useSetting } from '@/hooks/use-settings';
import { useTheme } from '@/hooks/use-theme';

type PermissionState =
  | 'checking'
  | 'undetermined'
  | 'granted'
  | 'blocked'
  | 'restricted'
  | 'unavailable'
  | 'simulated';

const ERRORS = {
  request: 'Clarity couldn’t request access. Try again or choose Not now to set it up later.',
  settings: 'Clarity couldn’t open Settings. You can change access in your device settings later.',
  save: 'Clarity could not finish setting up on this device. Tap again to retry.',
};

const SIMULATED_SPEECH =
  process.env.EXPO_PUBLIC_AUTOMATION === '1' &&
  process.env.EXPO_PUBLIC_MOCK_PRACTICE === '1';

const ROWS: { icon: IconSvgElement; text: string }[] = [
  { icon: Mic01Icon, text: 'Microphone, so Clarity can hear you read.' },
  { icon: VoiceIcon, text: 'Speech recognition, so it can follow the words and score them.' },
  { icon: Shield01Icon, text: 'Your recording is sent to a speech service to be scored.' },
];

/**
 * Step 5: the permission primer. Our screen explains; the system dialogs ask.
 *
 * Uses the COMBINED request, the same call the practice engine makes at session
 * start, so onboarding cannot grant a narrower set than the engine needs. iOS
 * shows two dialogs back to back; the copy says so.
 *
 * Completing onboarding never depends on a grant. A denial swaps the button to
 * Settings and leaves "Continue without it" underneath; the engine already
 * handles a refusal at first practice.
 */
export default function MicrophoneStep({ active }: { active: boolean }) {
  const [, setCompletedAt] = useSetting('onboardingCompletedAt');
  const [requesting, setRequesting] = useState(false);
  const requestInFlight = useRef(false);
  const finished = useRef(false);
  const [state, setState] = useState<PermissionState>(
    SIMULATED_SPEECH ? 'simulated' : 'checking',
  );
  const [error, setError] = useState<keyof typeof ERRORS | null>(null);
  const checkId = useRef(0);

  useEffect(() => {
    // The simulator QA build never touches the native recognizer. Asking for a
    // permission it cannot use would put a system dialog back in front of the
    // deterministic practice fixture this profile exists to exercise.
    if (SIMULATED_SPEECH || !active) return;
    const refresh = async () => {
      if (requestInFlight.current) return;
      // A foreground check can finish before an older check or be overtaken
      // by a permission request. Only the latest answer should change the CTA.
      const id = ++checkId.current;
      try {
        const next = ExpoSpeechRecognitionModule.isRecognitionAvailable()
          ? classify(await ExpoSpeechRecognitionModule.getPermissionsAsync())
          : 'unavailable';
        if (checkId.current !== id) return;
        setState(next);
        setError((previous) => previous === 'save' ? previous : null);
      } catch {
        if (checkId.current === id) setState('undetermined');
      }
    };
    void refresh();
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') void refresh();
    });
    return () => {
      checkId.current++;
      subscription.remove();
    };
  }, [active]);

  const finish = () => {
    if (finished.current || requestInFlight.current) return;
    // Retrying a failed skip must only retry the completion write.
    finished.current = setCompletedAt(Date.now());
    if (!finished.current) setError('save');
  };

  const openSettings = async () => {
    try {
      await Linking.openSettings();
    } catch {
      setError('settings');
    }
  };

  const request = async () => {
    if (finished.current || requestInFlight.current) return;
    requestInFlight.current = true;
    checkId.current++;
    setRequesting(true);
    setError(null);
    try {
      if (!ExpoSpeechRecognitionModule.isRecognitionAvailable()) {
        setState('unavailable');
        return;
      }
      const result = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
      const next = classify(result);
      setState(next);
      if (next === 'granted') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      else if (next === 'blocked') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } catch {
      setState('undetermined');
      setError('request');
    } finally {
      requestInFlight.current = false;
      setRequesting(false);
    }
  };

  const ready = state === 'granted' || state === 'simulated';
  const retrySave = error === 'save';
  const checking = state === 'checking' && !retrySave;
  const canSkip = !retrySave && (checking || state === 'undetermined' || state === 'blocked');
  const prompt = permissionPrompt(state);
  const actions = { finish, openSettings, request };

  const footer = canSkip ? (
    <Pressable
      accessibilityRole="button"
      onPress={finish}
      disabled={requesting}
      style={({ pressed }) => [styles.textButton, { opacity: pressed ? onboarding.pressedOpacity : 1 }]}>
      <ThemedText variant="subhead" tone="secondary">
        {state === 'blocked' ? 'Continue without it' : 'Not now'}
      </ThemedText>
    </Pressable>
  ) : null;

  return (
    <OnboardingScreen
      title={prompt.title}
      subtitle={prompt.subtitle}
      ctaTitle={requesting ? 'Waiting for permission…' : retrySave ? 'Try again' : prompt.button}
      onContinue={retrySave ? finish : actions[prompt.action]}
      ctaDisabled={checking || requesting}
      note={error ? ERRORS[error] : prompt.note}
      footer={footer}>
      <View style={styles.rows}>
        {ROWS.map((row) => (
          <PermissionRow key={row.text} {...row} />
        ))}
        {ready ? (
          <PermissionRow
            icon={Tick02Icon}
            confirmed
            text={state === 'simulated'
              ? 'Scripted speech is ready for simulator testing.'
              : 'Microphone and speech recognition are on.'}
          />
        ) : null}
      </View>
    </OnboardingScreen>
  );
}

function permissionPrompt(state: PermissionState): {
  title: string;
  subtitle: string;
  button: string;
  action: 'finish' | 'openSettings' | 'request';
  note?: string;
} {
  switch (state) {
    case 'granted':
    case 'simulated':
      return {
        title: 'Your practice is ready',
        subtitle: 'Start with a short passage or speak freely. Your first session is up to you.',
        button: 'Explore my practice',
        action: 'finish',
        note: state === 'simulated'
          ? 'This simulator build uses scripted speech, so it does not need microphone access.'
          : undefined,
      };
    case 'unavailable':
      return {
        title: 'Speech recognition is unavailable',
        subtitle: 'You can explore Clarity now. We’ll check again when you start a practice session.',
        button: 'Continue',
        action: 'finish',
      };
    case 'restricted':
      return {
        title: 'Speech access is restricted',
        subtitle: 'A parent or administrator controls speech recognition on this device. You can still explore Clarity.',
        button: 'Continue',
        action: 'finish',
      };
    case 'blocked':
      return {
        title: 'Let Clarity hear you',
        subtitle: 'Clarity needs microphone and speech recognition access to give you feedback. You can turn them on in Settings.',
        button: 'Open Settings',
        action: 'openSettings',
      };
    case 'checking':
    case 'undetermined':
      return {
        title: 'Let Clarity hear you',
        subtitle: 'Enable your microphone and speech recognition to get feedback. Your device may ask for each separately.',
        button: state === 'checking' ? 'Checking access…' : 'Enable microphone & speech',
        action: 'request',
      };
  }
}

function classify(response: {
  granted: boolean;
  canAskAgain: boolean;
  restricted?: boolean;
}): PermissionState {
  if (response.granted) return 'granted';
  if (response.restricted) return 'restricted';
  return response.canAskAgain ? 'undetermined' : 'blocked';
}

function PermissionRow({ icon, text, confirmed }: {
  icon: IconSvgElement;
  text: string;
  confirmed?: boolean;
}) {
  const { colors } = useTheme();
  const { fontScale } = useWindowDimensions();
  const largeText = fontScale >= onboarding.accessibilityFontScale;
  return (
    <View style={[styles.row, !largeText && styles.withIcon]}>
      {!largeText ? (
        <HugeiconsIcon icon={icon} size={onboarding.iconSize} color={confirmed ? colors.accent : colors.secondary} />
      ) : null}
      <ThemedText
        variant={confirmed && !largeText ? 'bodyProse' : 'subheadProse'}
        tone={confirmed ? 'primary' : 'secondary'}
        style={styles.rowText}>
        {text}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  rows: { gap: spacing.lg },
  withIcon: { paddingHorizontal: spacing.sm },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  rowText: {
    flex: 1,
  },
  textButton: {
    alignSelf: 'center',
    padding: spacing.md,
    marginTop: spacing.xs,
  },
});
