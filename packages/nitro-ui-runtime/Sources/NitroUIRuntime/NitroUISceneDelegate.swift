internal import NitroUIRenderer
public import UIKit

/// Shows the window that JavaScript creates with `registerRoot`.
open class NitroUISceneDelegate: UIResponder, UIWindowSceneDelegate {
  public var window: UIWindow?

  open func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    NitroUIAppDelegate.devLoader?.bind(to: windowScene)
    // A dev loader runs the JavaScript after the scene connects, and mounts it once it has.
    // A deferred runtime mounts the scene when it starts.
    let hasStartedRuntime = (UIApplication.shared.delegate as? NitroUIAppDelegate)?.hasStartedRuntime ?? true
    if window == nil, hasStartedRuntime, NitroUIAppDelegate.devLoader == nil || RegisterRootCallback.isRegistered {
      mountRoot(in: windowScene)
    }
  }

  open func sceneDidBecomeActive(_ scene: UIScene) {
    guard let windowScene = scene as? UIWindowScene else { return }
    NitroUIAppDelegate.devLoader?.bind(to: windowScene)
  }

  open func sceneDidDisconnect(_ scene: UIScene) {
    guard let windowScene = scene as? UIWindowScene else { return }
    NitroUIAppDelegate.devLoader?.unbind(from: windowScene)
  }

  func mountRoot(in scene: UIWindowScene) {
    do {
      let window = try RegisterRootCallback.onSceneCreated(scene)
      window.makeKeyAndVisible()
      self.window = window
    } catch {
      fatalError("Could not mount NitroUI: \(error)")
    }
  }
}
