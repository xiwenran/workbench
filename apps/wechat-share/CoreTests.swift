import Foundation

enum TestFailure: Error { case failed(String) }

@main
struct ChatImportCoreTests {
    static func main() throws {
        guard CommandLine.arguments.count == 2 else { throw TestFailure.failed("需要独立测试目录") }
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        var checks = 0
        func require(_ condition: Bool, _ message: String) throws {
            guard condition else { throw TestFailure.failed(message) }
            checks += 1
        }
        func rejected(_ action: () throws -> Void) throws {
            do { try action() } catch { checks += 1; return }
            throw TestFailure.failed("应当明确拒绝该输入")
        }

        let original = root.appendingPathComponent("original.txt")
        try Data("本人：具体解释\n对方：为什么\n".utf8).write(to: original)
        let id = UUID()
        let batch = try ChatImportStorage.createBatch(in: root, id: id)
        let saved = try ChatImportStorage.save(original, index: 1, in: batch)
        let manifest = ChatImportManifest(version: 1, id: id, receivedAt: Date(), files: [saved])
        let files = try ChatImportStorage.verifiedFiles(manifest, in: batch)
        try require(files.count == 1, "原文件未返回")
        try require(try Data(contentsOf: files[0]) == Data(contentsOf: original), "原文改变")
        let prompt = try ChatImportStorage.prompt(for: files, manifest: manifest)
        try require(prompt.contains("--expected-sha256") && prompt.contains(saved.sha256), "接收摘要没有传递")
        try require(prompt.contains("$wechat-chat-analysis"), "没有指向 Skill")

        try rejected { _ = try ChatImportStorage.createBatch(in: root, id: id) }
        let other = root.appendingPathComponent("other", isDirectory: true)
        try FileManager.default.createDirectory(at: other, withIntermediateDirectories: false)
        let linkRoot = root.appendingPathComponent("link-root")
        try FileManager.default.createSymbolicLink(at: linkRoot, withDestinationURL: other)
        try rejected { _ = try ChatImportStorage.createBatch(in: linkRoot, id: UUID()) }
        try require(try FileManager.default.contentsOfDirectory(atPath: other.path).isEmpty, "链接目标被写入")

        let linkedFile = root.appendingPathComponent("linked.txt")
        try FileManager.default.createSymbolicLink(at: linkedFile, withDestinationURL: original)
        try rejected { _ = try ChatImportStorage.save(linkedFile, index: 2, in: batch) }
        let addressRepresentation = root.appendingPathComponent("Document")
        try Data("file:///not-a-real-export.zip".utf8).write(to: addressRepresentation)
        try rejected { _ = try ChatImportStorage.save(addressRepresentation, index: 2, in: batch) }

        let providerTemporaryFile = root.appendingPathComponent("provider-document")
        try Data("file representation text".utf8).write(to: providerTemporaryFile)
        let represented = try ChatImportStorage.save(providerTemporaryFile, index: 2, in: batch,
                                                    extensionHint: "txt", originalName: "记录.txt")
        try require(represented.name == "input-002.txt", "真实内容表示未保留格式")

        let escaped = ChatImportFile(name: "../outside.txt", originalName: "outside", bytes: 1, sha256: "0")
        try rejected { _ = try ChatImportStorage.verifiedFiles(
            ChatImportManifest(version: 1, id: id, receivedAt: Date(), files: [escaped]), in: batch) }
        try Data("changed text".utf8).write(to: files[0])
        try rejected { _ = try ChatImportStorage.verifiedFiles(manifest, in: batch) }
        print("native core checks passed: \(checks)")
    }
}
