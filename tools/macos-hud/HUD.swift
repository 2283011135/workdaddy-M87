// WorkDaddy macOS 悬浮挂件：透明浮窗承载本地面板页，贴 WorkBuddy 窗口右侧滑出，不依赖调试端口。
import AppKit
import WebKit
import Darwin

struct HudConfig {
  var url = ""
  var profile = ""
  var dataDir = ""
  var workbuddyBundle = "com.tencent.workbuddy.mac"
}

func parseConfig() -> HudConfig {
  var cfg = HudConfig()
  let args = CommandLine.arguments
  var i = 1
  while i < args.count {
    let key = args[i]
    let value = i + 1 < args.count ? args[i + 1] : ""
    switch key {
    case "--url": cfg.url = value; i += 2
    case "--profile": cfg.profile = value; i += 2
    case "--data-dir": cfg.dataDir = value; i += 2
    case "--bundle-id": cfg.workbuddyBundle = value; i += 2
    default: i += 1
    }
  }
  return cfg
}

var CONFIG = parseConfig()
let PANEL_W: CGFloat = 600
let PANEL_TOP_GAP: CGFloat = 56
let PANEL_SIDE_GAP: CGFloat = 8
let PANEL_BOTTOM_GAP: CGFloat = 14
let HOT_W: CGFloat = 30
let HOT_BOTTOM: CGFloat = 24
let HOT_H: CGFloat = 200
let HIDE_DELAY: TimeInterval = 0.35
let LAUNCH_SHOW_SECONDS: TimeInterval = 3.5
let HUD_BUNDLE_ID = "local.workdaddy.hud"
let SHOW_NOTIFICATION = "local.workdaddy.hud.show" + (CONFIG.profile.isEmpty ? "" : "." + CONFIG.profile)

func hudLog(_ message: String) {
  let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(message)\n"
  let dir = CONFIG.dataDir.isEmpty
    ? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/WorkDaddy")
    : URL(fileURLWithPath: CONFIG.dataDir)
  try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  let file = dir.appendingPathComponent("hud.log")
  if let handle = try? FileHandle(forWritingTo: file) {
    handle.seekToEndOfFile()
    if let data = line.data(using: .utf8) { handle.write(data) }
    try? handle.close()
  } else {
    try? line.write(to: file, atomically: true, encoding: .utf8)
  }
}

// 透明边框窗口：允许成为 key 窗口以接收点击与输入。
final class PanelWindow: NSWindow {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

// 右侧细边条视图：常显半透明渐变提示，鼠标悬停可唤出面板。
final class HandleView: NSView {
  override func draw(_ dirtyRect: NSRect) {
    guard let ctx = NSGraphicsContext.current?.cgContext else { return }
    let r = bounds.insetBy(dx: 0, dy: 2)
    let path = CGPath(roundedRect: r, cornerWidth: 3, cornerHeight: 3, transform: nil)
    ctx.addPath(path)
    ctx.clip()
    // 翡翠绿边条：与右上角淡蓝的 MemorySafe 挂件区分。
    let colors = [
      NSColor(calibratedRed: 0.42, green: 0.88, blue: 0.68, alpha: 0.62).cgColor,
      NSColor(calibratedRed: 0.06, green: 0.64, blue: 0.50, alpha: 0.92).cgColor
    ] as CFArray
    guard let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1]) else { return }
    ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: bounds.maxY), end: CGPoint(x: 0, y: bounds.minY), options: [])
  }
}

// 主控制器：轮询鼠标与 WorkBuddy 窗口位置，控制面板显隐、跟随与置顶。
final class HUDController: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler {
  var window: PanelWindow!
  var handleWindow: NSWindow!
  var webView: WKWebView!
  var timer: Timer?
  var hideAt: Date?
  var pinned = false
  var maximized = false
  var launchShowUntil = Date.distantPast
  var loadFailed = false
  var nextReloadAt = Date.distantPast
  var lastFrame: CGRect = .zero
  var loadedBuildId = ""
  var lastBuildCheck = Date.distantPast

  // 启动时抢占单实例锁，防止多开重复悬浮窗；已有实例时通知它弹出面板。
  func acquireLock() -> Bool {
    let dir = CONFIG.dataDir.isEmpty
      ? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/WorkDaddy")
      : URL(fileURLWithPath: CONFIG.dataDir)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let name = "hud-" + (CONFIG.profile.isEmpty ? "default" : CONFIG.profile) + ".lock"
    let path = dir.appendingPathComponent(name).path
    let fd = open(path, O_CREAT | O_RDWR, 0o600)
    if fd < 0 { return true }
    if flock(fd, LOCK_EX | LOCK_NB) != 0 { return false }
    return true
  }

  // 注入页面窗口动作桥：标题栏图钉/最小化/最大化/关闭按钮走原生消息，返回 Promise 结果。
  func installBridge() {
    let bridge = """
    (function(){
      var seq = 0, pending = {};
      window.__wddHudReply = function(id, payload){
        var done = pending[id];
        if (done) { delete pending[id]; done(payload); }
      };
      window.wddWindowAction = function(action){
        return new Promise(function(resolve){
          var id = ++seq;
          pending[id] = resolve;
          try { window.webkit.messageHandlers.wddHud.postMessage({ id: id, action: String(action) }); }
          catch (e) { delete pending[id]; resolve(null); }
        });
      };
    })();
    """
    webView.configuration.userContentController.addUserScript(WKUserScript(source: bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    let css = """
    (function(){
      var style = document.createElement('style');
      style.textContent = 'html{background:transparent!important}body{border-radius:14px!important;overflow:hidden!important}html.wdd-native-titlebar #wdd-resize-handles{display:none!important}';
      (document.head || document.documentElement).appendChild(style);
    })();
    """
    webView.configuration.userContentController.addUserScript(WKUserScript(source: css, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    webView.configuration.userContentController.add(self, name: "wddHud")
  }

  // 初始化透明面板与本地页面，并启动 120ms 轮询。
  func applicationDidFinishLaunching(_ notification: Notification) {
    if CONFIG.url.isEmpty {
      hudLog("缺少 --url 参数")
      exit(2)
    }
    if !acquireLock() {
      DistributedNotificationCenter.default().postNotificationName(Notification.Name(SHOW_NOTIFICATION), object: nil, userInfo: nil, deliverImmediately: true)
      exit(0)
    }
    NSApp.setActivationPolicy(.accessory)
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .default()
    webView = WKWebView(frame: .zero, configuration: cfg)
    webView.navigationDelegate = self
    webView.setValue(false, forKey: "drawsBackground")
    webView.autoresizingMask = [.width, .height]
    webView.wantsLayer = true
    webView.layer?.cornerRadius = 14
    webView.layer?.masksToBounds = true
    installBridge()

    window = PanelWindow(contentRect: CGRect(x: 0, y: 0, width: PANEL_W, height: 620), styleMask: [.borderless], backing: .buffered, defer: false)
    window.isOpaque = false
    window.backgroundColor = .clear
    window.level = .floating
    window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    window.hasShadow = true
    window.hidesOnDeactivate = false
    window.isReleasedWhenClosed = false
    window.contentView = webView
    window.orderOut(nil)

    handleWindow = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 8, height: 64), styleMask: [.borderless], backing: .buffered, defer: false)
    handleWindow.isOpaque = false
    handleWindow.backgroundColor = .clear
    handleWindow.level = .floating
    handleWindow.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    handleWindow.hasShadow = false
    handleWindow.ignoresMouseEvents = true
    handleWindow.isReleasedWhenClosed = false
    handleWindow.contentView = HandleView(frame: CGRect(x: 0, y: 0, width: 8, height: 64))
    handleWindow.orderOut(nil)

    DistributedNotificationCenter.default().addObserver(forName: Notification.Name(SHOW_NOTIFICATION), object: nil, queue: .main) { [weak self] _ in
      self?.launchShowUntil = Date().addingTimeInterval(LAUNCH_SHOW_SECONDS)
      NSApp.activate(ignoringOtherApps: true)
    }

    loadPanel()
    launchShowUntil = Date().addingTimeInterval(LAUNCH_SHOW_SECONDS)
    NSApp.activate(ignoringOtherApps: true)
    let t = Timer(timeInterval: 0.12, repeats: true) { [weak self] _ in self?.tick() }
    RunLoop.main.add(t, forMode: .common)
    timer = t
    hudLog("started profile=\(CONFIG.profile) url=\(CONFIG.url)")
  }

  // 加载本地守护进程提供的面板页，失败时稍后重试。
  func loadPanel() {
    guard let url = URL(string: CONFIG.url) else { return }
    loadFailed = false
    nextReloadAt = Date().addingTimeInterval(2.0)
    webView.load(URLRequest(url: url))
  }

  // 每 10 秒核对 daemon 构建号，升级重启后自动重载面板页，避免挂件停留在旧版页面。
  func checkDaemonBuild(_ now: Date) {
    if now.timeIntervalSince(lastBuildCheck) < 10 { return }
    lastBuildCheck = now
    guard let url = URL(string: CONFIG.url), let scheme = url.scheme, let host = url.host else { return }
    let port = url.port ?? 80
    guard let statusURL = URL(string: "\(scheme)://\(host):\(port)/api/status") else { return }
    var req = URLRequest(url: statusURL)
    req.timeoutInterval = 2
    URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
      guard let data = data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let buildId = obj["buildId"] as? String, !buildId.isEmpty else { return }
      DispatchQueue.main.async {
        guard let self = self else { return }
        if self.loadedBuildId.isEmpty { self.loadedBuildId = buildId; return }
        if buildId != self.loadedBuildId {
          self.loadedBuildId = buildId
          self.reloadWithFreshTicket()
        }
      }
    }.resume()
  }

  // 升级后重载面板页：优先读取最新 panel ticket，避免旧 ticket 失效。
  func reloadWithFreshTicket() {
    let dir = CONFIG.dataDir.isEmpty
      ? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/WorkDaddy")
      : URL(fileURLWithPath: CONFIG.dataDir)
    let ticketFile = dir.appendingPathComponent(".panel-ticket")
    if let raw = try? String(contentsOf: ticketFile, encoding: .utf8) {
      let ticket = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if !ticket.isEmpty, let old = URL(string: CONFIG.url), let scheme = old.scheme, let host = old.host {
        CONFIG.url = "\(scheme)://\(host):\(old.port ?? 80)/panel?window=1&ticket=\(ticket)"
      }
    }
    hudLog("daemon build changed -> reload build=\(loadedBuildId)")
    loadPanel()
  }

  // 页面加载失败标记，轮询时自动重载。
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { loadFailed = true }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { loadFailed = true }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loadFailed = false }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { loadPanel() }

  // 外部链接交给系统浏览器，面板内只保留本地页面。
  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if let url = navigationAction.request.url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
      let host = url.host ?? ""
      if host != "127.0.0.1" && host != "localhost" {
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
        return
      }
    }
    decisionHandler(.allow)
  }

  // 标题栏按钮与状态查询：置顶切换、最小化到边缘、最大化切换、关闭、拖动与状态。
  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
    let id = body["id"] ?? 0
    switch action {
    case "pin-toggle":
      pinned.toggle()
      if pinned { launchShowUntil = Date.distantPast; hideAt = nil }
      reply(id, ["pinned": pinned])
      eval("window.__wddSetWindowPinned && window.__wddSetWindowPinned(\(pinned ? "true" : "false"))")
    case "maximize-toggle":
      maximized.toggle()
      reply(id, ["maximized": maximized])
    case "minimize", "close":
      pinned = false
      maximized = false
      launchShowUntil = Date.distantPast
      hide()
      reply(id, ["pinned": false, "ok": true])
      eval("window.__wddSetWindowPinned && window.__wddSetWindowPinned(false); window.__wddSetWindowMaximized && window.__wddSetWindowMaximized(false)")
    case "state":
      reply(id, ["pinned": pinned, "maximized": maximized])
    default:
      reply(id, ["ok": true])
    }
  }

  // 把动作结果回传给页面里等待的 Promise。
  func reply(_ id: Any, _ payload: Any?) {
    let idText: String
    if let n = id as? NSNumber { idText = n.stringValue } else { idText = "0" }
    var json = "null"
    if let p = payload, JSONSerialization.isValidJSONObject(p), let data = try? JSONSerialization.data(withJSONObject: p), let s = String(data: data, encoding: .utf8) {
      json = s
    }
    eval("window.__wddHudReply && window.__wddHudReply(\(idText), \(json))")
  }

  func eval(_ script: String) {
    DispatchQueue.main.async { [weak self] in self?.webView.evaluateJavaScript(script, completionHandler: nil) }
  }

  // 查找运行中的 WorkBuddy 进程 pid。
  func workBuddyPid() -> pid_t? {
    NSWorkspace.shared.runningApplications.first { $0.bundleIdentifier == CONFIG.workbuddyBundle }?.processIdentifier
  }

  // 读取 WorkBuddy 主窗口在 AppKit 坐标下的位置与大小。
  func workBuddyWindow(_ pid: pid_t) -> CGRect? {
    let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return nil }
    let mainH = CGDisplayBounds(CGMainDisplayID()).height
    var best: CGRect?
    for info in list {
      guard let owner = info[kCGWindowOwnerPID as String] as? pid_t, owner == pid else { continue }
      guard let layer = info[kCGWindowLayer as String] as? Int, layer == 0 else { continue }
      guard let b = info[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b) else { continue }
      if r.width < 600 || r.height < 400 { continue }
      let appkit = CGRect(x: r.minX, y: mainH - r.maxY, width: r.width, height: r.height)
      if best == nil || appkit.width * appkit.height > best!.width * best!.height { best = appkit }
    }
    return best
  }

  // 右下角热区：WorkBuddy 窗口右下边缘窄条，避开右上角的 MemorySafe 挂件。
  func hotRect(_ win: CGRect) -> CGRect {
    return CGRect(x: win.maxX - HOT_W, y: win.minY + HOT_BOTTOM, width: HOT_W, height: HOT_H)
  }

  // 面板位置：贴 WorkBuddy 窗口右侧，最大化时居中铺开。
  func panelFrame(_ win: CGRect, maximized: Bool) -> CGRect {
    if maximized {
      let w = max(PANEL_W, win.width - 48)
      let h = max(420, win.height - 40)
      return CGRect(x: win.midX - w / 2, y: win.midY - h / 2, width: w, height: h)
    }
    let w = min(PANEL_W, max(360, win.width - 24))
    let avail = max(320, win.height - PANEL_TOP_GAP - PANEL_BOTTOM_GAP)
    let h = min(760, avail)
    let x = win.maxX - w - PANEL_SIDE_GAP
    return CGRect(x: x, y: win.minY + PANEL_BOTTOM_GAP, width: w, height: h)
  }

  // 显示面板并同步位置，页面加载失败时重载。
  func show(_ frame: CGRect) {
    if abs(frame.minX - lastFrame.minX) > 1 || abs(frame.minY - lastFrame.minY) > 1 || abs(frame.width - lastFrame.width) > 1 || abs(frame.height - lastFrame.height) > 1 {
      window.setFrame(frame, display: true)
      lastFrame = frame
    }
    if !window.isVisible {
      if loadFailed && Date() >= nextReloadAt { loadPanel() }
      window.orderFrontRegardless()
    }
  }

  // 隐藏面板窗口，不销毁页面保持状态。
  func hide() {
    hideAt = nil
    if window.isVisible { window.orderOut(nil) }
  }

  // 显示或隐藏右侧细边条提示，面板展开时让位。
  func syncHandle(_ wb: CGRect, visible: Bool, panelOpen: Bool) {
    if visible && !panelOpen {
      let f = CGRect(x: wb.maxX - 8, y: wb.minY + HOT_BOTTOM + HOT_H / 2 - 32, width: 8, height: 64)
      if handleWindow.frame != f { handleWindow.setFrame(f, display: true) }
      if !handleWindow.isVisible { handleWindow.orderFrontRegardless() }
    } else if handleWindow.isVisible {
      handleWindow.orderOut(nil)
    }
  }

  // 主循环：窗口跟随、热区悬停判定、自动隐藏与页面重载。
  func tick() {
    let now = Date()
    checkDaemonBuild(now)
    guard let pid = workBuddyPid(), let wb = workBuddyWindow(pid) else {
      if pinned && window.isVisible { return }
      hide()
      if handleWindow.isVisible { handleWindow.orderOut(nil) }
      return
    }
    let front = NSWorkspace.shared.frontmostApplication
    let own = Bundle.main.bundleIdentifier ?? HUD_BUNDLE_ID
    let frontOK = front?.bundleIdentifier == CONFIG.workbuddyBundle || front?.bundleIdentifier == own
    let frame = panelFrame(wb, maximized: maximized)
    if pinned {
      show(frame)
      syncHandle(wb, visible: false, panelOpen: true)
      return
    }
    if !frontOK {
      hide()
      if handleWindow.isVisible { handleWindow.orderOut(nil) }
      return
    }
    let cursor = NSEvent.mouseLocation
    let visible = window.isVisible
    let insidePanel = visible && frame.insetBy(dx: -6, dy: -6).contains(cursor)
    let inHot = hotRect(wb).contains(cursor)
    if inHot || insidePanel || now < launchShowUntil {
      hideAt = nil
      show(frame)
      syncHandle(wb, visible: false, panelOpen: true)
      return
    }
    if !visible {
      hideAt = nil
      syncHandle(wb, visible: true, panelOpen: false)
      if loadFailed && now >= nextReloadAt { loadPanel() }
      return
    }
    syncHandle(wb, visible: false, panelOpen: true)
    if let at = hideAt {
      if now >= at { hide(); syncHandle(wb, visible: true, panelOpen: false) }
    } else {
      hideAt = now.addingTimeInterval(HIDE_DELAY)
    }
  }
}

let app = NSApplication.shared
let controller = HUDController()
app.delegate = controller
app.run()
