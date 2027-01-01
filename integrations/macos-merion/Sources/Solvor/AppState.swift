// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import AppKit
import Foundation
import MerionKit
import SwiftUI
import UserNotifications

/// One run the app is doing or has done in this session.
struct Job: Identifiable {
    enum State { case running, done(RunOutcome), failed(String) }
    let id = UUID()
    let demo: String
    let files: [URL]
    let started = Date()
    var state: State = .running
    var source: String = "manual"   // manual, folder rule, service, shortcut
    var watched: Watched?

    /// A run can be repeated while its files are still there; Solvor's own copies of clipboard and email text are removed after the run.
    var canRunAgain: Bool { files.allSatisfy { !WorkFiles.owns($0) && FileManager.default.fileExists(atPath: $0.path) } }
}

/// What a folder rule asked for, carried with the run it started.
struct Watched: Equatable {
    let rule: UUID
    let hash: String
    let saveBeside: Bool
    let notify: Bool
    var key: String { "\(rule):\(hash)" }
}

@MainActor
final class AppState: ObservableObject {
    static let shared = AppState()

    // Connection. The host and the user id live in `defaults`, so a test can use a scratch suite instead of the app's own.
    let defaults: UserDefaults
    var host: String {
        get { defaults.string(forKey: "host") ?? "" }
        set { objectWillChange.send(); defaults.set(newValue, forKey: "host") }
    }
    var userId: String {
        get { defaults.string(forKey: "userId") ?? "" }
        set { objectWillChange.send(); defaults.set(newValue, forKey: "userId") }
    }
    @Published var connected = false
    @Published var status: MerionStatus?
    @Published var problem: ConnectionProblem?
    var connectionError: String? { problem.map { "\($0.title). \($0.hint)" } }
    /// A `keep://connect` link waiting for the person's yes; nothing is contacted or stored until they give it.
    @Published var pendingLink: ConnectionLink?
    @Published var usage: UsageReport?
    let tokens: TokenStore

    // Data
    @Published var demos: [Demo] = []
    @Published var runs: [Artifact] = []
    @Published var approvals: [Approval] = []
    @Published var jobs: [Job] = []
    @Published var selectedJob: UUID?
    @Published var folderRules: [FolderRule] = [] { didSet { if !loadingRules { saveRules() } } }
    private var loadingRules = false
    @Published var notice: String?
    @Published var pane: Pane? = .home
    @Published var sheet: ActiveSheet?
    /// Set by the menu bar's ask box or the quick-ask panel; `HomeView` sends it through its own `ChatModel` the moment
    /// it appears, then clears it, so a message asked from outside Home behaves exactly like typing it there would.
    @Published var pendingHomeMessage: String?
    @Published var choice: ChoiceRequest?
    @AppStorage("welcomed") var welcomed = false
    @AppStorage("speechLanguage") var speechLanguage = ""   // empty = the Mac's language

    // Settings
    @AppStorage("notify") var notify = true
    @AppStorage("uploadWarnMB") var uploadWarnMB = 20
    @Published var pendingSecretWarning: PendingUpload?

    private var seen = SeenFiles()
    private var poller: Task<Void, Never>?
    private var runTasks: [UUID: Task<Void, Never>] = [:]
    let watcher = FolderWatcher()
    let supportDir: URL
    private let makeClient: (URL, String) throws -> any KeepAPI
    /// Approvals the person has already been told about. It outlives a reconnect, so reconnecting does not notify again.
    private(set) var announcedApprovals = Set<String>()
    var notifier: @MainActor (String, String) -> Void = { Notifier.post(title: $0, body: $1, category: Notifier.approvalCategoryId) }
    /// Seconds between polls while the app is in the background, and while the person is looking at it.
    var pollInterval: UInt64 = 20
    var activePollInterval: UInt64 = 5
    /// This Mac's approval key; a test supplies a software key instead of the Secure Enclave.
    /// It is only ever called off the main thread: reading the key can wait on a Keychain prompt, and the app must not freeze while it does.
    var keyProvider: @Sendable () -> ApprovalKey? = { try? SecureEnclaveKey.loadOrCreate() }
    @Published var device: DeviceState = .unknown
    /// This Mac's public key, known once `refreshDevice` has run. Only the public half is ever held here.
    @Published private(set) var myPublicKey: String?

    enum ActiveSheet: String, Identifiable { case email, voice, welcome, about, menuBarPreview; var id: String { rawValue } }

    /// A choice the person has to make before a run: which use case reads this file.
    struct ChoiceRequest: Identifiable { let id = UUID(); let title: String; let files: [URL]; let options: [Demo]; let source: String }

    struct PendingUpload: Identifiable { let id = UUID(); let demo: String; let files: [URL]; let findings: [String]; let source: String; var watched: Watched? }
    private var warningQueue: [PendingUpload] = []
    /// Watched files being read now, and ones that failed (tried again after the next connect), so neither is started twice.
    private var inFlight: Set<String> = []
    private var failed: Set<String> = []
    /// Files and links opened before the host answered, for example the file that launched the app.
    private var waiting: [(urls: [URL], source: String)] = []

    init(defaults: UserDefaults = .standard, tokens: TokenStore = KeychainTokenStore(), supportDir: URL = AppState.defaultSupportDir,
         makeClient: @escaping (URL, String) throws -> any KeepAPI = { try MerionClient(baseURL: $0, token: $1) }) {
        self.defaults = defaults; self.tokens = tokens; self.supportDir = supportDir; self.makeClient = makeClient
        loadRules(); loadSeen()
        watcher.onFile = { [weak self] rule, file in Task { @MainActor in await self?.handleWatched(rule: rule, file: file) } }
    }

    // MARK: connection

    private var credentials: (URL, String)? {
        var hostString = host
        var token = try? tokens.token()
        #if DEBUG
        // Development only: a debug build may take the host and token from the environment instead of the Keychain.
        if let h = ProcessInfo.processInfo.environment["KEEP_DEV_HOST"], let t = ProcessInfo.processInfo.environment["KEEP_DEV_TOKEN"] { hostString = h; token = t }
        #endif
        guard let url = URL(string: hostString.trimmingCharacters(in: .whitespaces)), let token, !token.isEmpty else { return nil }
        return (url, token)
    }

    /// The host as the app state itself talks to it (a test supplies a stub through `makeClient`).
    var api: (any KeepAPI)? { credentials.flatMap { try? makeClient($0.0, $0.1) } }

    /// The concrete client the views use for chat, goals, memory and decisions.
    var client: MerionClient? { credentials.flatMap { try? MerionClient(baseURL: $0.0, token: $0.1) } }

    func saveConnection(host: String, token: String) async {
        // The token first: if it cannot be saved, the host stays as it was, so an old token is never sent to a new host.
        do { try tokens.save(token) } catch { problem = ConnectionProblem(error); return }
        self.host = host
        await connect()
    }

    func connect() async {
        problem = nil
        guard credentials != nil else {
            connected = false
            problem = URL(string: host.trimmingCharacters(in: .whitespaces)) == nil && !host.isEmpty ? ConnectionProblem(MerionError.badURL) : .missing
            return
        }
        guard let c = api else { connected = false; problem = ConnectionProblem(MerionError.badURL); return }
        do {
            // The list of use cases is what proves the host and the token work (any user token may read it). Two things are optional:
            // /v1/keep/status is an operator route (a user token gets a 403), and whoami only tells us who the token belongs to.
            status = try? await c.status()
            if let me = try? await c.whoami(), let id = me.userId, !id.isEmpty { userId = id }
            demos = try await c.demos()
            connected = true
            await refreshRuns(); await refreshApprovals(); await refreshUsage()
            // Whatever is already waiting is on the screen the person opens; only what arrives later is announced.
            announcedApprovals.formUnion(approvals.map(\.id))
            failed = []
            watcher.update(rules: folderRules)
            startPolling()
            let opened = waiting; waiting = []
            for batch in opened { open(batch.urls, source: batch.source) }
        } catch {
            connected = false; problem = ConnectionProblem(error)
        }
    }

    /// A `keep://connect` link opened from outside is never acted on by itself.
    func offer(link: ConnectionLink) { pendingLink = link }
    func acceptPendingLink() async {
        guard let l = pendingLink else { return }
        pendingLink = nil
        await saveConnection(host: l.host.absoluteString, token: l.token)
    }

    func disconnect() {
        try? tokens.clear(); waiting = []; warningQueue = []; inFlight = []; connected = false; status = nil; demos = []; runs = []; approvals = []; poller?.cancel(); watcher.update(rules: [])
        announcedApprovals = []; device = .unknown; myPublicKey = nil
    }

    // MARK: opened files and links

    /// Files from Finder, the Dock or the Services menu, and `keep://` links. A connect link only asks; a run link and
    /// files wait for the host to answer, so the file that launched the app is not lost.
    func open(_ urls: [URL], source: String = "dock") {
        for url in urls { if let link = ConnectionLink(url: url) { offer(link: link) } }
        let rest = urls.filter { $0.isFileURL || ($0.scheme?.lowercased() == "keep" && $0.host?.lowercased() == "run") }
        guard !rest.isEmpty else { return }
        guard connected else {
            waiting.append((rest, source))
            if api != nil && problem == nil { return }   // connecting; they are handled when the host answers
            notice = "Connect to a Keep host first; Solvor will then read what you opened."
            return
        }
        let files = rest.filter(\.isFileURL)
        if !files.isEmpty { DropRouter.route(files, app: self, source: source) }
        for url in rest where !url.isFileURL { handleRunLink(url) }
    }

    /// `keep://run?usecase=pdf-brief&path=/Users/me/report.pdf`
    private func handleRunLink(_ url: URL) {
        guard let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let id = items.first(where: { $0.name == "usecase" })?.value, let path = items.first(where: { $0.name == "path" })?.value else { return }
        guard demo(id) != nil else { notice = "This host has no use case called \(id)."; return }
        run(demo: id, files: [URL(fileURLWithPath: path)], source: "url")
    }

    // MARK: data

    func refreshRuns() async { if let c = api { runs = ((try? await c.artifacts(limit: 100)) ?? runs) } }
    func refreshUsage() async { if let c = api, !userId.isEmpty { usage = try? await c.usage(userId: userId) } }

    #if DEBUG
    /// Development only: keeps a sample approval on screen so its card can be captured.
    var debugHoldApprovals = false
    #endif

    func refreshApprovals() async {
        #if DEBUG
        if debugHoldApprovals { return }
        #endif
        guard let c = api else { return }
        if !userId.isEmpty, let inbox = try? await c.inbox(userId: userId) { approvals = inbox.pendingApprovals; return }
        approvals = ((try? await c.approvals()) ?? []).filter(\.isPending)
    }

    /// Asks the host which devices it knows for this person and whether this Mac's key is one of them.
    func refreshDevice() async {
        let provide = keyProvider
        guard let publicKey = await Task.detached(operation: { provide()?.publicKeyBase64 }).value else { device = .noKey; return }
        myPublicKey = publicKey
        guard let c = api, !userId.isEmpty, let list = try? await c.devices(userId: userId) else { device = .unknown; return }
        device = .resolve(devices: list, publicKeyBase64: publicKey)
    }

    enum DecisionResult: Equatable { case decided(String), refused(String), failed(String) }

    /// Approves or denies. A decision the host would refuse (no enrolment, or the signing window over) is not sent at all, and the
    /// person is told why; the signature is made on this Mac and covers the exact text the host checks (`ApprovalSigner`).
    func decide(_ a: Approval, _ d: Decision) async -> DecisionResult {
        guard let c = api else { return .failed("Connect to a Keep host first.") }
        var deviceId: String?, signature: String?
        switch ApprovalGate.readiness(for: a, device: device) {
        case .expired: return .refused("The signing window for this approval has passed. Ask the agent to try again.")
        case .needsEnrolment: return .refused("This Mac is not enrolled as an approver yet, so the host would refuse the decision. Enrol it first.")
        case .noKey: return .refused("This Mac has no Secure Enclave key available to Solvor, so it cannot sign a decision.")
        case .ready(let signed):
            if signed {
                let provide = keyProvider
                guard let id = device.deviceId, let signer = await Task.detached(operation: { provide().map { ApprovalSigner(key: $0, deviceId: id) } }).value
                else { return .refused("This Mac's key is not available.") }
                // The signature is made off the main thread, so waiting for the fingerprint does not freeze the app.
                do { signature = try await Task.detached { try signer.signature(for: a, decision: d).signature }.value; deviceId = id }
                catch { return .failed(error.localizedDescription) }
            }
        }
        do {
            try await c.decide(approval: a.id, d, deviceId: deviceId, signature: signature)
        } catch { return .failed(error.localizedDescription) }
        approvals.removeAll { $0.id == a.id }
        await refreshApprovals()
        return .decided("\(d == .approved ? "Approved" : "Denied"): \(ApprovalCard(a).title)")
    }

    /// One poll: refresh, then tell the person about approvals they have not been told about yet.
    func pollApprovals() async {
        await refreshApprovals()
        for a in approvals where !announcedApprovals.contains(a.id) {
            announcedApprovals.insert(a.id)
            if notify { notifier("Approval needed", a.prompt ?? "\(a.kind) \(a.subject ?? "")") }
        }
    }

    private func startPolling() {
        poller?.cancel()
        poller = Task { [weak self] in
            while !Task.isCancelled {
                guard let me = self else { return }
                let interval = NSApp?.isActive == true ? me.activePollInterval : me.pollInterval
                try? await Task.sleep(nanoseconds: interval * 1_000_000_000)
                guard let self, !Task.isCancelled else { return }
                await self.pollApprovals()
            }
        }
    }

    // MARK: running use cases

    func demo(_ id: String) -> Demo? { demos.first { $0.id == id } }

    /// Starts a run, after the secret and size checks. Returns immediately; progress is in `jobs`.
    func run(demo: String, files: [URL], source: String = "manual", skipChecks: Bool = false, watched: Watched? = nil) {
        guard api != nil else {
            notice = "Connect to a Keep host first."; files.forEach(WorkFiles.discard)
            if let watched { inFlight.remove(watched.key) }
            return
        }
        if !skipChecks {
            var findings = UploadCheck.findings(for: files, warnMB: uploadWarnMB)
            // Any web page or app can open a keep:// link, so a link never uploads without a yes.
            if source == "url" { findings.insert("A link asked Solvor to upload \(files.map(\.path).joined(separator: ", ")) to \(URL(string: host)?.host ?? "your host").", at: 0) }
            if !findings.isEmpty { ask(PendingUpload(demo: demo, files: files, findings: findings, source: source, watched: watched)); return }
        }
        var job = Job(demo: demo, files: files); job.source = source; job.watched = watched
        jobs.insert(job, at: 0); selectedJob = job.id
        let id = job.id, limit = self.demo(demo)?.maxBytes
        runTasks[id] = Task { [weak self] in
            guard let self else { return }
            guard let c = self.api else { self.runTasks[id] = nil; self.finish(id, .failed("Not connected to a host.")); return }
            do {
                let outcome = try await c.run(demo: demo, files: files, maxBytes: limit)
                self.runTasks[id] = nil
                self.finish(id, .done(outcome))
                if watched?.saveBeside == true, let file = files.first { await self.saveReport(outcome, beside: file, client: c) }
                await self.refreshRuns(); await self.refreshUsage()
            } catch {
                self.runTasks[id] = nil
                guard !Task.isCancelled else { return }   // cancelJob already set the "Cancelled" state
                self.finish(id, .failed(error.localizedDescription))
            }
        }
    }

    /// Stops a running job. The host may still finish the cell it already started; Solvor just stops waiting for it.
    func cancelJob(_ id: UUID) {
        guard let task = runTasks[id] else { return }
        task.cancel(); runTasks[id] = nil
        finish(id, .failed("Cancelled"))
    }

    /// Runs the same files again. The files are checked again, because they may have changed since the last run.
    func retry(_ job: Job) {
        guard job.canRunAgain else { return }
        var watched: Watched?
        if case .failed = job.state, let w = job.watched, inFlight.insert(w.key).inserted { watched = w; failed.remove(w.key) }
        // The click is the person's own yes, so a repeated link run does not ask the link's question again.
        run(demo: job.demo, files: job.files, source: job.source == "url" ? "manual" : job.source, watched: watched)
    }

    // MARK: the question before an upload

    private func ask(_ upload: PendingUpload) {
        if pendingSecretWarning == nil { pendingSecretWarning = upload } else { warningQueue.append(upload) }
    }

    /// Shows the next question once the alert on screen has gone.
    private func nextWarning() {
        pendingSecretWarning = nil
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 400_000_000)
            guard let self, self.pendingSecretWarning == nil, !self.warningQueue.isEmpty else { return }
            self.pendingSecretWarning = self.warningQueue.removeFirst()
        }
    }

    func confirmPending() {
        guard let p = pendingSecretWarning else { return }
        nextWarning()
        run(demo: p.demo, files: p.files, source: p.source, skipChecks: true, watched: p.watched)
    }

    func cancelPending() {
        guard let p = pendingSecretWarning else { return }
        nextWarning()
        p.files.forEach(WorkFiles.discard)
        if let w = p.watched { inFlight.remove(w.key); seen.insert(rule: w.rule, hash: w.hash); saveSeen() }   // a no is remembered
    }

    private func finish(_ id: UUID, _ state: Job.State) {
        guard let i = jobs.firstIndex(where: { $0.id == id }) else { return }
        jobs[i].state = state
        jobs[i].files.forEach(WorkFiles.discard)
        if let w = jobs[i].watched {
            inFlight.remove(w.key)
            // Only a file that was read counts as seen; a failed one is tried again after the next connect.
            if case .done(let o) = state, o.items.allSatisfy(\.ok) { seen.insert(rule: w.rule, hash: w.hash); saveSeen() } else { failed.insert(w.key) }
        }
        if notify && (jobs[i].watched?.notify ?? true) {
            switch state {
            case .done(let o): notifier("Keep: \(jobs[i].demo)", "\(o.items.filter(\.ok).count) of \(o.items.count) done, " + (o.isSimulated ? "simulated, not sealed" : "\(o.egressConnects) outbound connections"))
            case .failed(let m): notifier("Keep: run failed", m)
            case .running: break
            }
        }
    }
    private func saveReport(_ outcome: RunOutcome, beside file: URL, client: any KeepAPI) async {
        guard let refs = outcome.items.first?.result?.artifacts,
              let ref = refs.first(where: { $0.title.hasSuffix(".md") }) ?? refs.first else { return }
        do {
            let art = try await client.artifact(id: ref.id)
            try art.body.write(to: ReportPath.unused(beside: file), atomically: true, encoding: .utf8)
        } catch { notice = "The summary of \(file.lastPathComponent) could not be saved beside it: \(error.localizedDescription)" }
    }

    // MARK: watched folders

    private var rulesURL: URL { supportDir.appendingPathComponent("folder-rules.json") }
    private var seenURL: URL { supportDir.appendingPathComponent("seen.json") }
    nonisolated static var defaultSupportDir: URL {
        let d = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Solvor")
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true); return d
    }
    /// Reading the rules must not write them back: that rewrote the file on every launch, and replaced one that could not be decoded with `[]`.
    private func loadRules() { loadingRules = true; defer { loadingRules = false }; folderRules = (try? JSONDecoder().decode([FolderRule].self, from: Data(contentsOf: rulesURL))) ?? [] }
    private func saveRules() { try? FileManager.default.createDirectory(at: supportDir, withIntermediateDirectories: true); try? JSONEncoder().encode(folderRules).write(to: rulesURL); watcher.update(rules: connected ? folderRules : []) }
    private func loadSeen() { seen = (try? JSONDecoder().decode(SeenFiles.self, from: Data(contentsOf: seenURL))) ?? SeenFiles() }
    private func saveSeen() { try? FileManager.default.createDirectory(at: supportDir, withIntermediateDirectories: true); try? JSONEncoder().encode(seen).write(to: seenURL) }

    func handleWatched(rule: FolderRule, file: URL) async {
        guard connected, let hash = try? ContentHash.sha256(of: file), !seen.contains(rule: rule.id, hash: hash) else { return }
        let watched = Watched(rule: rule.id, hash: hash, saveBeside: rule.saveBesideFile, notify: rule.notify)
        guard !failed.contains(watched.key), inFlight.insert(watched.key).inserted else { return }
        run(demo: rule.demo, files: [file], source: "folder rule", watched: watched)
    }
}

@MainActor enum Notifier {
    nonisolated static let approvalCategoryId = "keep.approval"
    /// The one action a notification offers is to open the approval in the app. Deciding is never done from a notification: it needs the
    /// person's fingerprint on the exact text, which only the approval card shows.
    static var approvalCategory: UNNotificationCategory {
        UNNotificationCategory(identifier: approvalCategoryId, actions: [UNNotificationAction(identifier: "open", title: "Review", options: [.foreground])], intentIdentifiers: [])
    }
    private static var asked = false

    static func post(title: String, body: String, category: String? = nil) {
        let center = UNUserNotificationCenter.current()
        func send() {
            let c = UNMutableNotificationContent(); c.title = title; c.body = body
            if let category { c.categoryIdentifier = category }
            center.add(UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil))
        }
        if asked { send(); return }
        asked = true
        center.setNotificationCategories([approvalCategory])
        center.requestAuthorization(options: [.alert, .sound]) { granted, _ in if granted { send() } }
    }
}

// MARK: voice and shortcuts

extension AppState {
    /// The newest regular, non-hidden file in Downloads (shown to the person before anything is sent).
    func latestDownload() -> URL? {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey, .isRegularFileKey], options: [.skipsHiddenFiles])) ?? []
        return files.filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true && !$0.lastPathComponent.hasSuffix(".crdownload") && !$0.lastPathComponent.hasSuffix(".download") }
            .max { ((try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast) < ((try? $1.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast) }
    }

    /// Carries out a parsed voice or Siri command. Every path that uploads goes through the normal secret and size checks; nothing here approves anything.
    func perform(_ command: VoiceCommand) {
        NSApp.activate(ignoringOtherApps: true)
        switch command {
        case .readBrowserEmail: sheet = .email
        case .show(let screen): pane = Pane(screen); selectedJob = nil
        case .lastRun: pane = .runs; selectedJob = nil
        case .approvalNeedsTouchID: pane = .approvals; selectedJob = nil; notice = "Approving and denying is only done with Touch ID, never by voice. Your approvals are open."
        case .unknown(let t): notice = "I did not understand \"\(t)\"."
        case .summarise(let target, let useCase):
            var file: URL?
            switch target {
            case .latestDownload:
                file = latestDownload()
                if file == nil { notice = "There is nothing in your Downloads folder to read."; return }
            case .clipboard:
                guard let text = NSPasteboard.general.string(forType: .string), !text.isEmpty else { notice = "The clipboard has no text."; return }
                do { file = try WorkFiles.write(text, named: "clipboard.txt") } catch { notice = error.localizedDescription; return }
            }
            guard let f = file else { return }
            if let useCase, demo(useCase) != nil { run(demo: useCase, files: [f], source: "voice"); return }
            let options = Catalog.suggestions(forFileNamed: f.lastPathComponent, among: demos)
            switch options.count {
            case 0: notice = "No use case reads \(f.lastPathComponent)."; WorkFiles.discard(f)
            case 1: run(demo: options[0].id, files: [f], source: "voice")
            default: choice = ChoiceRequest(title: "Which use case should read \(f.lastPathComponent)?", files: [f], options: Array(options.prefix(6)), source: "voice")
            }
        }
    }
}

enum Pane: String, CaseIterable, Identifiable {
    // Declaration order is sidebar order (`CaseIterable.allCases`): Home first, Approvals next (it carries the live badge),
    // Goals and Memory (the proactive, personal-feeling panes), then the two file-oriented panes, Runs, Done, Settings last.
    case home = "Home", approvals = "Approvals", goals = "Goals", memory = "Memory", useCases = "Use cases", folders = "Watch folders", runs = "Runs", done = "Done", settings = "Settings"
    var id: String { rawValue }
    var icon: String {
        switch self {
        case .home: return "bubble.left.and.text.bubble.right.fill"
        case .useCases: return "square.grid.2x2.fill"
        case .runs: return "clock.arrow.circlepath"
        case .approvals: return "checkmark.seal.fill"
        case .goals: return "checklist"
        case .memory: return "brain.head.profile"
        case .done: return "checkmark.circle"
        case .folders: return "folder.badge.gearshape"
        case .settings: return "gearshape.fill"
        }
    }
    init(_ screen: AppScreen) {
        switch screen {
        case .useCases: self = .useCases
        case .runs: self = .runs
        case .approvals: self = .approvals
        case .watchFolders: self = .folders
        case .settings: self = .settings
        }
    }
}
