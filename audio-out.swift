import Foundation
import AudioToolbox
import CoreAudio
import Darwin

struct AudioDeviceInfo: Codable {
    let id: UInt32
    let uid: String
    let name: String
    let outputChannels: Int
    let sampleRate: Double
    let isDefault: Bool
}

func getAudioObjectProperty<T>(
    objectID: AudioObjectID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
    element: AudioObjectPropertyElement = kAudioObjectPropertyElementMain,
    defaultValue: T
) -> (OSStatus, T) {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: element)
    var size = UInt32(MemoryLayout<T>.size)
    var value = defaultValue
    let status = withUnsafeMutablePointer(to: &value) { ptr in
        AudioObjectGetPropertyData(objectID, &address, 0, nil, &size, UnsafeMutableRawPointer(ptr))
    }
    return (status, value)
}

func getAudioObjectStringProperty(
    objectID: AudioObjectID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
) -> String? {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain
    )
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var cfStr: Unmanaged<CFString>?
    let status = AudioObjectGetPropertyData(objectID, &address, 0, nil, &size, &cfStr)
    guard status == noErr, let strRef = cfStr else { return nil }
    return strRef.takeRetainedValue() as String
}

func getOutputChannelCount(deviceID: AudioObjectID) -> Int {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: kAudioDevicePropertyScopeOutput,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &size) == noErr, size > 0 else {
        return 0
    }
    let rawPtr = UnsafeMutableRawPointer.allocate(
        byteCount: Int(size),
        alignment: MemoryLayout<AudioBufferList>.alignment
    )
    defer { rawPtr.deallocate() }
    let bufferListPtr = rawPtr.assumingMemoryBound(to: AudioBufferList.self)
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, bufferListPtr) == noErr else {
        return 0
    }
    let buffers = UnsafeMutableAudioBufferListPointer(bufferListPtr)
    var totalChannels = 0
    for buf in buffers {
        totalChannels += Int(buf.mNumberChannels)
    }
    return totalChannels
}

func listOutputDevices() -> [AudioDeviceInfo] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr,
          size > 0 else {
        return []
    }
    let count = Int(size) / MemoryLayout<AudioObjectID>.size
    var deviceIDs = [AudioObjectID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &deviceIDs) == noErr else {
        return []
    }

    let (defStatus, defaultDeviceID) = getAudioObjectProperty(
        objectID: AudioObjectID(kAudioObjectSystemObject),
        selector: kAudioHardwarePropertyDefaultOutputDevice,
        defaultValue: AudioObjectID(0)
    )

    var result: [AudioDeviceInfo] = []
    for devID in deviceIDs {
        let channels = getOutputChannelCount(deviceID: devID)
        guard channels > 0 else { continue }
        guard let uid = getAudioObjectStringProperty(objectID: devID, selector: kAudioDevicePropertyDeviceUID) else {
            continue
        }
        let name = getAudioObjectStringProperty(objectID: devID, selector: kAudioDevicePropertyDeviceNameCFString) ?? uid
        let (rateStatus, sampleRate) = getAudioObjectProperty(
            objectID: devID,
            selector: kAudioDevicePropertyNominalSampleRate,
            defaultValue: Double(48000.0)
        )
        let isDefault = (defStatus == noErr && devID == defaultDeviceID)
        result.append(AudioDeviceInfo(
            id: devID,
            uid: uid,
            name: name,
            outputChannels: channels,
            sampleRate: rateStatus == noErr ? sampleRate : 48000.0,
            isDefault: isDefault
        ))
    }
    return result
}

final class AudioQueueOutput: @unchecked Sendable {
    let label: String
    let isPrimary: Bool
    private var queue: AudioQueueRef?
    private let bufferCount: Int
    private let bufferByteSize: Int
    private var freeBuffers: [AudioQueueBufferRef] = []
    private let lock = NSLock()
    private let freeSemaphore: DispatchSemaphore
    private let stopSemaphore = DispatchSemaphore(value: 0)
    private var started = false
    private var enqueuedCount = 0
    private var enqueuedFrames: UInt64 = 0
    private var completedFrames: UInt64 = 0
    private var lastReportedFrames: UInt64 = 0
    private var bufferFrameMap: [UInt: UInt64] = [:]
    private let bytesPerFrame: Int
    private var stopped = false
    private var isRunning: UInt32 = 0

    init(deviceUID: String, sampleRate: Double, channels: UInt32, label: String, isPrimary: Bool, bufferCount: Int = 10, framesPerBuffer: Int = 2048) throws {
        self.label = label
        self.isPrimary = isPrimary
        self.bufferCount = bufferCount
        let bpf = Int(channels) * 2
        self.bytesPerFrame = bpf
        self.bufferByteSize = framesPerBuffer * bpf
        self.freeSemaphore = DispatchSemaphore(value: bufferCount)

        var asbd = AudioStreamBasicDescription(
            mSampleRate: sampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
            mBytesPerPacket: UInt32(bpf),
            mFramesPerPacket: 1,
            mBytesPerFrame: UInt32(bpf),
            mChannelsPerFrame: channels,
            mBitsPerChannel: 16,
            mReserved: 0
        )

        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        var createdQueue: AudioQueueRef?
        let status = AudioQueueNewOutput(
            &asbd,
            { userData, _, buffer in
                guard let userData else { return }
                let instance = Unmanaged<AudioQueueOutput>.fromOpaque(userData).takeUnretainedValue()
                instance.recycleBuffer(buffer)
            },
            selfPtr,
            nil,
            nil,
            0,
            &createdQueue
        )
        guard status == noErr, let q = createdQueue else {
            throw NSError(domain: "AudioQueue", code: Int(status), userInfo: [NSLocalizedDescriptionKey: "AudioQueueNewOutput failed (\(status))"])
        }
        self.queue = q

        var cfUID: Unmanaged<CFString> = Unmanaged.passRetained(deviceUID as CFString)
        defer { cfUID.release() }
        let devStatus = withUnsafePointer(to: &cfUID) { ptr in
            AudioQueueSetProperty(
                q,
                kAudioQueueProperty_CurrentDevice,
                UnsafeRawPointer(ptr),
                UInt32(MemoryLayout<Unmanaged<CFString>>.size)
            )
        }
        if devStatus != noErr {
            AudioQueueDispose(q, true)
            self.queue = nil
            throw NSError(domain: "AudioQueue", code: Int(devStatus), userInfo: [NSLocalizedDescriptionKey: "Failed to bind device UID \(deviceUID) (\(devStatus))"])
        }

        let propStatus = AudioQueueAddPropertyListener(
            q,
            kAudioQueueProperty_IsRunning,
            { userData, aq, propID in
                guard let userData, propID == kAudioQueueProperty_IsRunning else { return }
                let instance = Unmanaged<AudioQueueOutput>.fromOpaque(userData).takeUnretainedValue()
                var running: UInt32 = 0
                var size = UInt32(MemoryLayout<UInt32>.size)
                if AudioQueueGetProperty(aq, kAudioQueueProperty_IsRunning, &running, &size) == noErr {
                    instance.handleRunningStateChanged(running)
                }
            },
            selfPtr
        )
        if propStatus != noErr {
            fputs("[\(label)] warning: AudioQueueAddPropertyListener failed (\(propStatus))\n", stderr)
        }

        for _ in 0..<bufferCount {
            var buf: AudioQueueBufferRef?
            let allocStatus = AudioQueueAllocateBuffer(q, UInt32(bufferByteSize), &buf)
            if allocStatus != noErr || buf == nil {
                AudioQueueDispose(q, true)
                self.queue = nil
                throw NSError(domain: "AudioQueue", code: Int(allocStatus), userInfo: [NSLocalizedDescriptionKey: "AudioQueueAllocateBuffer failed (\(allocStatus))"])
            }
            freeBuffers.append(buf!)
        }
    }

    var chunkByteSize: Int { bufferByteSize }

    private func recycleBuffer(_ buffer: AudioQueueBufferRef) {
        let key = UInt(bitPattern: buffer)
        var report: (UInt64, UInt64)?
        lock.lock()
        if let frames = bufferFrameMap.removeValue(forKey: key), frames > 0 {
            completedFrames += frames
            if isPrimary && (completedFrames - lastReportedFrames >= 4096) {
                lastReportedFrames = completedFrames
                report = (completedFrames, enqueuedFrames)
            }
        }
        freeBuffers.append(buffer)
        lock.unlock()
        freeSemaphore.signal()
        if let (comp, enq) = report {
            let line = "PROGRESS \(comp) \(enq)\n"
            FileHandle.standardOutput.write(Data(line.utf8))
        }
    }

    private func handleRunningStateChanged(_ running: UInt32) {
        lock.lock()
        isRunning = running
        let shouldSignal = (running == 0 && stopped)
        lock.unlock()
        if shouldSignal {
            stopSemaphore.signal()
        }
    }

    func enqueue(_ data: UnsafeRawPointer, byteCount: Int) -> Bool {
        guard byteCount > 0, let q = queue else { return true }
        if isPrimary {
            freeSemaphore.wait()
        } else {
            // Monitor queue must never stall the primary virtual-mic feed
            if freeSemaphore.wait(timeout: .now() + .milliseconds(15)) == .timedOut {
                return false
            }
        }

        lock.lock()
        guard !freeBuffers.isEmpty else {
            lock.unlock()
            return false
        }
        let buf = freeBuffers.removeFirst()
        lock.unlock()

        let copyBytes = min(byteCount, bufferByteSize)
        let frames = UInt64(copyBytes / bytesPerFrame)
        memcpy(buf.pointee.mAudioData, data, copyBytes)
        buf.pointee.mAudioDataByteSize = UInt32(copyBytes)

        let key = UInt(bitPattern: buf)
        lock.lock()
        bufferFrameMap[key] = frames
        enqueuedFrames += frames
        lock.unlock()

        let enqStatus = AudioQueueEnqueueBuffer(q, buf, 0, nil)
        if enqStatus != noErr {
            lock.lock()
            bufferFrameMap.removeValue(forKey: key)
            enqueuedFrames -= frames
            lock.unlock()
            recycleBuffer(buf)
            fputs("[\(label)] enqueue error: \(enqStatus)\n", stderr)
            return false
        }

        enqueuedCount += 1
        if !started && enqueuedCount >= 2 {
            let startStatus = AudioQueueStart(q, nil)
            if startStatus == noErr {
                started = true
                lock.lock()
                isRunning = 1
                lock.unlock()
            } else {
                fputs("[\(label)] AudioQueueStart error: \(startStatus)\n", stderr)
            }
        }
        return true
    }

    func drainAndClose() {
        guard let q = queue else { return }
        if !started && enqueuedCount > 0 {
            let startStatus = AudioQueueStart(q, nil)
            if startStatus == noErr {
                started = true
                lock.lock()
                isRunning = 1
                lock.unlock()
            }
        }

        if started {
            lock.lock()
            stopped = true
            lock.unlock()

            AudioQueueFlush(q)
            AudioQueueStop(q, false)

            var running: UInt32 = 0
            var size = UInt32(MemoryLayout<UInt32>.size)
            if AudioQueueGetProperty(q, kAudioQueueProperty_IsRunning, &running, &size) == noErr && running != 0 {
                _ = stopSemaphore.wait(timeout: .now() + .seconds(5))
            }
        }

        AudioQueueDispose(q, true)
        queue = nil

        if isPrimary {
            lock.lock()
            let finalCompleted = max(completedFrames, enqueuedFrames)
            let finalEnqueued = enqueuedFrames
            lock.unlock()
            let line = "PROGRESS \(finalCompleted) \(finalEnqueued)\n"
            FileHandle.standardOutput.write(Data(line.utf8))
        }
    }
}

func printUsage() {
    let msg = """
    Usage:
      audio-out list
      audio-out play --device-uid <uid> [--monitor-uid <uid>] [--rate 48000] [--channels 2]
    """
    fputs(msg + "\n", stderr)
}

func runList() -> Int32 {
    let devices = listOutputDevices()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    do {
        let data = try encoder.encode(devices)
        if let str = String(data: data, encoding: .utf8) {
            print(str)
        }
        return 0
    } catch {
        fputs("JSON encode error: \(error)\n", stderr)
        return 1
    }
}

func runPlay(args: [String]) -> Int32 {
    var deviceUID: String?
    var monitorUID: String?
    var rate: Double = 48000
    var channels: UInt32 = 2

    var i = 0
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--device-uid":
            i += 1
            if i < args.count { deviceUID = args[i] }
        case "--monitor-uid":
            i += 1
            if i < args.count { monitorUID = args[i] }
        case "--rate":
            i += 1
            if i < args.count, let v = Double(args[i]), v > 0 { rate = v }
        case "--channels":
            i += 1
            if i < args.count, let v = UInt32(args[i]), v > 0 { channels = v }
        default:
            break
        }
        i += 1
    }

    guard let primaryUID = deviceUID, !primaryUID.isEmpty else {
        fputs("Error: --device-uid is required\n", stderr)
        printUsage()
        return 2
    }

    let available = listOutputDevices()
    guard available.contains(where: { $0.uid == primaryUID }) else {
        fputs("Error: output device UID not found: \(primaryUID)\n", stderr)
        return 3
    }

    let primaryQueue: AudioQueueOutput
    do {
        primaryQueue = try AudioQueueOutput(
            deviceUID: primaryUID,
            sampleRate: rate,
            channels: channels,
            label: "primary",
            isPrimary: true
        )
    } catch {
        fputs("Error initializing primary AudioQueue: \(error)\n", stderr)
        return 4
    }

    var monitorQueue: AudioQueueOutput?
    if let monUID = monitorUID, !monUID.isEmpty, monUID != primaryUID {
        if available.contains(where: { $0.uid == monUID }) {
            do {
                monitorQueue = try AudioQueueOutput(
                    deviceUID: monUID,
                    sampleRate: rate,
                    channels: channels,
                    label: "monitor",
                    isPrimary: false
                )
            } catch {
                fputs("Warning: failed to initialize monitor AudioQueue (\(monUID)): \(error)\n", stderr)
            }
        } else {
            fputs("Warning: monitor device UID not found: \(monUID)\n", stderr)
        }
    }

    // Wakeup self-pipe for graceful SIGTERM / SIGINT handling
    var wakeupPipe: [Int32] = [0, 0]
    pipe(&wakeupPipe)
    let wakeReadFD = wakeupPipe[0]
    let wakeWriteFD = wakeupPipe[1]

    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    signal(SIGPIPE, SIG_IGN)

    let sigQueue = DispatchQueue(label: "audio-out.signals")
    let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: sigQueue)
    termSrc.setEventHandler {
        var b: UInt8 = 1
        _ = Darwin.write(wakeWriteFD, &b, 1)
    }
    termSrc.resume()

    let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: sigQueue)
    intSrc.setEventHandler {
        var b: UInt8 = 1
        _ = Darwin.write(wakeWriteFD, &b, 1)
    }
    intSrc.resume()

    let chunkSize = primaryQueue.chunkByteSize
    let bytesPerFrame = Int(channels) * 2
    let rawBuffer = UnsafeMutablePointer<UInt8>.allocate(capacity: chunkSize)
    defer {
        rawBuffer.deallocate()
        termSrc.cancel()
        intSrc.cancel()
        close(wakeReadFD)
        close(wakeWriteFD)
    }

    var filled = 0
    var shouldStop = false

    while !shouldStop {
        var fds = [
            pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0),
            pollfd(fd: wakeReadFD, events: Int16(POLLIN), revents: 0)
        ]
        let pollRes = poll(&fds, 2, -1)
        if pollRes < 0 {
            if errno == EINTR { continue }
            break
        }

        if (fds[1].revents & Int16(POLLIN)) != 0 {
            shouldStop = true
            break
        }

        if (fds[0].revents & Int16(POLLIN | POLLHUP | POLLERR)) != 0 {
            let space = chunkSize - filled
            let n = Darwin.read(STDIN_FILENO, rawBuffer.advanced(by: filled), space)
            if n < 0 {
                if errno == EINTR { continue }
                break
            }
            if n == 0 {
                // EOF
                break
            }
            filled += n
            if filled == chunkSize {
                _ = primaryQueue.enqueue(rawBuffer, byteCount: filled)
                _ = monitorQueue?.enqueue(rawBuffer, byteCount: filled)
                filled = 0
            }
        }
    }

    // Flush any remaining partial frames aligned to bytesPerFrame
    let alignedRemaining = (filled / bytesPerFrame) * bytesPerFrame
    if alignedRemaining > 0 {
        _ = primaryQueue.enqueue(rawBuffer, byteCount: alignedRemaining)
        _ = monitorQueue?.enqueue(rawBuffer, byteCount: alignedRemaining)
    }

    primaryQueue.drainAndClose()
    monitorQueue?.drainAndClose()
    return 0
}

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else {
    printUsage()
    exit(2)
}

switch cmd {
case "list":
    exit(runList())
case "play":
    exit(runPlay(args: Array(args.dropFirst())))
default:
    printUsage()
    exit(2)
}
