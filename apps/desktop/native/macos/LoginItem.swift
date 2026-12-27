// SPDX-License-Identifier: MPL-2.0
import Foundation
import ServiceManagement

// A login loads one user-owned Aqua job. The exact executable and argument
// are separate plist strings, so paths never pass through a shell or through
// Launch Services' choice between different installed copies of the app.
struct LoginItem {
    enum State: String { case on, off, stale, approval, unsupported, error }
    enum Launch { case proceed, silentExit, installFirst, alreadyOpen, checkLocation, checkStatus }
    static let label = "local.mouseroam.desktop.login"
    static let argument = "--login-item"
    let executable: String
    let store: LoginItemStore

    static func current() -> LoginItem? {
        guard Bundle.main.bundleIdentifier == "local.mouseroam.desktop",
              let binary = Bundle.main.executableURL,
              binary.path == Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/MouseRoam").path,
              !binary.path.contains("/AppTranslocation/"),
              FileManager.default.isExecutableFile(atPath: binary.path) else { return nil }
        let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents")
        return LoginItem(executable: binary.path, store: UserLoginItemStore(directory: folder))
    }

    static func accepts(_ signal: String, page: URL?, port: UInt16) -> Bool {
        guard let page, page.scheme == "http", page.host == "127.0.0.1",
              page.port == Int(port), page.path == "/", page.query == nil,
              page.user == nil, page.password == nil else { return false }
        if signal == "login-get" { return true }
        return page.fragment == "general" && (signal == "login-on" || signal == "login-off")
    }

    private func job(_ path: String) -> [String: Any] {
        ["Label": Self.label, "ProgramArguments": [path, Self.argument],
         "LimitLoadToSessionType": "Aqua", "RunAtLoad": true]
    }

    private func ownedPath(_ data: Data) throws -> String? {
        let value = try PropertyListSerialization.propertyList(from: data, format: nil)
        // Refuse to modify any other job, including a file with our label
        // but additional arguments, keys or environment overrides.
        guard let plist = value as? NSDictionary,
              let args = plist["ProgramArguments"] as? [String],
              let path = args.first, path.hasPrefix("/"), path.hasSuffix(".app/Contents/MacOS/MouseRoam"),
              let flag = plist["RunAtLoad"] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(),
              plist.isEqual(to: job(path)) else { return nil }
        return path
    }

    private func state(_ data: Data?) throws -> State {
        guard let data else { return .off }
        guard let path = try ownedPath(data) else { return .error }
        if path != executable { return .stale }
        return store.requiresApproval() ? .approval : .on
    }

    // Use the snapshot we checked. Reissuing "login-on" here could recreate
    // a job the user disabled between the initial read and the upgrade.
    private func updatePath(_ previous: Data?) throws -> State {
        let data = try PropertyListSerialization.data(fromPropertyList: job(executable), format: .xml, options: 0)
        try store.replace(previous, with: data)
        let after = try state(store.read())
        return after == .on || after == .approval ? after : .error
    }

    // Only a manual launch of the installed desktop app can adopt a ZIP
    // registration. Never resolve, execute or inspect the saved executable.
    static func prepareLaunch(automatic: Bool, bundle: String, home: String, readOnly: Bool,
                              anotherRunning: Bool, item: LoginItem?) -> Launch {
        if readOnly || bundle.contains("/AppTranslocation/") { return automatic ? .silentExit : .installFirst }
        if anotherRunning { return automatic ? .silentExit : .alreadyOpen }
        if automatic { return item?.request("login-get") == .on ? .proceed : .silentExit }

        let location = "/Applications/MouseRoam.app"
        guard bundle == location || bundle == home + location,
              let item, item.executable == bundle + "/Contents/MacOS/MouseRoam" else { return .proceed }
        do {
            guard let old = try item.store.read() else { return .proceed }
            guard let path = try item.ownedPath(old) else { return .checkStatus }
            if path == item.executable { return .proceed }
            guard path.hasSuffix("/MouseRoam.app/Contents/MacOS/MouseRoam"),
                  !path.contains("//"), !path.contains("/../"), !path.contains("/./"),
                  path.rangeOfCharacter(from: .controlCharacters) == nil,
                  !item.store.requiresApproval() else { return .checkLocation }
            return try item.updatePath(old) == .on ? .proceed : .checkStatus
        } catch { return .checkStatus }
    }

    func request(_ signal: String) -> State {
        do {
            let old = try store.read()
            let before = try state(old)
            switch signal {
            case "login-get": return before
            case "login-on" where before == .off || before == .stale:
                return try updatePath(old)
            case "login-off" where before == .on || before == .approval || before == .stale:
                try store.replace(old, with: nil)
                return try store.read() == nil ? .off : .error
            case "login-on", "login-off": return before
            default: return .error
            }
        } catch { return .error }
    }
}

protocol LoginItemStore {
    func read() throws -> Data?
    func replace(_ previous: Data?, with next: Data?) throws
    func requiresApproval() -> Bool
}

struct UserLoginItemStore: LoginItemStore {
    let directory: URL
    private var file: URL { directory.appendingPathComponent(LoginItem.label + ".plist") }
    private enum Failure: Error { case unsafeLocation, changed }

    private func canonical(_ url: URL) -> Bool {
        guard let result = realpath(url.path, nil) else { return false }
        defer { free(result) }
        return String(cString: result) == url.path
    }

    func requiresApproval() -> Bool {
        if #available(macOS 13, *) {
            return SMAppService.statusForLegacyPlist(at: file) == .requiresApproval
        }
        return false
    }

    // A read, including the default-off check, must never create anything.
    private func directoryExists() throws -> Bool {
        var info = stat()
        guard lstat(directory.path, &info) == 0 else {
            if errno == ENOENT { return false }
            throw Failure.unsafeLocation
        }
        guard info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid(), info.st_mode & 0o022 == 0,
              canonical(directory) else { throw Failure.unsafeLocation }
        return true
    }

    func read() throws -> Data? {
        guard try directoryExists() else { return nil }
        let fd = open(file.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else {
            if errno == ENOENT { return nil }
            throw Failure.unsafeLocation
        }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_nlink == 1, info.st_uid == getuid(), info.st_mode & 0o022 == 0,
              info.st_size > 0, info.st_size < 64 * 1024 else { throw Failure.unsafeLocation }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        guard let data = try handle.read(upToCount: Int(info.st_size)), data.count == info.st_size else {
            throw Failure.changed
        }
        return data
    }

    func replace(_ previous: Data?, with next: Data?) throws {
        if next != nil, try !directoryExists() {
            let parent = directory.deletingLastPathComponent()
            guard canonical(parent) else { throw Failure.unsafeLocation }
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                    attributes: [.posixPermissions: 0o700])
        }
        guard try read() == previous else { throw Failure.changed }
        if let next {
            try next.write(to: file, options: previous == nil ? .withoutOverwriting : .atomic)
        } else if previous != nil {
            // Only the explicit off action for our exact job reaches here.
            guard unlink(file.path) == 0 else { throw Failure.changed }
        }
    }
}
