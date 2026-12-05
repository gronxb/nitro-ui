#if DEBUG
import UIKit

@MainActor
final class ErrorNotification: NSObject {
  static let shared = ErrorNotification()

  private var window: UIWindow?
  private var button: UIButton?
  private var content: UIStackView?
  private var onPress: (() -> Void)?

  func show(errors: Int, warnings: Int, onPress: @escaping () -> Void) {
    guard let scene = DevTools.scene, scene.activationState == .foregroundActive else { return }

    if window?.windowScene !== scene { hide() }
    let isNew = window == nil
    if isNew { makeWindow(in: scene) }
    self.onPress = onPress

    var style: UIButton.Configuration
    if #available(iOS 26, *) { style = .glass() } else { style = .gray() }
    style.buttonSize = .small
    style.cornerStyle = .capsule
    style.baseForegroundColor = .label
    style.contentInsets = .zero
    button?.accessibilityLabel = "\(errors) \(errors == 1 ? "error" : "errors"), \(warnings) \(warnings == 1 ? "warning" : "warnings")"

    guard let button, let content, let window else { return }
    window.layoutIfNeeded()
    button.configuration = style
    content.arrangedSubviews.forEach { $0.removeFromSuperview() }
    if errors > 0 { content.addArrangedSubview(part(errors, name: "Error", color: .systemPink)) }
    if warnings > 0 { content.addArrangedSubview(part(warnings, name: "Warning", color: .systemYellow)) }
    if isNew {
      button.alpha = 0
      button.transform = CGAffineTransform(translationX: 0, y: 12)
      window.isHidden = false
      window.layoutIfNeeded()
      UIView.animate(withDuration: 0.25, delay: 0, options: .curveEaseOut) {
        button.alpha = 1
        button.transform = .identity
      }
    } else {
      // Size the new labels first, so only the pill resizes.
      content.layoutIfNeeded()
      UIView.animate(withDuration: 0.3, delay: 0, options: [.curveEaseInOut, .beginFromCurrentState]) {
        window.layoutIfNeeded()
      }
    }
  }

  func hide() {
    window?.isHidden = true
    window = nil
    button = nil
    content = nil
    onPress = nil
  }

  private func part(_ count: Int, name: String, color: UIColor) -> UIStackView {
    let dot = UIView()
    dot.backgroundColor = color
    dot.layer.cornerRadius = 4
    NSLayoutConstraint.activate([
      dot.widthAnchor.constraint(equalToConstant: 8),
      dot.heightAnchor.constraint(equalToConstant: 8),
    ])
    let label = UILabel()
    label.text = "\(count) \(name)\(count == 1 ? "" : "s")"
    label.font = .systemFont(ofSize: 14, weight: .regular)
    label.textColor = .label
    let part = UIStackView(arrangedSubviews: [dot, label])
    part.spacing = 6
    part.alignment = .center
    return part
  }

  private func makeWindow(in scene: UIWindowScene) {
    let window = PassthroughWindow(windowScene: scene)
    window.windowLevel = .normal + 2
    let controller = UIViewController()
    controller.view.backgroundColor = .clear
    window.rootViewController = controller

    let button = UIButton(type: .system)
    button.translatesAutoresizingMaskIntoConstraints = false
    button.addTarget(self, action: #selector(open), for: .touchUpInside)
    controller.view.addSubview(button)
    let content = UIStackView()
    content.spacing = 12
    content.alignment = .center
    content.isUserInteractionEnabled = false
    content.translatesAutoresizingMaskIntoConstraints = false
    button.addSubview(content)
    NSLayoutConstraint.activate([
      button.centerXAnchor.constraint(equalTo: controller.view.centerXAnchor),
      button.bottomAnchor.constraint(equalTo: controller.view.safeAreaLayoutGuide.bottomAnchor, constant: -12),
      button.widthAnchor.constraint(lessThanOrEqualTo: controller.view.widthAnchor, constant: -32),
      button.heightAnchor.constraint(equalToConstant: 36),
      content.centerYAnchor.constraint(equalTo: button.centerYAnchor),
      content.leadingAnchor.constraint(equalTo: button.leadingAnchor, constant: 12),
      content.trailingAnchor.constraint(equalTo: button.trailingAnchor, constant: -12),
    ])
    self.window = window
    self.button = button
    self.content = content
  }

  @objc private func open() {
    onPress?()
  }
}
#endif
