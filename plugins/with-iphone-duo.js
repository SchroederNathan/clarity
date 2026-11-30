const fs = require('fs');
const path = require('path');
const {
  IOSConfig,
  withAppDelegate,
  withDangerousMod,
  withInfoPlist,
  withXcodeProject,
} = require('expo/config-plugins');

const SCENE_DELEGATE_FILENAME = 'SceneDelegate.swift';

const SCENE_DELEGATE_SWIFT = `import UIKit
import React
internal import Expo

/**
 * UIKit scene lifecycle delegate required by the iOS 27 SDK (including iPhone
 * Duo outer/inner display transitions and dynamic window resizing).
 *
 * Bridges window creation, URL opening (dev client, OAuth callbacks, deep
 * links), universal links, and foreground/background transitions back to
 * ExpoAppDelegate so existing AppDelegate subscribers keep working unchanged.
 */
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }

    let window = UIWindow(windowScene: windowScene)
    self.window = window
    appDelegate.window = window

    var launchOptions = appDelegate.savedLaunchOptions ?? [:]
    if let urlContext = connectionOptions.urlContexts.first {
      launchOptions[.url] = urlContext.url
    }
    if let userActivity = connectionOptions.userActivities.first {
      launchOptions[.userActivityDictionary] = [
        "UIApplicationLaunchOptionsUserActivityTypeKey": userActivity.activityType,
        "UIApplicationLaunchOptionsUserActivityKey": userActivity,
      ]
    }

    appDelegate.reactNativeFactory?.startReactNative(
      withModuleName: "main",
      in: window,
      launchOptions: launchOptions
    )

    if !connectionOptions.urlContexts.isEmpty {
      let urls = connectionOptions.urlContexts.map(\\.url)
      DispatchQueue.main.async {
        for url in urls {
          _ = appDelegate.application(UIApplication.shared, open: url, options: [:])
        }
      }
    }

    if let userActivity = connectionOptions.userActivities.first {
      DispatchQueue.main.async {
        _ = appDelegate.application(
          UIApplication.shared,
          continue: userActivity,
          restorationHandler: { _ in }
        )
      }
    }
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }
    for context in URLContexts {
      _ = appDelegate.application(UIApplication.shared, open: context.url, options: [:])
    }
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }
    _ = appDelegate.application(
      UIApplication.shared,
      continue: userActivity,
      restorationHandler: { _ in }
    )
  }

  func sceneDidBecomeActive(_ scene: UIScene) {
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }
    appDelegate.applicationDidBecomeActive(UIApplication.shared)
  }

  func sceneWillResignActive(_ scene: UIScene) {
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }
    appDelegate.applicationWillResignActive(UIApplication.shared)
  }

  func sceneWillEnterForeground(_ scene: UIScene) {
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }
    appDelegate.applicationWillEnterForeground(UIApplication.shared)
  }

  func sceneDidEnterBackground(_ scene: UIScene) {
    guard let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }
    appDelegate.applicationDidEnterBackground(UIApplication.shared)
  }
}
`;

function patchAppDelegate(contents) {
  let next = contents;

  // Save launchOptions on AppDelegate so SceneDelegate can pass them to
  // startReactNative when the initial UIWindowScene connects.
  if (!next.includes('var savedLaunchOptions')) {
    next = next.replace(
      'var reactNativeFactory: RCTReactNativeFactory?',
      'var reactNativeFactory: RCTReactNativeFactory?\n  var savedLaunchOptions: [UIApplication.LaunchOptionsKey: Any]?'
    );
  }

  // Defer window creation and startReactNative to SceneDelegate instead of
  // creating UIWindow(frame: UIScreen.main.bounds) during didFinishLaunching.
  const legacyBlock = /#if os\(iOS\) \|\| os\(tvOS\)[\s\S]*?#endif/;
  if (legacyBlock.test(next) && next.includes('UIWindow(frame: UIScreen.main.bounds)')) {
    next = next.replace(
      legacyBlock,
      'savedLaunchOptions = launchOptions'
    );
  }

  if (!next.includes('configurationForConnecting connectingSceneSession')) {
    const marker = '// Linking API';
    const sceneConfigMethod = `// Scene Lifecycle (required by iOS 27 SDK / iPhone Duo)
  public func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let config = UISceneConfiguration(
      name: "Default Configuration",
      sessionRole: connectingSceneSession.role
    )
    config.delegateClass = SceneDelegate.self
    return config
  }

  // Linking API`;

    if (next.includes(marker)) {
      next = next.replace(marker, sceneConfigMethod);
    } else {
      throw new Error('with-iphone-duo: could not locate "// Linking API" marker in AppDelegate.swift');
    }
  }

  return next;
}

/**
 * Enables iOS 27 UIScene lifecycle so Clarity launches and resizes natively on
 * iPhone Duo across outer and inner displays.
 */
function withIPhoneDuo(config) {
  config = withInfoPlist(config, (mod) => {
    mod.modResults.UIApplicationSceneManifest = {
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: 'Default Configuration',
            UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).SceneDelegate',
          },
        ],
      },
    };
    return mod;
  });

  config = withAppDelegate(config, (mod) => {
    if (mod.modResults.language !== 'swift') {
      throw new Error(`with-iphone-duo: expected Swift AppDelegate, got ${mod.modResults.language}`);
    }
    mod.modResults.contents = patchAppDelegate(mod.modResults.contents);
    return mod;
  });

  config = withDangerousMod(config, [
    'ios',
    async (mod) => {
      const projectName = mod.modRequest.projectName;
      const targetPath = path.join(
        mod.modRequest.platformProjectRoot,
        projectName,
        SCENE_DELEGATE_FILENAME
      );
      fs.writeFileSync(targetPath, SCENE_DELEGATE_SWIFT, 'utf8');
      return mod;
    },
  ]);

  config = withXcodeProject(config, (mod) => {
    const projectName = mod.modRequest.projectName;
    const filepath = `${projectName}/${SCENE_DELEGATE_FILENAME}`;
    if (!mod.modResults.hasFile(filepath)) {
      IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
        filepath,
        groupName: projectName,
        project: mod.modResults,
      });
    }
    return mod;
  });

  return config;
}

module.exports = withIPhoneDuo;
