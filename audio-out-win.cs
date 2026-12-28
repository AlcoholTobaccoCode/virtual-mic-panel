using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace VirtualMicAudioOut
{
    internal sealed class AudioDeviceInfo
    {
        public int Id;
        public string Uid;
        public string Name;
        public int OutputChannels;
        public int SampleRate;
        public bool IsDefault;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    internal struct WAVEOUTCAPSW
    {
        public ushort wMid;
        public ushort wPid;
        public uint vDriverVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szPname;
        public uint dwFormats;
        public ushort wChannels;
        public ushort wReserved1;
        public uint dwSupport;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct WAVEHDR
    {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public uint dwLoops;
        public IntPtr lpNext;
        public IntPtr reserved;
    }

    internal static class WinMM
    {
        public const ushort WAVE_FORMAT_PCM = 1;
        public const uint CALLBACK_EVENT = 0x00050000;
        public const uint WHDR_DONE = 0x00000001;
        public const uint WHDR_PREPARED = 0x00000002;
        public const int MMSYSERR_NOERROR = 0;

        [DllImport("winmm.dll")]
        public static extern uint waveOutGetNumDevs();

        [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
        public static extern int waveOutGetDevCapsW(IntPtr uDeviceID, out WAVEOUTCAPSW pwoc, uint cbwoc);

        [DllImport("winmm.dll")]
        public static extern int waveOutOpen(
            out IntPtr phwo,
            uint uDeviceID,
            ref WAVEFORMATEX pwfx,
            IntPtr dwCallback,
            IntPtr dwInstance,
            uint fdwOpen
        );

        [DllImport("winmm.dll")]
        public static extern int waveOutPrepareHeader(IntPtr hwo, IntPtr pwh, uint cbwh);

        [DllImport("winmm.dll")]
        public static extern int waveOutUnprepareHeader(IntPtr hwo, IntPtr pwh, uint cbwh);

        [DllImport("winmm.dll")]
        public static extern int waveOutWrite(IntPtr hwo, IntPtr pwh, uint cbwh);

        [DllImport("winmm.dll")]
        public static extern int waveOutReset(IntPtr hwo);

        [DllImport("winmm.dll")]
        public static extern int waveOutClose(IntPtr hwo);
    }

    internal sealed class WaveOutStream : IDisposable
    {
        private sealed class BufferSlot
        {
            public byte[] Data;
            public GCHandle DataPin;
            public IntPtr HeaderPtr;
            public ulong Frames;
            public bool InFlight;
        }

        private readonly string _label;
        private readonly bool _isPrimary;
        private readonly int _bytesPerFrame;
        private readonly int _bufferByteSize;
        private readonly uint _headerSize;
        private readonly int _bufLenOffset;
        private readonly int _flagsOffset;
        private readonly AutoResetEvent _doneEvent;
        private readonly BufferSlot[] _slots;

        private IntPtr _hWaveOut = IntPtr.Zero;
        private ulong _enqueuedFrames;
        private ulong _completedFrames;
        private ulong _lastReportedFrames;
        private bool _disposed;

        public int ChunkByteSize
        {
            get { return _bufferByteSize; }
        }

        public WaveOutStream(
            uint deviceId,
            uint sampleRate,
            ushort channels,
            string label,
            bool isPrimary,
            int bufferCount = 12,
            int framesPerBuffer = 2048
        )
        {
            _label = label;
            _isPrimary = isPrimary;
            _bytesPerFrame = channels * 2;
            _bufferByteSize = framesPerBuffer * _bytesPerFrame;
            _headerSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
            _bufLenOffset = (int)Marshal.OffsetOf(typeof(WAVEHDR), "dwBufferLength");
            _flagsOffset = (int)Marshal.OffsetOf(typeof(WAVEHDR), "dwFlags");
            _doneEvent = new AutoResetEvent(false);

            var fmt = new WAVEFORMATEX
            {
                wFormatTag = WinMM.WAVE_FORMAT_PCM,
                nChannels = channels,
                nSamplesPerSec = sampleRate,
                nBlockAlign = (ushort)_bytesPerFrame,
                nAvgBytesPerSec = sampleRate * (uint)_bytesPerFrame,
                wBitsPerSample = 16,
                cbSize = 0
            };

            int openRes = WinMM.waveOutOpen(
                out _hWaveOut,
                deviceId,
                ref fmt,
                _doneEvent.SafeWaitHandle.DangerousGetHandle(),
                IntPtr.Zero,
                WinMM.CALLBACK_EVENT
            );
            if (openRes != WinMM.MMSYSERR_NOERROR || _hWaveOut == IntPtr.Zero)
            {
                _doneEvent.Dispose();
                throw new InvalidOperationException(
                    string.Format("waveOutOpen failed for device {0} (code {1})", deviceId, openRes)
                );
            }

            _slots = new BufferSlot[bufferCount];
            for (int i = 0; i < bufferCount; i++)
            {
                var data = new byte[_bufferByteSize];
                var pin = GCHandle.Alloc(data, GCHandleType.Pinned);
                IntPtr hdrPtr = Marshal.AllocHGlobal((int)_headerSize);

                var hdr = new WAVEHDR
                {
                    lpData = pin.AddrOfPinnedObject(),
                    dwBufferLength = (uint)_bufferByteSize,
                    dwBytesRecorded = 0,
                    dwUser = IntPtr.Zero,
                    dwFlags = 0,
                    dwLoops = 0,
                    lpNext = IntPtr.Zero,
                    reserved = IntPtr.Zero
                };
                Marshal.StructureToPtr(hdr, hdrPtr, false);

                int prepRes = WinMM.waveOutPrepareHeader(_hWaveOut, hdrPtr, _headerSize);
                if (prepRes != WinMM.MMSYSERR_NOERROR)
                {
                    Marshal.FreeHGlobal(hdrPtr);
                    pin.Free();
                    Dispose();
                    throw new InvalidOperationException(
                        string.Format("waveOutPrepareHeader failed (code {0})", prepRes)
                    );
                }

                _slots[i] = new BufferSlot
                {
                    Data = data,
                    DataPin = pin,
                    HeaderPtr = hdrPtr,
                    Frames = 0,
                    InFlight = false
                };
            }
        }

        private void ReapCompleted()
        {
            ulong? reportComp = null;
            ulong reportEnq = 0;

            for (int i = 0; i < _slots.Length; i++)
            {
                var s = _slots[i];
                if (s == null || !s.InFlight) continue;
                uint flags = (uint)Marshal.ReadInt32(s.HeaderPtr, _flagsOffset);
                if ((flags & WinMM.WHDR_DONE) != 0)
                {
                    s.InFlight = false;
                    _completedFrames += s.Frames;
                    s.Frames = 0;
                    if (_isPrimary && (_completedFrames - _lastReportedFrames >= 4096))
                    {
                        _lastReportedFrames = _completedFrames;
                        reportComp = _completedFrames;
                        reportEnq = _enqueuedFrames;
                    }
                }
            }

            if (reportComp.HasValue)
            {
                Console.Out.Write("PROGRESS {0} {1}\n", reportComp.Value, reportEnq);
                Console.Out.Flush();
            }
        }

        private BufferSlot AcquireFreeSlot(ref bool stopFlag)
        {
            ReapCompleted();
            for (int i = 0; i < _slots.Length; i++)
            {
                if (!_slots[i].InFlight) return _slots[i];
            }

            if (!_isPrimary)
            {
                // Monitor stream must never block primary virtual-mic feed
                _doneEvent.WaitOne(15);
                ReapCompleted();
                for (int i = 0; i < _slots.Length; i++)
                {
                    if (!_slots[i].InFlight) return _slots[i];
                }
                return null;
            }

            while (!stopFlag)
            {
                _doneEvent.WaitOne(25);
                ReapCompleted();
                for (int i = 0; i < _slots.Length; i++)
                {
                    if (!_slots[i].InFlight) return _slots[i];
                }
            }
            return null;
        }

        public bool Enqueue(byte[] src, int byteCount, ref bool stopFlag)
        {
            if (byteCount <= 0 || _hWaveOut == IntPtr.Zero) return true;

            var slot = AcquireFreeSlot(ref stopFlag);
            if (slot == null) return false;

            int copyBytes = Math.Min(byteCount, _bufferByteSize);
            int alignedBytes = (copyBytes / _bytesPerFrame) * _bytesPerFrame;
            if (alignedBytes <= 0) return true;

            Buffer.BlockCopy(src, 0, slot.Data, 0, alignedBytes);
            Marshal.WriteInt32(slot.HeaderPtr, _bufLenOffset, alignedBytes);

            uint curFlags = (uint)Marshal.ReadInt32(slot.HeaderPtr, _flagsOffset);
            curFlags &= ~WinMM.WHDR_DONE;
            Marshal.WriteInt32(slot.HeaderPtr, _flagsOffset, unchecked((int)curFlags));

            ulong frames = (ulong)(alignedBytes / _bytesPerFrame);
            slot.Frames = frames;
            slot.InFlight = true;
            _enqueuedFrames += frames;

            int writeRes = WinMM.waveOutWrite(_hWaveOut, slot.HeaderPtr, _headerSize);
            if (writeRes != WinMM.MMSYSERR_NOERROR)
            {
                slot.InFlight = false;
                slot.Frames = 0;
                _enqueuedFrames -= frames;
                Console.Error.WriteLine("[{0}] waveOutWrite error: {1}", _label, writeRes);
                return false;
            }
            return true;
        }

        public void DrainAndClose(bool immediateStop)
        {
            if (_hWaveOut == IntPtr.Zero) return;

            if (!immediateStop)
            {
                DateTime deadline = DateTime.UtcNow.AddSeconds(5);
                while (DateTime.UtcNow < deadline)
                {
                    ReapCompleted();
                    bool anyInFlight = false;
                    for (int i = 0; i < _slots.Length; i++)
                    {
                        if (_slots[i] != null && _slots[i].InFlight)
                        {
                            anyInFlight = true;
                            break;
                        }
                    }
                    if (!anyInFlight) break;
                    _doneEvent.WaitOne(20);
                }
            }

            Dispose();

            if (_isPrimary)
            {
                ulong finalComp = Math.Max(_completedFrames, _enqueuedFrames);
                Console.Out.Write("PROGRESS {0} {1}\n", finalComp, _enqueuedFrames);
                Console.Out.Flush();
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;

            if (_hWaveOut != IntPtr.Zero)
            {
                WinMM.waveOutReset(_hWaveOut);
                if (_slots != null)
                {
                    for (int i = 0; i < _slots.Length; i++)
                    {
                        var s = _slots[i];
                        if (s == null) continue;
                        if (s.HeaderPtr != IntPtr.Zero)
                        {
                            Marshal.WriteInt32(s.HeaderPtr, _bufLenOffset, _bufferByteSize);
                            WinMM.waveOutUnprepareHeader(_hWaveOut, s.HeaderPtr, _headerSize);
                            Marshal.FreeHGlobal(s.HeaderPtr);
                            s.HeaderPtr = IntPtr.Zero;
                        }
                        if (s.DataPin.IsAllocated)
                        {
                            s.DataPin.Free();
                        }
                    }
                }
                WinMM.waveOutClose(_hWaveOut);
                _hWaveOut = IntPtr.Zero;
            }

            _doneEvent.Dispose();
        }
    }

    internal static class Program
    {
        private static string EscapeJson(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder(s.Length + 8);
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20)
                            sb.AppendFormat("\\u{0:x4}", (int)c);
                        else
                            sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }

        private static List<AudioDeviceInfo> ListOutputDevices()
        {
            var list = new List<AudioDeviceInfo>();
            uint count = WinMM.waveOutGetNumDevs();
            uint capsSize = (uint)Marshal.SizeOf(typeof(WAVEOUTCAPSW));

            for (uint i = 0; i < count; i++)
            {
                WAVEOUTCAPSW caps;
                int res = WinMM.waveOutGetDevCapsW(new IntPtr((int)i), out caps, capsSize);
                if (res != WinMM.MMSYSERR_NOERROR) continue;

                string name = (caps.szPname ?? "").Trim();
                if (string.IsNullOrEmpty(name))
                {
                    name = "Audio Output " + i;
                }
                int ch = caps.wChannels > 0 ? caps.wChannels : 2;
                list.Add(new AudioDeviceInfo
                {
                    Id = (int)i,
                    Uid = string.Format("winmm:{0}:{1}", i, name),
                    Name = name,
                    OutputChannels = ch,
                    SampleRate = 48000,
                    IsDefault = (i == 0)
                });
            }
            return list;
        }

        private static AudioDeviceInfo ResolveDevice(List<AudioDeviceInfo> devices, string uid)
        {
            if (string.IsNullOrEmpty(uid)) return null;
            foreach (var d in devices)
            {
                if (string.Equals(d.Uid, uid, StringComparison.Ordinal)) return d;
            }
            // Fallback match by device name if USB device index shifted
            const string prefix = "winmm:";
            string targetName = uid;
            if (uid.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                int secondColon = uid.IndexOf(':', prefix.Length);
                if (secondColon > prefix.Length && secondColon + 1 < uid.Length)
                {
                    targetName = uid.Substring(secondColon + 1);
                }
            }
            foreach (var d in devices)
            {
                if (string.Equals(d.Name, targetName, StringComparison.OrdinalIgnoreCase)) return d;
            }
            return null;
        }

        private static void PrintUsage()
        {
            Console.Error.WriteLine("Usage:");
            Console.Error.WriteLine("  audio-out.exe list");
            Console.Error.WriteLine("  audio-out.exe play --device-uid <uid> [--monitor-uid <uid>] [--rate 48000] [--channels 2]");
        }

        private static int RunList()
        {
            var devices = ListOutputDevices();
            var sb = new StringBuilder();
            sb.AppendLine("[");
            for (int i = 0; i < devices.Count; i++)
            {
                var d = devices[i];
                sb.Append("  {");
                sb.AppendFormat("\"id\":{0},", d.Id);
                sb.AppendFormat("\"isDefault\":{0},", d.IsDefault ? "true" : "false");
                sb.AppendFormat("\"name\":\"{0}\",", EscapeJson(d.Name));
                sb.AppendFormat("\"outputChannels\":{0},", d.OutputChannels);
                sb.AppendFormat("\"sampleRate\":{0},", d.SampleRate);
                sb.AppendFormat("\"uid\":\"{0}\"", EscapeJson(d.Uid));
                sb.Append("}");
                if (i < devices.Count - 1) sb.Append(",");
                sb.AppendLine();
            }
            sb.Append("]");
            Console.Out.WriteLine(sb.ToString());
            return 0;
        }

        private static int RunPlay(string[] args)
        {
            string deviceUid = null;
            string monitorUid = null;
            uint rate = 48000;
            ushort channels = 2;

            for (int i = 1; i < args.Length; i++)
            {
                switch (args[i])
                {
                    case "--device-uid":
                        if (i + 1 < args.Length) deviceUid = args[++i];
                        break;
                    case "--monitor-uid":
                        if (i + 1 < args.Length) monitorUid = args[++i];
                        break;
                    case "--rate":
                        uint parsedRate;
                        if (i + 1 < args.Length && uint.TryParse(args[++i], out parsedRate) && parsedRate > 0)
                            rate = parsedRate;
                        break;
                    case "--channels":
                        ushort parsedCh;
                        if (i + 1 < args.Length && ushort.TryParse(args[++i], out parsedCh) && parsedCh > 0)
                            channels = parsedCh;
                        break;
                }
            }

            if (string.IsNullOrEmpty(deviceUid))
            {
                Console.Error.WriteLine("Error: --device-uid is required");
                PrintUsage();
                return 2;
            }

            var available = ListOutputDevices();
            var primaryDev = ResolveDevice(available, deviceUid);
            if (primaryDev == null)
            {
                Console.Error.WriteLine("Error: output device UID not found: " + deviceUid);
                return 3;
            }

            WaveOutStream primaryStream;
            try
            {
                primaryStream = new WaveOutStream((uint)primaryDev.Id, rate, channels, "primary", true);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Error initializing primary WaveOut: " + ex.Message);
                return 4;
            }

            WaveOutStream monitorStream = null;
            if (!string.IsNullOrEmpty(monitorUid) && !string.Equals(monitorUid, deviceUid, StringComparison.Ordinal))
            {
                var monDev = ResolveDevice(available, monitorUid);
                if (monDev != null && monDev.Id != primaryDev.Id)
                {
                    try
                    {
                        monitorStream = new WaveOutStream((uint)monDev.Id, rate, channels, "monitor", false);
                    }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine("Warning: failed to initialize monitor WaveOut: " + ex.Message);
                    }
                }
            }

            bool stopFlag = false;
            Console.CancelKeyPress += (sender, e) =>
            {
                e.Cancel = true;
                stopFlag = true;
            };

            try
            {
                int chunkSize = primaryStream.ChunkByteSize;
                int bytesPerFrame = channels * 2;
                byte[] buf = new byte[chunkSize];
                int filled = 0;

                using (Stream stdin = Console.OpenStandardInput())
                {
                    while (!stopFlag)
                    {
                        int n = stdin.Read(buf, filled, chunkSize - filled);
                        if (n <= 0)
                        {
                            break;
                        }
                        filled += n;
                        if (filled == chunkSize)
                        {
                            primaryStream.Enqueue(buf, filled, ref stopFlag);
                            if (monitorStream != null)
                            {
                                monitorStream.Enqueue(buf, filled, ref stopFlag);
                            }
                            filled = 0;
                        }
                    }
                }

                int alignedRemaining = (filled / bytesPerFrame) * bytesPerFrame;
                if (!stopFlag && alignedRemaining > 0)
                {
                    primaryStream.Enqueue(buf, alignedRemaining, ref stopFlag);
                    if (monitorStream != null)
                    {
                        monitorStream.Enqueue(buf, alignedRemaining, ref stopFlag);
                    }
                }

                primaryStream.DrainAndClose(stopFlag);
                if (monitorStream != null)
                {
                    monitorStream.DrainAndClose(stopFlag);
                }
            }
            finally
            {
                primaryStream.Dispose();
                if (monitorStream != null)
                {
                    monitorStream.Dispose();
                }
            }

            return 0;
        }

        public static int Main(string[] args)
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            if (args == null || args.Length == 0)
            {
                PrintUsage();
                return 2;
            }

            switch (args[0])
            {
                case "list":
                    return RunList();
                case "play":
                    return RunPlay(args);
                default:
                    PrintUsage();
                    return 2;
            }
        }
    }
}
