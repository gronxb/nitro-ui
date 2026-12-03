public import NitroUIRenderer
public import UIKit

/// Runs the app's JavaScript and reloads it in a new runtime.
open class NitroUIAppDelegate: UIResponder, UIApplicationDelegate, @MainActor RuntimeReloadableAppDelegate {
  public static var devLoader: (any DevLoader)?

  /// Posted on the main thread when a Release bundle throws while it starts, before the app
  /// stops. The object is the app delegate. The user info holds the bundle under `NSURLErrorKey`
  /// and the error under `NSUnderlyingErrorKey`, and the failed runtime is already released.
  /// Calling `reloadRuntime()` while this is posted starts a new runtime instead of stopping.
  /// The raw name "NitroUIRuntimeDidFailToStart" is stable for observers that don't link this module.
  nonisolated public static let runtimeDidFailToStartNotification = Notification.Name("NitroUIRuntimeDidFailToStart")

  private lazy var runtime = JSRuntime()
  private(set) var hasStartedRuntime = false
  private var isReportingStartFailure = false
  private var isReloadRequested = false

  /// Return false to start the runtime later with `startRuntime()`, such as when the app
  /// launches in the background. Scenes that connect before then mount their root when it starts.
  open var startsRuntimeAtLaunch: Bool { true }

  open func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    if startsRuntimeAtLaunch { startRuntime() }
    return true
  }

  /// Starts the runtime, unless it has already started.
  public func startRuntime() {
    guard !hasStartedRuntime else { return }
    hasStartedRuntime = true
    if let devLoader = Self.devLoader {
      devLoader.showLauncher { [weak self] in self?.mountRoots() }
    } else {
      runJavaScript()
      mountRoots(skippingMounted: true)
    }
  }

  open func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    return UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
  }

  open func applicationDidReceiveMemoryWarning(_ application: UIApplication) {
    if let devLoader = Self.devLoader {
      devLoader.handleMemoryPressure()
    } else if hasStartedRuntime {
      runtime.handleMemoryPressure()
    }
  }

  /// Exposed to Objective-C for native code that can't import `RuntimeReloadableAppDelegate`, such as
  /// an observer of `runtimeDidFailToStartNotification` that calls it on the notification's object.
  @objc public func reloadRuntime() {
    // A reload requested while a failed start is reported takes that start's place.
    if isReportingStartFailure {
      isReloadRequested = true
      return
    }
    // JavaScript calls this, so the old runtime is replaced after the call returns.
    DispatchQueue.main.async {
      self.hasStartedRuntime = true
      if let devLoader = Self.devLoader {
        devLoader.showLauncher { [weak self] in self?.mountRoots() }
        return
      }
      self.runtime = JSRuntime()
      self.runJavaScript()
      self.mountRoots()
    }
  }

  /// The bytecode a Release build runs at launch and on each reload. Override it to run a file
  /// other than the embedded `main.hbc`.
  open func releaseBundleURL() -> URL {
    Bundle.main.bundleURL.appendingPathComponent("main.hbc")
  }

  private func mountRoots(skippingMounted: Bool = false) {
    for scene in UIApplication.shared.connectedScenes {
      guard let windowScene = scene as? UIWindowScene, let delegate = scene.delegate as? NitroUISceneDelegate else {
        continue
      }
      if skippingMounted && delegate.window != nil { continue }
      delegate.mountRoot(in: windowScene)
    }
  }

  private func runJavaScript() {
    #if DEBUG
    let url = Bundle.main.bundleURL.appendingPathComponent("main.js")
    do {
      _ = try runtime.runJavaScript(fromFileURL: url, sourceURL: url)
    } catch {
      fatalError("Could not start NitroUI: \(error)")
    }
    #else
    while true {
      let url = releaseBundleURL()
      do {
        _ = try runtime.runJavaScript(fromFileURL: url, sourceURL: url)
        return
      } catch {
        // Observers may remove the failed file, so its runtime is released first.
        runtime = JSRuntime()
        isReloadRequested = false
        isReportingStartFailure = true
        NotificationCenter.default.post(
          name: Self.runtimeDidFailToStartNotification,
          object: self,
          userInfo: [NSURLErrorKey: url, NSUnderlyingErrorKey: error as NSError]
        )
        isReportingStartFailure = false
        guard isReloadRequested else { fatalError("Could not start NitroUI: \(error)") }
      }
    }
    #endif
  }
}
