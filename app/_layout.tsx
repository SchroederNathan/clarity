import { ClerkProvider, useAuth } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import { ConvexReactClient } from "convex/react";
import { ConvexProviderWithClerk } from "convex/react-clerk";
import { useFonts } from "expo-font";
import { Observe, ObserveErrorBoundary, ObserveRoot } from "expo-observe";
import { AccountBoundary } from "@/components/account-boundary";
import { DarkTheme, DefaultTheme, ThemeProvider } from "expo-router";
import { Stack } from "expo-router/stack";
import { StatusBar } from "expo-status-bar";
import * as SystemUI from "expo-system-ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Platform } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";

import { AccountLoading } from "@/components/onboarding/account-loading";
import { AuthBridge } from "@/components/auth-bridge";
import { ConvexSync } from "@/components/convex-sync";
import { ProgressiveBlur } from "@/components/glass-tabs";
import { ObserveErrorFallback } from "@/components/observe-error-fallback";
import { IntroRevealProvider, SplashOverlay } from "@/components/splash";
import { fontAssets, fonts, type ColorSchemeName } from "@/constants/theme";
import { useIntroReveal } from "@/hooks/use-intro-reveal";
import { AppReadyProvider } from "@/hooks/use-mark-interactive";
import { useSettings } from "@/hooks/use-settings";
import { SubscriptionProvider } from "@/hooks/use-subscription";
import { useTheme } from "@/hooks/use-theme";
import { clearAccountData } from "@/services/account";
import { getLastSignedInUserId } from "@/services/auth-state";
import { getSettings, subscribe as subscribeSettings } from "@/services/settings";
import { resetLocalStoresOnce } from "@/services/sync-state";

/**
 * EAS Observe. The expo-router integration adds per-route navigation metrics
 * (cold_ttr, warm_ttr, and a per-navigation tti tagged with the route pattern)
 * on top of the app-wide startup metrics. It must be configured at module
 * scope: the library throws if the integration is toggled after the tree
 * mounts, and this module is evaluated before any screen renders.
 *
 * Metrics from debug builds are dropped by default, so a local dev build sends
 * nothing. EXPO_PUBLIC_OBSERVE_IN_DEV=1 dispatches them anyway while verifying
 * the wiring; it has no effect on release builds.
 */
function configureObserve() {
  Observe.configure({
    integrations: { "expo-router": { filteredParams: ["grantId", "sessionKey", "intentId"] } },
    dispatchInDebug: process.env.EXPO_PUBLIC_OBSERVE_IN_DEV === "1",
    dispatchingEnabled: getSettings().improveClarity,
  });
}
configureObserve();

/**
 * Read in app code and passed explicitly: Metro inlines EXPO_PUBLIC_ variables
 * here but not inside node_modules. Deliberately NOT asserted at module scope.
 * `ClerkProvider` throws during render when the key is missing, and a render
 * throw is what `ObserveErrorBoundary` below can catch and report; a module
 * scope throw happens before any boundary exists.
 */
const CLERK_PUBLISHABLE_KEY =
  process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY ?? "";

/**
 * Same explicit-read rule as the Clerk key. Also NOT asserted at module scope,
 * and for a stronger reason: `ConvexReactClient` validates the URL in its
 * constructor and throws on an empty one, so the client is built lazily below,
 * inside render, where `ObserveErrorBoundary` can catch and report a missing
 * value exactly like a missing Clerk key.
 *
 * That only holds because the construction happens inside `ConvexRoot`, a
 * CHILD of the boundary. Calling it in `RootLayout`'s own return statement
 * instead evaluates it while the boundary is still an unmounted element, so
 * the throw escapes to the root: an uncaught JS error, which expo-updates'
 * error recovery answers with a hard crash on every launch. Build 22 shipped
 * exactly that after `EXPO_PUBLIC_CONVEX_URL` was left out of the EAS
 * production environment.
 */
const CONVEX_URL = process.env.EXPO_PUBLIC_CONVEX_URL ?? "";

let convexClient: ConvexReactClient | null = null;
let convexOwner: string | null | undefined;

/** A module-level singleton, not `useMemo`: a recomputed memo would open a
 * second WebSocket and orphan the first. */
function getConvexClient(): ConvexReactClient {
  const owner = getLastSignedInUserId();
  if (convexClient && convexOwner !== owner) {
    // Discard offline mutation retries before a different Clerk identity can
    // authenticate them. AccountBoundary has already unmounted old consumers.
    convexClient = null;
  }
  if (!convexClient) {
    convexOwner = owner;
    convexClient = new ConvexReactClient(CONVEX_URL, {
      // Off on purpose. This project has a web build (EXPO_MARKETING_WEB=1)
      // where the default attaches a real `beforeunload` prompt.
      unsavedChangesWarning: false,
    });
  }
  return convexClient;
}

/**
 * Owns the Convex client's construction so a bad or missing
 * `EXPO_PUBLIC_CONVEX_URL` surfaces as a caught render error under
 * `ObserveErrorBoundary`, not as an uncaught throw that takes the process
 * down. Nothing else belongs here: it exists to put `getConvexClient()` one
 * component below the boundary.
 */
function ConvexRoot({ children }: { children: ReactNode }) {
  const client = getConvexClient();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // ConvexProvider's own cleanup must clear auth before close(). Defer
      // until all unmount effects finish; Strict Mode's immediate remount
      // cancels this cleanup rather than reusing a closed transport.
      queueMicrotask(() => {
        if (mounted.current) return;
        if (convexClient === client) convexClient = null;
        void client.close();
      });
    };
  }, [client]);
  return (
    <ConvexProviderWithClerk client={client} useAuth={useAuth}>
      {children}
    </ConvexProviderWithClerk>
  );
}

/**
 * One-time wipe of pre-account local data, before any store hydrates.
 *
 * History recorded before sign-in existed has no owner; uploading it would
 * hand it to whichever account signs in first on this device. Local data was
 * disposable when accounts shipped, so it is dropped once, behind a guard the
 * sign-out wipe does not touch. `clearAccountData` also clears the sign-in
 * flag, which is correct here: nothing on the device belongs to anyone yet.
 */
resetLocalStoresOnce(clearAccountData);

/** The QA seed route is compiled to a refusal unless the simulator build profile
 * sets this, and now it is also removed from the navigator in every other build. */
const SEED_ENABLED = process.env.EXPO_PUBLIC_SEED_HOOKS === "1";

// Single source of truth for the native route background. The navigator paints
// every screen's container with the navigation theme's `background`, so setting
// it here themes all nested navigators at once and paints the screen container
// before JS content mounts — the surface behind the tab-switch fade always
// matches the screen color, so no flash.
function NavThemeProvider({ children }: { children: ReactNode }) {
  const { colors, scheme } = useTheme();
  const base = scheme === "dark" ? DarkTheme : DefaultTheme;

  const navTheme: typeof base = {
    ...base,
    colors: {
      ...base.colors,
      background: colors.background,
      card: colors.background,
      text: colors.foreground,
    },
    // Native iOS headers use the legacy RCTFont API, which recognizes System.
    fonts:
      Platform.OS === "ios"
        ? base.fonts
        : {
            regular: { fontWeight: "400", ...fonts.regular },
            medium: { fontWeight: "500", ...fonts.medium },
            bold: { fontWeight: "600", ...fonts.semibold },
            heavy: { fontWeight: "700", ...fonts.bold },
          },
  };

  // Keep the native root view / window (behind the routes: launch, overscroll
  // bounce, transparent sheets) in sync with the theme too.
  useEffect(() => {
    SystemUI.setBackgroundColorAsync(colors.background);
  }, [colors.background]);

  return <ThemeProvider value={navTheme}>{children}</ThemeProvider>;
}

type Destination = "sign-in" | "onboarding" | "home";

/** Guards drop the previous group's history on every change, including sign-out. */
function RootNavigator({ scheme, destination }: {
  scheme: ColorSchemeName;
  destination: Destination;
}) {
  const { colors } = useTheme();
  // The modal header. iOS: transparent, with the shared progressive blur, so
  // the form scrolls beneath the toolbar. Android: an opaque bar in the screen
  // color. Android ignores `contentInsetAdjustmentBehavior`, so a transparent
  // header there laid the toolbar title over the first row of content; it
  // also shows a back arrow on a modal by default, which the close button
  // in the toolbar already covers.
  const blurHeader =
    Platform.OS === "ios"
      ? ({
          title: "",
          headerTransparent: true,
          headerShadowVisible: false,
          headerBlurEffect: "none",
          headerBackground: () => (
            <ProgressiveBlur direction="top" tint={scheme} style={{ flex: 1 }} />
          ),
        } as const)
      : ({
          title: "",
          headerShadowVisible: false,
          headerBackVisible: false,
          headerStyle: { backgroundColor: colors.background },
          headerTintColor: colors.foreground,
        } as const);

  return (
    <Stack>
      <Stack.Protected guard={destination === "sign-in"}>
        <Stack.Screen name="(auth)" options={{ headerShown: false }} />
      </Stack.Protected>

      {/* A one-way corridor at the root: no swipe back toward sign-in. Movement
          between steps stays inside the onboarding pager. */}
      <Stack.Protected guard={destination === "onboarding"}>
        <Stack.Screen
          name="(onboarding)"
          options={{ headerShown: false, gestureEnabled: false }}
        />
      </Stack.Protected>

      {/* Every existing screen, modals included: a signed-out deep link to
          /settings or /paywall must not resolve. */}
      <Stack.Protected guard={destination === "home"}>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen
          name="feedback"
          options={{
            ...blurHeader,
            title: "Saved feedback",
            headerBackVisible: true,
            headerBackButtonDisplayMode: "minimal",
            headerTintColor: colors.foreground,
          }}
        />
        <Stack.Screen
          name="session"
          options={{ presentation: "fullScreenModal", headerShown: false }}
        />
        {/* Keeps its native header: a custom left-placed title and the close
            button live in the stack toolbar (Stack.Toolbar inside the route).
            The shared progressive blur lets the form scroll beneath the toolbar
            without introducing a hard material edge. */}
        <Stack.Screen
          name="passage-editor"
          options={{ presentation: "modal", ...blurHeader }}
        />
        {/* Same native-header treatment as the passage editor. */}
        <Stack.Screen
          name="settings"
          options={{ presentation: "modal", ...blurHeader }}
        />
        {/* Same native-header close button as Settings. */}
        <Stack.Screen
          name="paywall"
          options={{ presentation: "modal", ...blurHeader }}
        />
        {/* The Customer Center is a RevenueCat-hosted native view with its own
            close button and scrolling, so it takes the whole modal with no
            header of ours on top. */}
        <Stack.Screen
          name="manage-subscription"
          options={{ presentation: "modal", headerShown: false }}
        />
      </Stack.Protected>

      {/* Was undeclared, and therefore auto-added and reachable in every build.
          QA deep-links to it before signing in, so it sits outside the auth
          guards; the flag removes it from the tree everywhere else. */}
      <Stack.Protected guard={SEED_ENABLED}>
        <Stack.Screen name="dev-seed" options={{ headerShown: false }} />
      </Stack.Protected>
    </Stack>
  );
}

// Limit the time the splash can block interaction. A slow connection is
// not evidence that an account is new.
const ACCOUNT_WAIT_MS = 3000;

/**
 * AccountBoundary keys this subtree by the prepared Clerk identity. Every
 * login gets a fresh settings decision, including a second login after logout.
 * A cached completion still opens Home synchronously, even with no connection.
 */
function AccountScreens({ intro, fontsReady }: {
  intro: ReturnType<typeof useIntroReveal>;
  fontsReady: boolean;
}) {
  const { revealed, setRevealed, splashDone, setSplashDone } = intro;
  const { scheme } = useTheme();
  const { isLoaded, isSignedIn } = useAuth();
  const signedIn = isLoaded ? isSignedIn === true : getLastSignedInUserId() !== null;
  const { onboardingCompletedAt } = useSettings();
  // Undefined means no answer yet. Null means setup is needed or the user
  // explicitly chose offline setup. AccountBoundary resets this on a switch.
  const [restoredCompletion, setRestoredCompletion] = useState<number | null>();
  const completedAt = onboardingCompletedAt ?? restoredCompletion;
  const [slow, setSlow] = useState(false);
  const pending = completedAt === undefined && (signedIn || !isLoaded);

  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setSlow(true), ACCOUNT_WAIT_MS);
    return () => clearTimeout(timer);
  }, [pending]);

  // Opt-in local replay never clears the saved completion.
  const onboardingAtLaunch = useRef(onboardingCompletedAt).current;
  const replayOnboarding =
    __DEV__ &&
    process.env.EXPO_PUBLIC_PREVIEW_ONBOARDING === "1" &&
    onboardingCompletedAt === onboardingAtLaunch;
  const destination: Destination = !signedIn
    ? "sign-in"
    : completedAt == null || replayOnboarding
      ? "onboarding"
      : "home";
  const hold = !splashDone && pending && !slow;

  return (
    <>
      <ConvexSync onSettingsReady={setRestoredCompletion} />
      <SubscriptionProvider>
        <AppReadyProvider value={splashDone}>
          <IntroRevealProvider value={revealed}>
            <NavThemeProvider>
              {fontsReady && !hold ? (
                signedIn && pending ? (
                  <AccountLoading onSetupOffline={slow ? () => setRestoredCompletion(null) : undefined} />
                ) : (
                  <RootNavigator scheme={scheme} destination={destination} />
                )
              ) : null}
              <StatusBar style={splashDone ? "auto" : scheme} />
              {!splashDone ? (
                <SplashOverlay
                  hold={hold}
                  onReveal={() => setRevealed(true)}
                  onDone={() => setSplashDone(true)}
                />
              ) : null}
            </NavThemeProvider>
          </IntroRevealProvider>
        </AppReadyProvider>
      </SubscriptionProvider>
    </>
  );
}

function RootLayout() {
  // Honour the privacy control immediately, including a preference restored
  // from another device. Reconfiguration retains the same router integration.
  useEffect(() => subscribeSettings(configureObserve), []);
  const [fontsReady, fontError] = useFonts(fontAssets);
  // The splash runs once per launch, across account changes.
  const intro = useIntroReveal();

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      {/* A render error anywhere below here used to take the app down with
          nothing recorded: React never routes render errors through the
          `ErrorUtils` handler that already reports every other unhandled JS
          error to Observe. Keep the boundary above the providers so it also
          catches their render errors. */}
      <ObserveErrorBoundary fallback={(props) => <ObserveErrorFallback {...props} />}>
        {/* Keyboard frame tracking for `KeyboardStickyView`, so a committing
            button can ride the keyboard up frame-for-frame. */}
        <KeyboardProvider>
          {/* The route gate reads the Clerk session. `tokenCache` keeps it
            across relaunches and `resourceCache` lets Clerk resolve it offline. */}
          <ClerkProvider
            publishableKey={CLERK_PUBLISHABLE_KEY}
            tokenCache={tokenCache}
            __experimental_resourceCache={resourceCache}
          >
            <AccountBoundary>
              <ConvexRoot>
                <AuthBridge />
                <AccountScreens intro={intro} fontsReady={fontsReady || !!fontError} />
              </ConvexRoot>
            </AccountBoundary>
          </ClerkProvider>
        </KeyboardProvider>
      </ObserveErrorBoundary>
    </GestureHandlerRootView>
  );
}

// Measures Time to First Render (cold_ttr / warm_ttr) and hosts the router
// integration that tags every later metric with its route.
export default ObserveRoot.wrap(RootLayout);
