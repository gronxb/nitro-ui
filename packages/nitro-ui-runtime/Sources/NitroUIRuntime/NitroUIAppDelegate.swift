public import NitroUIRenderer
public import UIKit

/// Runs the app's JavaScript and reloads it in a new runtime.
open class NitroUIAppDelegate: UIResponder, UIApplicationDelegate, @MainActor RuntimeReloadableAppDelegate {
  public static var devLoader: (any DevLoader)?

  nonisolated public static let runtimeDidFailToStartNotification = Notification.Name("NitroUIRuntimeDidFailToStart")
  nonisolated public static let reloadRuntimeNotification = Notification.Name("NitroUIReloadRuntime")
  private lazy var runtime = JSRuntime()
  private var reloadObserver: (any NSObjectProtocol)?
  private var isReloadPending = false

  public override init() {
    super.init()
    reloadObserver = NotificationCenter.default.addObserver(
      forName: Self.reloadRuntimeNotification,
      object: nil,
      queue: nil
    ) { [weak self] _ in
      guard Thread.isMainThread else {
        DispatchQueue.main.async { self?.reloadRuntime() }
        return
      }
      MainActor.assumeIsolated { self?.reloadRuntime() }
    }
  }

  open func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    if let devLoader = Self.devLoader {
      devLoader.showLauncher { [weak self] in self?.mountRoots() }
    } else {
      runJavaScript()
    }
    return true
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
    } else {
      runtime.handleMemoryPressure()
    }
  }

  public func reloadRuntime() {
    isReloadPending = true
    // JavaScript calls this, so the old runtime is replaced after the call returns.
    DispatchQueue.main.async {
      guard self.isReloadPending else { return }
      self.isReloadPending = false
      if let devLoader = Self.devLoader {
        devLoader.showLauncher { [weak self] in self?.mountRoots() }
        return
      }
      self.runtime = JSRuntime()
      self.runJavaScript()
      self.mountRoots()
    }
  }

  open func releaseBundleURL() -> URL {
    Bundle.main.bundleURL.appendingPathComponent("main.hbc")
  }

  private func mountRoots() {
    for scene in UIApplication.shared.connectedScenes {
      guard let windowScene = scene as? UIWindowScene, let delegate = scene.delegate as? NitroUISceneDelegate else {
        continue
      }
      delegate.mountRoot(in: windowScene)
    }
  }

  private func runJavaScript() {
    #if DEBUG
    run(Bundle.main.bundleURL.appendingPathComponent("main.js"))
    #else
    let url = releaseBundleURL()
    do {
      _ = try runtime.runJavaScript(fromFileURL: url, sourceURL: url)
    } catch {
      runtime = JSRuntime()
      isReloadPending = false
      NotificationCenter.default.post(
        name: Self.runtimeDidFailToStartNotification,
        object: self,
        userInfo: [NSURLErrorKey: url, NSUnderlyingErrorKey: error as NSError]
      )
      guard isReloadPending else { fatalError("Could not start NitroUI: \(error)") }
      isReloadPending = false
      runJavaScript()
    }
    #endif
  }

  private func run(_ url: URL) {
    do {
      _ = try runtime.runJavaScript(fromFileURL: url, sourceURL: url)
    } catch {
      fatalError("Could not start NitroUI: \(error)")
    }
  }
}
