// desktop/assistant/wake/speech-wake.swift
//
// Wake phrase on Apple's on-device dictation model (#432). Replaces the
// keyword spotter of wake-listener.swift where macOS 26+ has the Ukrainian
// dictation asset: on the owner's recordings it caught every «Маршал» the
// spotter missed, and its text is the command itself, so main skips whisper.
//
// Each stretch of sound above the energy gate gets a fresh SpeechAnalyzer:
// one stream fed with minutes of talk drifts to ~10 s of lag. In silence
// nothing is fed and nothing runs.
//
// stdout, one line each:
//   ready              armed and listening
//   partial <text>     volatile text of the current stretch, on every change
//   level <dBFS>       every 100 ms while held
//   closed <dBFS>      an unheld stretch ended on quiet; its loudest 100 ms (#612)
//   quiet <dBFS>       sound up to 12 dB under the gate, at most once per 10 s: a voice too far to wake (#612)
//   final <text>       the held stretch, finalized after `end`
//   status <s>         with --status: installed | supported | unsupported
//   error <message>    fatal; the process exits 1 (also when the mic gives 20 s of digital silence, #625)
// stdin, one command per line:
//   hold [<path>]      main heard the name: keep this stretch open until end/cancel
//                      (already closed: `final` with its last text at once)
//   end [<path>]       finalize the held stretch, print `final`, listen again
//                      With <path> (speaker check, #287) the stretch's audio is written there
//                      as a 16 kHz mono 16-bit WAV before `final` is printed.
//   cancel             drop it, listen again
//   pause | resume     ignore the mic (Marshal speaking, dictation) / listen again
//   speaking           Marshal speaks (#576): keep listening so main can hear a stop phrase. A
//                      Bluetooth headset has no acoustic echo; on other outputs the mic switches to
//                      Apple's voice processing, which removes Marshal's voice, until resume/pause.
//                      Prints `speaking listen`, `speaking listen echo-cancelled` or `speaking paused`.
//   context <w>\t<w>…  words to expect (project names), from the next stretch on
// EOF on stdin (main gone) stops the helper.
//
// Usage:
//   speech-wake [--locale uk_UA] [--gate -50] [--wav <16 kHz mono 16-bit file>]
//   speech-wake --status [--locale uk_UA]
//   speech-wake --install [--locale uk_UA]

import AudioToolbox
import AVFoundation
import CoreAudio
import Foundation
import Speech

let sampleRate = 16_000
let chunkSamples = sampleRate / 10
// A fresh analyzer drops its first ~0.5 s: with a 0.5 s lead-in «Маршал» came out as «Ми» or nothing.
let leadInSamples = sampleRate
// Unheld stretches end after this much quiet, or this long: room talk is not kept.
let quietToCloseSamples = sampleRate
let maxUnheldSamples = sampleRate * 12

setvbuf(stdout, nil, _IOLBF, 0)

func emit(_ line: String) {
  print(line)
}

func fail(_ message: String) -> Never {
  emit("error \(message)")
  exit(1)
}

var options: [String: String] = [:]
var flags = Set<String>()
var argIndex = 1
while argIndex < CommandLine.arguments.count {
  let key = CommandLine.arguments[argIndex]
  guard key.hasPrefix("--") else { fail("bad argument \(key)") }
  if key == "--status" || key == "--install" {
    flags.insert(String(key.dropFirst(2)))
    argIndex += 1
    continue
  }
  guard argIndex + 1 < CommandLine.arguments.count else { fail("bad argument \(key)") }
  options[String(key.dropFirst(2))] = CommandLine.arguments[argIndex + 1]
  argIndex += 2
}

let locale = Locale(identifier: options["locale"] ?? "uk_UA")
// ponytail: fixed gate under any speech in a quiet room, same as wake-listener; --gate if a noisy room keeps it on.
let gateDb = Float(options["gate"] ?? "") ?? -50

func dbfs(_ samples: [Float]) -> Float {
  guard !samples.isEmpty else { return -160 }
  let power = samples.reduce(Float(0)) { $0 + $1 * $1 } / Float(samples.count)
  return power > 0 ? max(10 * log10(power), -160) : -160
}

@available(macOS 26.0, *)
func makeTranscriber() -> DictationTranscriber {
  DictationTranscriber(locale: locale, contentHints: [.shortForm], transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
}

@available(macOS 26.0, *)
func assetStatus() async -> String {
  let supported = await DictationTranscriber.supportedLocales
  guard supported.contains(where: { $0.identifier == locale.identifier }) else { return "unsupported" }
  // AssetInventory.status reports this exact configuration as only "supported" while it transcribes fine.
  let installed = await DictationTranscriber.installedLocales
  return installed.contains(where: { $0.identifier == locale.identifier }) ? "installed" : "supported"
}

// MARK: - One stretch of sound

@available(macOS 26.0, *)
final class Stretch {
  let analyzer: SpeechAnalyzer
  let input: AsyncStream<AnalyzerInput>.Continuation
  let reader: Task<Void, Never>
  // Latest text per result range; touched only on `work`.
  var parts: [(start: Double, end: Double, text: String)] = []
  // The stretch's own audio, for the speaker check (#287); at most the 12 s an unheld stretch lives.
  var pcm = [Float]()
  var samples = 0
  var quietSamples = 0
  var held = false
  var peak = -Float.infinity

  var text: String {
    parts.map(\.text).joined(separator: " ")
      .split(whereSeparator: \.isWhitespace).joined(separator: " ")
  }

  init(onChange: @escaping (Stretch) -> Void) {
    let transcriber = makeTranscriber()
    analyzer = SpeechAnalyzer(modules: [transcriber])
    let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
    input = continuation
    let analyzer = analyzer
    let words = contextWords
    var owner: Stretch?
    reader = Task {
      do {
        // Without it «Снорік» came out as «парі»: the model does not know the owner's project names.
        if !words.isEmpty {
          let context = AnalysisContext()
          context.contextualStrings[.general] = words
          try await analyzer.setContext(context)
        }
        try await analyzer.start(inputSequence: stream)
        for try await result in transcriber.results {
          let start = result.range.start.seconds
          let end = result.range.end.seconds
          let text = String(result.text.characters)
          work.async {
            guard let stretch = owner else { return }
            // A revision of the same words can come with a shifted range: it replaces whatever it overlaps.
            stretch.parts.removeAll { $0.end > start && $0.start < end }
            stretch.parts.append((start, end, text))
            stretch.parts.sort { $0.start < $1.start }
            onChange(stretch)
          }
        }
      } catch is CancellationError {
      } catch {
        work.async { emit("error transcriber: \(error.localizedDescription)") }
      }
    }
    owner = self
  }

  func feed(_ buffer: AVAudioPCMBuffer, pcm chunk: [Float]) {
    samples += chunk.count
    pcm.append(contentsOf: chunk)
    input.yield(AnalyzerInput(buffer: buffer))
  }

  /// Finalizes and hands the full text back on `work`.
  func finish(_ done: @escaping (String) -> Void) {
    input.finish()
    Task {
      try? await analyzer.finalizeAndFinishThroughEndOfInput()
      await reader.value
      work.async { done(self.text) }
    }
  }

  func drop() {
    input.finish()
    reader.cancel()
    Task { await analyzer.cancelAndFinishNow() }
  }
}

// MARK: - Listening state (touched only on `work`)

let work = DispatchQueue(label: "speech-wake")
var paused = false
var contextWords = [String]()
var ring = [Float]()
// Audio of the stretch that closed on quiet just before main's `hold` arrived.
var closedPcm = [Float]()
// Samples since the last `quiet` line; starts full so the first one is not held back.
var sinceQuiet = Int.max
let quietEvery = sampleRate * 10
let quietRangeDb: Float = 12

func writeWav(_ samples: [Float], to path: String) {
  var data = Data()
  func append<T>(_ value: T) { withUnsafeBytes(of: value) { data.append(contentsOf: $0) } }
  let bytes = UInt32(samples.count * 2)
  data.append(contentsOf: Array("RIFF".utf8)); append(UInt32(36) + bytes)
  data.append(contentsOf: Array("WAVEfmt ".utf8)); append(UInt32(16)); append(UInt16(1)); append(UInt16(1))
  append(UInt32(sampleRate)); append(UInt32(sampleRate * 2)); append(UInt16(2)); append(UInt16(16))
  data.append(contentsOf: Array("data".utf8)); append(bytes)
  for sample in samples { append(Int16(max(-1, min(1, sample)) * Float(Int16.max)).littleEndian) }
  FileManager.default.createFile(atPath: path, contents: data)
}

@available(macOS 26.0, *)
final class Listener {
  let format: AVAudioFormat
  let micFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(sampleRate), channels: 1, interleaved: false)!
  let converter: AVAudioConverter
  var stretch: Stretch?
  var lastPartial = ""

  init(format: AVAudioFormat) {
    self.format = format
    guard let converter = AVAudioConverter(from: micFormat, to: format) else { fail("cannot convert the mic to \(format)") }
    self.converter = converter
  }

  func convert(_ samples: [Float]) -> AVAudioPCMBuffer? {
    guard let source = AVAudioPCMBuffer(pcmFormat: micFormat, frameCapacity: AVAudioFrameCount(samples.count)) else { return nil }
    source.frameLength = AVAudioFrameCount(samples.count)
    samples.withUnsafeBufferPointer { source.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
    let capacity = AVAudioFrameCount(Double(samples.count) * format.sampleRate / micFormat.sampleRate) + 32
    guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
    var consumed = false
    var error: NSError?
    converter.convert(to: out, error: &error) { _, status in
      if consumed {
        status.pointee = .noDataNow
        return nil
      }
      consumed = true
      status.pointee = .haveData
      return source
    }
    return error == nil ? out : nil
  }

  func feed(_ samples: [Float]) {
    if paused { return }
    ring.append(contentsOf: samples)
    if ring.count > leadInSamples { ring.removeFirst(ring.count - leadInSamples) }
    let level = dbfs(samples)
    let loud = level >= gateDb
    if stretch == nil {
      sinceQuiet = sinceQuiet == Int.max ? sinceQuiet : sinceQuiet + samples.count
      if !loud && level >= gateDb - quietRangeDb && sinceQuiet >= quietEvery {
        sinceQuiet = 0
        emit(String(format: "quiet %.1f", level))
      }
      guard loud else { return }
      // Starts a little before the sound so the first syllable is not cut.
      lastPartial = ""
      closedPcm = []
      stretch = Stretch { [weak self] changed in self?.report(changed) }
      if let buffer = convert(ring) { stretch?.feed(buffer, pcm: ring) }
      return
    }
    guard let current = stretch else { return }
    current.peak = max(current.peak, level)
    if let buffer = convert(samples) { current.feed(buffer, pcm: samples) }
    if current.held {
      emit(String(format: "level %.1f", level))
      return
    }
    current.quietSamples = loud ? 0 : current.quietSamples + samples.count
    if current.quietSamples >= quietToCloseSamples || current.samples >= maxUnheldSamples {
      closedPcm = current.pcm
      stretch = nil
      let peak = current.peak
      guard lastPartial.isEmpty else {
        current.drop()
        // Lets main log what was heard when the name did not match (#603).
        return emit(String(format: "closed %.1f", peak))
      }
      // A one-word answer («так») can end before Apple shows any partial: finalize it, main holds it (#621).
      current.finish { [weak self] text in
        if let self, self.stretch == nil, !text.isEmpty {
          self.lastPartial = text
          emit("partial \(text)")
        }
        emit(String(format: "closed %.1f", peak))
      }
    }
  }

  func report(_ changed: Stretch) {
    guard changed === stretch else { return }
    let text = changed.text
    guard !text.isEmpty, text != lastPartial else { return }
    lastPartial = text
    emit("partial \(text)")
  }

  func dropAll() {
    ring = []
    closedPcm = []
    stretch?.drop()
    stretch = nil
  }

  func handle(_ line: String) {
    let words = line.split(separator: " ", maxSplits: 1).map(String.init)
    let clipPath = words.count == 2 ? words[1] : nil
    switch words.first {
    case "hold":
      // The stretch closed on quiet before main answered: hand back what it heard, main is waiting.
      guard let current = stretch else {
        if let clipPath, !closedPcm.isEmpty { writeWav(closedPcm, to: clipPath) }
        return emit("final \(lastPartial)")
      }
      current.held = true
    case "end":
      guard let current = stretch, current.held else { return emit("final") }
      stretch = nil
      if let clipPath { writeWav(current.pcm, to: clipPath) }
      current.finish { text in emit("final \(text)") }
    case "cancel":
      stretch?.drop()
      stretch = nil
    case "pause":
      _ = DispatchQueue.main.sync { useQueueMic() }
      paused = true
      dropAll()
    case "resume":
      // The echo-cancelled stretch may still hold Marshal's last words: it is not a command.
      if DispatchQueue.main.sync(execute: { useQueueMic() }) { dropAll() }
      paused = false
    case "speaking":
      // Voice processing fails to start on AirPods (#576), and a headset needs none.
      if headsetOutput() {
        paused = false
        emit("speaking listen")
      } else if DispatchQueue.main.sync(execute: { useEchoCancelledMic() }) {
        dropAll()
        paused = false
        emit("speaking listen echo-cancelled")
      } else {
        handle("pause")
        emit("speaking paused")
      }
    case "context":
      contextWords = (words.count == 2 ? words[1] : "").split(separator: "\t").map(String.init)
    default:
      break
    }
  }
}

/// Default input and output both Bluetooth: a headset, whose speaker is in the ear and does not reach the mic.
func headsetOutput() -> Bool {
  func device(_ selector: AudioObjectPropertySelector) -> AudioDeviceID {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var id = AudioDeviceID(0)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    return AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &id) == noErr ? id : 0
  }
  func bluetooth(_ id: AudioDeviceID) -> Bool {
    var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyTransportType, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var transport = UInt32(0)
    var size = UInt32(MemoryLayout<UInt32>.size)
    guard id != 0, AudioObjectGetPropertyData(id, &address, 0, nil, &size, &transport) == noErr else { return false }
    return transport == kAudioDeviceTransportTypeBluetooth || transport == kAudioDeviceTransportTypeBluetoothLE
  }
  return bluetooth(device(kAudioHardwarePropertyDefaultInputDevice)) && bluetooth(device(kAudioHardwarePropertyDefaultOutputDevice))
}

// MARK: - Entry

guard #available(macOS 26.0, *) else {
  if flags.contains("status") { emit("status unsupported"); exit(0) }
  fail("needs macOS 26 or later")
}

Task {
  if flags.contains("status") {
    emit("status \(await assetStatus())")
    exit(0)
  }
  if flags.contains("install") {
    do {
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [makeTranscriber()]) {
        try await request.downloadAndInstall()
      }
      emit("status \(await assetStatus())")
      exit(0)
    } catch {
      fail("cannot install the \(locale.identifier) speech model: \(error.localizedDescription)")
    }
  }
  guard await assetStatus() == "installed" else { fail("the \(locale.identifier) speech model is not installed") }
  guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [makeTranscriber()]) else {
    fail("no audio format for the speech model")
  }
  let listener = Listener(format: format)

  Thread.detachNewThread {
    while let line = readLine() {
      work.async { listener.handle(line.trimmingCharacters(in: .whitespaces)) }
    }
    exit(0)
  }

  if let wav = options["wav"] {
    // Replays a file at real-time pace through the same path, for checks without a mic.
    guard let file = FileManager.default.contents(atPath: wav), let range = file.range(of: Data("data".utf8)) else { fail("cannot read \(wav)") }
    let pcm = file.subdata(in: (range.upperBound + 4)..<file.count)
    let samples: [Float] = pcm.withUnsafeBytes { raw in
      raw.bindMemory(to: Int16.self).map { Float(Int16(littleEndian: $0)) / Float(Int16.max) }
    }
    emit("ready")
    var offset = 0
    while offset < samples.count {
      let chunk = Array(samples[offset..<min(offset + chunkSamples, samples.count)])
      work.async { listener.feed(chunk) }
      offset += chunkSamples
      try? await Task.sleep(nanoseconds: 100_000_000)
    }
    // Trailing silence, so a stretch the file ends in can close or be ended.
    for _ in 0..<30 {
      work.async { listener.feed([Float](repeating: 0, count: chunkSamples)) }
      try? await Task.sleep(nanoseconds: 100_000_000)
    }
    return
  }

  startMicrophone { samples in
    work.async {
      if samples.contains(where: { $0 != 0 }) { lastSoundAt = .now() }
      listener.feed(samples)
    }
  }
  watchForDeafMic()
  emit("ready")
}

// MARK: - Deaf mic watchdog (#625)

// After voice processing hands the mic back, or AirPods reconnect, the queue sometimes delivers only
// digital silence: no word was heard for 15–30 min, and a spoken «так» never reached the answer window.
// A reopened queue did not help (its start even failed, -66681); a fresh process heard at once.
// A real mic always carries some noise, so 20 s without one non-zero sample means a dead input:
// exit, and main starts a new helper.
// ponytail: a truly muted input restarts the helper every ~20 s; back off in main if that shows up.
let deafSeconds: Double = 20
var lastSoundAt = DispatchTime.now()
var deafWatch: DispatchSourceTimer?

func watchForDeafMic() {
  let timer = DispatchSource.makeTimerSource(queue: work)
  timer.schedule(deadline: .now() + 5, repeating: 5, leeway: .seconds(1))
  timer.setEventHandler {
    let silent = Double(DispatchTime.now().uptimeNanoseconds - lastSoundAt.uptimeNanoseconds) / 1e9
    guard silent >= deafSeconds else { return }
    DispatchQueue.main.async {
      // Voice processing while Marshal speaks may pass zeros; resume restarts the clock.
      guard echoBox == nil else { return }
      fail(String(format: "the mic gave no sound for %.0f s, restarting", silent))
    }
  }
  timer.resume()
  deafWatch = timer
}

// MARK: - Audio in

// A C callback cannot capture script state, so it reaches it through inUserData.
final class AudioSink {
  let deliver: ([Float]) -> Void
  init(_ deliver: @escaping ([Float]) -> Void) { self.deliver = deliver }
}

var audioSink: AudioSink?
var audioQueue: AudioQueueRef?

// AudioQueue, not AVAudioEngine: AVAudioEngine crashed with -10868 on AirPods (#52).
func startMicrophone(_ deliver: @escaping ([Float]) -> Void) {
  var format = AudioStreamBasicDescription(
    mSampleRate: Float64(sampleRate),
    mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kLinearPCMFormatFlagIsFloat | kLinearPCMFormatFlagIsPacked,
    mBytesPerPacket: 4,
    mFramesPerPacket: 1,
    mBytesPerFrame: 4,
    mChannelsPerFrame: 1,
    mBitsPerChannel: 32,
    mReserved: 0
  )
  let sink = AudioSink(deliver)
  audioSink = sink
  let callback: AudioQueueInputCallback = { userData, queue, buffer, _, _, _ in
    let count = Int(buffer.pointee.mAudioDataByteSize) / MemoryLayout<Float>.size
    let samples = Array(UnsafeBufferPointer(start: buffer.pointee.mAudioData.assumingMemoryBound(to: Float.self), count: count))
    Unmanaged<AudioSink>.fromOpaque(userData!).takeUnretainedValue().deliver(samples)
    AudioQueueEnqueueBuffer(queue, buffer, 0, nil)
  }
  var status = AudioQueueNewInput(&format, callback, Unmanaged.passUnretained(sink).toOpaque(), nil, nil, 0, &audioQueue)
  guard status == noErr, let queue = audioQueue else { fail("cannot open the microphone (\(status))") }
  pinBuiltInMicrophoneIfBluetooth(queue)
  for _ in 0..<3 {
    var buffer: AudioQueueBufferRef?
    AudioQueueAllocateBuffer(queue, UInt32(chunkSamples * 4), &buffer)
    if let buffer { AudioQueueEnqueueBuffer(queue, buffer, 0, nil) }
  }
  status = AudioQueueStart(queue, nil)
  guard status == noErr else { fail("cannot start the microphone (\(status))") }
  followInputChanges()
}

// An open Bluetooth input holds the headset in HFP: music drops to call quality, and every helper
// restart cuts it. So with a Bluetooth default input the queue is pinned to the built-in mic.
// Call after AudioQueueNewInput and before AudioQueueStart.
private func pinBuiltInMicrophoneIfBluetooth(_ queue: AudioQueueRef) {
  func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
  }
  func transport(_ device: AudioDeviceID) -> UInt32 {
    var property = address(kAudioDevicePropertyTransportType)
    var value = UInt32(0)
    var size = UInt32(MemoryLayout<UInt32>.size)
    return AudioObjectGetPropertyData(device, &property, 0, nil, &size, &value) == noErr ? value : 0
  }
  let system = AudioObjectID(kAudioObjectSystemObject)
  var property = address(kAudioHardwarePropertyDefaultInputDevice)
  var input = AudioDeviceID(0)
  var size = UInt32(MemoryLayout<AudioDeviceID>.size)
  guard AudioObjectGetPropertyData(system, &property, 0, nil, &size, &input) == noErr,
        [kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE].contains(transport(input)) else { return }
  property = address(kAudioHardwarePropertyDevices)
  guard AudioObjectGetPropertyDataSize(system, &property, 0, nil, &size) == noErr else { return }
  var devices = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
  guard AudioObjectGetPropertyData(system, &property, 0, nil, &size, &devices) == noErr else { return }
  for device in devices where transport(device) == kAudioDeviceTransportTypeBuiltIn {
    var streams = address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput)
    var streamsSize = UInt32(0)
    guard AudioObjectGetPropertyDataSize(device, &streams, 0, nil, &streamsSize) == noErr, streamsSize > 0 else { continue }
    var uidProperty = address(kAudioDevicePropertyDeviceUID)
    var uid: CFString = "" as CFString
    var uidSize = UInt32(MemoryLayout<CFString>.size)
    guard AudioObjectGetPropertyData(device, &uidProperty, 0, nil, &uidSize, &uid) == noErr else { continue }
    AudioQueueSetProperty(queue, kAudioQueueProperty_CurrentDevice, &uid, uidSize)
    return
  }
}

// The queue is rebuilt when the default input or the device list changes: a queue stays on the device
// it opened with, and AirPods connecting later left it delivering silence (#560).
var followingInputChanges = false
var pendingRestart: DispatchWorkItem?

private func followInputChanges() {
  guard !followingInputChanges else { return }
  followingInputChanges = true
  let system = AudioObjectID(kAudioObjectSystemObject)
  for selector in [kAudioHardwarePropertyDefaultInputDevice, kAudioHardwarePropertyDevices] {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    AudioObjectAddPropertyListenerBlock(system, &address, DispatchQueue.main) { _, _ in
      // One device switch fires several notifications; rebuild once.
      pendingRestart?.cancel()
      let restart = DispatchWorkItem { restartMicrophone() }
      pendingRestart = restart
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5, execute: restart)
    }
  }
}

private func restartMicrophone() {
  // While the echo-cancelled mic runs there is no queue; leaving it opens one on the new default.
  guard let queue = audioQueue, let sink = audioSink else { return }
  AudioQueueStop(queue, true)
  AudioQueueDispose(queue, true)
  audioQueue = nil
  startMicrophone(sink.deliver)
}

// MARK: - Echo-cancelled mic (#576)

// Raw VoiceProcessingIO: AVAudioEngine's voice processing failed to initialize (-10875) on the
// built-in mic too. The unit removes what the default output plays, other processes' audio included
// (afplay, say, pcm-player): on a test phrase from the MacBook speakers nothing of it was transcribed.
// Its first audio comes ~0.9 s after start, so the start of a phrase cannot be stopped.
final class EchoBox {
  var unit: AudioUnit?
  var pending: [Float] = []
  let deliver: ([Float]) -> Void
  init(_ deliver: @escaping ([Float]) -> Void) { self.deliver = deliver }
}

var echoBox: EchoBox?

/// Main queue. Stops the AudioQueue and opens the voice-processing unit on the default devices.
func useEchoCancelledMic() -> Bool {
  if echoBox != nil { return true }
  guard let queue = audioQueue, let sink = audioSink else { return false }
  AudioQueueStop(queue, true)
  AudioQueueDispose(queue, true)
  audioQueue = nil
  if startEchoUnit(sink.deliver) { return true }
  emit("error voice processing did not start, pausing while Marshal speaks")
  startMicrophone(sink.deliver)
  return false
}

/// Main queue. Back to the plain AudioQueue; true when the echo-cancelled mic was running.
func useQueueMic() -> Bool {
  guard let box = echoBox, let unit = box.unit else { return false }
  AudioOutputUnitStop(unit)
  AudioUnitUninitialize(unit)
  AudioComponentInstanceDispose(unit)
  echoBox = nil
  if let sink = audioSink { startMicrophone(sink.deliver) }
  // The voice-processing unit may pass zeros while Marshal speaks: the queue gets a fresh clock.
  work.async { lastSoundAt = .now() }
  return true
}

private func startEchoUnit(_ deliver: @escaping ([Float]) -> Void) -> Bool {
  var description = AudioComponentDescription(
    componentType: kAudioUnitType_Output,
    componentSubType: kAudioUnitSubType_VoiceProcessingIO,
    componentManufacturer: kAudioUnitManufacturer_Apple,
    componentFlags: 0,
    componentFlagsMask: 0
  )
  guard let component = AudioComponentFindNext(nil, &description) else { return false }
  var created: AudioUnit?
  guard AudioComponentInstanceNew(component, &created) == noErr, let unit = created else { return false }
  let box = EchoBox(deliver)
  box.unit = unit
  var enable: UInt32 = 1
  var format = AudioStreamBasicDescription(
    mSampleRate: Float64(sampleRate),
    mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kLinearPCMFormatFlagIsFloat | kLinearPCMFormatFlagIsPacked,
    mBytesPerPacket: 4,
    mFramesPerPacket: 1,
    mBytesPerFrame: 4,
    mChannelsPerFrame: 1,
    mBitsPerChannel: 32,
    mReserved: 0
  )
  let formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
  // Marshal's voice plays at full level: the unit ducks other audio by default.
  var ducking = AUVoiceIOOtherAudioDuckingConfiguration(mEnableAdvancedDucking: false, mDuckingLevel: .min)
  var input = AURenderCallbackStruct(inputProc: { refCon, flags, timeStamp, _, frames, _ in
    let box = Unmanaged<EchoBox>.fromOpaque(refCon).takeUnretainedValue()
    guard let unit = box.unit else { return noErr }
    var samples = [Float](repeating: 0, count: Int(frames))
    let status: OSStatus = samples.withUnsafeMutableBytes { raw in
      var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: frames * 4, mData: raw.baseAddress))
      return AudioUnitRender(unit, flags, timeStamp, 1, frames, &list)
    }
    guard status == noErr else { return status }
    // The listener counts levels and quiet in 100 ms chunks, as the AudioQueue delivers them.
    box.pending.append(contentsOf: samples)
    while box.pending.count >= chunkSamples {
      box.deliver(Array(box.pending.prefix(chunkSamples)))
      box.pending.removeFirst(chunkSamples)
    }
    return noErr
  }, inputProcRefCon: Unmanaged.passUnretained(box).toOpaque())
  // The unit also drives the output; it plays silence.
  var output = AURenderCallbackStruct(inputProc: { _, _, _, _, _, data in
    if let data { for buffer in UnsafeMutableAudioBufferListPointer(data) { memset(buffer.mData, 0, Int(buffer.mDataByteSize)) } }
    return noErr
  }, inputProcRefCon: nil)
  let steps: [() -> OSStatus] = [
    { AudioUnitSetProperty(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &enable, 4) },
    { AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &format, formatSize) },
    { AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &format, formatSize) },
    { AudioUnitSetProperty(unit, kAUVoiceIOProperty_OtherAudioDuckingConfiguration, kAudioUnitScope_Global, 0, &ducking, UInt32(MemoryLayout<AUVoiceIOOtherAudioDuckingConfiguration>.size)) },
    { AudioUnitSetProperty(unit, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 1, &input, UInt32(MemoryLayout<AURenderCallbackStruct>.size)) },
    { AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &output, UInt32(MemoryLayout<AURenderCallbackStruct>.size)) },
    { AudioUnitInitialize(unit) },
    { AudioOutputUnitStart(unit) },
  ]
  for step in steps where step() != noErr {
    AudioUnitUninitialize(unit)
    AudioComponentInstanceDispose(unit)
    return false
  }
  echoBox = box
  return true
}

let signalSources = [SIGTERM, SIGINT].map { signalNumber -> DispatchSourceSignal in
  signal(signalNumber, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: .main)
  source.setEventHandler {
    if let queue = audioQueue { AudioQueueStop(queue, true) }
    if let unit = echoBox?.unit { AudioOutputUnitStop(unit) }
    exit(0)
  }
  source.resume()
  return source
}

dispatchMain()
