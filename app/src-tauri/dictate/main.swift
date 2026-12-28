// prism-dictate (GPL-3.0-only): the Mac's own speech recognition for the composer's microphone.
//
// A separate small program, because Apple's SpeechAnalyzer exists only in Swift. It lives as long
// as one dictation: when it ends, the microphone is off. The sound stays in this process and on
// this Mac; nothing is written to disk.
//
//   prism-dictate status <locale>             one line: {"available":true,"installed":true}
//   prism-dictate listen <locale> [file]      lines on stdout, until "stop" on stdin
//     {"t":"download","p":0.4}                the language is being fetched from Apple (first use)
//     {"t":"ready"}                           listening
//     {"t":"level","v":[0.1,0.4]}             loudness, one value per 50 ms, 0…1
//     {"t":"text","final":"…","partial":"…"}  all of the text so far; `partial` may still change
//     {"t":"done"}                            everything was recognised
//     {"t":"error","code":"mic_denied","message":"…"}
//   stdin: "stop" finishes what was said; its end (Prism quit) drops it.
//   [file] takes the sound from a file, at the speed of speech (tests).

@preconcurrency import AVFoundation
import Foundation
#if compiler(>=6.2)
import Speech
#endif

func say(_ o: [String: Any]) {
  guard var d = try? JSONSerialization.data(withJSONObject: o) else { return }
  d.append(10)
  FileHandle.standardOutput.write(d)
}

func fail(_ code: String, _ message: String = "") -> Never {
  say(["t": "error", "code": code, "message": message])
  exit(1)
}

#if compiler(>=6.2)
/// Loudness per 50 ms, from -50 dB (0) to -10 dB (1).
func levels(_ b: AVAudioPCMBuffer) -> [Double] {
  guard let ch = b.floatChannelData?[0] else { return [] }
  let n = Int(b.frameLength), step = max(1, Int(b.format.sampleRate / 20)), stride = b.stride
  return Swift.stride(from: 0, to: n, by: step).map { from in
    let to = min(n, from + step)
    var sum: Float = 0
    for i in from..<to { let x = ch[i * stride]; sum += x * x }
    let db = 20 * log10(max((sum / Float(to - from)).squareRoot(), 1e-6))
    return (Double(min(max((db + 50) / 40, 0), 1)) * 100).rounded() / 100
  }
}

/// Turns the microphone's sound into what the recogniser wants.
@available(macOS 26.0, *)
final class Feed: @unchecked Sendable {
  let to: AVAudioFormat
  let out: [AsyncStream<AnalyzerInput>.Continuation]
  private var converter: AVAudioConverter?
  init(to: AVAudioFormat, out: [AsyncStream<AnalyzerInput>.Continuation]) { self.to = to; self.out = out }

  func add(_ b: AVAudioPCMBuffer) {
    say(["t": "level", "v": levels(b)])
    if converter?.inputFormat != b.format {
      converter = AVAudioConverter(from: b.format, to: to)
      converter?.primeMethod = .none
    }
    let room = AVAudioFrameCount((Double(b.frameLength) * to.sampleRate / b.format.sampleRate).rounded(.up)) + 16
    guard let converter, let o = AVAudioPCMBuffer(pcmFormat: to, frameCapacity: room) else { return }
    var given = false
    converter.convert(to: o, error: nil) { _, status in
      status.pointee = given ? .noDataNow : .haveData
      defer { given = true }
      return given ? nil : b
    }
    if o.frameLength > 0 { out.forEach { $0.yield(AnalyzerInput(buffer: o)) } }
  }
}

/// The text so far. Two recognisers hear the same sound: the careful one's words are kept, but it
/// answers only every few seconds; until then the quick one's show, for the time after its last.
@available(macOS 26.0, *)
actor Heard {
  private var kept = ""
  private var until = 0.0
  private var quick: [(at: Double, text: String)] = []
  private var guess: [(at: Double, text: String)] = []

  func careful(_ r: SpeechTranscriber.Result) {
    kept += String(r.text.characters)
    until = max(until, r.range.end.seconds)
    quick.removeAll { $0.at < until }
    tell()
  }
  func quick(_ r: SpeechTranscriber.Result) {
    let words = r.text.runs.map { (at: $0.audioTimeRange?.start.seconds ?? r.range.start.seconds, text: String(r.text[$0.range].characters)) }
    if r.isFinal { quick += words; guess = [] } else { guess = words }
    tell()
  }
  private func tell() {
    say(["t": "text", "final": kept, "partial": (quick + guess).filter { $0.at >= until }.map(\.text).joined()])
  }
}

@available(macOS 26.0, *)
func listen(_ wanted: Locale, file: String?, stop: AsyncStream<Void>) async throws {
  guard SpeechTranscriber.isAvailable, let locale = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) else { fail("unsupported") }
  if file == nil {
    guard await AVCaptureDevice.requestAccess(for: .audio) else { fail("mic_denied") }
    guard AVCaptureDevice.default(for: .audio) != nil else { fail("no_mic") }
  }
  let careful = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [])
  let quick = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [.audioTimeRange])
  let both = [careful, quick]
  let there = await AssetInventory.status(forModules: both) == .installed
  if let request = try await AssetInventory.assetInstallationRequest(supporting: both) {
    let progress = request.progress
    let telling = Task {
      while !there, !Task.isCancelled {
        say(["t": "download", "p": progress.fractionCompleted])
        try? await Task.sleep(for: .milliseconds(300))
      }
    }
    do { try await request.downloadAndInstall() } catch { fail("download", error.localizedDescription) }
    telling.cancel()
  }
  guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: both) else { fail("unsupported") }
  // (One analyzer each: in the same one, the careful one becomes as hasty as the quick one.)
  let analyzers = both.map { SpeechAnalyzer(modules: [$0]) }
  let streams = both.map { _ in AsyncStream<AnalyzerInput>.makeStream() }
  let feed = Feed(to: format, out: streams.map(\.continuation))

  let heard = Heard()
  let reading = Task { for try await r in careful.results where r.isFinal { await heard.careful(r) } }
  let guessing = Task { for try await r in quick.results { await heard.quick(r) } }
  for (a, s) in zip(analyzers, streams) { try await a.start(inputSequence: s.stream) }

  let engine = AVAudioEngine()
  var playing: Task<Void, Error>?
  if let file {
    let f = try AVAudioFile(forReading: URL(fileURLWithPath: file))
    say(["t": "ready"])
    playing = Task {
      let chunk = AVAudioFrameCount(f.processingFormat.sampleRate / 10)
      while f.framePosition < f.length, !Task.isCancelled, let b = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: chunk) {
        try f.read(into: b, frameCount: chunk)
        feed.add(b)
        try await Task.sleep(for: .milliseconds(100))
      }
    }
  } else {
    func open() throws {
      let mic = engine.inputNode
      let f = mic.outputFormat(forBus: 0)
      guard f.sampleRate > 0, f.channelCount > 0 else { fail("no_mic") }
      mic.installTap(onBus: 0, bufferSize: AVAudioFrameCount(f.sampleRate / 10), format: f) { b, _ in feed.add(b) }
      engine.prepare()
      try engine.start()
    }
    try open()
    // Headphones plugged in or out while speaking: go on with the new microphone.
    NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { _ in
      engine.inputNode.removeTap(onBus: 0)
      do { try open() } catch { fail("no_mic", error.localizedDescription) }
    }
    say(["t": "ready"])
  }

  for await _ in stop { break }
  playing?.cancel()
  if file == nil {
    try? await Task.sleep(for: .milliseconds(200)) // the end of the last word
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
  }
  streams.forEach { $0.continuation.finish() }
  try await analyzers[0].finalizeAndFinishThroughEndOfInput()
  try await reading.value
  guessing.cancel()
  say(["t": "done"])
  exit(0)
}

@available(macOS 26.0, *)
func status(_ wanted: Locale) async {
  guard SpeechTranscriber.isAvailable, let locale = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) else {
    return say(["available": false, "installed": false])
  }
  let have = await SpeechTranscriber.installedLocales.contains { $0.identifier(.bcp47) == locale.identifier(.bcp47) }
  say(["available": true, "installed": have])
}
#endif

let args = CommandLine.arguments
guard args.count >= 3, ["status", "listen"].contains(args[1]) else {
  FileHandle.standardError.write(Data("usage: prism-dictate status|listen <locale> [file]\n".utf8))
  exit(2)
}

#if compiler(>=6.2)
if #available(macOS 26.0, *) {
  let locale = Locale(identifier: args[2])
  if args[1] == "status" {
    Task { await status(locale); exit(0) }
  } else {
    let (stop, stopped) = AsyncStream<Void>.makeStream()
    Thread.detachNewThread {
      while let l = readLine() { if l == "stop" { stopped.yield() } }
      exit(0)
    }
    Task {
      do { try await listen(locale, file: args.count > 3 ? args[3] : nil, stop: stop) } catch { fail("failed", error.localizedDescription) }
    }
  }
  RunLoop.main.run()
}
#endif
if args[1] == "status" { say(["available": false, "installed": false]) } else { fail("unsupported") }
