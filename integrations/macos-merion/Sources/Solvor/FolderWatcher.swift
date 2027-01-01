// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import Foundation
import MerionKit

/// Watches folders with a DispatchSource on each directory and reports a matching file once it has stopped growing.
final class FolderWatcher: @unchecked Sendable {
    var onFile: ((FolderRule, URL) -> Void)?
    private var sources: [UUID: DispatchSourceFileSystemObject] = [:]
    private var rules: [UUID: FolderRule] = [:]
    private let queue = DispatchQueue(label: "dev.zyvor.solvor.watch")
    private var pending: Set<String> = []

    func update(rules newRules: [FolderRule]) {
        queue.async { [self] in
            for (_, s) in sources { s.cancel() }
            sources = [:]; rules = [:]
            for r in newRules where r.enabled {
                rules[r.id] = r
                let fd = open(r.folder.path, O_EVTONLY)
                guard fd >= 0 else { continue }
                let src = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .extend, .rename], queue: queue)
                src.setEventHandler { [weak self] in self?.scan(r) }
                src.setCancelHandler { close(fd) }
                src.resume()
                sources[r.id] = src
                scan(r)   // files already there when the rule starts; the seen-set keeps each content to one run
            }
        }
    }

    private func scan(_ rule: FolderRule) {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: rule.folder.path) else { return }
        for name in names where rule.matches(filename: name) {
            let url = rule.folder.appendingPathComponent(name)
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else { continue }
            let key = "\(rule.id)/\(name)"
            guard pending.insert(key).inserted else { continue }
            settle(url) { [weak self] stable in
                self?.pending.remove(key)
                if stable { self?.onFile?(rule, url) }
            }
        }
    }

    /// A file that is still being copied changes size; wait, for as long as it takes, until it holds still for a second.
    /// An empty or vanished file is given up on.
    private func settle(_ url: URL, then done: @escaping (_ stable: Bool) -> Void) {
        func size() -> Int { (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? -1 }
        func tick(_ last: Int, _ idle: Int) {
            queue.asyncAfter(deadline: .now() + 1) {
                let now = size()
                if now < 0 { done(false) }
                else if now == last && now > 0 { done(true) }
                else if now == 0 && idle >= 30 { done(false) }
                else { tick(now, now == 0 ? idle + 1 : 0) }
            }
        }
        tick(size(), 0)
    }
}
