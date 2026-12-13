import { useUser } from '@clerk/expo';
import { useState } from 'react';

import { OnboardingInput, OnboardingScreen } from '@/components/onboarding';
import { useSetting } from '@/hooks/use-settings';

const MAX_NAME = 24;

/**
 * Step 1: the optional name shown in Settings. Empty is a valid answer.
 * Prefilled from Clerk, which Apple (first authorization only) and Google both
 * supply, so most people confirm rather than type.
 */
export default function NameStep({ onContinue }: { onContinue: () => void }) {
  const { user } = useUser();
  const [stored, setStored] = useSetting('displayName');
  // Follow the account while it loads. Only an edit, including deliberately
  // clearing the field, should take precedence over a restored name.
  const [draft, setDraft] = useState<string | null>(null);
  const name = draft ?? (stored || user?.firstName?.trim() || '');
  const [writeFailed, setWriteFailed] = useState(false);

  const next = () => {
    const trimmed = name.trim();
    // A name is written even when it matches what is stored, so the field
    // carries a stamp and the sync layer treats it as answered here. An empty
    // name on a device that has none is the one case that stays unstamped: it
    // confirms nothing, and stamping it would let this screen erase the name
    // the account already holds.
    const ok = trimmed.length > 0 || stored.length > 0 ? setStored(trimmed) : true;
    setWriteFailed(!ok);
    // A lost write is not worth trapping someone on step 1. Settings can retry.
    onContinue();
  };

  return (
    <OnboardingScreen
      title="What should we call you?"
      centered
      ctaTitle="Continue"
      onContinue={next}
      note={writeFailed ? 'That name could not be saved right now. You can set it in Settings later.' : null}>
      <OnboardingInput
        value={name}
        onChangeText={setDraft}
        placeholder="First name"
        accessibilityLabel="Your first name, optional"
        autoCapitalize="words"
        autoComplete="given-name"
        textContentType="givenName"
        maxLength={MAX_NAME}
        returnKeyType="next"
        onSubmitEditing={next}
      />
    </OnboardingScreen>
  );
}
