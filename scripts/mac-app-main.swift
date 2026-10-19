import AppKit
import Darwin
@preconcurrency import WebKit

final class WorkbenchApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var server: Process?
    private var logHandle: FileHandle?
    private var localURL: URL?

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenu()
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "工作台"
        window.minSize = NSSize(width: 960, height: 640)
        window.center()
        webView = WKWebView(frame: window.contentView!.bounds)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        window.contentView = webView
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(webView)
        NSApp.activate(ignoringOtherApps: true)
        showMessage("正在启动工作台…")
        startServer()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) {
        if let server, server.isRunning { server.terminate() }
        try? logHandle?.close()
    }

    private func installMenu() {
        let menu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(NSMenuItem(title: "关于工作台", action: #selector(showAbout), keyEquivalent: ""))
        appMenu.addItem(.separator())
        appMenu.addItem(NSMenuItem(title: "退出工作台", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        appItem.submenu = appMenu
        menu.addItem(appItem)
        let editItem = NSMenuItem(title: "编辑", action: nil, keyEquivalent: "")
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(NSMenuItem(title: "撤销", action: Selector(("undo:")), keyEquivalent: "z"))
        let redo = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redo)
        editMenu.addItem(.separator())
        editMenu.addItem(NSMenuItem(title: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
        editItem.submenu = editMenu
        menu.addItem(editItem)
        NSApp.mainMenu = menu
    }

    @objc private func showAbout() {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleGetInfoString") as? String ?? ""
        let alert = NSAlert()
        alert.messageText = "工作台"
        alert.informativeText = version
        alert.runModal()
    }

    private func showMessage(_ message: String) {
        let safe = message.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        webView.loadHTMLString("<html><meta charset='utf-8'><body style='font:18px system-ui;display:grid;place-items:center;height:90vh;color:#555'>\(safe)</body></html>", baseURL: nil)
    }

    private func logStartup(_ message: String) {
        guard let logHandle else { return }
        let line = "[native \(ISO8601DateFormatter().string(from: Date()))] \(message)\n"
        try? logHandle.write(contentsOf: Data(line.utf8))
    }

    private func availablePort() -> UInt16? {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0 else { return nil }
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let found = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(fd, $0, &length)
            }
        }
        guard found == 0 else { return nil }
        return UInt16(bigEndian: address.sin_port)
    }

    private func startServer() {
        guard let resources = Bundle.main.resourceURL,
              let executable = Bundle.main.executableURL,
              let port = availablePort() else {
            showMessage("无法定位应用资源或本地端口。")
            return
        }
        let appRoot = resources.appendingPathComponent("app", isDirectory: true)
        let node = executable.deletingLastPathComponent().appendingPathComponent("node")
        guard FileManager.default.fileExists(atPath: appRoot.appendingPathComponent("web/dist/index.html").path),
              FileManager.default.isExecutableFile(atPath: node.path) else {
            showMessage("安装包缺少运行资源。")
            return
        }
        let logs = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/ContentWorkbench", isDirectory: true)
        try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        let logURL = logs.appendingPathComponent("startup.log")
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil)
        }
        logHandle = try? FileHandle(forWritingTo: logURL)
        logHandle?.seekToEndOfFile()
        logStartup("launch server port=\(port)")

        let process = Process()
        process.executableURL = node
        process.arguments = ["--import", "tsx", "server/src/index.ts"]
        process.currentDirectoryURL = appRoot
        let sessionToken = UUID().uuidString.replacingOccurrences(of: "-", with: "")
            + UUID().uuidString.replacingOccurrences(of: "-", with: "")
        var environment = ProcessInfo.processInfo.environment
        environment["PORT"] = String(port)
        environment["HOST"] = "127.0.0.1"
        environment["NO_OPEN"] = "1"
        environment["TUYAN_SESSION_TOKEN"] = sessionToken
        environment["NODE_USE_ENV_PROXY"] = "1"
        environment["PATH"] = node.deletingLastPathComponent().path + ":/opt/homebrew/bin:/usr/local/bin:" + (environment["PATH"] ?? "/usr/bin:/bin")
        process.environment = environment
        process.standardOutput = logHandle ?? FileHandle.nullDevice
        process.standardError = logHandle ?? FileHandle.nullDevice
        do {
            try process.run()
            server = process
            localURL = URL(string: "http://127.0.0.1:\(port)/")
            waitUntilReady(attempt: 0, sessionToken: sessionToken)
        } catch {
            showMessage("无法启动本地服务：\(error.localizedDescription)")
        }
    }

    private func waitUntilReady(attempt: Int, sessionToken: String) {
        guard let server, server.isRunning, let localURL else {
            showMessage("本地服务已退出，请查看启动日志。")
            return
        }
        if attempt >= 60 {
            showMessage("本地服务启动超时，请查看启动日志。")
            return
        }
        var request = URLRequest(url: localURL)
        request.timeoutInterval = 2
        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            DispatchQueue.main.async {
                guard let self else { return }
                if let data, let html = String(data: data, encoding: .utf8),
                   (response as? HTTPURLResponse)?.statusCode == 200,
                   html.contains("id=\"root\""), html.contains("/assets/") {
                    self.logStartup("server ready; installing session cookie")
                    self.installSessionCookie(for: localURL, token: sessionToken)
                } else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                        self.waitUntilReady(attempt: attempt + 1, sessionToken: sessionToken)
                    }
                }
            }
        }.resume()
    }

    private func installSessionCookie(for url: URL, token: String) {
        guard let port = url.port else {
            showMessage("无法建立本地会话。")
            return
        }
        let name = "tuyan_session_\(port)"
        let path = "/api/conversations"
        let properties: [HTTPCookiePropertyKey: Any] = [
            .originURL: url,
            .name: name,
            .value: token,
            .path: path,
            .sameSitePolicy: "Strict",
            HTTPCookiePropertyKey("HttpOnly"): "TRUE"
        ]
        guard let cookie = HTTPCookie(properties: properties) else {
            showMessage("无法建立本地会话。")
            return
        }
        let store = webView.configuration.websiteDataStore.httpCookieStore
        store.setCookie(cookie) { [weak self] in
            store.getAllCookies { cookies in
                DispatchQueue.main.async {
                    guard let self else { return }
                    let installed = cookies.contains {
                        $0.name == name && $0.value == token && $0.path == path && $0.isHTTPOnly
                    }
                    guard installed, self.server?.isRunning == true else {
                        self.showMessage("无法建立本地会话，请重新启动工作台。")
                        return
                    }
                    self.logStartup("session cookie installed; loading local page")
                    self.webView.load(URLRequest(url: url))
                }
            }
        }
    }

    private func isLocal(_ url: URL) -> Bool {
        url.scheme == "blob" || (url.host == "127.0.0.1" && url.port == localURL?.port)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        logStartup("provisional navigation failed code=\((error as NSError).code)")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        logStartup("navigation failed code=\((error as NSError).code)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        logStartup("WebContent process terminated")
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.allow); return }
        if navigationAction.shouldPerformDownload { decisionHandler(.download); return }
        if url.scheme == "about" || isLocal(url) { decisionHandler(.allow); return }
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isLocal(url) { webView.load(URLRequest(url: url)) }
            else { NSWorkspace.shared.open(url) }
        }
        return nil
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.url : nil)
        }
    }
}

let application = NSApplication.shared
let delegate = WorkbenchApp()
application.delegate = delegate
application.setActivationPolicy(.regular)
application.run()
