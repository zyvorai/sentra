// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import AppKit
import MerionKit
import SwiftUI
import UserNotifications

@main
struct SolvorApp: App {
    @StateObject private var app = AppState.shared
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        Window("Solvor", id: "main") {
            RootView().environmentObject(app)
                .tint(Brand.blue)
        }
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("Read Email from Browser…") { app.sheet = .email }.keyboardShortcut("e", modifiers: [.command, .shift]).disabled(!app.connected)
                Button("Talk to Solvor…") { app.sheet = .voice }.keyboardShortcut("v", modifiers: [.command, .shift]).disabled(!app.connected)
            }
            CommandGroup(after: .newItem) {
                Button("Check Files for Secrets…") { LocalCheck.run(app: app) }.keyboardShortcut("k", modifiers: [.command, .shift])
            }
            CommandGroup(replacing: .appInfo) { Button("About Solvor") { app.sheet = .about } }
        }
        MenuBarExtra {
            MenuBarView().environmentObject(app).tint(Brand.blue)
        } label: {
            Image("MenuBarGlyph").renderingMode(.template)
        }
        .menuBarExtraStyle(.window)
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    private let services = ServicesProvider()
    private var quickAsk: QuickAskController?
    private let hotkey = GlobalHotkey(keyCode: 49, modifiers: .option)   // ⌥Space

    @MainActor
    func applicationDidFinishLaunching(_ notification: Notification) {
        WorkFiles.discardAll()   // left over if the app was quit mid-run
        NSApp.servicesProvider = services
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().setNotificationCategories([Notifier.approvalCategory])
        NSUpdateDynamicServices()
        let quickAsk = QuickAskController(app: AppState.shared)
        self.quickAsk = quickAsk
        hotkey.start { quickAsk.toggle() }
    }
    /// Tapping an approval notification, or its Review action, opens the approvals. Nothing is decided from here.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard response.notification.request.content.categoryIdentifier == Notifier.approvalCategoryId else { return }
        await MainActor.run { NSApp.activate(ignoringOtherApps: true); AppState.shared.pane = .approvals; AppState.shared.selectedJob = nil }
    }
    /// Files dropped on the Dock icon or opened with the app, and keep:// links. Implementing this takes URLs away from
    /// SwiftUI's `onOpenURL`, so both are handled here.
    func application(_ application: NSApplication, open urls: [URL]) {
        Task { @MainActor in AppState.shared.open(urls) }
    }
}
