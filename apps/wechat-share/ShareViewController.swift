import AppKit
import Foundation
import UniformTypeIdentifiers

@objc(WechatChatShareViewController)
final class WechatChatShareViewController: NSViewController {
    private let label = NSTextField(wrappingLabelWithString: "正在接收手动分享的聊天文件…")
    private var started = false
    private let bookmarkKey = "selectedChatImportFolder"
    private var retryButton: NSButton?
    private var cancelled = false

    override func loadView() {
        view = NSView(frame: NSRect(x: 0, y: 0, width: 380, height: 180))
        label.frame = NSRect(x: 20, y: 70, width: 340, height: 90)
        view.addSubview(label)
        let retry = NSButton(title: "重新选择目录", target: self, action: #selector(retrySelection))
        retry.frame = NSRect(x: 20, y: 20, width: 140, height: 32); retry.isHidden = true
        view.addSubview(retry); retryButton = retry
        let close = NSButton(title: "关闭", target: self, action: #selector(cancelShare))
        close.frame = NSRect(x: 270, y: 20, width: 90, height: 32); view.addSubview(close)
        preferredContentSize = view.frame.size
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        guard !started else { return }
        started = true
        Task { await receive() }
    }

    private func receive() async {
        var scopedFolder: URL?
        var accessed = false
        defer { if accessed { scopedFolder?.stopAccessingSecurityScopedResource() } }
        do {
            let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
            guard !providers.isEmpty, providers.count <= 20 else { throw ChatImportError.invalid("没有收到文件，或本次文件数超过 20。") }
            #if WORKBENCH_SHARE
            guard providers.count == 1 else { throw ChatImportError.invalid("每次请只分享一份聊天记录，以便单独确认本人身份。") }
            #endif
            let root = try await destination()
            scopedFolder = root
            accessed = root.startAccessingSecurityScopedResource()
            #if WORKBENCH_SHARE
            let initialReceiver = try workbenchReceiver(root)
            #endif
            let id = UUID()
            let folder = try ChatImportStorage.createBatch(in: root, id: id)
            var files: [ChatImportFile] = []
            for (index, provider) in providers.enumerated() {
                if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                    let file: ChatImportFile = try await withCheckedThrowingContinuation { continuation in
                        provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, error in
                            do {
                                if let error { throw error }
                                let source: URL?
                                if let value = item as? URL { source = value }
                                else if let value = item as? Data { source = URL(dataRepresentation: value, relativeTo: nil) }
                                else if let value = item as? String { source = URL(string: value) }
                                else { source = nil }
                                guard let source, source.isFileURL else {
                                    throw ChatImportError.invalid("微信提供的文件地址无法读取。")
                                }
                                continuation.resume(returning: try ChatImportStorage.save(source, index: index + 1, in: folder))
                            } catch { continuation.resume(throwing: error) }
                        }
                    }
                    files.append(file)
                    continue
                }
                guard let type = provider.registeredTypeIdentifiers.first(where: {
                    guard let value = UTType($0) else { return false }
                    return value.conforms(to: .zip) || value.conforms(to: .plainText)
                }) else { throw ChatImportError.invalid("分享内容不是 ZIP 或 TXT 文件。") }
                let hint = UTType(type)?.conforms(to: .zip) == true ? "zip" : "txt"
                let originalName = provider.suggestedName
                let file: ChatImportFile = try await withCheckedThrowingContinuation { continuation in
                    provider.loadFileRepresentation(forTypeIdentifier: type) { url, error in
                        do {
                            if let error { throw error }
                            guard let url else { throw ChatImportError.invalid("微信没有提供可读取的文件。") }
                            // The provider's temporary URL expires when this callback returns.
                            let value = try ChatImportStorage.save(url, index: index + 1, in: folder,
                                                                   extensionHint: hint, originalName: originalName)
                            continuation.resume(returning: value)
                        } catch { continuation.resume(throwing: error) }
                    }
                }
                files.append(file)
            }
            let manifest = ChatImportManifest(version: 1, id: id, receivedAt: Date(), files: files)
            guard !cancelled else { throw ChatImportError.invalid("本次分享已关闭") }
            try JSONEncoder().encode(manifest).write(to: folder.appendingPathComponent("manifest.json"), options: .atomic)
            let verified = try ChatImportStorage.verifiedFiles(manifest, in: folder)
            #if WORKBENCH_SHARE
            try await handoffToWorkbench(root: root, folder: folder, expectedActivation: initialReceiver.activation)
            extensionContext?.completeRequest(returningItems: nil)
            return
            #else
            guard let codex = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.openai.codex") else {
                throw ChatImportError.invalid("文件已保存，但没有找到 Codex 桌面端。")
            }
            let prompt = try ChatImportStorage.prompt(for: verified, manifest: manifest)
            NSPasteboard.general.clearContents()
            guard NSPasteboard.general.setString(prompt, forType: .string) else {
                throw ChatImportError.invalid("文件已保存，但无法把读取提示复制到剪贴板。")
            }
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                NSWorkspace.shared.openApplication(at: codex, configuration: .init()) { _, error in
                    if let error { continuation.resume(throwing: error) }
                    else { continuation.resume() }
                }
            }
            let receipt: [String: Any] = ["status": "ready_to_paste", "automatic_paste": false,
                                          "automatic_send": false, "files": files.count]
            try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys])
                .write(to: folder.appendingPathComponent("handoff.json"), options: .atomic)
            extensionContext?.completeRequest(returningItems: nil)
            #endif
        } catch { label.stringValue = "未完成：\(error.localizedDescription)"; retryButton?.isHidden = false }
    }
    @objc private func retrySelection() {
        UserDefaults.standard.removeObject(forKey: bookmarkKey)
        retryButton?.isHidden = true; label.stringValue = "请选择工作台显示的专用接收目录。"
        Task { await receive() }
    }
    @objc private func cancelShare() {
        cancelled = true
        extensionContext?.cancelRequest(withError: ChatImportError.invalid("本次分享已关闭"))
    }

    private func destination() async throws -> URL {
        var selectionMessage = "选择保存手动转发聊天的本地文件夹。此后复用该位置，文件不会自动清理。"
        if let bookmark = UserDefaults.standard.data(forKey: bookmarkKey) {
            do {
                var stale = false
                let url = try URL(resolvingBookmarkData: bookmark, options: .withSecurityScope,
                                  relativeTo: nil, bookmarkDataIsStale: &stale)
                if !stale { return url }
                selectionMessage = "原保存目录的授权已过期，请重新选择本地接收文件夹。"
            } catch {
                selectionMessage = "原保存目录的授权无法恢复，请重新选择本地接收文件夹。"
            }
            label.stringValue = selectionMessage
        }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.message = selectionMessage
        panel.prompt = "用作接收目录"
        guard let window = view.window else {
            throw ChatImportError.invalid("分享窗口尚未准备好，请关闭后重新分享。")
        }
        let response: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
            panel.beginSheetModal(for: window) { continuation.resume(returning: $0) }
        }
        guard response == .OK, let root = panel.url else {
            throw ChatImportError.invalid("接收目录尚未选择，本次未导入。")
        }
        #if WORKBENCH_SHARE
        let access = root.startAccessingSecurityScopedResource()
        defer { if access { root.stopAccessingSecurityScopedResource() } }
        _ = try workbenchReceiver(root)
        #endif
        let bookmark = try root.bookmarkData(options: .withSecurityScope,
                                            includingResourceValuesForKeys: nil, relativeTo: nil)
        UserDefaults.standard.set(bookmark, forKey: bookmarkKey)
        return root
    }

    #if WORKBENCH_SHARE
    private struct Receiver: Decodable { let version: Int; let enabled: Bool; let activation: String; let bundleId: String }
    private func workbenchReceiver(_ root: URL) throws -> Receiver {
        let settingsURL = root.appendingPathComponent("workbench-receiver.json")
        let attributes = try settingsURL.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard attributes.isRegularFile == true, attributes.isSymbolicLink != true,
              let size = attributes.fileSize, size > 0, size < 4096 else {
            throw ChatImportError.invalid("请先在工作台设置中开启微信聊天导入，并选择其显示的接收目录。")
        }
        let receiver = try JSONDecoder().decode(Receiver.self, from: Data(contentsOf: settingsURL))
        guard receiver.version == 1, receiver.enabled, UUID(uuidString: receiver.activation) != nil,
              let targetID = Bundle.main.object(forInfoDictionaryKey: "WorkbenchTargetBundleId") as? String,
              receiver.bundleId == targetID else {
            throw ChatImportError.invalid("工作台聊天导入未开启，请开启后重新分享。")
        }
        return receiver
    }
    private func handoffToWorkbench(root: URL, folder: URL, expectedActivation: String) async throws {
        let receiver = try workbenchReceiver(root)
        guard receiver.activation == expectedActivation else {
            throw ChatImportError.invalid("接收开关已发生变化，本次没有提交分析，请重新分享。")
        }
        guard let target = NSWorkspace.shared.urlForApplication(withBundleIdentifier: receiver.bundleId) else {
            throw ChatImportError.invalid("文件已保存，但未找到工作台桌面应用。")
        }
        // 接收授权只覆盖开启之后的主动分享；最后写入标记后工作台才正式受理。
        let ready: [String: Any] = ["version": 1, "activation": receiver.activation]
        try JSONSerialization.data(withJSONObject: ready).write(to: folder.appendingPathComponent("workbench-ready.json"), options: .atomic)
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.arguments = ["--wechat-import-background"]
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            NSWorkspace.shared.openApplication(at: target, configuration: configuration) { _, error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }
    #endif
}
