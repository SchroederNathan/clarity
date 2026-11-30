import ExpoModulesCore
import UIKit

/**
 * Exposes iOS 27.1+'s `UITraitCollection.verticalBarEdge` to JavaScript so
 * custom navigation chrome (such as Clarity's floating GlassTabBar) can move
 * into the vertical rail on iPhone Duo in sync with system bars.
 *
 * Returns `"none"` on devices, poses, and iOS versions without a vertical bar.
 */
public class VerticalBarModule: Module {
  private let lock = NSLock()
  private var cachedEdge: String = "none"
  private var isObserving = false
  @MainActor private weak var observedWindow: UIWindow?
  @MainActor private var traitRegistration: UITraitChangeRegistration?
  @MainActor private var notificationTokens: [NSObjectProtocol] = []

  public func definition() -> ModuleDefinition {
    Name("VerticalBar")

    Events("onChange")

    // Synchronous read of the latest main-thread snapshot so React render can
    // initialize without blocking the JS thread on DispatchQueue.main.sync.
    Function("getEdge") { () -> String in
      self.lock.lock()
      defer { self.lock.unlock() }
      return self.cachedEdge
    }

    AsyncFunction("getEdgeAsync") { () -> String in
      return MainActor.assumeIsolated {
        let edge = self.edgeString(for: self.activeWindow())
        self.updateCachedEdge(edge, emit: false)
        return edge
      }
    }.runOnQueue(.main)

    OnCreate { [weak self] in
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          self?.refreshAndAttach(emit: false)
        }
      }
    }

    OnStartObserving("onChange") { [weak self] in
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          self?.startObserving()
        }
      }
    }

    OnStopObserving("onChange") { [weak self] in
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          self?.stopObserving()
        }
      }
    }

    OnDestroy { [weak self] in
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          self?.stopObserving()
        }
      }
    }
  }

  @MainActor
  private func activeWindow() -> UIWindow? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let scene = scenes.first { $0.activationState == .foregroundActive }
      ?? scenes.first { $0.activationState == .foregroundInactive }
      ?? scenes.first
    return scene?.windows.first { $0.isKeyWindow } ?? scene?.windows.first
  }

  @MainActor
  private func edgeString(for window: UIWindow?) -> String {
    #if compiler(>=6.4)
    if #available(iOS 27.1, *) {
      guard let window else { return "none" }
      switch window.traitCollection.verticalBarEdge {
      case .leading:
        return "leading"
      case .trailing:
        return "trailing"
      case .unspecified:
        return "none"
      @unknown default:
        return "none"
      }
    }
    #endif
    return "none"
  }

  private func updateCachedEdge(_ edge: String, emit: Bool) {
    lock.lock()
    let changed = edge != cachedEdge
    cachedEdge = edge
    let shouldEmit = emit && isObserving && changed
    lock.unlock()

    if shouldEmit {
      sendEvent("onChange", ["edge": edge])
    }
  }

  @MainActor
  private func refreshAndAttach(emit: Bool) {
    let window = activeWindow()
    if window !== observedWindow {
      if let previous = observedWindow, let registration = traitRegistration {
        previous.unregisterForTraitChanges(registration)
      }
      traitRegistration = nil
      observedWindow = window

      #if compiler(>=6.4)
      if #available(iOS 27.1, *), let window {
        traitRegistration = window.registerForTraitChanges(
          UITraitCollection.systemTraitsAffectingVerticalBarEdge
        ) { [weak self] (win: UIWindow, _: UITraitCollection) in
          guard let self else { return }
          self.updateCachedEdge(self.edgeString(for: win), emit: true)
        }
      }
      #endif
    }
    updateCachedEdge(edgeString(for: window), emit: emit)
  }

  @MainActor
  private func startObserving() {
    lock.lock()
    isObserving = true
    lock.unlock()

    if notificationTokens.isEmpty {
      let center = NotificationCenter.default
      let names: [Notification.Name] = [
        UIWindow.didBecomeKeyNotification,
        UIScene.didActivateNotification,
        UIDevice.orientationDidChangeNotification,
      ]
      notificationTokens = names.map { name in
        center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated {
            self?.refreshAndAttach(emit: true)
          }
        }
      }
    }

    // Re-read on the main thread and emit even if cachedEdge already matched an
    // earlier OnCreate read, so late subscribers always sync immediately.
    let window = activeWindow()
    refreshAndAttach(emit: false)
    let edge = edgeString(for: window)
    lock.lock()
    cachedEdge = edge
    let active = isObserving
    lock.unlock()
    if active {
      sendEvent("onChange", ["edge": edge])
    }
  }

  @MainActor
  private func stopObserving() {
    lock.lock()
    isObserving = false
    lock.unlock()

    for token in notificationTokens {
      NotificationCenter.default.removeObserver(token)
    }
    notificationTokens.removeAll()

    if let previous = observedWindow, let registration = traitRegistration {
      previous.unregisterForTraitChanges(registration)
    }
    traitRegistration = nil
    observedWindow = nil
  }
}
