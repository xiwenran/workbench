import AppKit
import Foundation

@main
struct ChatImportHost {
    static func main() {
        // The containing app only hosts the macOS Share Extension. Receiving,
        // folder authorization and handoff all happen in that one extension.
        // There is no polling service and no cross-process private container.
    }
}
