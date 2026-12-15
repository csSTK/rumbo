import SwiftUI
import Capacitor

@main
struct CapacitorApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    @StateObject private var shell = ShellState()

    var body: some Scene {
        WindowGroup {
            CapacitorView()
                .id(shell.generation)
                .ignoresSafeArea()
                .onReceive(NotificationCenter.default.publisher(for: ShellState.restartNotification)) { _ in
                    shell.generation += 1
                }
                .onOpenURL { url in
                    SceneDelegateProxy.shared.handle(openURL: url)
                }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    SceneDelegateProxy.shared.handle(userActivity: activity)
                }
        }
    }
}
