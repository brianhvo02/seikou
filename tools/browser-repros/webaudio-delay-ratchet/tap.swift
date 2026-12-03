// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Records what the WebKit GPU processes (which play Safari's Web Audio) send to the output, through a CoreAudio
// process tap, as 32-bit float stereo PCM. macOS 14.2 or later; the terminal needs the "System Audio Recording"
// permission.
//
//   swiftc -O tap.swift -o tap && ./tap <seconds> <out.f32>          (prints the sample rate)
//   ./tap <seconds> <out.f32> --all                                  (every process, not only WebKit's)

import AudioToolbox
import CoreAudio
import Foundation

func fail(_ what: String, _ status: OSStatus = 0) -> Never {
  FileHandle.standardError.write("\(what) (\(status))\n".data(using: .utf8)!)
  exit(1)
}

func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}

func string(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
  var addr = address(selector)
  var value: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &value) == noErr, let value else { return nil }
  return value.takeRetainedValue() as String
}

/// The audio process objects whose bundle id contains `needle`.
func processes(matching needle: String) -> [AudioObjectID] {
  var addr = address(kAudioHardwarePropertyProcessObjectList)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return [] }
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else { return [] }
  return ids.filter { (string($0, kAudioProcessPropertyBundleID) ?? "").contains(needle) }
}

let args = CommandLine.arguments
guard args.count >= 3, let seconds = Double(args[1]) else { fail("usage: tap <seconds> <out.f32> [--all]") }
let everything = args.contains("--all")

let description: CATapDescription
if everything {
  description = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
} else {
  let webkit = processes(matching: "com.apple.WebKit.GPU")
  if webkit.isEmpty { fail("no WebKit GPU process is playing audio; start the page first") }
  description = CATapDescription(stereoMixdownOfProcesses: webkit)
}
description.uuid = UUID()
description.muteBehavior = .unmuted
description.isPrivate = true

var tap = AudioObjectID(kAudioObjectUnknown)
var status = AudioHardwareCreateProcessTap(description, &tap)
if status != noErr { fail("AudioHardwareCreateProcessTap", status) }
defer { AudioHardwareDestroyProcessTap(tap) }

var format = AudioStreamBasicDescription()
var formatAddr = address(kAudioTapPropertyFormat)
var formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
status = AudioObjectGetPropertyData(tap, &formatAddr, 0, nil, &formatSize, &format)
if status != noErr { fail("kAudioTapPropertyFormat", status) }

let aggregate: [String: Any] = [
  kAudioAggregateDeviceNameKey: "browser-repro-tap",
  kAudioAggregateDeviceUIDKey: UUID().uuidString,
  kAudioAggregateDeviceIsPrivateKey: true,
  kAudioAggregateDeviceIsStackedKey: false,
  kAudioAggregateDeviceTapAutoStartKey: true,
  kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: description.uuid.uuidString, kAudioSubTapDriftCompensationKey: false]],
]
var device = AudioObjectID(kAudioObjectUnknown)
status = AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &device)
if status != noErr { fail("AudioHardwareCreateAggregateDevice", status) }
defer { AudioHardwareDestroyAggregateDevice(device) }

FileManager.default.createFile(atPath: args[2], contents: nil)
guard let out = FileHandle(forWritingAtPath: args[2]) else { fail("cannot write \(args[2])") }
let channels = Int(format.mChannelsPerFrame)
var frames = 0
var firstSampleEpoch = 0.0
var timebase = mach_timebase_info_data_t()
mach_timebase_info(&timebase)
var procID: AudioDeviceIOProcID?
let queue = DispatchQueue(label: "tap")
status = AudioDeviceCreateIOProcIDWithBlock(&procID, device, queue) { _, input, inputTime, _, _ in
  if firstSampleEpoch == 0 {
    // the wall-clock time of the first sample, so a recording can be laid against the page's wall-clock grid
    let now = mach_absolute_time()
    let host = inputTime.pointee.mHostTime
    let ago = Double(now > host ? now - host : 0) * Double(timebase.numer) / Double(timebase.denom) / 1e9
    firstSampleEpoch = Date().timeIntervalSince1970 - ago
  }
  let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
  // one interleaved buffer, or one buffer a channel: write interleaved either way
  if buffers.count == 1, let data = buffers[0].mData {
    out.write(Data(bytes: data, count: Int(buffers[0].mDataByteSize)))
    frames += Int(buffers[0].mDataByteSize) / (4 * channels)
  } else if buffers.count >= 2, let left = buffers[0].mData, let right = buffers[1].mData {
    let n = Int(buffers[0].mDataByteSize) / 4
    var interleaved = [Float32](repeating: 0, count: n * 2)
    let l = left.bindMemory(to: Float32.self, capacity: n), r = right.bindMemory(to: Float32.self, capacity: n)
    for i in 0..<n { interleaved[2 * i] = l[i]; interleaved[2 * i + 1] = r[i] }
    interleaved.withUnsafeBytes { out.write(Data($0)) }
    frames += n
  }
}
if status != noErr { fail("AudioDeviceCreateIOProcIDWithBlock", status) }
status = AudioDeviceStart(device, procID)
if status != noErr { fail("AudioDeviceStart", status) }
Thread.sleep(forTimeInterval: seconds)
AudioDeviceStop(device, procID)
if let procID { AudioDeviceDestroyIOProcID(device, procID) }
queue.sync {}
try? out.close()
print("sampleRate \(Int(format.mSampleRate)) channels \(channels) frames \(frames) firstSampleEpoch \(String(format: "%.4f", firstSampleEpoch))")
