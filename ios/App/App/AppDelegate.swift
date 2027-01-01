import UIKit
import Capacitor
import AVFoundation
import WebKit

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?
    private var volumeObserver: NSKeyValueObservation?
    private var lastVolume: Float = -1
    private var volUpAt: TimeInterval = 0
    private var volDownAt: TimeInterval = 0
    private var nativeBound = false

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // 默认在前台保持屏幕常亮；设置里的开关会通过脚本消息改掉
        UIApplication.shared.isIdleTimerDisabled = true
        setupVolumeWatch()
        return true
    }

    /* 网页设置里的「前台保持屏幕常亮」开关：给 WKWebView 挂一个脚本消息处理器 */
    private func setupNativeBridge() {
        guard !nativeBound, let webView = findWebView() else { return }
        webView.configuration.userContentController.add(self, name: "manboxNative")
        nativeBound = true
    }

    private func findWebView() -> WKWebView? {
        guard let root = self.window?.rootViewController?.view else { return nil }
        return root.firstSubview(of: WKWebView.self)
    }

    // 同时按音量 + 与 - 触发老板模式：只旁路通知网页，不改动系统音量
    private func setupVolumeWatch() {
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(true)
        lastVolume = session.outputVolume
        volumeObserver = session.observe(\.outputVolume, options: [.new]) { [weak self] _, change in
            guard let self = self, let value = change.newValue else { return }
            let now = Date().timeIntervalSince1970
            if value > self.lastVolume + 0.001 {
                self.volUpAt = now
            } else if value < self.lastVolume - 0.001 {
                self.volDownAt = now
            }
            self.lastVolume = value
            if self.volUpAt > 0 && self.volDownAt > 0 && abs(self.volUpAt - self.volDownAt) < 0.8 {
                self.volUpAt = 0
                self.volDownAt = 0
                self.fireBossKey()
            }
        }
    }

    private func fireBossKey() {
        guard let controller = self.window?.rootViewController as? CAPBridgeViewController else { return }
        controller.bridge?.triggerWindowJSEvent(eventName: "manbox:volume-boss", data: "")
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
        if !nativeBound { setupNativeBridge() }
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
        volumeObserver?.invalidate()
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        // Called when the app was launched with a url. Feel free to add additional processing here,
        // but if you want the App API to support tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        // Called when the app was launched with an activity, including Universal Links.
        // Feel free to add additional processing here, but if you want the App API to support tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }

}

/* 网页 → 原生：目前只有「前台保持屏幕常亮」这一个开关 */
extension AppDelegate: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "manboxNative", let body = message.body as? [String: Any] else { return }
        if body["action"] as? String == "keepAwake" {
            UIApplication.shared.isIdleTimerDisabled = (body["on"] as? Bool) ?? true
        }
    }
}

private extension UIView {
    func firstSubview<T: UIView>(of type: T.Type) -> T? {
        if let hit = self as? T { return hit }
        for sub in subviews {
            if let hit = sub.firstSubview(of: type) { return hit }
        }
        return nil
    }
}
