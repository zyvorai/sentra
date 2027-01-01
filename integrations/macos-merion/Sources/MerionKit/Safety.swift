// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import Foundation

/// Rules about where the token and files may go.
public enum HostSafety {
    /// Scheme, host and port: the token belongs to this and nothing else.
    public static func origin(_ url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return nil }
        return "\(scheme)://\(host):\(url.port ?? (scheme == "https" ? 443 : 80))"
    }

    /// True for plain http to another machine: the token and the files would cross the network unencrypted.
    public static func isCleartextRemote(_ address: String) -> Bool {
        guard let url = URL(string: address.trimmingCharacters(in: .whitespaces)), url.scheme?.lowercased() == "http",
              let host = url.host?.lowercased() else { return false }
        let loopback = host == "localhost" || host.hasSuffix(".localhost") || host == "::1"
            || host.range(of: #"^127(\.\d{1,3}){3}$"#, options: .regularExpression) != nil
        return !loopback
    }
}

/// A redirect to another origin would send the files (and possibly the token) somewhere the person did not choose, so it is not followed.
final class SameOriginRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(Self.allows(from: task.originalRequest?.url, to: request.url) ? request : nil)
    }

    static func allows(from: URL?, to: URL?) -> Bool {
        guard let a = from.flatMap(HostSafety.origin), let b = to.flatMap(HostSafety.origin) else { return false }
        return a == b
    }
}

/// What the person is asked about before a file is uploaded.
public enum UploadCheck {
    public static func findings(for files: [URL], warnMB: Int) -> [String] {
        var out: [String] = []
        for f in files { for s in SecretScan.scan(fileURL: f) { out.append("\(f.lastPathComponent): \(s.kind) (\(s.where_))") } }
        for f in files where ((try? FileManager.default.attributesOfItem(atPath: f.path)[.size] as? Int) ?? 0) > warnMB * 1_048_576 {
            out.append("\(f.lastPathComponent): larger than \(warnMB) MB")
        }
        return out
    }
}

/// Copies Solvor makes of clipboard, email or Shortcuts input. Each lives in its own folder and is removed once its run is over.
public enum WorkFiles {
    public static var root: URL { FileManager.default.temporaryDirectory.appendingPathComponent("solvor-work", isDirectory: true) }

    public static func write(_ data: Data, named name: String) throws -> URL {
        let dir = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let url = dir.appendingPathComponent((name as NSString).lastPathComponent)
        try data.write(to: url, options: .atomic)
        return url
    }

    public static func write(_ text: String, named name: String) throws -> URL { try write(Data(text.utf8), named: name) }

    public static func owns(_ url: URL) -> Bool {
        url.deletingLastPathComponent().deletingLastPathComponent().standardizedFileURL.path == root.standardizedFileURL.path
    }

    /// Removes the file only if Solvor made it; a person's own file is never touched.
    public static func discard(_ url: URL) {
        if owns(url) { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    }

    public static func discardAll() { try? FileManager.default.removeItem(at: root) }
}

public enum ReportPath {
    /// `name.keep.md` beside the file, or `name-2.keep.md` and so on: an existing file is never overwritten.
    public static func unused(beside file: URL) -> URL {
        let dir = file.deletingLastPathComponent(), base = file.deletingPathExtension().lastPathComponent
        var out = dir.appendingPathComponent("\(base).keep.md")
        var n = 2
        while FileManager.default.fileExists(atPath: out.path) { out = dir.appendingPathComponent("\(base)-\(n).keep.md"); n += 1 }
        return out
    }
}

/// Several summaries as one Markdown document, each under its file's name.
public enum Digest {
    public static func markdown(_ parts: [(filename: String, body: String)]) -> String {
        parts.map { "# \($0.filename.replacingOccurrences(of: "\n", with: " "))\n\n\($0.body.trimmingCharacters(in: .whitespacesAndNewlines))\n" }.joined(separator: "\n---\n\n")
    }
}
