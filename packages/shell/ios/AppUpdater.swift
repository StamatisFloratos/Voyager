import AppKit
import ArdiaCore
import Sparkle

public final class AppUpdater: NSObject {
  public static let shared = AppUpdater()

  private static let appVariant = Bundle.main.object(forInfoDictionaryKey: "VoyagerAppVariant") as? String
  private static let stableOnly = appVariant == "stable"
  private static let localFeedURL = URL(string: "http://127.0.0.1:43873/appcast.xml")!
  private static let localNotificationsKey = "VoyagerLocalUpdateNotifications"
  private static let notifiedBuildKey = "VoyagerLocalUpdateNotifiedBuild"
  static let localUpdateNotificationID = "voyager.local-update"

  private static var embeddedFeed: String? {
    (Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static var feedOverride: String? {
    if stableOnly { return embeddedFeed }
    return LaunchConfig.shared.instance("updateFeed") ?? UserDefaults.standard.string(forKey: "ACUpdateFeedURL")
  }

  static let channelDefaultsKey = "ACUpdateChannel"

  static var buildChannel: UpdateChannel {
    Bundle.main.object(forInfoDictionaryKey: "ACUpdateChannel") as? String == "nightly" ? .nightly : .stable
  }

  private static var savedChannel: UpdateChannel? {
    UserDefaults.standard.string(forKey: channelDefaultsKey).flatMap(UpdateChannel.init(rawValue:))
  }

  public var channel: UpdateChannel { Self.stableOnly ? .stable : Self.savedChannel ?? Self.buildChannel }

  public func setChannel(_ channel: UpdateChannel) {
    guard !Self.stableOnly, !Self.isOff else { return }
    let switched = channel != self.channel
    UserDefaults.standard.set(channel.rawValue, forKey: Self.channelDefaultsKey)
    guard started, switched else { return }
    switchCheck.handle(.switched(channel: channel.rawValue))
    apply(channelSwitch.switched())
    userDriver.leaveOffChannelUpdate()
    refreshChannelSwitch()
  }

  private var offChannelNightly: Bool { !allowedChannels.contains(UpdateChannel.nightly.rawValue) }

  private func refreshChannelSwitch() {
    guard channelSwitch.wantsFacts else { return }
    guard !surveying else { return surveyAgain = true }
    guard let caches = StagedUpdateCopies.userCaches, let bundleId = Bundle.main.bundleIdentifier else { return }
    surveying = true
    let offChannel = offChannelNightly
    Self.files.async { [weak self] in
      let survey = offChannel ? StagedSurvey.survey(caches: caches, bundleId: bundleId) : StagedSurvey.Survey()
      DispatchQueue.main.async { self?.surveyed(survey, offChannel: offChannel) }
    }
  }

  private func surveyed(_ survey: StagedSurvey.Survey, offChannel: Bool) {
    surveying = false
    guard offChannel == offChannelNightly else {
      surveyAgain = false
      return refreshChannelSwitch()
    }
    let nightly = survey.found.filter { $0.channel == UpdateChannel.nightly.rawValue }.map(\.copy)
    let sighting = ChannelSwitch.Sighting(copies: Set(nightly), residue: survey.residue, blind: survey.blind)
    let busy = updater.sessionInProgress
    let facts = channelSwitch.observe(sighting, busy: busy)
    apply(channelSwitch.changed(facts))
    if surveyAgain {
      surveyAgain = false
      refreshChannelSwitch()
    }
  }

  private func apply(_ effects: [ChannelSwitch.Effect]) {
    for effect in effects {
      switch effect {
      case .resume:
        updater.checkForUpdatesInBackground()
      case .check:
        checkSwitchedChannel()
      case .watch:
        guard installationWatch == nil, let caches = StagedUpdateCopies.userCaches, let bundleId = Bundle.main.bundleIdentifier else { continue }
        let folder = StagedSurvey.root(caches: caches, bundleId: bundleId)
        let watch = FolderWatch(path: folder.path, queue: Self.files) {
          DispatchQueue.main.async { [weak self] in self?.refreshChannelSwitch() }
        }
        installationWatch = watch
        Self.files.async { watch.start() }
      case .unwatch:
        let watch = installationWatch
        installationWatch = nil
        Self.files.async { watch?.stop() }
      case .release(let waits):
        for wait in waits { quitWaits.removeValue(forKey: wait)?() }
      case .log(let line):
        NSLog("Voyager: \(line)")
      }
    }
  }

  private func checkSwitchedChannel() {
    switchCheck.handle(.started)
    guard updater.canCheckForUpdates else {
      NSLog("Voyager: Sparkle can't check the \(channel) channel after the switch yet")
      return switchCheck.handle(.finished(failed: true))
    }
    userDriver.quietCheck = !switchCheck.userAsked
    updater.checkForUpdates()
  }

  private static let files = DispatchQueue(label: "com.stamatisfloratos.voyager.updater.staged-copies", qos: .userInitiated)

  static let quitWaitLimit: TimeInterval = 8

  public var holdsQuitForStagedUpdate: Bool { started }

  public func dropOffChannelStagedUpdateBeforeQuit(then quit: @escaping () -> Void) {
    guard started else { return quit() }
    lastQuitWait += 1
    let wait = lastQuitWait
    quitWaits[wait] = quit
    channelSwitch.quit(wait)
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.quitWaitLimit) { [weak self] in
      guard let self else { return }
      self.apply(self.channelSwitch.deadline(wait))
    }
    refreshChannelSwitch()
  }

  var allowedChannels: Set<String> {
    channel == .nightly ? [UpdateChannel.nightly.rawValue] : []
  }

  private func rememberChannel() {
    guard !Self.stableOnly, !Self.isOff, Self.savedChannel == nil else { return }
    UserDefaults.standard.set(Self.buildChannel.rawValue, forKey: Self.channelDefaultsKey)
  }

  public static var displayVersion: String {
    displayVersion(of: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
  }

  static func displayVersion(of version: String) -> String {
    guard let range = version.range(of: #"-nightly\.(\d+)$"#, options: .regularExpression) else { return version }
    let number = version[range].split(separator: ".").last.map(String.init) ?? ""
    return "\(version[..<range.lowerBound]) Nightly \(number)"
  }

  static let aboutNotice = "Based on Ardia, © 2026 Mantra Patel. Voyager is free software under the GNU General Public License v3, with ABSOLUTELY NO WARRANTY. Its source is at the link below. It's built on Chromium and uBlock Origin, each under its own license."

  @objc public func showAbout(_ sender: Any?) {
    NSApp.orderFrontStandardAboutPanel(options: [.applicationVersion: Self.displayVersion, .credits: Self.aboutCredits])
  }

  private static var aboutCredits: NSAttributedString {
    let repository = "https://github.com/StamatisFloratos/Voyager"
    let centered = NSMutableParagraphStyle()
    centered.alignment = .center
    let plain: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize),
      .foregroundColor: NSColor.secondaryLabelColor,
      .paragraphStyle: centered,
    ]
    let links = [
      ("Source code", "\(repository)"),
      ("License", "\(repository)/blob/HEAD/LICENSE"),
      ("Credits", "\(repository)/blob/HEAD/NOTICE"),
    ]
    let credits = NSMutableAttributedString(string: "\(aboutNotice)\n\n", attributes: plain)
    for (index, (title, url)) in links.enumerated() {
      if index > 0 { credits.append(NSAttributedString(string: "  ·  ", attributes: plain)) }
      var linked = plain
      linked[.link] = URL(string: url)
      credits.append(NSAttributedString(string: title, attributes: linked))
    }
    return credits
  }

  private static var isOff: Bool {
    appVariant == "test" || (!stableOnly && LaunchConfig.shared.isolated && LaunchConfig.shared.instance("updateFeed") == nil)
  }

  private lazy var userDriver = ChannelUserDriver(
    standard: SPUStandardUserDriver(hostBundle: .main, delegate: self),
    isOnChannel: { [unowned self] item in item.channel.map { self.allowedChannels.contains($0) } ?? true },
    cancelledInstaller: { [unowned self] item in
      self.apply(self.channelSwitch.installerCancelled(build: item.versionString))
      self.refreshChannelSwitch()
    })
  private lazy var updater = SPUUpdater(hostBundle: .main, applicationBundle: .main, userDriver: userDriver, delegate: self)
  private var deferredUpdate = false
  private var channelSwitch = ChannelSwitch()
  private var switchCheck = SwitchCheck()
  private var installationWatch: FolderWatch?
  private var quitWaits: [Int: () -> Void] = [:]
  private var lastQuitWait = 0
  private var surveying = false
  private var surveyAgain = false
  private var sessionObservation: NSKeyValueObservation?
  private var firstCheckPending = false
  private var started = false
  private var localFeedWatch: FolderWatch?
  private var localFeedStamp: LocalFeedStamp?
  private var localProbePending = false
  private var localUpdateVersion: String?
  private var notificationInFlight: String?

  private struct LocalFeedStamp: Equatable {
    let fileNumber: UInt64
    let modified: Date
  }

  private var canNotifyLocalUpdates: Bool { Self.stableOnly && !LaunchConfig.shared.isolated && !LaunchConfig.shared.background }
  private var notifiesLocalUpdates: Bool { canNotifyLocalUpdates && UserDefaults.standard.bool(forKey: Self.localNotificationsKey) }

  public var isConfigured: Bool {
    guard !Self.isOff else { return false }
    let info = Bundle.main.infoDictionary ?? [:]
    let feed = (Self.feedOverride ?? Self.embeddedFeed ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let key = (info["SUPublicEDKey"] as? String ?? "").trimmingCharacters(in: .whitespaces)
    guard let url = URL(string: feed), let scheme = url.scheme?.lowercased() else { return false }
    if Self.stableOnly {
      return url == Self.localFeedURL && Data(base64Encoded: key)?.count == 32 && info["SURequireSignedFeed"] as? Bool == true
        && info["SUVerifyUpdateBeforeExtraction"] as? Bool == true && info["SUAllowsAutomaticUpdates"] as? Bool == false
        && info["SUSignedFeedFailureExpirationInterval"] as? Int == 0
    }
    return (scheme == "https" || scheme == "http") && !key.isEmpty
  }

  public func start() {
    rememberChannel()
    guard !started, isConfigured else { return }
    firstCheckPending = updater.lastUpdateCheckDate == nil
    do {
      try updater.start()
    } catch {
      NSLog("Voyager: couldn't start the updater: \(error.localizedDescription)")
      return
    }
    started = true
    sessionObservation = updater.observe(\.sessionInProgress, options: [.new]) { [weak self] _, change in
      guard change.newValue == false else { return }
      DispatchQueue.main.async {
        self?.refreshChannelSwitch()
        self?.runLocalProbe()
      }
    }
    NotificationCenter.default.addObserver(self, selector: #selector(fullScreenChanged), name: NSWindow.didExitFullScreenNotification, object: nil)
    if Self.stableOnly { watchLocalFeed() }
  }


  @objc public func checkForUpdates(_ sender: Any?) {
    guard isConfigured else {
      if LaunchConfig.shared.background {
        return NSLog("Voyager: update checks are off in this instance")
      }
      return showNotSetUp()
    }
    start()
    guard started else { return }
    let switchPending = switchCheck.pending
    switchCheck.handle(.manualCheck)
    guard !switchPending else { return userDriver.quietCheck = false }
    updater.checkForUpdates()
  }

  public var state: [String: Any] {
    if Self.appVariant == "test" { return ["available": false] }
    return [
      "available": true,
      "configured": isConfigured,
      "automaticChecks": updater.automaticallyChecksForUpdates,
      "automaticDownloads": updater.automaticallyDownloadsUpdates,
      "canCheck": updater.canCheckForUpdates,
      "sessionInProgress": updater.sessionInProgress,
      "feedURL": updater.feedURL?.absoluteString as Any,
      "lastCheck": updater.lastUpdateCheckDate.map { $0.timeIntervalSince1970 * 1000 } as Any,
      "version": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as Any,
      "displayVersion": Self.displayVersion,
      "channel": channel.rawValue,
      "buildChannel": Self.buildChannel.rawValue,
      "stableOnly": Self.stableOnly,
      "localUpdateNotifications": notifiesLocalUpdates,
      "canNotifyLocalUpdates": canNotifyLocalUpdates,
      "localUpdateVersion": localUpdateVersion as Any,
      "switchCheck": switchCheck.report as Any,
    ]
  }

  public func setAutomaticChecks(_ on: Bool) {
    guard isConfigured else { return }
    updater.automaticallyChecksForUpdates = on
    if Self.stableOnly && on {
      localProbePending = true
      runLocalProbe()
    }
  }

  public func setAutomaticDownloads(_ on: Bool) {
    guard !Self.stableOnly, isConfigured else { return }
    updater.automaticallyDownloadsUpdates = on
  }

  public func setLocalUpdateNotifications(_ on: Bool, completion: @escaping () -> Void) {
    guard canNotifyLocalUpdates, isConfigured else { return completion() }
    if !on {
      UserDefaults.standard.set(false, forKey: Self.localNotificationsKey)
      NotificationHub.shared.remove([Self.localUpdateNotificationID])
      return completion()
    }
    NotificationHub.shared.requestPermission { [weak self] granted in
      if let self, granted {
        UserDefaults.standard.set(true, forKey: Self.localNotificationsKey)
        self.localProbePending = true
        self.runLocalProbe()
      }
      completion()
    }
  }

  private func watchLocalFeed() {
    guard let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return }
    let folder = support.appendingPathComponent("Voyager Local Updates/feed", isDirectory: true)
    if canNotifyLocalUpdates {
      NotificationHub.shared.install()
      try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    let appcast = folder.appendingPathComponent("appcast.xml")
    let watch = FolderWatch(path: folder.path, queue: Self.files) { [weak self] in
      let attributes = try? FileManager.default.attributesOfItem(atPath: appcast.path)
      let stamp: LocalFeedStamp?
      if let fileNumber = attributes?[.systemFileNumber] as? NSNumber, let modified = attributes?[.modificationDate] as? Date {
        stamp = LocalFeedStamp(fileNumber: fileNumber.uint64Value, modified: modified)
      } else {
        stamp = nil
      }
      DispatchQueue.main.async { self?.localFeedChanged(stamp) }
    }
    localFeedWatch = watch
    Self.files.async { watch.start() }
  }

  private func localFeedChanged(_ stamp: LocalFeedStamp?) {
    guard localFeedStamp != stamp else { return }
    localFeedStamp = stamp
    localProbePending = stamp != nil
    if stamp == nil { clearLocalUpdate() }
    runLocalProbe()
  }

  private func runLocalProbe() {
    guard started, localProbePending, updater.automaticallyChecksForUpdates || notifiesLocalUpdates,
      !updater.sessionInProgress else { return }
    localProbePending = false
    updater.checkForUpdateInformation()
  }

  private static func isApprovedLocalUpdate(_ item: SUAppcastItem) -> Bool {
    guard item.channel == nil, let file = item.fileURL, file.scheme == localFeedURL.scheme,
      file.host == localFeedURL.host, file.port == localFeedURL.port, file.user == nil, file.password == nil else { return false }
    return item.displayVersionString.range(of: #"^[0-9]+\.[0-9]+\.[0-9]+$"#, options: .regularExpression) != nil
  }

  private func clearLocalUpdate() {
    localUpdateVersion = nil
    if canNotifyLocalUpdates { NotificationHub.shared.remove([Self.localUpdateNotificationID]) }
  }

  private func noteLocalUpdate(_ item: SUAppcastItem) {
    guard Self.isApprovedLocalUpdate(item) else { return }
    localUpdateVersion = item.displayVersionString
    let build = item.versionString
    guard notifiesLocalUpdates, notificationInFlight == nil,
      UserDefaults.standard.string(forKey: Self.notifiedBuildKey) != build else { return }
    notificationInFlight = build
    NotificationHub.shared.permission { [weak self] status in
      guard let self else { return }
      guard self.notifiesLocalUpdates, status == "granted" || status == "provisional" else {
        self.notificationInFlight = nil
        return
      }
      var options = NotificationOptions()
      options.id = Self.localUpdateNotificationID
      options.title = "Voyager update available"
      options.body = "Version \(item.displayVersionString) is ready to install."
      options.silent = true
      NotificationHub.shared.post(options) { id in
        self.notificationInFlight = nil
        if id != nil { UserDefaults.standard.set(build, forKey: Self.notifiedBuildKey) }
      }
    }
  }

  private func showNotSetUp() {
    let alert = NSAlert()
    let name = ProcessInfo.processInfo.processName
    alert.messageText = "Updates aren't set up for this build"
    alert.informativeText = "This copy of \(name) doesn't have an update feed, so it can't check for new versions. Get newer versions from wherever you got this one."
    alert.addButton(withTitle: "OK")
    if let window = NSApp.keyWindow, window.attachedSheet == nil {
      alert.beginSheetModal(for: window)
    } else {
      alert.runModal()
    }
  }

  static var isPresentingFullScreen: Bool {
    NSApp.windows.contains { $0.isVisible && $0.styleMask.contains(.fullScreen) }
  }

  @objc private func fullScreenChanged() {
    DispatchQueue.main.async { [self] in
      guard !Self.isPresentingFullScreen, deferredUpdate else { return }
      deferredUpdate = false
      updater.checkForUpdates()
    }
  }
}

extension AppUpdater: SPUUpdaterDelegate {
  public func feedURLString(for updater: SPUUpdater) -> String? { Self.feedOverride }

  public func allowedChannels(for updater: SPUUpdater) -> Set<String> {
    allowedChannels
  }

  public func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
    NSLog("Voyager: update found: \(item.displayVersionString) (build \(item.versionString)\(item.channel.map { ", \($0)" } ?? "")) on the \(channel) channel")
    if Self.stableOnly { noteLocalUpdate(item) }
    switchCheck.handle(.found(version: Self.displayVersion(of: item.displayVersionString)))
  }

  public func updaterDidNotFindUpdate(_ updater: SPUUpdater, error: Error) {
    if Self.stableOnly { clearLocalUpdate() }
    NSLog("Voyager: no update on the \(channel) channel")
    let reason = ((error as NSError).userInfo[SPUNoUpdateFoundReasonKey] as? NSNumber).flatMap { SPUNoUpdateFoundReason(rawValue: $0.int32Value) }
    switchCheck.handle(.notFound(newerThanLatest: reason == .onNewerThanLatestVersion))
  }

  public func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: Error?) {
    let noUpdate = (error as NSError?).map { $0.domain == SUSparkleErrorDomain && $0.code == Int(SUError.noUpdateError.rawValue) } ?? false
    switchCheck.handle(.finished(failed: error != nil && !noUpdate))
    userDriver.quietCheck = false
  }

  public func feedParameters(for updater: SPUUpdater, sendingSystemProfile sendingProfile: Bool) -> [[String: String]] {
    guard !Self.stableOnly, firstCheckPending else { return [] }
    firstCheckPending = false
    return [["key": "first", "value": "1"]]
  }

  public func updater(_ updater: SPUUpdater, shouldProceedWithUpdate item: SUAppcastItem, updateCheck: SPUUpdateCheck) throws {
    guard Self.stableOnly, !Self.isApprovedLocalUpdate(item) else { return }
    throw NSError(domain: "VoyagerLocalUpdate", code: 1, userInfo: [NSLocalizedDescriptionKey: "The local feed did not offer a Stable Voyager build."])
  }

  public func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem, immediateInstallationBlock immediateInstallHandler: @escaping () -> Void) -> Bool {
    UpdatePrewarm.start(version: item.versionString)
    return false
  }
}

extension AppUpdater: SPUStandardUserDriverDelegate {
  public var supportsGentleScheduledUpdateReminders: Bool { true }

  public func standardUserDriverShouldHandleShowingScheduledUpdate(_ update: SUAppcastItem, andInImmediateFocus immediateFocus: Bool) -> Bool {
    !Self.isPresentingFullScreen
  }

  public func standardUserDriverWillHandleShowingUpdate(_ handleShowingUpdate: Bool, forUpdate update: SUAppcastItem, state: SPUUserUpdateState) {
    if !handleShowingUpdate { deferredUpdate = true }
  }

  public func standardUserDriverWillFinishUpdateSession() {
    deferredUpdate = false
  }

  @objc(standardUserDriverShowVersionHistoryForAppcastItem:)
  public func standardUserDriverShowVersionHistory(for item: SUAppcastItem) {
    guard let page = item.fullReleaseNotesURL else { return }
    var components = URLComponents(url: page, resolvingAgainstBaseURL: false)
    components?.fragment = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    OpenURLInbox.receive([components?.url ?? page])
  }
}
