import UIKit
import SafariServices
import Network
import UniformTypeIdentifiers
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider

private enum RemoteDesktopOrientationPolicy {
  static let didChangeNotification = Notification.Name(
    "com.dolgate.remoteDesktopOrientation"
  )
  static let unlockedUserInfoKey = "unlocked"
}

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
  /// 앱의 창 — SceneDelegate 가 만들어 여기에도 둔다(화면 방향 고정이 이 창을 본다).
  var window: UIWindow?

  var reactNativeDelegate: ReactNativeDelegate?
  var reactNativeFactory: RCTReactNativeFactory?

  private var remoteDesktopOrientationUnlocked = false

  private var supportedOrientationMask: UIInterfaceOrientationMask {
    guard remoteDesktopOrientationUnlocked else {
      return .portrait
    }
    return UIDevice.current.userInterfaceIdiom == .pad ? .all : .allButUpsideDown
  }

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(remoteDesktopOrientationDidChange(_:)),
      name: RemoteDesktopOrientationPolicy.didChangeNotification,
      object: nil
    )

    VerticalStatusBar.applyToWholeApp()
    PlainTyping.applyToWholeApp()

    let delegate = ReactNativeDelegate()
    let factory = RCTReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory

    // 창과 React Native 는 SceneDelegate 가 띄운다. iOS 27 SDK 부터 UIScene 생명주기가 아니면 앱이
    // 아예 켜지지 않는다("UIScene life cycle is required for apps built with this SDK", TN3187).
    return true
  }

  func application(
    _ application: UIApplication,
    supportedInterfaceOrientationsFor window: UIWindow?
  ) -> UIInterfaceOrientationMask {
    supportedOrientationMask
  }

  @objc private func remoteDesktopOrientationDidChange(_ notification: Notification) {
    guard let unlocked = notification.userInfo?[
      RemoteDesktopOrientationPolicy.unlockedUserInfoKey
    ] as? Bool else {
      return
    }

    if Thread.isMainThread {
      applyRemoteDesktopOrientationUnlocked(unlocked)
    } else {
      DispatchQueue.main.async { [weak self] in
        self?.applyRemoteDesktopOrientationUnlocked(unlocked)
      }
    }
  }

  private func applyRemoteDesktopOrientationUnlocked(_ unlocked: Bool) {
    guard remoteDesktopOrientationUnlocked != unlocked else {
      return
    }
    remoteDesktopOrientationUnlocked = unlocked

    if #available(iOS 16.0, *) {
      window?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
      guard !unlocked, let windowScene = window?.windowScene else {
        return
      }
      let preferences = UIWindowScene.GeometryPreferences.iOS(
        interfaceOrientations: .portrait
      )
      if windowScene.effectiveGeometry.interfaceOrientation.isLandscape {
        PortraitTurn.begin()
      }
      windowScene.requestGeometryUpdate(preferences) { _ in
        // 펼친 아이폰 Duo·아이패드는 화면을 돌리지 않는다 — 기다릴 것이 없다.
        DispatchQueue.main.async { PortraitTurn.end() }
      }
    } else {
      UIViewController.attemptRotationToDeviceOrientation()
    }
  }

}

/// 앱 창 하나를 맡는다. 링크(dolgate://)도 scene 으로 온다 — 앱 대리자의 open url·continue 는 scene 을
/// 쓰는 앱에서 불리지 않는다.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard
      let windowScene = scene as? UIWindowScene,
      let appDelegate = UIApplication.shared.delegate as? AppDelegate,
      let factory = appDelegate.reactNativeFactory
    else {
      return
    }
    let window = UIWindow(windowScene: windowScene)
    self.window = window
    appDelegate.window = window

    factory.startReactNative(
      withModuleName: "Dolgate",
      in: window,
      launchOptions: Self.launchOptions(from: connectionOptions)
    )
  }

  /// 앱이 꺼져 있을 때 링크로 켜지면 그 링크는 여기로만 온다 — 예전의 실행 옵션 모양으로 넘겨
  /// Linking.getInitialURL 이 그대로 읽게 한다.
  private static func launchOptions(
    from options: UIScene.ConnectionOptions
  ) -> [UIApplication.LaunchOptionsKey: Any]? {
    if let url = options.urlContexts.first?.url {
      return [.url: url]
    }
    if let activity = options.userActivities.first(where: {
      $0.activityType == NSUserActivityTypeBrowsingWeb
    }) {
      let dictionary: [String: Any] = [
        UIApplication.LaunchOptionsKey.userActivityType.rawValue: activity.activityType,
        "UIApplicationLaunchOptionsUserActivityKey": activity,
      ]
      return [.userActivityDictionary: dictionary]
    }
    return nil
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    for context in URLContexts {
      var options: [UIApplication.OpenURLOptionsKey: Any] = [
        .openInPlace: context.options.openInPlace,
      ]
      if let source = context.options.sourceApplication {
        options[.sourceApplication] = source
      }
      if let annotation = context.options.annotation {
        options[.annotation] = annotation
      }
      _ = RCTLinkingManager.application(UIApplication.shared, open: context.url, options: options)
    }
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    _ = RCTLinkingManager.application(
      UIApplication.shared,
      continue: userActivity,
      restorationHandler: { _ in }
    )
  }
}

class ReactNativeDelegate: RCTDefaultReactNativeFactoryDelegate {
  override func createRootViewController() -> UIViewController {
    RootViewController()
  }

  override func sourceURL(for bridge: RCTBridge) -> URL? {
    self.bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
#else
    Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}

/// iPhone Duo 는 시계·와이파이를 화면 옆에 세로로 세우고 그 기둥만큼 화면을 비운다. 이를 끄면 시계가 오른쪽 위
/// 한 칸으로 옮겨 가고 기둥이 사라진다. 세로로 서는 시계가 없는 기기에는 아무 영향이 없다.
///
/// 접은 채로 눕힌 화면은 세로가 짧아 위 한 줄을 내주는 쪽이 더 손해다. 그때는 시계를 옆에 그대로 둔다.
///
/// iOS 는 이 값을 맨 위에 뜬 화면에 묻는다. 바탕 화면만 끄면 팝업(React Native 의 Modal, 시스템 알림 창·파일
/// 선택기)이 뜰 때마다 시계가 옆으로 돌아가므로, 화면마다 넣지 않고 기본 구현을 바꾼다.
private enum VerticalStatusBar {
  static func applyToWholeApp() {
    guard
      #available(iOS 27.1, *),
      let getter = class_getInstanceMethod(
        UIViewController.self,
        #selector(getter: UIViewController.preferredVerticalBarBehavior)
      )
    else {
      return
    }
    let behavior: @convention(block) (AnyObject) -> Int = { _ in
      // 묻는 화면이 아니라 창의 높이로 답한다. 도는 동안에는 화면마다 아는 높이가 달라 답이 엇갈린다.
      let window = (UIApplication.shared.delegate as? AppDelegate)?.window
      let isShort = window?.traitCollection.verticalSizeClass == .compact
      return (isShort ? UIVerticalBarBehavior.automatic : .disabled).rawValue
    }
    method_setImplementation(getter, imp_implementationWithBlock(behavior))
  }
}

/// 아이폰은 글을 치는 중에 `"1"--2` 를 `“1”—2` 로 바꾼다. 이 앱에 치는 글은 명령·비밀번호·설정 파일이라, 바뀐 채 저장하면
/// 파일이 망가진다.
///
/// React Native 의 입력 칸에는 이를 끄는 설정이 없고, 앱 전체 모양(UIAppearance)으로 끄면 앱이 죽는다. 그래서 칸이 글을 받기
/// 시작할 때마다 끈다.
private enum PlainTyping {
  static func applyToWholeApp() {
    beforeTyping(in: UITextField.self) {
      $0.smartQuotesType = .no
      $0.smartDashesType = .no
    }
    beforeTyping(in: UITextView.self) {
      $0.smartQuotesType = .no
      $0.smartDashesType = .no
    }
  }

  private static func beforeTyping<Field: UIView>(
    in type: Field.Type,
    _ prepare: @escaping (Field) -> Void
  ) {
    typealias Focus = @convention(c) (AnyObject, Selector) -> Bool
    let focus = #selector(UIResponder.becomeFirstResponder)
    guard let method = class_getInstanceMethod(type, focus) else {
      return
    }
    let original = unsafeBitCast(method_getImplementation(method), to: Focus.self)
    let behavior: @convention(block) (AnyObject) -> Bool = { field in
      if let field = field as? Field {
        prepare(field)
      }
      return original(field, focus)
    }
    // 다른 화면 요소가 함께 쓰는 구현을 건드리지 않게, 이 종류의 칸에만 얹는다.
    class_replaceMethod(
      type,
      focus,
      imp_implementationWithBlock(behavior),
      method_getTypeEncoding(method)
    )
  }
}

/// 시계·와이파이가 화면 오른쪽 위에서 차지하는 자리. 그 왼쪽을 앱이 쓸 수 있을 때만 있다.
private struct StatusArea: Equatable {
  /// 화면 오른쪽 끝에서 잰 폭.
  let width: CGFloat
  /// 화면 위 끝에서 잰 높이.
  let height: CGFloat

  @available(iOS 27.1, *)
  init?(in view: UIView) {
    let top = CGRect(x: 0, y: 0, width: view.bounds.width, height: view.safeAreaInsets.top)
    let covered = view.reservedRegions(kind: .occlusion).map(\.frame).filter(top.intersects)
    let widths = covered.map { region in
      // 폰을 켠 뒤 처음 펼치면 iOS 가 이 자리를 90도 돌려서 알려 준다. 세로로 길면 그 길이가 폭이다.
      region.height > region.width ? region.height : top.width - region.minX
    }
    // 보통 아이폰은 상태 표시가 폭 전체를 차지한다 — 쓸 자리가 없다.
    guard !top.isEmpty, let width = widths.max(), width < top.width else {
      return nil
    }
    self.width = width
    height = top.height
  }
}

/// 원격 데스크톱을 가로로 보다가 나오면 앱이 화면을 세로로 되돌린다. 도는 도중에 키보드를 열면 iOS 가 키보드
/// 높이를 0 으로 알려 단축키 줄이 키보드 뒤로 들어가므로, 터미널 키보드는 다 돈 뒤에 연다. 메인 스레드에서만 쓴다.
private enum PortraitTurn {
  private static var timeout: DispatchWorkItem?
  private static var waiting: [() -> Void] = []

  static func begin() {
    timeout?.cancel()
    // 다 돌았다는 신호가 끝내 오지 않아도 키보드는 열려야 한다. 도는 데는 길어야 1초쯤 걸린다.
    let item = DispatchWorkItem { end() }
    timeout = item
    DispatchQueue.main.asyncAfter(deadline: .now() + 2, execute: item)
  }

  static func end() {
    timeout?.cancel()
    timeout = nil
    let actions = waiting
    waiting = []
    actions.forEach { $0() }
  }

  /// 도는 중이면 다 돈 뒤에, 아니면 바로 한다.
  static func whenDone(_ action: @escaping () -> Void) {
    if timeout == nil {
      action()
    } else {
      waiting.append(action)
    }
  }
}

/// 앱의 바탕 화면. 시계 자리를 읽어 JS 에 알린다 — 접거나 펴거나 돌려서 자리가 바뀌면 iOS 가 여기를 다시 부른다.
private final class RootViewController: UIViewController {
  // React Native 가 view 를 직접 끼워 넣어 viewDidLoad 는 불리지 않는다.
  init() {
    super.init(nibName: nil, bundle: nil)
    if #available(iOS 27.1, *) {
      // 눕히거나 세우면 시계를 둘 곳이 달라진다. iOS 는 스스로 다시 묻지 않는다.
      registerForTraitChanges([UITraitVerticalSizeClass.self]) { (controller: Self, _) in
        controller.setNeedsUpdateOfVerticalBarConfiguration()
      }
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewWillTransition(
    to size: CGSize,
    with coordinator: UIViewControllerTransitionCoordinator
  ) {
    super.viewWillTransition(to: size, with: coordinator)
    coordinator.animate(alongsideTransition: nil) { _ in PortraitTurn.end() }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    // 전체화면이라 시계를 감춘 동안에는 재지 않는다. 카메라만 남아서 시계가 오른쪽에만 서는 화면으로 보인다.
    if #available(iOS 27.1, *),
       view.window?.windowScene?.statusBarManager?.isStatusBarHidden == false
    {
      StatusAreaModule.update(StatusArea(in: view))
    }
  }
}

/// 시계 자리를 JS 로 넘긴다. 읽는 쪽은 src/lib/status-area.ts.
@objc(StatusAreaModule)
final class StatusAreaModule: RCTEventEmitter {
  private static let changed = Notification.Name("com.dolgate.statusArea")
  // 바탕 화면은 메인 스레드에서 쓰고 JS 는 자기 스레드에서 읽는다.
  private static let lock = NSLock()
  private static var area: StatusArea?

  fileprivate static func update(_ next: StatusArea?) {
    lock.lock()
    let isSame = area == next
    area = next
    lock.unlock()
    if !isSame {
      NotificationCenter.default.post(name: changed, object: nil)
    }
  }

  @objc override static func requiresMainQueueSetup() -> Bool {
    false
  }

  override func supportedEvents() -> [String] {
    ["statusAreaChanged"]
  }

  override func startObserving() {
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(areaDidChange),
      name: Self.changed,
      object: nil
    )
  }

  override func stopObserving() {
    NotificationCenter.default.removeObserver(self, name: Self.changed, object: nil)
  }

  @objc private func areaDidChange() {
    sendEvent(withName: "statusAreaChanged", body: nil)
  }

  @objc func current() -> [String: Double]? {
    Self.lock.lock()
    defer { Self.lock.unlock() }
    return Self.area.map { ["width": Double($0.width), "height": Double($0.height)] }
  }
}

fileprivate enum TerminalInputSpecialKey: String {
  case escape
  case tab
  case enter
  case backspace
  case delete
  case arrowUp
  case arrowDown
  case arrowLeft
  case arrowRight
  case home
  case end
  case pageUp
  case pageDown
  case c
  case d
  case l
  case z
}

private final class TerminalInputTextView: UITextView {
  weak var terminalInputView: TerminalInputContainerView?

  override var keyCommands: [UIKeyCommand]? {
    [
      UIKeyCommand(
        input: UIKeyCommand.inputEscape,
        modifierFlags: [],
        action: #selector(handleEscape(_:))
      ),
      UIKeyCommand(
        input: "\t",
        modifierFlags: [],
        action: #selector(handleTab(_:))
      ),
      UIKeyCommand(
        input: "c",
        modifierFlags: .control,
        action: #selector(handleCtrlC(_:))
      ),
      UIKeyCommand(
        input: "d",
        modifierFlags: .control,
        action: #selector(handleCtrlD(_:))
      ),
      UIKeyCommand(
        input: "l",
        modifierFlags: .control,
        action: #selector(handleCtrlL(_:))
      ),
      UIKeyCommand(
        input: "z",
        modifierFlags: .control,
        action: #selector(handleCtrlZ(_:))
      ),
    ]
  }

  // pressesBegan 은 키를 누르고 있어도 반복 이벤트가 오지 않으므로(시스템 키 반복은
  // 텍스트 입력 계층에서만 합성됨) 하드웨어 특수키는 자체 타이머로 반복을 구현한다.
  private var keyRepeatTimer: Timer?
  private var repeatingKey: (key: TerminalInputSpecialKey, ctrl: Bool)?

  override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    guard let key = presses.first?.key else {
      super.pressesBegan(presses, with: event)
      return
    }

    if let terminalKey = terminalKey(for: key) {
      terminalInputView?.handleSpecialKey(terminalKey.key, ctrl: terminalKey.ctrl)
      startKeyRepeat(terminalKey)
      return
    }

    super.pressesBegan(presses, with: event)
  }

  override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    stopKeyRepeat()
    super.pressesEnded(presses, with: event)
  }

  override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    stopKeyRepeat()
    super.pressesCancelled(presses, with: event)
  }

  private func startKeyRepeat(_ terminalKey: (key: TerminalInputSpecialKey, ctrl: Bool)) {
    stopKeyRepeat()
    // Ctrl 조합은 반복하지 않는다 (Ctrl+C 연타 방지).
    if terminalKey.ctrl {
      return
    }
    repeatingKey = terminalKey
    keyRepeatTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: false) { [weak self] _ in
      guard let self else {
        return
      }
      self.keyRepeatTimer = Timer.scheduledTimer(withTimeInterval: 0.06, repeats: true) { [weak self] _ in
        guard let self, let repeating = self.repeatingKey else {
          return
        }
        self.terminalInputView?.handleSpecialKey(repeating.key, ctrl: repeating.ctrl)
      }
    }
  }

  private func stopKeyRepeat() {
    keyRepeatTimer?.invalidate()
    keyRepeatTimer = nil
    repeatingKey = nil
  }

  override func resignFirstResponder() -> Bool {
    stopKeyRepeat()
    return super.resignFirstResponder()
  }

  private func terminalKey(for key: UIKey) -> (key: TerminalInputSpecialKey, ctrl: Bool)? {
    if markedTextRange != nil {
      return nil
    }

    if key.modifierFlags.contains(.control) {
      let input = key.charactersIgnoringModifiers.lowercased()
      switch input {
      case "c":
        return (.c, true)
      case "d":
        return (.d, true)
      case "l":
        return (.l, true)
      case "z":
        return (.z, true)
      default:
        break
      }
    }

    switch key.keyCode {
    case .keyboardUpArrow:
      return (.arrowUp, false)
    case .keyboardDownArrow:
      return (.arrowDown, false)
    case .keyboardLeftArrow:
      return (.arrowLeft, false)
    case .keyboardRightArrow:
      return (.arrowRight, false)
    case .keyboardDeleteForward:
      return (.delete, false)
    case .keyboardHome:
      return (.home, false)
    case .keyboardEnd:
      return (.end, false)
    case .keyboardPageUp:
      return (.pageUp, false)
    case .keyboardPageDown:
      return (.pageDown, false)
    default:
      return nil
    }
  }

  @objc private func handleEscape(_ command: UIKeyCommand) {
    terminalInputView?.handleSpecialKey(.escape)
  }

  @objc private func handleTab(_ command: UIKeyCommand) {
    terminalInputView?.handleSpecialKey(.tab)
  }

  @objc private func handleCtrlC(_ command: UIKeyCommand) {
    terminalInputView?.handleSpecialKey(.c, ctrl: true)
  }

  @objc private func handleCtrlD(_ command: UIKeyCommand) {
    terminalInputView?.handleSpecialKey(.d, ctrl: true)
  }

  @objc private func handleCtrlL(_ command: UIKeyCommand) {
    terminalInputView?.handleSpecialKey(.l, ctrl: true)
  }

  @objc private func handleCtrlZ(_ command: UIKeyCommand) {
    terminalInputView?.handleSpecialKey(.z, ctrl: true)
  }
}

@objc(TerminalInputContainerView)
final class TerminalInputContainerView: UIView, UITextViewDelegate {
  @objc var onTerminalInput: RCTDirectEventBlock?
  @objc var isInputFocused: Bool = false {
    didSet {
      syncFocus()
    }
  }
  @objc var focusToken: NSNumber = 0 {
    didSet {
      if focusToken != oldValue {
        syncFocus(force: true)
      }
    }
  }
  @objc var clearToken: NSNumber = 0 {
    didSet {
      if clearToken != oldValue {
        resetBuffer(keepFocus: isInputFocused)
      }
    }
  }

  private let textView = TerminalInputTextView(frame: .zero)
  private var previousValue = ""

  override init(frame: CGRect) {
    super.init(frame: frame)
    configure()
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
    configure()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      textView.resignFirstResponder()
      return
    }
    syncFocus(force: true)
  }

  private func configure() {
    backgroundColor = .clear
    isAccessibilityElement = false

    textView.translatesAutoresizingMaskIntoConstraints = false
    textView.delegate = self
    textView.terminalInputView = self
    textView.backgroundColor = .clear
    textView.textColor = .clear
    textView.tintColor = .clear
    textView.autocorrectionType = .no
    textView.autocapitalizationType = .none
    textView.spellCheckingType = .no
    textView.smartInsertDeleteType = .no
    textView.smartQuotesType = .no
    textView.smartDashesType = .no
    textView.textContainerInset = .zero
    textView.textContainer.lineFragmentPadding = 0
    textView.keyboardDismissMode = .none
    textView.inputAssistantItem.leadingBarButtonGroups = []
    textView.inputAssistantItem.trailingBarButtonGroups = []

    addSubview(textView)
    NSLayoutConstraint.activate([
      textView.leadingAnchor.constraint(equalTo: leadingAnchor),
      textView.trailingAnchor.constraint(equalTo: trailingAnchor),
      textView.topAnchor.constraint(equalTo: topAnchor),
      textView.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])
  }

  fileprivate func handleSpecialKey(_ key: TerminalInputSpecialKey, ctrl: Bool = false) {
    if textView.markedTextRange != nil {
      return
    }

    emitTerminalInput([
      "kind": "special-key",
      "key": key.rawValue,
      "ctrl": ctrl,
    ])
    resetBuffer(keepFocus: isInputFocused)
  }

  func textViewDidChange(_ textView: UITextView) {
    // IME 조합(marked text) 중에 텍스트나 셀렉션을 건드리면 iOS가 조합을 그 자리에서
    // 커밋해 버린다 — 한글이 자모 단위로 분리되는 원인. 조합 중에는 delta만 흘리고
    // 텍스트 정규화·캐럿 이동은 조합이 끝난 뒤로 미룬다.
    let isComposing = textView.markedTextRange != nil

    let normalizedValue = textView.text
      .replacingOccurrences(of: "\r", with: "")
      .replacingOccurrences(of: "\n", with: "")

    if !isComposing && textView.text != normalizedValue {
      textView.text = normalizedValue
    }

    let delta = diff(previousValue, normalizedValue)
    if delta.deleteCount == 0 && delta.insertText.isEmpty {
      if !isComposing {
        moveCaretToEnd()
      }
      return
    }

    previousValue = normalizedValue
    emitTerminalInput([
      "kind": "text-delta",
      "deleteCount": delta.deleteCount,
      "insertText": delta.insertText,
    ])
    if !isComposing {
      moveCaretToEnd()
    }
  }

  func textViewDidChangeSelection(_ textView: UITextView) {
    if textView.markedTextRange != nil {
      return
    }
    moveCaretToEnd()
  }

  func textView(
    _ textView: UITextView,
    shouldChangeTextIn range: NSRange,
    replacementText text: String
  ) -> Bool {
    // 스위프트에서는 \r\n 도 한 글자다.
    if text.count == 1 && text.contains(where: \.isNewline) {
      handleSpecialKey(.enter)
      return false
    }

    // 여러 줄을 붙여넣었다. 입력 뷰에 넣으면 textViewDidChange 가 줄바꿈을 지우므로 여기서 그대로 넘긴다.
    if text.contains(where: \.isNewline) {
      emitTerminalInput([
        "kind": "text-delta",
        "deleteCount": 0,
        "insertText": text,
      ])
      resetBuffer(keepFocus: isInputFocused)
      return false
    }

    if previousValue.isEmpty && range.length == 0 && text.isEmpty {
      emitTerminalInput([
        "kind": "special-key",
        "key": TerminalInputSpecialKey.backspace.rawValue,
      ])
      syncFocus(force: true)
      return false
    }

    return true
  }

  private func syncFocus(force: Bool = false) {
    guard window != nil else {
      return
    }

    DispatchQueue.main.async { [weak self] in
      PortraitTurn.whenDone {
        guard let self, self.window != nil else {
          return
        }

        if self.isInputFocused {
          if force || !self.textView.isFirstResponder {
            self.textView.becomeFirstResponder()
          }
        } else if self.textView.isFirstResponder {
          self.textView.resignFirstResponder()
        }
      }
    }
  }

  fileprivate func focusInput() {
    isInputFocused = true
    syncFocus(force: true)
  }

  fileprivate func blurInput() {
    isInputFocused = false
    syncFocus(force: true)
  }

  fileprivate func setInputBuffer(_ value: String) {
    previousValue = value
    textView.text = value
    moveCaretToEnd(endingComposition: true)
    syncFocus(force: true)
  }

  private func resetBuffer(keepFocus: Bool) {
    previousValue = ""
    if !textView.text.isEmpty {
      textView.text = ""
    }
    moveCaretToEnd(endingComposition: true)
    if keepFocus {
      syncFocus(force: true)
    }
  }

  /// `endingComposition` 이면 캐럿이 이미 끝에 있어도 다시 놓아 한글 조합을 끝낸다. 글을 비우기만 하면 키보드는 조합을
  /// 이어 가서, 다음 글자를 칠 때 앞 글자를 지우고 합친 글자를 넣는다(하 를 비운 뒤 ㄴ 을 치면 지우기 + 한).
  private func moveCaretToEnd(endingComposition: Bool = false) {
    let endPosition = textView.endOfDocument
    // 이미 캐럿이 끝에 있으면 selection 을 건드리지 않는다. 프로그램적 selection 설정은
    // 값이 같아도 키보드의 조합 상태를 리셋한다 — iOS 한글 키보드는 marked text 없이
    // 키보드 내부 상태로 조합하므로, 매 글자마다 이걸 호출하면 자모가 분리된다.
    if !endingComposition,
       let selected = textView.selectedTextRange,
       selected.isEmpty,
       textView.compare(selected.start, to: endPosition) == .orderedSame
    {
      return
    }
    let selection = textView.textRange(from: endPosition, to: endPosition)
    textView.selectedTextRange = selection
  }

  private func emitTerminalInput(_ payload: [String: Any]) {
    onTerminalInput?(payload)
  }

  private func diff(_ previousValue: String, _ nextValue: String) -> (deleteCount: Int, insertText: String) {
    let previousChars = Array(previousValue)
    let nextChars = Array(nextValue)
    var prefixLength = 0

    while prefixLength < previousChars.count &&
      prefixLength < nextChars.count &&
      previousChars[prefixLength] == nextChars[prefixLength]
    {
      prefixLength += 1
    }

    return (
      deleteCount: previousChars.count - prefixLength,
      insertText: String(nextChars.dropFirst(prefixLength))
    )
  }
}

@objc(TerminalInputViewManager)
final class TerminalInputViewManager: RCTViewManager {
  override class func requiresMainQueueSetup() -> Bool {
    true
  }

  override func view() -> UIView! {
    TerminalInputContainerView()
  }

  @objc func focus(_ reactTag: NSNumber) {
    bridge.uiManager.addUIBlock { _, viewRegistry in
      guard let view = viewRegistry?[reactTag] as? TerminalInputContainerView else {
        return
      }
      view.focusInput()
    }
  }

  @objc func blur(_ reactTag: NSNumber) {
    bridge.uiManager.addUIBlock { _, viewRegistry in
      guard let view = viewRegistry?[reactTag] as? TerminalInputContainerView else {
        return
      }
      view.blurInput()
    }
  }

  @objc func setBuffer(_ reactTag: NSNumber, value: String) {
    bridge.uiManager.addUIBlock { _, viewRegistry in
      guard let view = viewRegistry?[reactTag] as? TerminalInputContainerView else {
        return
      }
      view.setInputBuffer(value)
    }
  }
}

private final class AwsSsoLoopbackServer {
  private let queue = DispatchQueue(label: "com.dolgate.aws-sso-loopback")
  private var listener: NWListener?
  private var deepLinkBaseURL: URL?

  func start(
    deepLinkBase: String,
    completion: @escaping (Result<String, Error>) -> Void
  ) {
    stop()

    guard let deepLinkBaseURL = URL(string: deepLinkBase) else {
      completion(.failure(NSError(
        domain: "AwsSsoLoopbackServer",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "AWS SSO callback URL이 올바르지 않습니다."]
      )))
      return
    }
    self.deepLinkBaseURL = deepLinkBaseURL

    do {
      let listener = try NWListener(using: .tcp, on: .any)
      self.listener = listener
      listener.stateUpdateHandler = { [weak self] state in
        switch state {
        case .ready:
          guard let port = listener.port?.rawValue else {
            completion(.failure(NSError(
              domain: "AwsSsoLoopbackServer",
              code: 2,
              userInfo: [NSLocalizedDescriptionKey: "AWS SSO loopback 포트를 열지 못했습니다."]
            )))
            self?.stop()
            return
          }
          completion(.success("http://127.0.0.1:\(port)/oauth/callback"))
        case .failed(let error):
          completion(.failure(error))
          self?.stop()
        default:
          break
        }
      }
      listener.newConnectionHandler = { [weak self] connection in
        self?.handle(connection)
      }
      listener.start(queue: queue)
    } catch {
      completion(.failure(error))
    }
  }

  func stop() {
    listener?.cancel()
    listener = nil
  }

  private func handle(_ connection: NWConnection) {
    connection.start(queue: queue)
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, _ in
      guard let self else {
        connection.cancel()
        return
      }

      let requestString = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
      let response = self.buildResponse(for: requestString)
      connection.send(content: response, completion: .contentProcessed { _ in
        connection.cancel()
      })
    }
  }

  private func buildResponse(for requestString: String) -> Data {
    let target = parseTarget(requestString)
    guard let target, target.path == "/oauth/callback" else {
      return httpResponse(
        statusLine: "HTTP/1.1 404 Not Found",
        body: "<!doctype html><html><body>Not Found</body></html>"
      )
    }

    let deepLink = buildDeepLink(from: target)
    if let deepLink {
      DispatchQueue.main.async {
        UIApplication.shared.open(deepLink, options: [:], completionHandler: nil)
      }
      stop()
      return httpResponse(
        statusLine: "HTTP/1.1 200 OK",
        body: successHTML(for: deepLink)
      )
    }

    return httpResponse(
      statusLine: "HTTP/1.1 400 Bad Request",
      body: "<!doctype html><html><body>Invalid callback</body></html>"
    )
  }

  private func parseTarget(_ requestString: String) -> URLComponents? {
    guard
      let requestLine = requestString.components(separatedBy: "\r\n").first,
      requestLine.hasPrefix("GET "),
      let pathComponent = requestLine.split(separator: " ").dropFirst().first
    else {
      return nil
    }
    return URLComponents(string: "http://127.0.0.1\(pathComponent)")
  }

  private func buildDeepLink(from target: URLComponents) -> URL? {
    guard var deepLink = URLComponents(url: deepLinkBaseURL ?? URL(string: "dolgate://aws-sso/callback")!, resolvingAgainstBaseURL: false) else {
      return nil
    }
    deepLink.queryItems = target.queryItems
    return deepLink.url
  }

  private func httpResponse(statusLine: String, body: String) -> Data {
    let headers = [
      statusLine,
      "Content-Type: text/html; charset=utf-8",
      "Cache-Control: no-store",
      "Connection: close",
      "Content-Length: \(body.utf8.count)",
      "",
      body,
    ].joined(separator: "\r\n")
    return Data(headers.utf8)
  }

  private func successHTML(for deepLink: URL) -> String {
    let escaped = deepLink.absoluteString
      .replacingOccurrences(of: "&", with: "&amp;")
      .replacingOccurrences(of: "\"", with: "&quot;")
    let scriptTarget = deepLink.absoluteString
      .replacingOccurrences(of: "\\", with: "\\\\")
      .replacingOccurrences(of: "\"", with: "\\\"")

    return """
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Dolgate</title>
        <script>
          const target = "\(scriptTarget)";
          window.location.replace(target);
          setTimeout(() => { window.location.href = target; }, 120);
        </script>
      </head>
      <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;padding:24px;">
        <h1 style="font-size:24px;margin:0 0 12px;">Dolgate</h1>
        <p style="margin:0 0 16px;">Returning to the app…</p>
        <a href="\(escaped)" style="display:inline-block;padding:12px 16px;border-radius:12px;background:#0f62fe;color:#fff;text-decoration:none;">Open Dolgate</a>
      </body>
    </html>
    """
  }
}

@objc(AwsSsoBridgeModule)
final class AwsSsoBridgeModule: NSObject, SFSafariViewControllerDelegate {
  private static let loopbackServer = AwsSsoLoopbackServer()
  private static weak var browserController: SFSafariViewController?

  @objc static func requiresMainQueueSetup() -> Bool {
    true
  }

  @objc(startLoopback:resolver:rejecter:)
  func startLoopback(
    deepLinkBase: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    AwsSsoBridgeModule.loopbackServer.start(deepLinkBase: deepLinkBase) { result in
      switch result {
      case .success(let redirectURI):
        resolve(["redirectUri": redirectURI])
      case .failure(let error):
        reject("aws_sso_loopback_start_failed", error.localizedDescription, error)
      }
    }
  }

  @objc(stopLoopback:rejecter:)
  func stopLoopback(
    resolver resolve: RCTPromiseResolveBlock,
    rejecter _: RCTPromiseRejectBlock
  ) {
    AwsSsoBridgeModule.loopbackServer.stop()
    resolve(nil)
  }

  @objc(openBrowser:resolver:rejecter:)
  func openBrowser(
    urlString: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    // 이 시트는 AWS SSO 전용이 아니라 계정 로그인·정책 문서도 함께 쓴다. 아래 문구는
    // 지역화되지 않은 진단용이며, 사용자에게 보이는 문구는 JS 호출부가 맥락에 맞게 만든다.
    guard let url = URL(string: urlString) else {
      reject("in_app_browser_invalid_url", "브라우저 URL이 올바르지 않습니다.", nil)
      return
    }

    DispatchQueue.main.async {
      let presentBrowser = {
        guard let presenter = AwsSsoBridgeModule.topViewController() else {
          reject("in_app_browser_present_failed", "브라우저를 표시할 화면을 찾지 못했습니다.", nil)
          return
        }

        let controller = SFSafariViewController(url: url)
        controller.dismissButtonStyle = .close
        controller.delegate = self
        AwsSsoBridgeModule.browserController = controller
        presenter.present(controller, animated: true) {
          resolve(nil)
        }
      }

      if let existing = AwsSsoBridgeModule.browserController {
        existing.dismiss(animated: false) {
          AwsSsoBridgeModule.browserController = nil
          presentBrowser()
        }
        return
      }

      presentBrowser()
    }
  }

  @objc(closeBrowser:rejecter:)
  func closeBrowser(
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter _: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      guard let browserController = AwsSsoBridgeModule.browserController else {
        resolve(nil)
        return
      }
      browserController.dismiss(animated: true) {
        AwsSsoBridgeModule.browserController = nil
        resolve(nil)
      }
    }
  }

  func safariViewControllerDidFinish(_ controller: SFSafariViewController) {
    if AwsSsoBridgeModule.browserController === controller {
      AwsSsoBridgeModule.browserController = nil
    }
  }

  private static func topViewController(base: UIViewController? = nil) -> UIViewController? {
    let root = base ?? UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first(where: \.isKeyWindow)?
      .rootViewController

    if let navigationController = root as? UINavigationController {
      return topViewController(base: navigationController.visibleViewController)
    }
    if let tabBarController = root as? UITabBarController {
      return topViewController(base: tabBarController.selectedViewController)
    }
    if let presented = root?.presentedViewController {
      return topViewController(base: presented)
    }
    return root
  }
}

/// 파일을 기기와 앱 사이에서 넣고 뺀다. 서버와 주고받는 일은 하지 않는다 — 그 일은 엔진이 앱 안의 임시 폴더를 두고 한다. 안드로이드의 같은
/// 이름 모듈과 하는 일이 같다. 다만 iOS 는 저장할 곳을 다 받은 뒤에 고른다(saveDownload).
@objc(DolsshFileTransferModule)
final class DolsshFileTransferModule: NSObject, UIDocumentPickerDelegate {
  private var pendingSaveResolve: RCTPromiseResolveBlock?
  private var pendingSaveReject: RCTPromiseRejectBlock?
  private var pendingSaveName = ""
  private weak var pendingSave: UIDocumentPickerViewController?

  private let worker = DispatchQueue(
    label: "com.dolgate.filetransfer",
    qos: .userInitiated,
    attributes: .concurrent
  )

  /// 임시 폴더들을 두는 곳. 앱이 꺼지며 남은 것을 처음 쓸 때 한 번 비운다 — 그 전에는 아무도 여기에 새로 만들지 못한다(static let).
  private static let transferRoot: URL = {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("dolgate-transfers", isDirectory: true)
    try? FileManager.default.removeItem(at: root)
    return root
  }()

  override init() {
    super.init()
    worker.async { _ = Self.transferRoot }
  }

  @objc static func requiresMainQueueSetup() -> Bool {
    false
  }

  // MARK: - 임시 폴더

  @objc(createTransferFolder:rejecter:)
  func createTransferFolder(
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    onWorker(resolve, reject, "transfer_folder_failed") {
      try Self.newTransferFolder().path
    }
  }

  @objc(deleteTransferFolder:resolver:rejecter:)
  func deleteTransferFolder(
    path: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    onWorker(resolve, reject, "transfer_folder_failed") {
      let folder = URL(fileURLWithPath: path).standardizedFileURL
      if folder.path.hasPrefix(Self.transferRoot.standardizedFileURL.path + "/") {
        try? FileManager.default.removeItem(at: folder)
      }
      return nil
    }
  }

  // MARK: - 올리기

  /// 고른 파일을 임시 폴더로 가져온다.
  @objc(stageUpload:resolver:rejecter:)
  func stageUpload(
    sourceUri: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    onWorker(resolve, reject, "upload_read_failed") {
      guard let source = URL(string: sourceUri) else {
        throw Self.failure("업로드 파일 경로가 올바르지 않습니다.")
      }
      let folder = try Self.newTransferFolder()
      let staged = folder.appendingPathComponent("upload")
      do {
        // 고른 파일은 시스템이 앱의 임시 폴더에 복사해 준 것이라 옮기면 된다. 그 밖의 것은 남의 파일이니 복사한다.
        let ourTemporary = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().path
        if source.resolvingSymlinksInPath().path.hasPrefix(ourTemporary + "/") {
          try FileManager.default.moveItem(at: source, to: staged)
        } else {
          let accessing = source.startAccessingSecurityScopedResource()
          defer {
            if accessing { source.stopAccessingSecurityScopedResource() }
          }
          try FileManager.default.copyItem(at: source, to: staged)
        }
        let size = try staged.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        return ["folder": folder.path, "path": staged.path, "size": size]
      } catch {
        try? FileManager.default.removeItem(at: folder)
        throw error
      }
    }
  }

  // MARK: - 받기

  @objc(pickDownloadFile:resolver:rejecter:)
  func pickDownloadFile(
    fileName: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(["name": fileName])
  }

  @objc(pickDownloadFolder:resolver:rejecter:)
  func pickDownloadFolder(
    folderName: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(["name": folderName])
  }

  /// 임시 폴더에 받아 둔 파일이나 폴더를 저장할 곳을 고르게 하고 거기에 넣는다. 저장된 이름을 돌려준다.
  @objc(saveDownload:destinationUri:resolver:rejecter:)
  func saveDownload(
    path: String,
    destinationUri: String?,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      guard self.pendingSaveResolve == nil else {
        reject("download_export_busy", "이미 저장 위치를 선택하는 중입니다.", nil)
        return
      }
      guard FileManager.default.fileExists(atPath: path) else {
        reject("download_export_failed", "저장할 파일을 찾지 못했습니다.", nil)
        return
      }

      let received = URL(fileURLWithPath: path)
      self.pendingSaveResolve = resolve
      self.pendingSaveReject = reject
      self.pendingSaveName = received.lastPathComponent

      let controller = UIDocumentPickerViewController(forExporting: [received], asCopy: true)
      controller.delegate = self
      controller.allowsMultipleSelection = false
      self.pendingSave = controller
      self.presentWhenSettled(controller)
    }
  }

  /// 안드로이드는 자리를 고르면서 빈 파일이 생긴다. iOS 는 다 받은 뒤에 고르므로 치울 것이 없다.
  @objc(discardDownload:resolver:rejecter:)
  func discardDownload(
    destinationUri: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(nil)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    failPendingSave("DOCUMENT_PICKER_CANCELED", "저장이 취소되었습니다.")
  }

  func documentPicker(
    _ controller: UIDocumentPickerViewController,
    didPickDocumentsAt urls: [URL]
  ) {
    guard let saved = urls.first else {
      failPendingSave("DOCUMENT_PICKER_CANCELED", "저장이 취소되었습니다.")
      return
    }
    let resolve = pendingSaveResolve
    let name = saved.lastPathComponent.isEmpty ? pendingSaveName : saved.lastPathComponent
    clearPendingSave()
    resolve?(name)
  }

  private func failPendingSave(_ code: String, _ message: String) {
    let reject = pendingSaveReject
    clearPendingSave()
    reject?(code, message, nil)
  }

  private func clearPendingSave() {
    pendingSaveResolve = nil
    pendingSaveReject = nil
    pendingSaveName = ""
    pendingSave = nil
  }

  /// 저장 화면을 띄운다. 작은 파일은 "다운로드"를 누른 메뉴 창이 닫히기도 전에 다 받는다. 닫히는 창 위에 띄우면 늦게 뜨거나 함께 사라지므로,
  /// 맨 앞 화면이 잠시 그대로인 것을 보고 띄운다.
  private func presentWhenSettled(
    _ controller: UIDocumentPickerViewController,
    over previous: UIViewController? = nil,
    settledChecks: Int = 0,
    checksLeft: Int = 60
  ) {
    let top = Self.topViewController()
    let isSettled = top != nil && top === previous
      && top?.isBeingDismissed == false && top?.isBeingPresented == false
      && top?.transitionCoordinator == nil
    let settledChecks = isSettled ? settledChecks + 1 : 0
    if settledChecks < 4 && checksLeft > 0 {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
        self?.presentWhenSettled(
          controller,
          over: top,
          settledChecks: settledChecks,
          checksLeft: checksLeft - 1
        )
      }
      return
    }
    guard let top else {
      failPendingSave("download_export_unavailable", "저장 위치를 열 화면을 찾지 못했습니다.")
      return
    }
    top.present(controller, animated: true)
    // 띄우지 못하면 답이 오지 않는다. 끝없이 기다리지 않게 한 번 살핀다.
    DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
      if self?.pendingSave === controller && controller.presentingViewController == nil {
        self?.failPendingSave("download_picker_failed", "저장 위치 선택기를 열지 못했습니다.")
      }
    }
  }

  // MARK: - 조각으로 읽고 쓰기 — Dolgate 서버를 거치는 AWS 호스트만 쓴다

  @objc(createLocalFolder:resolver:rejecter:)
  func createLocalFolder(
    path: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    onWorker(resolve, reject, "download_write_failed") {
      try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
      return nil
    }
  }

  @objc(writeLocalChunk:offset:base64Chunk:resolver:rejecter:)
  func writeLocalChunk(
    path: String,
    offset: NSNumber,
    base64Chunk: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    onWorker(resolve, reject, "download_write_failed") {
      if !FileManager.default.fileExists(atPath: path) {
        guard FileManager.default.createFile(atPath: path, contents: nil) else {
          throw Self.failure("다운로드 파일을 만들지 못했습니다.")
        }
      }
      let handle = try FileHandle(forWritingTo: URL(fileURLWithPath: path))
      defer { try? handle.close() }
      try handle.seek(toOffset: offset.uint64Value)
      try handle.write(contentsOf: Data(base64Encoded: base64Chunk) ?? Data())
      return nil
    }
  }

  @objc(readLocalChunk:offset:length:resolver:rejecter:)
  func readLocalChunk(
    path: String,
    offset: NSNumber,
    length: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    onWorker(resolve, reject, "upload_read_failed") {
      let handle = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
      defer { try? handle.close() }
      try handle.seek(toOffset: offset.uint64Value)
      let chunk = try handle.read(upToCount: length.intValue) ?? Data()
      return ["base64": chunk.base64EncodedString(), "bytesRead": chunk.count]
    }
  }

  // MARK: - 도우미

  private static func newTransferFolder() throws -> URL {
    let folder = transferRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }

  private static func failure(_ message: String) -> NSError {
    NSError(
      domain: "DolsshFileTransferModule",
      code: 1,
      userInfo: [NSLocalizedDescriptionKey: message]
    )
  }

  private func onWorker(
    _ resolve: @escaping RCTPromiseResolveBlock,
    _ reject: @escaping RCTPromiseRejectBlock,
    _ code: String,
    _ work: @escaping () throws -> Any?
  ) {
    worker.async {
      do {
        resolve(try work())
      } catch {
        reject(code, error.localizedDescription, error)
      }
    }
  }

  private static func topViewController(base: UIViewController? = nil) -> UIViewController? {
    let root = base ?? UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first(where: \.isKeyWindow)?
      .rootViewController

    if let navigationController = root as? UINavigationController {
      return topViewController(base: navigationController.visibleViewController)
    }
    if let tabBarController = root as? UITabBarController {
      return topViewController(base: tabBarController.selectedViewController)
    }
    if let presented = root?.presentedViewController {
      return topViewController(base: presented)
    }
    return root
  }

}
