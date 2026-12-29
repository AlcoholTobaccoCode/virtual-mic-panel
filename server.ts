import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const PORT = Number(process.env.PORT || 19876);
const RAW_HOST_ENV = (process.env.HOST || "").trim();
const LAN_MODE_ENABLED =
  process.argv.includes("--lan") ||
  process.env.VMIC_LAN === "1" ||
  (Boolean(RAW_HOST_ENV) && !/^(127\.0\.0\.1|localhost|::1|\[::1\])$/i.test(RAW_HOST_ENV));
const HOST = RAW_HOST_ENV || (LAN_MODE_ENABLED ? "0.0.0.0" : "127.0.0.1");
const LAN_ACCESS_TOKEN =
  (process.env.VMIC_TOKEN || "").trim() || crypto.randomBytes(16).toString("hex");

const IS_COMPILED_BINARY =
  import.meta.dir.includes("$bunfs") ||
  import.meta.dir.includes("~BUN") ||
  !/^(bun|bun\.exe|node|node\.exe)$/i.test(path.basename(process.execPath));
const IS_STANDALONE_CLIENT = IS_COMPILED_BINARY || process.env.VMIC_STANDALONE === "1";

function resolveAppRootDir(): string {
  const envRoot = (process.env.VMIC_APP_ROOT || "").trim();
  if (envRoot && fs.existsSync(envRoot)) {
    return path.resolve(envRoot);
  }
  if (IS_COMPILED_BINARY) {
    const exeDir = path.dirname(process.execPath);
    if (
      path.basename(exeDir).toLowerCase() === "bin" &&
      fs.existsSync(path.join(path.dirname(exeDir), "public", "index.html.tmpl"))
    ) {
      return path.dirname(exeDir);
    }
    return exeDir;
  }
  return import.meta.dir;
}

const APP_ROOT_DIR = resolveAppRootDir();

function resolveBundledOrSystemBin(baseName: string): { bin: string; isBundled: boolean } {
  const fileName = IS_WIN ? `${baseName}.exe` : baseName;
  const candidates = [
    path.join(APP_ROOT_DIR, "bin", fileName),
    path.join(APP_ROOT_DIR, fileName),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return { bin: c, isBundled: true };
    }
  }
  return { bin: baseName, isBundled: false };
}

const FFMPEG_RESOLVED = resolveBundledOrSystemBin("ffmpeg");
const FFPROBE_RESOLVED = resolveBundledOrSystemBin("ffprobe");
const FFMPEG_BIN = FFMPEG_RESOLVED.bin;
const FFPROBE_BIN = FFPROBE_RESOLVED.bin;

function resolveAudioOutBinPath(): string {
  const fileName = IS_WIN ? "audio-out.exe" : "audio-out";
  const inBin = path.join(APP_ROOT_DIR, "bin", fileName);
  if (fs.existsSync(inBin)) return inBin;
  const inRoot = path.join(APP_ROOT_DIR, fileName);
  if (fs.existsSync(inRoot)) return inRoot;
  if (IS_WIN) {
    const inTmp = path.join(os.tmpdir(), "virtual-mic-panel", fileName);
    if (fs.existsSync(inTmp)) return inTmp;
  }
  if (fs.existsSync(path.join(APP_ROOT_DIR, "bin"))) return inBin;
  return inRoot;
}

function resolveBundledDriverPath(): string | null {
  const candidates = IS_WIN
    ? [
        path.join(APP_ROOT_DIR, "drivers", "vb-cable", "VBCABLE_Setup_x64.exe"),
        path.join(APP_ROOT_DIR, "drivers", "VBCABLE_Setup_x64.exe"),
        path.join(APP_ROOT_DIR, "drivers", "vb-cable", "VBCABLE_Setup.exe"),
      ]
    : [
        path.join(APP_ROOT_DIR, "drivers", "BlackHole2ch.pkg"),
        path.join(APP_ROOT_DIR, "drivers", "BlackHole2ch-0.6.1.pkg"),
      ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function resolveDesktopDirectory(): string {
  const desktop = path.join(os.homedir(), "Desktop");
  try {
    if (fs.existsSync(desktop) && fs.statSync(desktop).isDirectory()) {
      return path.resolve(desktop);
    }
  } catch {
    // ignore
  }
  return path.resolve(os.homedir());
}

function resolveInitialDirectory(): string {
  const envDir = (process.env.VMIC_AUDIO_DIR || "").trim();
  if (envDir) {
    try {
      if (fs.existsSync(envDir) && fs.statSync(envDir).isDirectory()) {
        return path.resolve(envDir);
      }
    } catch {
      // ignore
    }
  }
  return resolveDesktopDirectory();
}

const DESKTOP_DIR = resolveDesktopDirectory();
const DEFAULT_DIR = resolveInitialDirectory();
let AUDIO_OUT_BIN = resolveAudioOutBinPath();
const PUBLIC_DIR = path.join(APP_ROOT_DIR, "public");
const ASSETS_DIR = path.join(APP_ROOT_DIR, "assets");
const SUPPORTED_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus"]);
const MAX_SCAN_DEPTH = 6;
const SKIP_DIR_NAMES = new Set(["node_modules"]);
const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const LEAD_TAIL_SILENCE_SEC = 1.0;

const naturalCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface AudioDevice {
  id: number;
  uid: string;
  name: string;
  outputChannels: number;
  sampleRate: number;
  isDefault: boolean;
}

export interface AudioFileItem {
  name: string;
  relPath: string;
  path: string;
  ext: string;
  size: number;
  mtimeMs: number;
  duration: number;
  sampleRate: number;
  channels: number;
  codec: string;
  bitrate: number;
}

export interface AudioTreeFileNode extends AudioFileItem {
  type: "file";
}

export interface AudioTreeDirNode {
  type: "dir";
  name: string;
  relPath: string;
  fileCount: number;
  children: AudioTreeNode[];
}

export type AudioTreeNode = AudioTreeDirNode | AudioTreeFileNode;

export interface LogEntry {
  ts: string;
  level: "info" | "warn" | "error";
  message: string;
}

type PlaybackStatus = "idle" | "playing" | "paused" | "completed" | "error";
type PlaybackPhase = "idle" | "lead_silence" | "playing" | "tail_silence" | "draining" | "completed";
type PlayMode = "oneshot" | "loop";
export type AcousticPreset = "clean" | "office" | "reverb" | "phone" | "noisy_room";

const VALID_ACOUSTIC_PRESETS = new Set<AcousticPreset>([
  "clean",
  "office",
  "reverb",
  "phone",
  "noisy_room",
]);
const ACOUSTIC_PRESET_LABELS: Record<AcousticPreset, string> = {
  clean: "纯净原声",
  office: "空调底噪",
  reverb: "空旷混响",
  phone: "电话窄带",
  noisy_room: "嘈杂远场",
};

function normalizeAcousticPreset(val: unknown): AcousticPreset | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim() as AcousticPreset;
  return VALID_ACOUSTIC_PRESETS.has(trimmed) ? trimmed : null;
}

interface ProbeCacheEntry {
  mtimeMs: number;
  size: number;
  item: AudioFileItem;
}

export interface ScanDirectoryStats {
  mode: "incremental" | "full";
  isFirstScanForDir: boolean;
  addedCount: number;
  updatedCount: number;
  removedCount: number;
  cachedCount: number;
  probedCount: number;
  elapsedMs: number;
}

const probeCache = new Map<string, ProbeCacheEntry>();
const waveformCache = new Map<string, number[]>();
const dirScanSnapshots = new Map<string, Map<string, { mtimeMs: number; size: number }>>();

let devicesCache: AudioDevice[] = [];
let hasBlackHole = false;
let blackHoleDeviceUid: string | null = null;
let recommendedDeviceUid: string | null = null;
let speakerDeviceUid: string | null = null;

export type TtsSegmentStatus =
  | "pending"
  | "synthesizing"
  | "ready"
  | "streaming"
  | "played"
  | "error";

export interface TtsTimelineSegment {
  index: number;
  speaker: string;
  voice: string;
  ratePct?: number;
  text: string;
  startSec: number;
  endSec: number;
  status?: TtsSegmentStatus;
  locked?: boolean;
}

export interface TtsTimelineData {
  sessionId?: string;
  isLiveChunked?: boolean;
  activeIndex?: number;
  activeSegProgress?: number;
  committedIndex?: number;
  readyCount?: number;
  savedFile?: AudioFileItem | null;
  filePath: string;
  engine: "macos" | "openai";
  totalDurationSec: number;
  segments: TtsTimelineSegment[];
}

const ttsTimelineCache = new Map<string, TtsTimelineData>();

function cacheTtsTimeline(filePath: string, timeline: TtsTimelineData) {
  const key = path.resolve(filePath);
  if (ttsTimelineCache.size >= 40 && !ttsTimelineCache.has(key)) {
    const oldestKey = ttsTimelineCache.keys().next().value;
    if (oldestKey) ttsTimelineCache.delete(oldestKey);
  }
  ttsTimelineCache.set(key, { ...timeline, filePath: key });
}

function getLanIpv4List(): string[] {
  const nets = os.networkInterfaces();
  const ips: string[] = [];
  for (const list of Object.values(nets)) {
    for (const info of list || []) {
      if (info && info.family === "IPv4" && !info.internal && info.address) {
        ips.push(info.address);
      }
    }
  }
  return Array.from(new Set(ips));
}

const VIRTUAL_MIC_PRIORITY_PATTERNS: RegExp[] = [
  /blackhole\s*2ch/i,
  /blackhole/i,
  /cable\s*input.*vb-audio/i,
  /vb-audio.*virtual/i,
  /voicemeeter.*input/i,
  /virtual\s*audio\s*cable/i,
  /loopback\s*audio/i,
  /soundflower/i,
];

function isVirtualMicDeviceName(name: string): boolean {
  return VIRTUAL_MIC_PRIORITY_PATTERNS.some((re) => re.test(name));
}

function findPreferredVirtualMicDevice(devices: AudioDevice[]): AudioDevice | null {
  for (const re of VIRTUAL_MIC_PRIORITY_PATTERNS) {
    const hit = devices.find((d) => re.test(d.name));
    if (hit) return hit;
  }
  return null;
}

const state = {
  platform: process.platform,
  hostname: os.hostname(),
  listenHost: HOST,
  lanEnabled: LAN_MODE_ENABLED,
  port: PORT,
  lanIps: getLanIpv4List(),
  isStandaloneClient: IS_STANDALONE_CLIENT,
  hasBundledDriver: Boolean(resolveBundledDriverPath()),
  desktopDir: DESKTOP_DIR,
  directory: DEFAULT_DIR,
  directoryScanned: false,
  status: "idle" as PlaybackStatus,
  phase: "idle" as PlaybackPhase,
  currentFile: null as AudioFileItem | null,
  positionSec: 0,
  durationSec: 0,
  progressPct: 0,
  speed: 1.0,
  effectiveRemainingSec: 0,
  volumePct: 100,
  mode: "oneshot" as PlayMode,
  silencePad: true,
  acousticPreset: "clean" as AcousticPreset,
  deviceUid: "",
  deviceName: "",
  monitorEnabled: false,
  monitorUid: "",
  hasBlackHole: false,
  blackHoleDeviceUid: null as string | null,
  virtualMicName: null as string | null,
  queue: [] as AudioFileItem[],
  queueIndex: -1,
  queueLoopCount: 0,
  queueTotalDurationSec: 0,
  queueRemainingSec: 0,
  ttsTimeline: null as TtsTimelineData | null,
  stats: {
    playedFrames: 0,
    enqueuedFrames: 0,
    streamedWallSec: 0,
    completedCount: 0,
    lastCompletedFile: null as string | null,
    lastCompletedAt: null as string | null,
  },
  logs: [] as LogEntry[],
  error: null as string | null,
};

const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
const textEncoder = new TextEncoder();

function addLog(level: LogEntry["level"], message: string) {
  const ts = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  state.logs.push({ ts, level, message });
  if (state.logs.length > 50) {
    state.logs.shift();
  }
}

function resetQueueState() {
  state.queue = [];
  state.queueIndex = -1;
  state.queueLoopCount = 0;
  state.queueTotalDurationSec = 0;
  state.queueRemainingSec = 0;
}

function updateDerivedFields() {
  const dur = state.currentFile?.duration ?? 0;
  state.durationSec = dur;
  state.positionSec = Math.max(0, Math.min(dur, state.positionSec));
  state.progressPct = dur > 0 ? Math.min(100, Math.max(0, (state.positionSec / dur) * 100)) : 0;
  const remainingSrc = Math.max(0, dur - state.positionSec);
  const isMultiQueue = state.queue.length > 1;
  const useSilencePad = (state.mode === "oneshot" || isMultiQueue) && state.silencePad;
  const padSec = useSilencePad
    ? state.phase === "lead_silence"
      ? LEAD_TAIL_SILENCE_SEC * 2
      : state.phase === "tail_silence"
      ? LEAD_TAIL_SILENCE_SEC * 0.5
      : LEAD_TAIL_SILENCE_SEC
    : 0;
  const safeSpeed = Math.max(0.25, state.speed);
  state.effectiveRemainingSec = remainingSrc / safeSpeed + (state.status === "playing" ? padSec : 0);

  if (state.queue.length > 0) {
    let totalSrc = 0;
    for (const qItem of state.queue) {
      totalSrc += qItem.duration || 0;
    }
    state.queueTotalDurationSec = totalSrc;
    if (state.status === "completed") {
      state.queueRemainingSec = 0;
    } else {
      const startIdx = Math.max(0, state.queueIndex);
      let futureWallSec =
        state.status === "playing" || state.status === "paused"
          ? state.effectiveRemainingSec
          : ((state.queue[startIdx]?.duration || 0) / safeSpeed) + (useSilencePad ? LEAD_TAIL_SILENCE_SEC * 2 : 0);
      const perTrackPad = useSilencePad ? LEAD_TAIL_SILENCE_SEC * 2 : 0;
      for (let i = startIdx + 1; i < state.queue.length; i++) {
        futureWallSec += (state.queue[i].duration || 0) / safeSpeed + perTrackPad;
      }
      state.queueRemainingSec = futureWallSec;
    }
  } else {
    state.queueTotalDurationSec = 0;
    state.queueRemainingSec = 0;
  }

  if (state.ttsTimeline && !state.ttsTimeline.isLiveChunked && state.ttsTimeline.segments.length > 0) {
    const pos = state.positionSec;
    const segs = state.ttsTimeline.segments;
    let activeIdx = 0;
    let activeProg = 0;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (pos >= s.startSec) {
        activeIdx = i;
        const span = Math.max(0.05, s.endSec - s.startSec);
        activeProg = Math.max(0, Math.min(1, (pos - s.startSec) / span));
      } else {
        break;
      }
    }
    state.ttsTimeline.activeIndex = activeIdx;
    state.ttsTimeline.activeSegProgress = state.status === "completed" ? 1 : activeProg;
  }
}

function broadcastState() {
  updateDerivedFields();
  const payload = textEncoder.encode(`data: ${JSON.stringify(state)}\n\n`);
  for (const controller of sseClients) {
    try {
      controller.enqueue(payload);
    } catch {
      sseClients.delete(controller);
    }
  }
}

export function buildAtempoChain(speed: number): string[] {
  const clamped = Math.max(0.25, Math.min(4.0, speed));
  if (Math.abs(clamped - 1.0) < 0.001) return [];
  const filters: string[] = [];
  let rem = clamped;
  while (rem > 2.0001) {
    filters.push("atempo=2.0");
    rem /= 2.0;
  }
  while (rem < 0.4999) {
    filters.push("atempo=0.5");
    rem /= 0.5;
  }
  if (Math.abs(rem - 1.0) > 0.0005) {
    filters.push(`atempo=${Number(rem.toFixed(4))}`);
  }
  return filters;
}

let lastWinCompileError = "";

async function ensureWindowsAudioOutCompiled(): Promise<void> {
  if (!IS_WIN) return;
  AUDIO_OUT_BIN = resolveAudioOutBinPath();
  if (fs.existsSync(AUDIO_OUT_BIN)) return;

  const csCandidates = [
    path.join(APP_ROOT_DIR, "bin", "audio-out-win.cs"),
    path.join(APP_ROOT_DIR, "audio-out-win.cs"),
  ];
  const csSrc = csCandidates.find((p) => fs.existsSync(p));
  const csc = findWindowsCscPath();
  if (!csSrc) {
    lastWinCompileError = `未找到源码 audio-out-win.cs (搜索目录: ${APP_ROOT_DIR})`;
    return;
  }
  if (!csc) {
    lastWinCompileError = "未检测到系统内置 .NET Framework v4.0 csc.exe";
    return;
  }

  const outTargets = [
    AUDIO_OUT_BIN,
    path.join(os.tmpdir(), "virtual-mic-panel", "audio-out.exe"),
  ];

  for (const targetOut of outTargets) {
    try {
      fs.mkdirSync(path.dirname(targetOut), { recursive: true });
      const proc = Bun.spawn(
        [csc, "/nologo", "/optimize+", "/target:exe", `/out:${targetOut}`, csSrc],
        {
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
        }
      );
      const [outTxt, errTxt, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code === 0 && fs.existsSync(targetOut)) {
        AUDIO_OUT_BIN = targetOut;
        lastWinCompileError = "";
        return;
      }
      lastWinCompileError = (errTxt || outTxt || `csc exit ${code}`).trim().slice(0, 220);
    } catch (e) {
      lastWinCompileError = e instanceof Error ? e.message : String(e);
    }
  }
}

async function refreshDevices(): Promise<{
  devices: AudioDevice[];
  hasBlackHole: boolean;
  hasVirtualMic: boolean;
  virtualMicName: string | null;
  recommendedDeviceUid: string | null;
  speakerDeviceUid: string | null;
  platform: string;
}> {
  if (IS_WIN) {
    await ensureWindowsAudioOutCompiled().catch(() => {});
  }
  AUDIO_OUT_BIN = resolveAudioOutBinPath();
  if (!fs.existsSync(AUDIO_OUT_BIN)) {
    throw new Error(
      IS_WIN
        ? IS_STANDALONE_CLIENT
          ? `初始化 Windows 音频推流组件失败${lastWinCompileError ? ` (${lastWinCompileError})` : ""}，请将客户端解压到普通本地目录后重试`
          : `未找到 audio-out.exe，请先运行 .\\start.ps1 自动编译 Windows 音频推流器`
        : `未找到 audio-out 二进制，请先运行 ./start.sh 自动编译 CoreAudio 推流器`
    );
  }
  const proc = Bun.spawn([AUDIO_OUT_BIN, "list"], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdoutText, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode !== 0) {
    throw new Error(`audio-out list failed (${exitCode}): ${stderrText.trim()}`);
  }

  const devices: AudioDevice[] = JSON.parse(stdoutText);
  devicesCache = devices;

  const vmicDev = findPreferredVirtualMicDevice(devices);
  hasBlackHole = Boolean(vmicDev);
  blackHoleDeviceUid = vmicDev?.uid ?? null;

  const defaultDev = devices.find((d) => d.isDefault) ?? devices[0] ?? null;
  recommendedDeviceUid = vmicDev?.uid ?? defaultDev?.uid ?? null;

  const speakerDev =
    devices.find((d) => d.uid === "BuiltInSpeakerDevice") ??
    devices.find(
      (d) =>
        /(speaker|扬声器|耳机|headphone|realtek|macbook)/i.test(d.name) &&
        !isVirtualMicDeviceName(d.name)
    ) ??
    devices.find((d) => d.isDefault && !isVirtualMicDeviceName(d.name)) ??
    devices.find((d) => !isVirtualMicDeviceName(d.name)) ??
    null;
  speakerDeviceUid = speakerDev?.uid ?? null;

  state.hasBlackHole = hasBlackHole;
  state.blackHoleDeviceUid = blackHoleDeviceUid;
  state.virtualMicName = vmicDev?.name ?? null;
  state.lanIps = getLanIpv4List();

  // Auto-select recommended device on startup or if previously selected device disappeared
  const currentExists = devices.some((d) => d.uid === state.deviceUid);
  if (!state.deviceUid || !currentExists) {
    state.deviceUid = recommendedDeviceUid ?? "";
  }
  state.deviceName = devices.find((d) => d.uid === state.deviceUid)?.name ?? state.deviceUid;

  const monitorExists = devices.some((d) => d.uid === state.monitorUid);
  if (!state.monitorUid || !monitorExists) {
    state.monitorUid = speakerDeviceUid ?? "";
  }

  return {
    devices,
    hasBlackHole,
    hasVirtualMic: hasBlackHole,
    virtualMicName: vmicDev?.name ?? null,
    recommendedDeviceUid,
    speakerDeviceUid,
    platform: process.platform,
  };
}

function toPosixRelPath(rootDir: string, targetPath: string): string {
  return path.relative(rootDir, targetPath).split(path.sep).join("/");
}

function isSubPath(child: string, parent: string): boolean {
  const normParent = IS_WIN ? path.resolve(parent).toLowerCase() : parent;
  const normChild = IS_WIN ? path.resolve(child).toLowerCase() : child;
  const rel = path.relative(normParent, normChild);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isSafeInsideRealDir(candidatePath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(candidatePath);
  if (!isSubPath(resolvedTarget, resolvedBase)) {
    return false;
  }
  try {
    const realBase = fs.realpathSync(resolvedBase);
    if (fs.existsSync(resolvedTarget)) {
      const realTarget = fs.realpathSync(resolvedTarget);
      return isSubPath(realTarget, realBase);
    }
    let cur = path.dirname(resolvedTarget);
    while (cur && cur !== path.dirname(cur)) {
      if (fs.existsSync(cur)) {
        const realAnc = fs.realpathSync(cur);
        return realAnc === realBase || isSubPath(realAnc, realBase);
      }
      cur = path.dirname(cur);
    }
    return false;
  } catch {
    return false;
  }
}

async function probeAudioFile(
  filePath: string,
  stat: fs.Stats,
  rootDir = state.directory
): Promise<AudioFileItem> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedFile = path.resolve(filePath);
  const relPath = isSubPath(resolvedFile, resolvedRoot)
    ? toPosixRelPath(resolvedRoot, resolvedFile)
    : path.basename(resolvedFile);

  const cached = probeCache.get(resolvedFile);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    const refreshed = cached.item.relPath === relPath ? cached.item : { ...cached.item, relPath };
    cached.item = refreshed;
    return refreshed;
  }

  const proc = Bun.spawn(
    [FFPROBE_BIN, "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", resolvedFile],
    { stdout: "pipe", stderr: "pipe", windowsHide: true }
  );
  const [outText, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

  let duration = 0;
  let sampleRate = 0;
  let channels = 0;
  let codec = "";
  let bitrate = 0;

  if (code === 0 && outText.trim()) {
    try {
      const parsed = JSON.parse(outText);
      const audioStream = Array.isArray(parsed.streams)
        ? parsed.streams.find((s: any) => s.codec_type === "audio") ?? parsed.streams[0]
        : null;
      duration = Number(parsed.format?.duration ?? audioStream?.duration ?? 0) || 0;
      sampleRate = Number(audioStream?.sample_rate ?? 0) || 0;
      channels = Number(audioStream?.channels ?? 0) || 0;
      codec = String(audioStream?.codec_name ?? "");
      bitrate = Number(parsed.format?.bit_rate ?? audioStream?.bit_rate ?? 0) || 0;
    } catch {
      // Fallback to zeros if ffprobe output is malformed
    }
  }

  const item: AudioFileItem = {
    name: path.basename(resolvedFile),
    relPath,
    path: resolvedFile,
    ext: path.extname(resolvedFile).toLowerCase(),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    duration,
    sampleRate,
    channels,
    codec,
    bitrate,
  };

  probeCache.set(resolvedFile, { mtimeMs: stat.mtimeMs, size: stat.size, item });
  return item;
}

interface RawFileCandidate {
  fullPath: string;
  relPath: string;
  stat: fs.Stats;
}

interface RawDirNode {
  name: string;
  relPath: string;
  subdirs: RawDirNode[];
  files: RawFileCandidate[];
}

async function scanDirectory(
  dirPath: string,
  mode: "incremental" | "full" = "incremental"
): Promise<{ files: AudioFileItem[]; tree: AudioTreeDirNode; scanStats: ScanDirectoryStats }> {
  const t0 = performance.now();
  const resolvedRoot = path.resolve(dirPath);
  if (!fs.existsSync(resolvedRoot)) {
    throw new HttpError(404, `目录不存在: ${resolvedRoot}`);
  }
  const dirStat = fs.statSync(resolvedRoot);
  if (!dirStat.isDirectory()) {
    throw new HttpError(400, `路径不是文件夹: ${resolvedRoot}`);
  }

  const prevSnap = dirScanSnapshots.get(resolvedRoot);
  const isFirstScanForDir = !prevSnap;

  if (mode === "full") {
    for (const key of Array.from(probeCache.keys())) {
      if (key === resolvedRoot || isSubPath(key, resolvedRoot)) {
        probeCache.delete(key);
        waveformCache.delete(key);
      }
    }
  }

  const realRoot = fs.realpathSync(resolvedRoot);
  const visitedRealDirs = new Set<string>([realRoot]);
  const candidates: RawFileCandidate[] = [];

  function walkDir(currentDir: string, depth: number, relPrefix: string): RawDirNode | null {
    if (depth > MAX_SCAN_DEPTH) return null;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return null;
    }

    const subdirs: RawDirNode[] = [];
    const files: RawFileCandidate[] = [];

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (SKIP_DIR_NAMES.has(entry.name)) continue;

      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      let st: fs.Stats;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }

      if (st.isDirectory()) {
        if (depth >= MAX_SCAN_DEPTH) continue;
        let realSub: string;
        try {
          realSub = fs.realpathSync(fullPath);
        } catch {
          continue;
        }
        if (!isSubPath(realSub, realRoot)) continue;
        if (visitedRealDirs.has(realSub)) continue;
        visitedRealDirs.add(realSub);

        const childDir = walkDir(fullPath, depth + 1, relPath);
        if (childDir) {
          subdirs.push(childDir);
        }
      } else if (st.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) continue;
        try {
          const realFile = fs.realpathSync(fullPath);
          if (!isSubPath(realFile, realRoot)) continue;
        } catch {
          continue;
        }
        files.push({ fullPath, relPath, stat: st });
      }
    }

    if (depth > 0 && subdirs.length === 0 && files.length === 0) {
      return null;
    }

    subdirs.sort((a, b) => naturalCollator.compare(a.name, b.name));
    files.sort((a, b) => naturalCollator.compare(path.basename(a.fullPath), path.basename(b.fullPath)));

    return {
      name: depth === 0 ? path.basename(resolvedRoot) || resolvedRoot : path.basename(currentDir),
      relPath: relPrefix,
      subdirs,
      files,
    };
  }

  const rootRaw = walkDir(resolvedRoot, 0, "") ?? {
    name: path.basename(resolvedRoot) || resolvedRoot,
    relPath: "",
    subdirs: [],
    files: [],
  };

  function collectCandidates(node: RawDirNode) {
    for (const sub of node.subdirs) {
      collectCandidates(sub);
    }
    for (const f of node.files) {
      candidates.push(f);
    }
  }
  collectCandidates(rootRaw);

  const nextSnap = new Map<string, { mtimeMs: number; size: number }>();
  let addedCount = 0;
  let updatedCount = 0;
  let removedCount = 0;
  let cachedCount = 0;
  let probedCount = 0;

  for (const c of candidates) {
    const absPath = path.resolve(c.fullPath);
    nextSnap.set(absPath, { mtimeMs: c.stat.mtimeMs, size: c.stat.size });
    if (prevSnap) {
      const old = prevSnap.get(absPath);
      if (!old) {
        addedCount += 1;
      } else if (old.mtimeMs !== c.stat.mtimeMs || old.size !== c.stat.size) {
        updatedCount += 1;
        probeCache.delete(absPath);
        waveformCache.delete(absPath);
      }
    }
  }

  if (prevSnap) {
    for (const oldPath of prevSnap.keys()) {
      if (!nextSnap.has(oldPath)) {
        removedCount += 1;
        probeCache.delete(oldPath);
        waveformCache.delete(oldPath);
      }
    }
  } else {
    addedCount = candidates.length;
  }
  dirScanSnapshots.set(resolvedRoot, nextSnap);

  const probedMap = new Map<string, AudioFileItem>();
  let cursor = 0;
  const concurrency = Math.min(6, Math.max(1, candidates.length));

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= candidates.length) break;
      const { fullPath, relPath, stat } = candidates[idx];
      const absFile = path.resolve(fullPath);
      const existing = probeCache.get(absFile);
      const hit = Boolean(existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size);
      if (hit) cachedCount += 1;
      else probedCount += 1;
      const item = await probeAudioFile(absFile, stat, resolvedRoot);
      probedMap.set(relPath, item);
    }
  }

  if (candidates.length > 0) {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  const flatFiles: AudioFileItem[] = [];
  function buildTreeNode(raw: RawDirNode): AudioTreeDirNode {
    const children: AudioTreeNode[] = [];
    let fileCount = 0;

    for (const sub of raw.subdirs) {
      const dirNode = buildTreeNode(sub);
      if (dirNode.fileCount > 0) {
        children.push(dirNode);
        fileCount += dirNode.fileCount;
      }
    }

    for (const f of raw.files) {
      const item = probedMap.get(f.relPath);
      if (item) {
        children.push({ type: "file", ...item });
        flatFiles.push(item);
        fileCount += 1;
      }
    }

    return {
      type: "dir",
      name: raw.name,
      relPath: raw.relPath,
      fileCount,
      children,
    };
  }

  const tree = buildTreeNode(rootRaw);
  const elapsedMs = Math.max(1, Math.round(performance.now() - t0));
  return {
    files: flatFiles,
    tree,
    scanStats: {
      mode,
      isFirstScanForDir,
      addedCount,
      updatedCount,
      removedCount,
      cachedCount,
      probedCount,
      elapsedMs,
    },
  };
}

async function computeWaveform(filePath: string): Promise<number[]> {
  const cached = waveformCache.get(filePath);
  if (cached) return cached;

  const bars = 96;
  const proc = Bun.spawn(
    [
      FFMPEG_BIN,
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      filePath,
      "-vn",
      "-sn",
      "-dn",
      "-ac",
      "1",
      "-ar",
      "4000",
      "-f",
      "s16le",
      "pipe:1",
    ],
    { stdout: "pipe", stderr: "pipe", windowsHide: true }
  );

  const buf = await new Response(proc.stdout).arrayBuffer();
  await proc.exited;

  const samples = new Int16Array(buf);
  if (samples.length === 0) {
    const empty = new Array(bars).fill(0.08);
    waveformCache.set(filePath, empty);
    return empty;
  }

  const peaks: number[] = [];
  const step = Math.max(1, Math.floor(samples.length / bars));
  let globalMax = 1;

  for (let b = 0; b < bars; b++) {
    const start = Math.floor((b * samples.length) / bars);
    const end = Math.min(samples.length, start + step);
    let maxAmp = 0;
    const stride = Math.max(1, Math.floor((end - start) / 64));
    for (let i = start; i < end; i += stride) {
      const v = Math.abs(samples[i]);
      if (v > maxAmp) maxAmp = v;
    }
    if (maxAmp > globalMax) globalMax = maxAmp;
    peaks.push(maxAmp);
  }

  const normalized = peaks.map((v) => Math.max(0.06, Math.min(1, v / globalMax)));
  waveformCache.set(filePath, normalized);
  return normalized;
}

// Playback runtime management
let activeRunId = 0;
let activeFfmpeg: Bun.Subprocess | null = null;
let activeAudioOut: Bun.Subprocess | null = null;
let currentTempTtsDir: string | null = null;
let opLock: Promise<void> = Promise.resolve();

function cleanupTempDir(dirPath: string | null) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // ignore cleanup failures
  }
}

export interface TtsVoiceItem {
  name: string;
  locale: string;
  lang: string;
  category: string;
  categoryLabel: string;
  sample: string;
  recommended: boolean;
}

const RECOMMENDED_ZH_VOICES = ["Tingting", "Meijia", "Sinji"];
const RECOMMENDED_EN_VOICES = ["Samantha", "Daniel", "Karen", "Moira", "Rishi"];
const MULTI_SPEAKER_PREFERRED_ZH = [
  "Tingting",
  "Reed (中文（中国大陆）)",
  "Meijia",
  "Eddy (中文（中国大陆）)",
  "Flo (中文（中国大陆）)",
  "Rocko (中文（中国大陆）)",
  "Shelley (中文（中国大陆）)",
  "Grandpa (中文（中国大陆）)",
  "Sandy (中文（中国大陆）)",
  "Grandma (中文（中国大陆）)",
  "Reed (中文（台湾）)",
  "Flo (中文（台湾）)",
  "Eddy (中文（台湾）)",
  "Shelley (中文（台湾）)",
  "Rocko (中文（台湾）)",
  "Sinji",
  "Sandy (中文（台湾）)",
  "Grandpa (中文（台湾）)",
  "Grandma (中文（台湾）)",
];
const MULTI_SPEAKER_PREFERRED_EN = [
  "Samantha",
  "Daniel",
  "Karen",
  "Moira",
  "Rishi",
  "Reed (英语（美国）)",
  "Flo (英语（美国）)",
  "Eddy (英语（英国）)",
  "Shelley (英语（美国）)",
  "Rocko (英语（美国）)",
  "Tara",
  "Tessa",
  "Aman",
  "Kathy",
  "Ralph",
];
const OPENAI_MULTI_VOICE_POOL = [
  "alloy",
  "nova",
  "echo",
  "onyx",
  "shimmer",
  "coral",
  "ash",
  "sage",
  "fable",
];
const NOVELTY_VOICES = new Set([
  "Albert",
  "Bad News",
  "Bahh",
  "Bells",
  "Boing",
  "Bubbles",
  "Cellos",
  "Good News",
  "Jester",
  "Organ",
  "Superstar",
  "Trinoids",
  "Whisper",
  "Wobble",
  "Zarvox",
]);

function classifyVoiceLocale(name: string, locale: string): {
  lang: string;
  category: string;
  categoryLabel: string;
} {
  if (NOVELTY_VOICES.has(name)) {
    return {
      lang: locale.split("_")[0] || "en",
      category: "novelty",
      categoryLabel: "趣味 / 特效音色",
    };
  }
  if (locale === "zh_CN") {
    return { lang: "zh", category: "zh_CN", categoryLabel: "中文 · 普通话 (大陆)" };
  }
  if (locale === "zh_TW") {
    return { lang: "zh", category: "zh_TW", categoryLabel: "中文 · 国语 (台湾)" };
  }
  if (locale === "zh_HK") {
    return { lang: "yue", category: "zh_HK", categoryLabel: "中文 · 粤语 (香港)" };
  }
  if (locale.startsWith("zh_")) {
    return { lang: "zh", category: "zh_CN", categoryLabel: "中文 · 其他地区" };
  }
  if (locale === "en_US") {
    return { lang: "en", category: "en_US", categoryLabel: "英语 · 美式 (US)" };
  }
  if (locale === "en_GB") {
    return { lang: "en", category: "en_GB", categoryLabel: "英语 · 英式 (UK)" };
  }
  if (locale.startsWith("en_")) {
    return { lang: "en", category: "en_other", categoryLabel: "英语 · 澳/印/爱尔兰口音" };
  }
  if (locale.startsWith("ja_")) {
    return { lang: "ja", category: "ja_JP", categoryLabel: "日语 (日本語)" };
  }
  if (locale.startsWith("ko_")) {
    return { lang: "ko", category: "ko_KR", categoryLabel: "韩语 (한국어)" };
  }
  if (/^(fr|de|es|it|pt|ru|nl|sv|nb|da|fi|pl|cs)_/.test(locale)) {
    return {
      lang: locale.split("_")[0],
      category: "eu",
      categoryLabel: "欧洲多语种 (法/德/西/意/葡/俄)",
    };
  }
  return {
    lang: locale.split("_")[0] || "other",
    category: "other",
    categoryLabel: "其他语种 (泰/越/阿/印地等)",
  };
}

let macVoicesMemoCache: {
  voices: TtsVoiceItem[];
  defaultVoice: string;
  multiSpeakerPool: string[];
  poolsByLang: Record<string, string[]>;
} | null = null;

async function listWindowsVoices(): Promise<{
  voices: TtsVoiceItem[];
  defaultVoice: string;
  multiSpeakerPool: string[];
  poolsByLang: Record<string, string[]>;
}> {
  const psScript = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Speech",
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "$out = @()",
    "foreach ($v in $s.GetInstalledVoices()) {",
    "  if (-not $v.Enabled) { continue }",
    "  $i = $v.VoiceInfo",
    "  $out += @{ name = $i.Name; culture = $i.Culture.Name; desc = $i.Description }",
    "}",
    "$out | ConvertTo-Json -Compress",
  ].join("; ");

  const proc = Bun.spawn(["powershell", "-NoProfile", "-Command", psScript], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdoutText, , exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  const parsed: TtsVoiceItem[] = [];
  if (exitCode === 0 && stdoutText.trim()) {
    try {
      const raw = JSON.parse(stdoutText.trim());
      const arr = Array.isArray(raw) ? raw : [raw];
      for (const item of arr) {
        if (!item?.name) continue;
        const locale = String(item.culture || "en-US").replace("-", "_");
        const { lang, category, categoryLabel } = classifyVoiceLocale(item.name, locale);
        parsed.push({
          name: String(item.name),
          locale,
          lang,
          category,
          categoryLabel,
          sample: String(item.desc || item.name),
          recommended: /huihui|yaoyao|kangkang|xiaoxiao|zira|david/i.test(String(item.name)),
        });
      }
    } catch {
      // ignore parse errors
    }
  }

  const zhPool = parsed.filter((v) => v.lang === "zh" || v.lang === "yue").map((v) => v.name);
  const enPool = parsed.filter((v) => v.lang === "en").map((v) => v.name);
  const poolsByLang: Record<string, string[]> = {
    zh: zhPool.length > 0 ? zhPool : parsed.map((v) => v.name),
    zh_CN: parsed.filter((v) => v.category === "zh_CN").map((v) => v.name),
    zh_TW: parsed.filter((v) => v.category === "zh_TW").map((v) => v.name),
    yue: parsed.filter((v) => v.category === "zh_HK").map((v) => v.name),
    en: enPool,
    ja: parsed.filter((v) => v.lang === "ja").map((v) => v.name),
    ko: parsed.filter((v) => v.lang === "ko").map((v) => v.name),
  };
  const defaultVoice =
    parsed.find((v) => v.lang === "zh")?.name ?? parsed[0]?.name ?? "Microsoft Huihui Desktop";

  return {
    voices: parsed,
    defaultVoice,
    multiSpeakerPool: zhPool.length > 0 ? zhPool : parsed.map((v) => v.name),
    poolsByLang,
  };
}

async function listMacOsVoices(forceRefresh = false): Promise<{
  voices: TtsVoiceItem[];
  defaultVoice: string;
  multiSpeakerPool: string[];
  poolsByLang: Record<string, string[]>;
}> {
  if (macVoicesMemoCache && !forceRefresh) {
    return macVoicesMemoCache;
  }
  if (IS_WIN) {
    macVoicesMemoCache = await listWindowsVoices();
    return macVoicesMemoCache;
  }
  const proc = Bun.spawn(["say", "-v", "?"], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdoutText, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`say -v '?' failed (${exitCode}): ${stderrText.trim()}`);
  }

  const parsed: TtsVoiceItem[] = [];
  for (const rawLine of stdoutText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(.+?)\s+([a-z]{2,3}_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)?)\s+#\s*(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1].trim();
    const locale = match[2].trim();
    const sample = match[3].trim();
    const { lang, category, categoryLabel } = classifyVoiceLocale(name, locale);
    const recommended =
      RECOMMENDED_ZH_VOICES.includes(name) ||
      RECOMMENDED_EN_VOICES.includes(name) ||
      name === "Kyoko" ||
      name === "Yuna";
    parsed.push({ name, locale, lang, category, categoryLabel, sample, recommended });
  }

  const categoryOrder: Record<string, number> = {
    zh_CN: 10,
    zh_TW: 20,
    zh_HK: 30,
    en_US: 40,
    en_GB: 50,
    en_other: 60,
    ja_JP: 70,
    ko_KR: 80,
    eu: 90,
    other: 100,
    novelty: 120,
  };

  const scoreVoice = (v: TtsVoiceItem): number => {
    const zhRecIdx = RECOMMENDED_ZH_VOICES.indexOf(v.name);
    if (zhRecIdx !== -1) return zhRecIdx;
    const base = categoryOrder[v.category] ?? 110;
    const enRecIdx = RECOMMENDED_EN_VOICES.indexOf(v.name);
    if (enRecIdx !== -1) return base - 5 + enRecIdx * 0.1;
    if (v.recommended) return base - 2;
    return base;
  };

  parsed.sort((a, b) => {
    const diff = scoreVoice(a) - scoreVoice(b);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  const installedNames = new Set(parsed.map((v) => v.name));
  const multiSpeakerPool = MULTI_SPEAKER_PREFERRED_ZH.filter((name) => installedNames.has(name));
  for (const v of parsed) {
    if ((v.lang === "zh" || v.lang === "yue") && !multiSpeakerPool.includes(v.name)) {
      multiSpeakerPool.push(v.name);
    }
  }

  const enPool = MULTI_SPEAKER_PREFERRED_EN.filter((name) => installedNames.has(name));
  for (const v of parsed) {
    if (v.lang === "en" && v.category !== "novelty" && !enPool.includes(v.name)) {
      enPool.push(v.name);
    }
  }

  const buildLangPool = (langCode: string, preferredFirst: string[] = []): string[] => {
    const out = preferredFirst.filter((n) => installedNames.has(n));
    for (const v of parsed) {
      if (v.lang === langCode && v.category !== "novelty" && !out.includes(v.name)) {
        out.push(v.name);
      }
    }
    return out;
  };

  const poolsByLang: Record<string, string[]> = {
    zh: multiSpeakerPool,
    zh_CN: parsed.filter((v) => v.category === "zh_CN").map((v) => v.name),
    zh_TW: parsed.filter((v) => v.category === "zh_TW").map((v) => v.name),
    yue: buildLangPool("yue", ["Sinji"]),
    en: enPool,
    ja: buildLangPool("ja", ["Kyoko"]),
    ko: buildLangPool("ko", ["Yuna"]),
    fr: buildLangPool("fr", ["Thomas", "Amélie"]),
    de: buildLangPool("de", ["Anna"]),
    es: buildLangPool("es", ["Mónica", "Paulina"]),
    ru: buildLangPool("ru", ["Milena"]),
  };

  const defaultVoice =
    parsed.find((v) => v.name === "Tingting")?.name ??
    parsed.find((v) => v.lang === "zh")?.name ??
    parsed.find((v) => v.name === "Samantha")?.name ??
    parsed[0]?.name ??
    "Tingting";

  macVoicesMemoCache = { voices: parsed, defaultVoice, multiSpeakerPool, poolsByLang };
  return macVoicesMemoCache;
}

function buildOpenAiUrls(rawBaseUrl: string, endpointPath: string): string[] {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    throw new Error("请先填写 Base URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Base URL 格式无效: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Base URL 仅支持 http 或 https 协议");
  }

  const clean = trimmed.replace(/\/+$/, "");
  const cleanPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  const pathPart = parsed.pathname.replace(/\/+$/, "");

  if (/\/(v\d+[a-z0-9_-]*|openai)$/i.test(pathPart)) {
    return [`${clean}${cleanPath}`];
  }
  return [`${clean}/v1${cleanPath}`, `${clean}${cleanPath}`];
}

async function fetchOpenAiWithFallback(
  baseUrl: string,
  apiKey: string,
  endpointPath: string,
  init: RequestInit,
  timeoutMs = 30000
): Promise<Response> {
  const urls = buildOpenAiUrls(baseUrl, endpointPath);
  const headers = new Headers(init.headers || {});
  const key = apiKey.trim();
  if (key) {
    headers.set("Authorization", `Bearer ${key}`);
  }

  let lastErr: Error | null = null;
  for (let i = 0; i < urls.length; i++) {
    const targetUrl = urls[i];
    let res: Response;
    try {
      res = await fetch(targetUrl, {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (netErr) {
      lastErr = netErr instanceof Error ? netErr : new Error(String(netErr));
      if (i < urls.length - 1) {
        continue;
      }
      throw lastErr;
    }

    if (res.status === 404 && i < urls.length - 1) {
      continue;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      let detail = errText.trim();
      try {
        const j = JSON.parse(errText);
        detail = j?.error?.message || j?.message || detail;
      } catch {
        // keep raw snippet
      }
      throw new Error(`上游接口返回 ${res.status}: ${detail.slice(0, 240) || res.statusText}`);
    }
    return res;
  }
  throw lastErr ?? new Error("请求上游 AI 接口失败");
}

interface SpeakerSegment {
  speaker: string;
  inlineVoice?: string;
  content: string;
}

export interface SpeakerVoiceOverride {
  voice?: string;
  ratePct?: number;
}

const SPEAKER_LINE_PATTERN =
  /^([A-Za-z0-9\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af_\-· ]{1,24}?)(?:[\[【(（]([^\]】)）]{1,48})[\]】)）])?\s*[:：]\s*(.+)$/;

function isValidSpeakerCandidate(rawSpeaker: string, contentAfterColon: string): boolean {
  const spk = rawSpeaker.trim();
  if (!spk || spk.length > 24) return false;
  if (/^https?$/i.test(spk)) return false;
  // Reject pure digits ("10:30开始评审" -> spk="10", or numbered lists "1: xxx")
  if (/^\d+$/.test(spk)) return false;
  // Reject clock-like prefixes such as "上午 10:30 开始"
  if (/\b\d{1,2}$/.test(spk) && /^\d{2}(?:\b|[^0-9])/.test(contentAfterColon.trim())) {
    return false;
  }
  return true;
}

function parseMultiSpeakerLines(text: string): SpeakerSegment[] | null {
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (rawLines.length < 2) return null;

  const segments: SpeakerSegment[] = [];
  const preSpeakerLines: string[] = [];
  const distinctSpeakers = new Set<string>();
  let matchedCount = 0;

  for (const line of rawLines) {
    const m = SPEAKER_LINE_PATTERN.exec(line);
    if (m && isValidSpeakerCandidate(m[1], m[3])) {
      matchedCount += 1;
      const speaker = m[1].trim();
      const inlineVoice = m[2]?.trim() || undefined;
      const content = m[3].trim();
      if (content) {
        distinctSpeakers.add(speaker);
        segments.push({ speaker, inlineVoice, content });
      }
    } else if (segments.length > 0) {
      segments[segments.length - 1].content += `，${line}`;
    } else {
      preSpeakerLines.push(line);
    }
  }

  if (
    matchedCount >= 2 &&
    (distinctSpeakers.size >= 2 || (preSpeakerLines.length === 0 && matchedCount === rawLines.length))
  ) {
    if (preSpeakerLines.length > 0) {
      const introSegs: SpeakerSegment[] = preSpeakerLines.map((l) => ({
        speaker: "",
        content: l,
      }));
      return [...introSegs, ...segments];
    }
    return segments;
  }
  return null;
}

function splitSingleSpeakerSegments(text: string): string[] {
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const line of rawLines) {
    if (line.length <= 130) {
      out.push(line);
    } else {
      const sentences = line
        .split(/(?<=[。！？!?；;])\s*|(?<=[A-Za-z0-9"'”’)])\.(?=\s+[A-Z0-9"'“‘(]|$)\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
      let buf = "";
      for (const s of sentences) {
        const needsSpace = Boolean(
          buf && /[A-Za-z0-9.!?;,"')]$/.test(buf) && /^[A-Za-z0-9"'(]/.test(s)
        );
        const joined = buf ? `${buf}${needsSpace ? " " : ""}${s}` : s;
        if (buf && joined.length > 115) {
          out.push(buf);
          buf = s;
        } else {
          buf = joined;
        }
      }
      if (buf) out.push(buf);
    }
  }
  return out.length > 0 ? out : [text.trim()];
}

function detectDominantLangKey(sample: string, speakerHint = ""): string {
  if (/[\u3040-\u30ff]/.test(sample)) return "ja";
  if (/[\uac00-\ud7af]/.test(sample)) return "ko";
  if (/[\u0400-\u04ff]/.test(sample)) return "ru";
  if (/[冇唔喺嘅咁喎哋畀睇咗咩]|呢句|等阵/.test(sample) || /(港|粤|HK|Cantonese)/i.test(speakerHint)) {
    return "yue";
  }
  if (/(台北|台湾|TW)/i.test(speakerHint)) {
    return "zh_TW";
  }
  const cjkCount = (sample.match(/[\u4e00-\u9fff]/g) || []).length;
  const latinCount = (sample.match(/[A-Za-z]/g) || []).length;
  if (cjkCount === 0 && latinCount >= 3) return "en";
  if (latinCount > cjkCount * 6 && latinCount >= 12) return "en";
  return "zh";
}

function getWavDurationSec(wavPath: string): number {
  try {
    const st = fs.statSync(wavPath);
    if (st.size <= 44) return 0;
    const fd = fs.openSync(wavPath, "r");
    try {
      const headerLen = Math.min(st.size, 4096);
      const buf = Buffer.alloc(headerLen);
      fs.readSync(fd, buf, 0, headerLen, 0);
      if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE") {
        let offset = 12;
        let byteRate = SAMPLE_RATE * CHANNELS * 2;
        while (offset + 8 <= headerLen) {
          const chunkId = buf.toString("ascii", offset, offset + 4);
          const chunkSize = buf.readUInt32LE(offset + 4);
          if (chunkId === "fmt " && offset + 20 <= headerLen) {
            const parsedRate = buf.readUInt32LE(offset + 16);
            if (parsedRate > 0) byteRate = parsedRate;
          } else if (chunkId === "data") {
            const dataBytes = chunkSize > 0 && chunkSize <= st.size ? chunkSize : st.size - (offset + 8);
            return Math.max(0, dataBytes / byteRate);
          }
          offset += 8 + chunkSize + (chunkSize % 2);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return Math.max(0, (st.size - 44) / (SAMPLE_RATE * CHANNELS * 2));
  } catch {
    return 0;
  }
}

function estimateSpokenWeight(text: string): number {
  let w = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch)) w += 1.0;
    else if (/[，、；,;:]/.test(ch)) w += 1.5;
    else if (/[。！？!?…]/.test(ch)) w += 2.3;
    else if (/[0-9]/.test(ch)) w += 1.05;
    else w += 0.42;
  }
  return Math.max(1, w);
}

async function runCheckedCommand(
  cmd: string[],
  label: string,
  extraEnv?: Record<string, string>
): Promise<void> {
  const normalizedCmd =
    cmd[0] === "ffmpeg"
      ? [FFMPEG_BIN, ...cmd.slice(1)]
      : cmd[0] === "ffprobe"
      ? [FFPROBE_BIN, ...cmd.slice(1)]
      : cmd;
  const proc = Bun.spawn(normalizedCmd, {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    env: extraEnv ? { ...process.env, ...extraEnv } : undefined,
  });
  const [stderrText, exitCode] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`${label} 失败 (${exitCode}): ${stderrText.trim().slice(0, 260)}`);
  }
}

async function resolveSafeLocalVoiceName(requestedVoice: string): Promise<string> {
  const voicesInfo = await listMacOsVoices();
  const trimmed = (requestedVoice || "").trim();
  if (trimmed && voicesInfo.voices.some((v) => v.name === trimmed)) {
    return trimmed;
  }
  return voicesInfo.defaultVoice;
}

async function synthesizeSegmentToWav(
  text: string,
  voiceName: string,
  baseName: string,
  tempDir: string,
  ratePct?: number
): Promise<string> {
  const safeVoice = await resolveSafeLocalVoiceName(voiceName);
  const txtPath = path.join(tempDir, `${baseName}.txt`);
  const wavPath = path.join(tempDir, `${baseName}.wav`);
  fs.writeFileSync(txtPath, text, "utf8");

  if (IS_WIN) {
    const rawSapiWav = path.join(tempDir, `${baseName}_sapi.wav`);
    const sapiRate =
      typeof ratePct === "number" && Number.isFinite(ratePct)
        ? Math.max(-5, Math.min(6, Math.round((ratePct - 100) / 8)))
        : 0;
    const psCmd = [
      "Add-Type -AssemblyName System.Speech",
      "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
      "try { if ($env:VMIC_VOICE) { $s.SelectVoice($env:VMIC_VOICE) } } catch {}",
      "$s.Rate = [int]$env:VMIC_RATE",
      "$txt = [System.IO.File]::ReadAllText($env:VMIC_TXT_PATH, [System.Text.Encoding]::UTF8)",
      "$s.SetOutputToWaveFile($env:VMIC_WAV_PATH)",
      "$s.Speak($txt)",
      "$s.Dispose()",
    ].join("; ");
    await runCheckedCommand(
      ["powershell", "-NoProfile", "-Command", psCmd],
      `SAPI(${safeVoice})`,
      {
        VMIC_VOICE: safeVoice,
        VMIC_RATE: String(sapiRate),
        VMIC_TXT_PATH: txtPath,
        VMIC_WAV_PATH: rawSapiWav,
      }
    );
    await runCheckedCommand(
      [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        rawSapiWav,
        "-ar",
        String(SAMPLE_RATE),
        "-ac",
        String(CHANNELS),
        "-c:a",
        "pcm_s16le",
        wavPath,
      ],
      "ffmpeg转码"
    );
    return wavPath;
  }

  const aiffPath = path.join(tempDir, `${baseName}.aiff`);
  const sayArgs = ["say", "-v", safeVoice];
  if (typeof ratePct === "number" && Number.isFinite(ratePct) && Math.abs(ratePct - 100) >= 2) {
    const clampedPct = Math.max(70, Math.min(145, ratePct));
    const wpm = Math.round(185 * (clampedPct / 100));
    sayArgs.push("-r", String(wpm));
  }
  sayArgs.push("-f", txtPath, "-o", aiffPath);
  await runCheckedCommand(sayArgs, `say(${safeVoice})`);
  await runCheckedCommand(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      aiffPath,
      "-ar",
      String(SAMPLE_RATE),
      "-ac",
      String(CHANNELS),
      "-c:a",
      "pcm_s16le",
      wavPath,
    ],
    "ffmpeg转码"
  );
  return wavPath;
}

async function concatSegmentWavs(
  segWavPaths: string[],
  pauseSec: number,
  tempDir: string,
  outWavPath: string
): Promise<number[]> {
  const durations = segWavPaths.map((p) => getWavDurationSec(p));
  if (segWavPaths.length === 1) {
    fs.renameSync(segWavPaths[0], outWavPath);
    return durations;
  }

  const silencePath = path.join(tempDir, `silence_${Math.round(pauseSec * 1000)}ms.wav`);
  await runCheckedCommand(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `anullsrc=r=${SAMPLE_RATE}:cl=stereo`,
      "-t",
      pauseSec.toFixed(3),
      "-c:a",
      "pcm_s16le",
      silencePath,
    ],
    "ffmpeg生成停顿静音"
  );

  const concatLines: string[] = [];
  for (let i = 0; i < segWavPaths.length; i++) {
    const escapedSeg = segWavPaths[i].replace(/\\/g, "/").replace(/'/g, "'\\''");
    concatLines.push(`file '${escapedSeg}'`);
    if (i < segWavPaths.length - 1) {
      const escapedSil = silencePath.replace(/\\/g, "/").replace(/'/g, "'\\''");
      concatLines.push(`file '${escapedSil}'`);
    }
  }
  const concatListPath = path.join(tempDir, "concat.txt");
  fs.writeFileSync(concatListPath, concatLines.join("\n"), "utf8");

  await runCheckedCommand(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-c",
      "copy",
      outWavPath,
    ],
    "ffmpeg拼接分段音频"
  );
  return durations;
}

async function synthesizeOpenAiSegmentToWav(
  text: string,
  baseUrl: string,
  apiKey: string,
  model: string,
  voice: string,
  baseName: string,
  tempDir: string
): Promise<string> {
  const res = await fetchOpenAiWithFallback(
    baseUrl,
    apiKey,
    "/audio/speech",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        input: text,
        voice,
        response_format: "mp3",
      }),
    },
    60000
  );

  const audioBuf = await res.arrayBuffer();
  if (audioBuf.byteLength === 0) {
    throw new Error("AI TTS 接口返回了空音频数据");
  }

  const rawMp3Path = path.join(tempDir, `${baseName}.mp3`);
  const outWavPath = path.join(tempDir, `${baseName}.wav`);
  fs.writeFileSync(rawMp3Path, new Uint8Array(audioBuf));

  await runCheckedCommand(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      rawMp3Path,
      "-ar",
      String(SAMPLE_RATE),
      "-ac",
      String(CHANNELS),
      "-c:a",
      "pcm_s16le",
      outWavPath,
    ],
    "ffmpeg解码AI语音"
  );
  return outWavPath;
}

function buildSafeSaveFilename(saveName: string | undefined, text: string): string {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "_",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");

  let base = (saveName ?? "").trim();
  if (!base) {
    const cleanText = text
      .replace(/^[^\n:：]{1,12}[:：]\s*/gm, "")
      .replace(/[^\u4e00-\u9fa5A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 14);
    base = `TTS_${stamp}${cleanText ? "_" + cleanText : ""}`;
  }
  base = base.replace(/[\\/:*?"<>|]/g, "_").replace(/\.(mp3|wav|m4a)$/i, "");
  if (!base) base = `TTS_${stamp}`;
  return `${base}.mp3`;
}

function buildUniqueSaveFilePath(dir: string, fileName: string): string {
  const ext = path.extname(fileName) || ".mp3";
  const stem = fileName.slice(0, Math.max(0, fileName.length - ext.length)) || "TTS";
  let candidate = path.join(dir, `${stem}${ext}`);
  let seq = 2;
  while (fs.existsSync(candidate) && seq < 1000) {
    candidate = path.join(dir, `${stem}_${seq}${ext}`);
    seq += 1;
  }
  return candidate;
}

function withOpLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = opLock.then(fn, fn);
  opLock = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

const liveWaiters = new Set<() => void>();

function wakeLiveWaiters() {
  for (const wake of liveWaiters) {
    try {
      wake();
    } catch {
      // ignore
    }
  }
  liveWaiters.clear();
}

function waitForLiveSignal(timeoutMs = 35): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      liveWaiters.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    liveWaiters.add(finish);
  });
}

async function killActiveProcesses() {
  activeRunId++;
  wakeLiveWaiters();
  const ff = activeFfmpeg;
  const ao = activeAudioOut;
  activeFfmpeg = null;
  activeAudioOut = null;

  const waits: Promise<unknown>[] = [];
  if (ff) {
    try {
      if (IS_WIN) ff.kill();
      else ff.kill("SIGKILL");
      waits.push(ff.exited);
    } catch {
      // ignore
    }
  }
  if (ao) {
    try {
      if (IS_WIN) ao.kill();
      else ao.kill("SIGKILL");
      waits.push(ao.exited);
    } catch {
      // ignore
    }
  }
  if (waits.length > 0) {
    await Promise.allSettled(waits);
  }
}

interface LiveTtsChunkItem {
  index: number;
  speaker: string;
  inlineVoice?: string;
  voice: string;
  ratePct?: number;
  text: string;
  cacheKey: string;
  wavPath: string | null;
  durationSec: number;
  isExactDuration: boolean;
  startSec: number;
  endSec: number;
  actualWallStartSec?: number;
  actualWallEndSec?: number;
  status: TtsSegmentStatus;
  locked: boolean;
}

interface LiveTtsSession {
  id: string;
  tempDir: string;
  virtualFilePath: string;
  titleName: string;
  engine: "macos" | "openai";
  primaryVoice: string;
  multiSpeaker: boolean;
  speakerVoices: Record<string, SpeakerVoiceOverride>;
  speakerAssignCache: Map<string, { voice: string; ratePct?: number }>;
  openaiCfg: {
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    voice?: string;
    voicePool?: string[];
  };
  saveToLibrary: boolean;
  saveName?: string;
  pauseBetweenSec: number;
  segments: LiveTtsChunkItem[];
  inflightMap: Map<string, Promise<{ wavPath: string; durationSec: number }>>;
  activeIndex: number;
  activeSegProgress: number;
  committedIndex: number;
  pausedSegIdx: number;
  pausedSegOffsetSec: number;
  savedFile: AudioFileItem | null;
  prefetchActive: number;
  disposed: boolean;
}

let activeLiveTts: LiveTtsSession | null = null;

function buildCleanOpenAiVoicePoolServer(
  rawPool: string[] | undefined,
  primaryVoice: string,
  modelName: string
): string[] {
  const defaultSet = new Set(OPENAI_MULTI_VOICE_POOL);
  const parsed = Array.isArray(rawPool)
    ? rawPool.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const trimmedPrimary = (primaryVoice || "").trim();
  const trimmedModel = (modelName || "").trim();

  const isCustomProvider =
    Boolean(
      trimmedModel && !/^(tts-1|tts-1-hd|gpt-4o-mini-tts|gpt-4o-audio)/i.test(trimmedModel)
    ) ||
    Boolean(trimmedPrimary && !defaultSet.has(trimmedPrimary)) ||
    parsed.some((v) => !defaultSet.has(v));

  if (isCustomProvider) {
    const nonDefault = parsed.filter((v) => !defaultSet.has(v));
    const cleanPrimary =
      trimmedPrimary && !defaultSet.has(trimmedPrimary) ? [trimmedPrimary] : [];
    const customList = Array.from(new Set([...cleanPrimary, ...nonDefault]));
    if (customList.length > 0) return customList;

    if (/cosyvoice2-0\.5b/i.test(trimmedModel)) {
      return ["alex", "anna", "bella", "benjamin", "charles", "claire", "david", "diana"].map(
        (v) => `${trimmedModel}:${v}`
      );
    }
    return trimmedPrimary ? [trimmedPrimary] : OPENAI_MULTI_VOICE_POOL;
  }

  return Array.from(
    new Set([trimmedPrimary, ...parsed, ...OPENAI_MULTI_VOICE_POOL].filter(Boolean))
  );
}

function disposeLiveTtsSession() {
  if (!activeLiveTts) return;
  const old = activeLiveTts;
  activeLiveTts = null;
  old.disposed = true;
  cleanupTempDir(old.tempDir);
}

function computeChunkHash(
  engine: "macos" | "openai",
  model: string,
  voice: string,
  ratePct: number | undefined,
  text: string
): string {
  const hasher = new Bun.CryptoHasher("sha1");
  hasher.update(JSON.stringify([engine, model, voice, ratePct || 100, text]));
  return hasher.digest("hex").slice(0, 16);
}

function parseFlexibleLinesForLive(
  rawText: string,
  multiSpeaker: boolean,
  forceAllowSingleSpeakerLine = false
): Array<{ speaker: string; inlineVoice?: string; content: string }> {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  if (multiSpeaker) {
    const multi = parseMultiSpeakerLines(trimmed);
    if (multi && multi.length > 0) return multi;

    if (forceAllowSingleSpeakerLine) {
      const rawLines = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const out: Array<{ speaker: string; inlineVoice?: string; content: string }> = [];
      let anyMatched = false;
      for (const line of rawLines) {
        const m = SPEAKER_LINE_PATTERN.exec(line);
        if (m && isValidSpeakerCandidate(m[1], m[3])) {
          anyMatched = true;
          out.push({
            speaker: m[1].trim(),
            inlineVoice: m[2]?.trim() || undefined,
            content: m[3].trim(),
          });
        } else if (out.length > 0) {
          out[out.length - 1].content += `，${line}`;
        } else {
          out.push({ speaker: "", content: line });
        }
      }
      if (anyMatched) return out.filter((x) => x.content);
    }
  }

  return splitSingleSpeakerSegments(trimmed).map((line) => ({
    speaker: "",
    content: line,
  }));
}

async function assignVoicesAndBuildChunks(
  session: LiveTtsSession,
  parsedItems: Array<{ speaker: string; inlineVoice?: string; content: string; explicitVoice?: string; explicitRatePct?: number }>,
  startIndexOffset: number
): Promise<LiveTtsChunkItem[]> {
  const modelKey =
    session.engine === "openai" ? (session.openaiCfg.model ?? "").trim() || "tts-1" : "macos-say";

  let voicesInfo: Awaited<ReturnType<typeof listMacOsVoices>> | null = null;
  let installedSet = new Set<string>();
  if (session.engine === "macos") {
    voicesInfo = await listMacOsVoices();
    installedSet = new Set(voicesInfo.voices.map((v) => v.name));
  }

  const usedVoices = new Set<string>();
  const voiceReuseCount = new Map<string, number>();
  for (let i = 0; i < startIndexOffset && i < session.segments.length; i++) {
    const prev = session.segments[i];
    if (prev.voice) {
      usedVoices.add(prev.voice);
      voiceReuseCount.set(prev.voice, (voiceReuseCount.get(prev.voice) ?? 0) + 1);
    }
    if (prev.speaker && !session.speakerAssignCache.has(prev.speaker)) {
      session.speakerAssignCache.set(prev.speaker, { voice: prev.voice, ratePct: prev.ratePct });
    }
  }

  const speakerCorpus = new Map<string, string>();
  for (const item of parsedItems) {
    if (item.speaker) {
      speakerCorpus.set(item.speaker, `${speakerCorpus.get(item.speaker) ?? ""} ${item.content}`);
    }
  }

  const openAiPool = buildCleanOpenAiVoicePoolServer(
    session.openaiCfg.voicePool,
    session.primaryVoice,
    modelKey
  );
  if (session.engine === "openai" && openAiPool.length > 0 && !openAiPool.includes(session.primaryVoice)) {
    session.primaryVoice = openAiPool[0];
  }

  const chunks: LiveTtsChunkItem[] = [];
  for (let k = 0; k < parsedItems.length; k++) {
    const item = parsedItems[k];
    let voice = session.primaryVoice;
    let ratePct = item.explicitRatePct;

    if (item.speaker) {
      const override = session.speakerVoices?.[item.speaker];
      const rawOverrideVoice = override?.voice?.trim();
      const isCustomOpenAiPool =
        session.engine === "openai" &&
        openAiPool.length > 0 &&
        openAiPool.every((v) => !OPENAI_MULTI_VOICE_POOL.includes(v));
      const overrideVoice =
        rawOverrideVoice &&
        !(isCustomOpenAiPool && OPENAI_MULTI_VOICE_POOL.includes(rawOverrideVoice))
          ? rawOverrideVoice
          : undefined;
      if (override?.ratePct && !ratePct) ratePct = override.ratePct;

      const inlineValid =
        item.explicitVoice?.trim() ||
        (item.inlineVoice &&
        (session.engine === "openai" || installedSet.has(item.inlineVoice))
          ? item.inlineVoice
          : undefined);

      if (inlineValid) {
        voice = inlineValid;
      } else if (
        overrideVoice &&
        (session.engine === "openai" || installedSet.has(overrideVoice))
      ) {
        voice = overrideVoice;
        session.speakerAssignCache.set(item.speaker, { voice, ratePct });
      } else if (session.speakerAssignCache.has(item.speaker)) {
        const cachedAssign = session.speakerAssignCache.get(item.speaker)!;
        voice = cachedAssign.voice;
        if (!ratePct) ratePct = cachedAssign.ratePct;
      } else if (session.engine === "openai") {
        const unused = openAiPool.find((v) => !usedVoices.has(v));
        voice =
          unused ??
          openAiPool[session.speakerAssignCache.size % Math.max(1, openAiPool.length)] ??
          session.primaryVoice;
        usedVoices.add(voice);
        session.speakerAssignCache.set(item.speaker, { voice });
      } else if (voicesInfo) {
        const zhPool = [
          session.primaryVoice,
          ...voicesInfo.multiSpeakerPool.filter((v) => v !== session.primaryVoice),
        ];
        const langKey = detectDominantLangKey(
          speakerCorpus.get(item.speaker) ?? item.content,
          item.speaker
        );
        const langPool =
          langKey === "zh"
            ? zhPool
            : voicesInfo.poolsByLang[langKey]?.length
            ? voicesInfo.poolsByLang[langKey]
            : zhPool;
        const unused = langPool.find((v) => !usedVoices.has(v));
        if (unused) {
          voice = unused;
        } else {
          voice =
            langPool[session.speakerAssignCache.size % Math.max(1, langPool.length)] ??
            session.primaryVoice;
          const rIdx = (voiceReuseCount.get(voice) ?? 0) + 1;
          voiceReuseCount.set(voice, rIdx);
          if (!ratePct) {
            const offsets = [108, 92, 114, 87];
            ratePct = offsets[(rIdx - 1) % offsets.length];
          }
        }
        usedVoices.add(voice);
        session.speakerAssignCache.set(item.speaker, { voice, ratePct });
      }
    }

    const cacheKey = computeChunkHash(session.engine, modelKey, voice, ratePct, item.content);
    const candidateWav = path.join(session.tempDir, `chunk_${cacheKey}.wav`);
    const existsAlready = fs.existsSync(candidateWav);
    const exactDur = existsAlready ? getWavDurationSec(candidateWav) : 0;
    const estDur = Math.max(0.55, Number((estimateSpokenWeight(item.content) * 0.21).toFixed(3)));

    chunks.push({
      index: startIndexOffset + k,
      speaker: item.speaker,
      inlineVoice: item.inlineVoice,
      voice,
      ratePct,
      text: item.content,
      cacheKey,
      wavPath: existsAlready ? candidateWav : null,
      durationSec: existsAlready && exactDur > 0.05 ? exactDur : estDur,
      isExactDuration: existsAlready && exactDur > 0.05,
      startSec: 0,
      endSec: 0,
      status: existsAlready ? "ready" : "pending",
      locked: false,
    });
  }

  return chunks;
}

function recomputeLiveTimeline(session: LiveTtsSession) {
  let cursorSec = 0;
  let readyCount = 0;
  const outSegments: TtsTimelineSegment[] = [];

  for (let i = 0; i < session.segments.length; i++) {
    const seg = session.segments[i];
    seg.index = i;
    seg.startSec = Number(cursorSec.toFixed(3));
    seg.endSec = Number((cursorSec + seg.durationSec).toFixed(3));
    cursorSec += seg.durationSec + (i < session.segments.length - 1 ? session.pauseBetweenSec : 0);
    if (seg.status === "ready" || seg.status === "streaming" || seg.status === "played") {
      readyCount += 1;
    }
    outSegments.push({
      index: i,
      speaker: seg.speaker,
      voice: seg.voice,
      ratePct: seg.ratePct,
      text: seg.text,
      startSec: seg.startSec,
      endSec: seg.endSec,
      status: seg.status,
      locked: seg.locked,
    });
  }

  const totalDur = Number(Math.max(0.2, cursorSec).toFixed(3));
  if (state.currentFile && state.currentFile.path === session.virtualFilePath) {
    state.currentFile.duration = totalDur;
    state.durationSec = totalDur;
  }

  state.ttsTimeline = {
    sessionId: session.id,
    isLiveChunked: true,
    activeIndex: session.activeIndex,
    activeSegProgress: Number(session.activeSegProgress.toFixed(4)),
    committedIndex: session.committedIndex,
    readyCount,
    savedFile: session.savedFile,
    filePath: session.virtualFilePath,
    engine: session.engine,
    totalDurationSec: totalDur,
    segments: outSegments,
  };
}

async function ensureLiveChunkReady(
  session: LiveTtsSession,
  seg: LiveTtsChunkItem
): Promise<{ wavPath: string; durationSec: number }> {
  if (session.disposed) {
    throw new Error("TTS 分片会话已关闭");
  }
  const expectedPath = path.join(session.tempDir, `chunk_${seg.cacheKey}.wav`);
  if (seg.wavPath && fs.existsSync(seg.wavPath) && seg.isExactDuration) {
    if (seg.status === "pending" || seg.status === "synthesizing") {
      seg.status = "ready";
    }
    return { wavPath: seg.wavPath, durationSec: seg.durationSec };
  }
  if (fs.existsSync(expectedPath)) {
    const dur = Math.max(0.08, getWavDurationSec(expectedPath));
    seg.wavPath = expectedPath;
    seg.durationSec = dur;
    seg.isExactDuration = true;
    if (seg.status === "pending" || seg.status === "synthesizing") {
      seg.status = "ready";
    }
    recomputeLiveTimeline(session);
    return { wavPath: expectedPath, durationSec: dur };
  }

  let promise = session.inflightMap.get(seg.cacheKey);
  if (!promise) {
    if (seg.status === "pending" || seg.status === "error") {
      seg.status = "synthesizing";
      recomputeLiveTimeline(session);
      broadcastState();
    }
    const cacheKeySnapshot = seg.cacheKey;
    promise = (async () => {
      try {
        const baseName = `raw_${cacheKeySnapshot}`;
        let generatedPath: string;
        if (session.engine === "openai") {
          const baseUrl = (session.openaiCfg.baseUrl ?? "").trim();
          const apiKey = (session.openaiCfg.apiKey ?? "").trim();
          const modelName = (session.openaiCfg.model ?? "").trim() || "tts-1";
          const safePool = buildCleanOpenAiVoicePoolServer(
            session.openaiCfg.voicePool,
            session.primaryVoice,
            modelName
          );
          const fallbackVoice = safePool[0] || session.primaryVoice || "alloy";

          try {
            generatedPath = await synthesizeOpenAiSegmentToWav(
              seg.text,
              baseUrl,
              apiKey,
              modelName,
              seg.voice,
              baseName,
              session.tempDir
            );
          } catch (firstErr) {
            if (session.disposed) throw firstErr;
            const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
            // Retry with fallback valid pool voice on 400 Invalid voice, or backoff retry once on 429/5xx/network
            if (/400|voice/i.test(errMsg) && seg.voice !== fallbackVoice) {
              addLog(
                "warn",
                `音色「${seg.voice}」不被上游模型支持，已自动回退为「${fallbackVoice}」`
              );
              seg.voice = fallbackVoice;
              if (seg.speaker) {
                session.speakerAssignCache.set(seg.speaker, { voice: fallbackVoice });
              }
              generatedPath = await synthesizeOpenAiSegmentToWav(
                seg.text,
                baseUrl,
                apiKey,
                modelName,
                fallbackVoice,
                `${baseName}_fb`,
                session.tempDir
              );
            } else {
              await new Promise((r) => setTimeout(r, 600));
              if (session.disposed) throw firstErr;
              generatedPath = await synthesizeOpenAiSegmentToWav(
                seg.text,
                baseUrl,
                apiKey,
                modelName,
                seg.voice,
                `${baseName}_retry`,
                session.tempDir
              );
            }
          }
        } else {
          generatedPath = await synthesizeSegmentToWav(
            seg.text,
            seg.voice,
            baseName,
            session.tempDir,
            seg.ratePct
          );
        }
        if (generatedPath !== expectedPath && fs.existsSync(generatedPath)) {
          fs.renameSync(generatedPath, expectedPath);
        }
        const dur = Math.max(0.08, getWavDurationSec(expectedPath));
        return { wavPath: expectedPath, durationSec: dur };
      } finally {
        session.inflightMap.delete(cacheKeySnapshot);
      }
    })();
    // Prevent Bun unhandledRejection crash if a prefetched promise rejects before the writer awaits it
    promise.catch(() => {});
    session.inflightMap.set(cacheKeySnapshot, promise);
  }

  const res = await promise;
  if (!session.disposed) {
    for (const s of session.segments) {
      if (s.cacheKey === seg.cacheKey) {
        s.wavPath = res.wavPath;
        s.durationSec = res.durationSec;
        s.isExactDuration = true;
        if (s.status === "pending" || s.status === "synthesizing" || s.status === "error") {
          s.status = "ready";
        }
      }
    }
    recomputeLiveTimeline(session);
    broadcastState();
  }
  return res;
}

function pumpLivePrefetch(session: LiveTtsSession) {
  if (session.disposed) return;
  const maxConc = session.engine === "openai" ? 2 : 3;
  if (session.prefetchActive >= maxConc) return;

  const prefetchAhead = session.engine === "openai" ? 5 : 3;
  const baseIdx = Math.max(0, session.activeIndex);
  const limitIdx = Math.min(session.segments.length - 1, baseIdx + prefetchAhead);

  for (let i = baseIdx; i <= limitIdx; i++) {
    if (session.prefetchActive >= maxConc) break;
    const seg = session.segments[i];
    if (!seg) continue;
    if (seg.status === "pending" && !session.inflightMap.has(seg.cacheKey)) {
      session.prefetchActive += 1;
      ensureLiveChunkReady(session, seg)
        .catch((err) => {
          if (!session.disposed) {
            seg.status = "error";
            addLog("warn", `预合成第 ${i + 1} 句异常 (播放时将自动重试): ${err instanceof Error ? err.message : String(err)}`);
            recomputeLiveTimeline(session);
            broadcastState();
          }
        })
        .finally(() => {
          session.prefetchActive = Math.max(0, session.prefetchActive - 1);
          if (!session.disposed) {
            pumpLivePrefetch(session);
          }
        })
        .catch(() => {});
    }
  }
}

function extractWavPcmBytes(wavPath: string): Uint8Array {
  const fileBuf = fs.readFileSync(wavPath);
  if (
    fileBuf.byteLength > 44 &&
    fileBuf.toString("ascii", 0, 4) === "RIFF" &&
    fileBuf.toString("ascii", 8, 12) === "WAVE"
  ) {
    let offset = 12;
    const limit = Math.min(fileBuf.byteLength, 8192);
    while (offset + 8 <= limit) {
      const id = fileBuf.toString("ascii", offset, offset + 4);
      const sz = fileBuf.readUInt32LE(offset + 4);
      if (id === "data") {
        const start = offset + 8;
        const end = Math.min(fileBuf.byteLength, start + (sz > 0 ? sz : fileBuf.byteLength - start));
        const alignedLen = end - start - ((end - start) % 4);
        return new Uint8Array(fileBuf.buffer, fileBuf.byteOffset + start, Math.max(0, alignedLen));
      }
      offset += 8 + sz + (sz % 2);
    }
  }
  const start = Math.min(44, fileBuf.byteLength);
  const alignedLen = fileBuf.byteLength - start - ((fileBuf.byteLength - start) % 4);
  return new Uint8Array(fileBuf.buffer, fileBuf.byteOffset + start, Math.max(0, alignedLen));
}

async function renderSegmentPcmForOutput(
  wavPath: string,
  seekLocalSec: number,
  speed: number,
  volumePct: number
): Promise<Uint8Array> {
  const isDefaultRateAndVol = Math.abs(speed - 1.0) < 0.001 && volumePct === 100;
  if (isDefaultRateAndVol && seekLocalSec < 0.015) {
    return extractWavPcmBytes(wavPath);
  }
  const ffArgs = buildFfmpegArgs(wavPath, seekLocalSec, false, false, "clean");
  const proc = Bun.spawn([FFMPEG_BIN, ...ffArgs], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [ab, exitCode, errText] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    proc.exited,
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(`分片滤镜处理失败 (${exitCode}): ${errText.trim().slice(0, 180)}`);
  }
  const aligned = ab.byteLength - (ab.byteLength % 4);
  return new Uint8Array(ab, 0, Math.max(0, aligned));
}

async function saveCompletedLiveSessionToLibrary(session: LiveTtsSession): Promise<AudioFileItem | null> {
  if (session.disposed || session.segments.length === 0) return null;
  const readyPaths: string[] = [];
  for (const seg of session.segments) {
    const res = await ensureLiveChunkReady(session, seg);
    readyPaths.push(res.wavPath);
  }
  const mergedWav = path.join(session.tempDir, "merged_final.wav");
  await concatSegmentWavs(readyPaths, session.pauseBetweenSec, session.tempDir, mergedWav);

  if (!fs.existsSync(state.directory)) {
    fs.mkdirSync(state.directory, { recursive: true });
  }
  const fullText = session.segments
    .map((s) => (s.speaker ? `${s.speaker}：${s.text}` : s.text))
    .join("\n");
  const fileName = buildSafeSaveFilename(session.saveName, fullText);
  const destPath = buildUniqueSaveFilePath(state.directory, fileName);

  await runCheckedCommand(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      mergedWav,
      "-ar",
      String(SAMPLE_RATE),
      "-ac",
      String(CHANNELS),
      "-c:a",
      "libmp3lame",
      "-q:a",
      "2",
      destPath,
    ],
    "保存分片合成MP3到素材库"
  );

  const savedItem = await probeAudioFile(destPath, fs.statSync(destPath));
  session.savedFile = savedItem;
  if (state.ttsTimeline) {
    cacheTtsTimeline(destPath, {
      ...state.ttsTimeline,
      isLiveChunked: false,
      savedFile: savedItem,
      filePath: path.resolve(destPath),
      totalDurationSec: savedItem.duration,
    });
  }
  return savedItem;
}

function buildAcousticGraphStage(
  inputPad: string,
  outputPad: string,
  preset: AcousticPreset
): string {
  switch (preset) {
    case "office":
      return `anoisesrc=r=${SAMPLE_RATE}:c=pink:a=0.022,aformat=sample_fmts=s16:channel_layouts=stereo[vm_bg];${inputPad}[vm_bg]amix=inputs=2:duration=first:dropout_transition=0,volume=1.96,aformat=sample_fmts=s16:channel_layouts=stereo${outputPad}`;
    case "reverb":
      return `${inputPad}aecho=0.82:0.78:45|95|155:0.28|0.18|0.10,aformat=sample_fmts=s16:channel_layouts=stereo${outputPad}`;
    case "phone":
      return `${inputPad}highpass=f=300,lowpass=f=3400,acrusher=bits=11:mode=log:aa=1,volume=1.15,aformat=sample_fmts=s16:channel_layouts=stereo${outputPad}`;
    case "noisy_room":
      return `${inputPad}lowpass=f=6200,aecho=0.82:0.78:55|115:0.26|0.15[vm_wet];anoisesrc=r=${SAMPLE_RATE}:c=pink:a=0.055,aformat=sample_fmts=s16:channel_layouts=stereo[vm_bg];[vm_wet][vm_bg]amix=inputs=2:duration=first:dropout_transition=0,volume=1.96,aformat=sample_fmts=s16:channel_layouts=stereo${outputPad}`;
    default:
      return `${inputPad}anull${outputPad}`;
  }
}

async function startLiveTtsStream(
  session: LiveTtsSession,
  startIdx: number,
  startLocalOffsetSec = 0
): Promise<void> {
  if (!session || session.disposed || session.segments.length === 0) {
    throw new HttpError(400, "当前 TTS 会话没有可朗读的台词，请先输入文本");
  }

  await killActiveProcesses();

  if (!state.deviceUid) {
    await refreshDevices();
  }
  if (!state.deviceUid) {
    state.status = "error";
    state.error = "未找到可用的音频输出设备";
    addLog("error", state.error);
    broadcastState();
    return;
  }

  const clampedStartIdx = Math.max(0, Math.min(session.segments.length - 1, startIdx));
  const isCleanFullStart = clampedStartIdx === 0 && startLocalOffsetSec < 0.02;
  for (let i = 0; i < session.segments.length; i++) {
    const s = session.segments[i];
    if (isCleanFullStart) {
      s.actualWallStartSec = undefined;
      s.actualWallEndSec = undefined;
    }
    if (i < clampedStartIdx) {
      s.status = "played";
      s.locked = true;
    } else {
      s.locked = false;
      s.status = s.wavPath && s.isExactDuration ? "ready" : "pending";
    }
  }

  session.activeIndex = clampedStartIdx;
  session.activeSegProgress = 0;
  session.committedIndex = clampedStartIdx;
  session.segments[clampedStartIdx].locked = true;

  const virtualItem: AudioFileItem = {
    name: session.titleName,
    relPath: "",
    path: session.virtualFilePath,
    ext: ".wav",
    size: 0,
    mtimeMs: Date.now(),
    duration: state.ttsTimeline?.totalDurationSec || 1,
    sampleRate: SAMPLE_RATE,
    channels: CHANNELS,
    codec: "pcm_s16le",
    bitrate: SAMPLE_RATE * CHANNELS * 16,
  };
  state.currentFile = virtualItem;
  recomputeLiveTimeline(session);
  pumpLivePrefetch(session);

  const runId = ++activeRunId;
  const speedSnapshot = state.speed;
  const volumeSnapshot = state.volumePct;
  const acousticSnapshot = state.acousticPreset;
  const useSilencePad = state.silencePad;
  const leadSilence = useSilencePad && clampedStartIdx === 0 && startLocalOffsetSec < 0.02;
  const tailSilence = useSilencePad;

  const aoArgs = [
    AUDIO_OUT_BIN,
    "play",
    "--device-uid",
    state.deviceUid,
    "--rate",
    String(SAMPLE_RATE),
    "--channels",
    String(CHANNELS),
  ];
  if (state.monitorEnabled && state.monitorUid && state.monitorUid !== state.deviceUid) {
    aoArgs.push("--monitor-uid", state.monitorUid);
  }

  const ao = Bun.spawn(aoArgs, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  activeAudioOut = ao;

  let fxFf: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
  if (acousticSnapshot !== "clean") {
    const fxGraph = buildAcousticGraphStage("[0:a]", "[out]", acousticSnapshot);
    fxFf = Bun.spawn(
      [
        FFMPEG_BIN,
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "s16le",
        "-ar",
        String(SAMPLE_RATE),
        "-ac",
        String(CHANNELS),
        "-i",
        "pipe:0",
        "-filter_complex",
        fxGraph,
        "-map",
        "[out]",
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "-ar",
        String(SAMPLE_RATE),
        "-ac",
        String(CHANNELS),
        "pipe:1",
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      }
    );
    activeFfmpeg = fxFf;
  }

  let downstreamClosed = false;
  ao.exited.then(() => {
    downstreamClosed = true;
    if (fxFf && runId === activeRunId) {
      try {
        if (IS_WIN) fxFf.kill();
        else fxFf.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    wakeLiveWaiters();
  });

  if (fxFf) {
    const fxRef = fxFf;
    fxRef.exited.then(() => {
      wakeLiveWaiters();
    });
    (async () => {
      const fxReader = fxRef.stdout.getReader();
      try {
        while (true) {
          const { done, value } = await fxReader.read();
          if (done) break;
          if (runId !== activeRunId || downstreamClosed) break;
          if (value && value.byteLength > 0) {
            ao.stdin.write(value);
            await ao.stdin.flush();
          }
        }
      } catch {
        // closed on stop/crash
      } finally {
        try {
          ao.stdin.end();
        } catch {
          // ignore
        }
      }
    })();
  }

  const devName = devicesCache.find((d) => d.uid === state.deviceUid)?.name ?? state.deviceUid;
  state.deviceName = devName;
  state.status = "playing";
  state.phase = leadSilence ? "lead_silence" : "playing";
  state.error = null;
  state.positionSec = Math.min(
    state.durationSec,
    session.segments[clampedStartIdx].startSec + startLocalOffsetSec
  );
  state.stats.playedFrames = 0;
  state.stats.enqueuedFrames = 0;
  state.stats.streamedWallSec = 0;

  const fxNote =
    acousticSnapshot !== "clean" ? `, 环境:${ACOUSTIC_PRESET_LABELS[acousticSnapshot]}` : "";
  addLog(
    "info",
    `开始分片实时推流 (${session.engine === "openai" ? "AI TTS" : "本机语音"} · 第 ${clampedStartIdx + 1}/${session.segments.length} 句起播 → ${devName}, ${speedSnapshot}x${fxNote})`
  );
  broadcastState();

  interface WrittenSegFrameSpan {
    segIdx: number;
    startFrame: number;
    endFrame: number;
    localStartSec: number;
    localSpanSec: number;
  }

  const frameSpans: WrittenSegFrameSpan[] = [];
  const leadFrames = leadSilence ? Math.round(LEAD_TAIL_SILENCE_SEC * SAMPLE_RATE) : 0;
  let completedFrames = 0;
  let writtenFrames = 0;
  let allMainWritten = false;
  let highestWrittenCount = clampedStartIdx;

  // Progress reader task
  (async () => {
    const reader = ao.stdout.getReader();
    const decoder = new TextDecoder();
    let leftover = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (runId !== activeRunId || session.disposed) break;
        leftover += decoder.decode(value, { stream: true });
        const lines = leftover.split("\n");
        leftover = lines.pop() ?? "";
        for (const line of lines) {
          const m = /^PROGRESS\s+(\d+)\s+(\d+)$/.exec(line.trim());
          if (!m) continue;
          completedFrames = Number(m[1]);
          const enqueued = Number(m[2]);
          state.stats.playedFrames = completedFrames;
          state.stats.enqueuedFrames = enqueued;
          state.stats.streamedWallSec = completedFrames / SAMPLE_RATE;
          wakeLiveWaiters();

          if (completedFrames < leadFrames) {
            state.phase = "lead_silence";
          } else {
            let matchedSpan: WrittenSegFrameSpan | null = null;
            for (let sIdx = frameSpans.length - 1; sIdx >= 0; sIdx--) {
              if (completedFrames >= frameSpans[sIdx].startFrame) {
                matchedSpan = frameSpans[sIdx];
                break;
              }
            }
            if (matchedSpan) {
              const spanLen = Math.max(1, matchedSpan.endFrame - matchedSpan.startFrame);
              const prog = Math.max(
                0,
                Math.min(1, (completedFrames - matchedSpan.startFrame) / spanLen)
              );
              session.activeIndex = matchedSpan.segIdx;
              session.activeSegProgress = prog;
              session.pausedSegIdx = matchedSpan.segIdx;
              session.pausedSegOffsetSec = matchedSpan.localStartSec + prog * matchedSpan.localSpanSec;

              for (let k = 0; k < session.segments.length; k++) {
                if (k < matchedSpan.segIdx) {
                  session.segments[k].status = "played";
                } else if (k === matchedSpan.segIdx) {
                  session.segments[k].status = "streaming";
                }
              }

              const curSeg = session.segments[matchedSpan.segIdx];
              if (curSeg) {
                state.positionSec = Math.min(
                  state.durationSec,
                  curSeg.startSec + matchedSpan.localStartSec + prog * matchedSpan.localSpanSec
                );
              }

              if (allMainWritten && completedFrames >= matchedSpan.endFrame) {
                state.phase = tailSilence ? "tail_silence" : "draining";
              } else {
                state.phase = "playing";
              }
              pumpLivePrefetch(session);
            }
          }
          recomputeLiveTimeline(session);
          broadcastState();
        }
      }
    } catch {
      // closed on stop/pause
    }
  })();

  // Paced chunk writer task
  (async () => {
    const stdinSink = fxFf ? fxFf.stdin : ao.stdin;
    const writePcmBytesPaced = async (pcm: Uint8Array, maxAheadFrames = 34000) => {
      const stepBytes = 16384; // 4096 stereo s16le frames (~85ms)
      let offset = 0;
      while (offset < pcm.byteLength) {
        if (runId !== activeRunId || session.disposed) return false;
        if (downstreamClosed) {
          throw new Error("音频推流器进程已意外断开");
        }
        while (writtenFrames - completedFrames > maxAheadFrames) {
          if (runId !== activeRunId || session.disposed) return false;
          if (downstreamClosed) {
            throw new Error("音频推流器进程已意外断开");
          }
          await waitForLiveSignal(30);
        }
        if (runId !== activeRunId || session.disposed) return false;
        if (downstreamClosed) {
          throw new Error("音频推流器进程已意外断开");
        }
        const end = Math.min(pcm.byteLength, offset + stepBytes);
        const slice = pcm.subarray(offset, end);
        stdinSink.write(slice);
        await stdinSink.flush();
        writtenFrames += Math.floor(slice.byteLength / 4);
        offset = end;
      }
      return true;
    };

    try {
      let idx = clampedStartIdx;
      let consecutiveChunkFailures = 0;
      let succeededChunks = 0;
      let leadWritten = false;
      const comfortSilenceSlice = new Uint8Array(2880 * 4); // 60ms comfort silence

      mainWriterLoop: while (true) {
        while (idx < session.segments.length) {
          allMainWritten = false;
          if (runId !== activeRunId || session.disposed) return;
          if (downstreamClosed) {
            throw new Error("音频推流器进程已意外断开");
          }

          // Wait until less than ~0.46s (22,000 frames) buffered ahead before locking segment idx!
          if (idx > clampedStartIdx) {
            while (writtenFrames - completedFrames > 22000) {
              if (runId !== activeRunId || session.disposed) return;
              if (downstreamClosed) {
                throw new Error("音频推流器进程已意外断开");
              }
              await waitForLiveSignal(25);
            }
          }
          if (runId !== activeRunId || session.disposed) return;
          if (idx >= session.segments.length) break;

          const seg = session.segments[idx];
          seg.locked = true;
          session.committedIndex = Math.max(session.committedIndex, idx);
          recomputeLiveTimeline(session);
          broadcastState();

          pumpLivePrefetch(session);

          let ready: { wavPath: string; durationSec: number } | null = null;
          let chunkDone = false;
          let chunkErr: unknown = null;

          ensureLiveChunkReady(session, seg)
            .then((r) => {
              ready = r;
              chunkDone = true;
              wakeLiveWaiters();
            })
            .catch((e) => {
              chunkErr = e;
              chunkDone = true;
              wakeLiveWaiters();
            });

          while (!chunkDone) {
            if (runId !== activeRunId || session.disposed) return;
            if (downstreamClosed) {
              throw new Error("音频推流器进程已意外断开");
            }
            if (writtenFrames > 0 && writtenFrames - completedFrames < 11000) {
              stdinSink.write(comfortSilenceSlice);
              await stdinSink.flush();
              writtenFrames += 2880;
            }
            await waitForLiveSignal(40);
          }

          if (runId !== activeRunId || session.disposed) return;

          if (!leadWritten && leadFrames > 0 && ready && !chunkErr) {
            leadWritten = true;
            const zeroLead = new Uint8Array(leadFrames * 4);
            const leadOk = await writePcmBytesPaced(zeroLead, 52000);
            if (!leadOk) return;
          }

          if (!ready || chunkErr) {
            consecutiveChunkFailures += 1;
            seg.status = "error";
            const errMsg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
            const isFatalAuthOrCfg = /上游接口返回\s*(401|403|404)\b/.test(errMsg);
            if (
              isFatalAuthOrCfg ||
              consecutiveChunkFailures >= 3 ||
              (succeededChunks === 0 && idx >= session.segments.length - 1)
            ) {
              throw new Error(errMsg);
            }
            addLog("warn", `第 ${idx + 1} 句合成失败已自动跳过: ${errMsg}`);
            const skipFrames = Math.round(0.25 * SAMPLE_RATE);
            const skipStart = writtenFrames;
            frameSpans.push({
              segIdx: idx,
              startFrame: skipStart,
              endFrame: skipStart + skipFrames,
              localStartSec: 0,
              localSpanSec: 0.25,
            });
            const skipOk = await writePcmBytesPaced(new Uint8Array(skipFrames * 4), 34000);
            if (!skipOk) return;
            recomputeLiveTimeline(session);
            broadcastState();
            idx += 1;
            highestWrittenCount = idx;
            continue;
          }

          consecutiveChunkFailures = 0;
          succeededChunks += 1;
          const seekLocal = idx === clampedStartIdx ? startLocalOffsetSec : 0;
          const pcm = await renderSegmentPcmForOutput(
            ready.wavPath,
            seekLocal,
            speedSnapshot,
            volumeSnapshot
          );
          if (runId !== activeRunId || session.disposed) return;

          const pcmFrames = Math.floor(pcm.byteLength / 4);
          const segStartFrame = writtenFrames;
          const segEndFrame = segStartFrame + Math.max(1, pcmFrames);
          if (isCleanFullStart && seekLocal < 0.02) {
            seg.actualWallStartSec = Number((segStartFrame / SAMPLE_RATE).toFixed(3));
            seg.actualWallEndSec = Number((segEndFrame / SAMPLE_RATE).toFixed(3));
          }
          frameSpans.push({
            segIdx: idx,
            startFrame: segStartFrame,
            endFrame: segEndFrame,
            localStartSec: seekLocal,
            localSpanSec: Math.max(0.05, seg.durationSec - seekLocal),
          });

          const ok = await writePcmBytesPaced(pcm, 34000);
          if (!ok) return;

          idx += 1;
          highestWrittenCount = idx;

          if (idx < session.segments.length && session.pauseBetweenSec > 0.01) {
            const pauseFrames = Math.max(
              1,
              Math.round((session.pauseBetweenSec / Math.max(0.25, speedSnapshot)) * SAMPLE_RATE)
            );
            const zeroPause = new Uint8Array(pauseFrames * 4);
            const pauseOk = await writePcmBytesPaced(zeroPause, 34000);
            if (!pauseOk) return;
          }
        }

        allMainWritten = true;
        if (tailSilence && runId === activeRunId && !session.disposed) {
          const totalTailFrames = Math.round(LEAD_TAIL_SILENCE_SEC * SAMPLE_RATE);
          let remainingTail = totalTailFrames;
          const sliceFrames = 2880; // 60ms slice so live-appended lines interrupt tail silence immediately!
          while (remainingTail > 0) {
            if (runId !== activeRunId || session.disposed) return;
            if (idx < session.segments.length) {
              allMainWritten = false;
              continue mainWriterLoop;
            }
            const stepF = Math.min(sliceFrames, remainingTail);
            const tailOk = await writePcmBytesPaced(new Uint8Array(stepF * 4), 52000);
            if (!tailOk) return;
            remainingTail -= stepF;
          }
        }

        if (idx < session.segments.length) {
          allMainWritten = false;
          continue mainWriterLoop;
        }
        break;
      }

      if (runId === activeRunId && !session.disposed) {
        await stdinSink.end();
      }
    } catch (err) {
      if (runId !== activeRunId || session.disposed) return;
      activeFfmpeg = null;
      activeAudioOut = null;
      try {
        if (fxFf) {
          if (IS_WIN) fxFf.kill();
          else fxFf.kill("SIGKILL");
        }
      } catch {}
      try {
        if (IS_WIN) ao.kill();
        else ao.kill("SIGKILL");
      } catch {}
      state.status = "error";
      state.phase = "idle";
      state.error = `分片推流异常: ${err instanceof Error ? err.message : String(err)}`;
      addLog("error", state.error);
      recomputeLiveTimeline(session);
      broadcastState();
      return;
    }

    const [aoCode, aoErr, fxCode, fxErr] = await Promise.all([
      ao.exited,
      new Response(ao.stderr).text(),
      fxFf ? fxFf.exited : Promise.resolve(0),
      fxFf ? new Response(fxFf.stderr).text() : Promise.resolve(""),
    ]);

    if (runId !== activeRunId || session.disposed) return;
    activeFfmpeg = null;
    activeAudioOut = null;

    if (aoCode !== 0 || fxCode !== 0) {
      const msg = (aoErr || fxErr || `推流异常退出 (audio-out=${aoCode}, fx=${fxCode})`).trim();
      state.status = "error";
      state.phase = "idle";
      state.error = msg;
      addLog("error", msg);
      broadcastState();
      return;
    }

    if (highestWrittenCount < session.segments.length) {
      await withOpLock(async () => {
        if (runId !== activeRunId || session.disposed) return;
        if (highestWrittenCount < session.segments.length) {
          await startLiveTtsStream(session, highestWrittenCount, 0);
        }
      });
      return;
    }

    if (state.mode === "loop") {
      addLog("info", `循环续播 TTS 分片会话 (共 ${session.segments.length} 句)`);
      await withOpLock(async () => {
        if (runId !== activeRunId || session.disposed) return;
        await startLiveTtsStream(session, 0, 0);
      });
      return;
    }

    for (let k = 0; k < highestWrittenCount && k < session.segments.length; k++) {
      session.segments[k].status = "played";
    }
    session.activeIndex = Math.max(0, highestWrittenCount - 1);
    session.activeSegProgress = 1;
    session.pausedSegIdx = 0;
    session.pausedSegOffsetSec = 0;
    state.positionSec = state.durationSec;
    state.status = "completed";
    state.phase = "completed";
    state.stats.completedCount += 1;
    state.stats.lastCompletedFile = session.titleName;
    state.stats.lastCompletedAt = new Date().toLocaleTimeString("zh-CN", { hour12: false });

    if (session.saveToLibrary && !session.savedFile) {
      try {
        const saved = await saveCompletedLiveSessionToLibrary(session);
        if (saved) {
          addLog(
            "info",
            `TTS 分片推流全部完成 (共 ${session.segments.length} 句) · 已保存素材「${saved.name}」`
          );
        }
      } catch (saveErr) {
        addLog(
          "warn",
          `分片推流完成，但保存 MP3 素材失败: ${saveErr instanceof Error ? saveErr.message : String(saveErr)}`
        );
      }
    } else {
      addLog(
        "info",
        `TTS 分片推流全部完成 (共 ${session.segments.length} 句 / ${state.stats.streamedWallSec.toFixed(1)}s 实播)`
      );
    }

    recomputeLiveTimeline(session);
    broadcastState();
  })();
}

function buildFfmpegArgs(
  filePath: string,
  seekSec: number,
  leadSilence: boolean,
  tailSilence: boolean,
  acousticPreset: AcousticPreset = state.acousticPreset
): string[] {
  const args: string[] = ["-hide_banner", "-loglevel", "error"];
  if (seekSec > 0.01) {
    args.push("-ss", seekSec.toFixed(3));
  }
  args.push("-i", filePath, "-vn", "-sn", "-dn");

  const atempoFilters = buildAtempoChain(state.speed);
  const volume = Math.max(0, Math.min(2, state.volumePct / 100));
  const chainParts = [
    "aresample=48000",
    "aformat=sample_fmts=s16:channel_layouts=stereo",
    ...atempoFilters,
    `volume=${volume.toFixed(3)}`,
  ];

  if (!leadSilence && !tailSilence && acousticPreset === "clean") {
    args.push("-af", chainParts.join(","));
  } else {
    const graph: string[] = [];
    let corePad = "[core]";
    if (!leadSilence && !tailSilence) {
      graph.push(`[0:a]${chainParts.join(",")}[core]`);
    } else {
      const concatRefs: string[] = [];
      if (leadSilence) {
        graph.push(`anullsrc=r=${SAMPLE_RATE}:cl=stereo,atrim=0:${LEAD_TAIL_SILENCE_SEC.toFixed(1)}[pre]`);
        concatRefs.push("[pre]");
      }
      graph.push(`[0:a]${chainParts.join(",")}[main]`);
      concatRefs.push("[main]");
      if (tailSilence) {
        graph.push(`anullsrc=r=${SAMPLE_RATE}:cl=stereo,atrim=0:${LEAD_TAIL_SILENCE_SEC.toFixed(1)}[post]`);
        concatRefs.push("[post]");
      }
      const targetPad = acousticPreset === "clean" ? "[out]" : "[core]";
      graph.push(`${concatRefs.join("")}concat=n=${concatRefs.length}:v=0:a=1${targetPad}`);
      corePad = targetPad;
    }
    if (acousticPreset !== "clean") {
      graph.push(buildAcousticGraphStage(corePad, "[out]", acousticPreset));
    }
    args.push("-filter_complex", graph.join(";"), "-map", "[out]");
  }

  args.push("-f", "s16le", "-acodec", "pcm_s16le", "-ar", String(SAMPLE_RATE), "-ac", String(CHANNELS), "pipe:1");
  return args;
}

interface PipelineOptions {
  forceOneshot?: boolean;
  forceNoSilencePad?: boolean;
  forceAcousticClean?: boolean;
}

async function startPipeline(file: AudioFileItem, seekSec: number, opts?: PipelineOptions) {
  await killActiveProcesses();
  disposeLiveTtsSession();

  if (!state.deviceUid) {
    await refreshDevices();
  }
  if (!state.deviceUid) {
    state.status = "error";
    state.error = "未找到可用的音频输出设备";
    addLog("error", state.error);
    broadcastState();
    return;
  }

  const runId = ++activeRunId;
  const clampedSeek = Math.max(0, Math.min(Math.max(0, file.duration - 0.05), seekSec));
  const isMultiQueue = state.queue.length > 1;
  const hasQueue = state.queue.length > 0 && state.queueIndex >= 0;
  const effectiveMode: PlayMode = opts?.forceOneshot ? "oneshot" : state.mode;
  const effectiveSilencePad = opts?.forceNoSilencePad ? false : state.silencePad;
  const effectiveAcoustic: AcousticPreset = opts?.forceAcousticClean ? "clean" : state.acousticPreset;
  const useSilencePad = (effectiveMode === "oneshot" || isMultiQueue) && effectiveSilencePad;
  const leadSilence = useSilencePad && clampedSeek < 0.05;
  const tailSilence = useSilencePad;
  const leadSec = leadSilence ? LEAD_TAIL_SILENCE_SEC : 0;

  state.currentFile = file;
  state.ttsTimeline = ttsTimelineCache.get(path.resolve(file.path)) ?? null;
  state.positionSec = clampedSeek;
  state.durationSec = file.duration;
  state.status = "playing";
  state.phase = leadSilence ? "lead_silence" : "playing";
  state.error = null;
  state.stats.playedFrames = 0;
  state.stats.enqueuedFrames = 0;
  state.stats.streamedWallSec = 0;

  const ffArgs = buildFfmpegArgs(file.path, clampedSeek, leadSilence, tailSilence, effectiveAcoustic);
  const aoArgs = [
    AUDIO_OUT_BIN,
    "play",
    "--device-uid",
    state.deviceUid,
    "--rate",
    String(SAMPLE_RATE),
    "--channels",
    String(CHANNELS),
  ];
  if (state.monitorEnabled && state.monitorUid && state.monitorUid !== state.deviceUid) {
    aoArgs.push("--monitor-uid", state.monitorUid);
  }

  const ff = Bun.spawn([FFMPEG_BIN, ...ffArgs], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const ao = Bun.spawn(aoArgs, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });

  activeFfmpeg = ff;
  activeAudioOut = ao;

  let pcmPumpFinishedCleanly = false;
  let aoExitedEarly = false;

  ao.exited.then(() => {
    if (!pcmPumpFinishedCleanly) {
      aoExitedEarly = true;
    }
    if (runId === activeRunId && activeFfmpeg === ff) {
      try {
        if (IS_WIN) ff.kill();
        else ff.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  });

  // Explicitly stream PCM chunks from FFmpeg stdout into audio-out stdin (cross-platform Bun Windows & macOS safe)
  (async () => {
    const pcmReader = ff.stdout.getReader();
    try {
      while (true) {
        const { done, value } = await pcmReader.read();
        if (done) {
          pcmPumpFinishedCleanly = true;
          break;
        }
        if (runId !== activeRunId || aoExitedEarly) break;
        if (value && value.byteLength > 0) {
          ao.stdin.write(value);
          await ao.stdin.flush();
        }
      }
    } catch {
      aoExitedEarly = true;
      if (runId === activeRunId) {
        try {
          if (IS_WIN) ff.kill();
          else ff.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    } finally {
      try {
        ao.stdin.end();
      } catch {
        // ignore
      }
    }
  })();

  const speedSnapshot = state.speed;
  const devName = devicesCache.find((d) => d.uid === state.deviceUid)?.name ?? state.deviceUid;
  state.deviceName = devName;

  const queuePrefix = hasQueue ? `[队列 ${state.queueIndex + 1}/${state.queue.length}] ` : "";
  const modeLabel = isMultiQueue
    ? effectiveMode === "loop"
      ? "列表循环"
      : "顺序播完"
    : effectiveMode === "loop"
    ? "循环"
    : "单次完整";
  const fxNote =
    effectiveAcoustic !== "clean" ? `, 环境:${ACOUSTIC_PRESET_LABELS[effectiveAcoustic]}` : "";

  addLog(
    "info",
    `${queuePrefix}开始推流「${file.name}」→ ${devName} (${speedSnapshot}x, ${modeLabel}, 起点 ${clampedSeek.toFixed(1)}s${leadSilence ? ", 含首尾1s静音保护" : ""}${fxNote})`
  );
  broadcastState();

  // Stream CoreAudio frame progress from audio-out stdout
  (async () => {
    const reader = ao.stdout.getReader();
    const decoder = new TextDecoder();
    let leftover = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (runId !== activeRunId) break;
        leftover += decoder.decode(value, { stream: true });
        const lines = leftover.split("\n");
        leftover = lines.pop() ?? "";
        for (const line of lines) {
          const match = /^PROGRESS\s+(\d+)\s+(\d+)$/.exec(line.trim());
          if (!match) continue;
          const completed = Number(match[1]);
          const enqueued = Number(match[2]);
          state.stats.playedFrames = completed;
          state.stats.enqueuedFrames = enqueued;
          const playedRealSec = completed / SAMPLE_RATE;
          state.stats.streamedWallSec = playedRealSec;

          if (playedRealSec < leadSec) {
            state.phase = "lead_silence";
            state.positionSec = clampedSeek;
          } else {
            const mainRealSec = playedRealSec - leadSec;
            const mappedPos = clampedSeek + mainRealSec * speedSnapshot;
            if (mappedPos >= file.duration - 0.02) {
              state.positionSec = file.duration;
              state.phase = tailSilence ? "tail_silence" : "draining";
            } else {
              state.positionSec = mappedPos;
              state.phase = "playing";
            }
          }
          broadcastState();
        }
      }
    } catch {
      // Stream closed on stop/kill
    }
  })();

  // Monitor process completion
  (async () => {
    const [ffCode, aoCode, ffErr, aoErr] = await Promise.all([
      ff.exited,
      ao.exited,
      new Response(ff.stderr).text(),
      new Response(ao.stderr).text(),
    ]);

    if (runId !== activeRunId) return;

    activeFfmpeg = null;
    activeAudioOut = null;

    if (ffCode !== 0 || aoCode !== 0 || !pcmPumpFinishedCleanly) {
      const errPrefix =
        state.queue.length > 0 && state.queueIndex >= 0
          ? `[队列 ${state.queueIndex + 1}/${state.queue.length}] `
          : "";
      const msg = `${errPrefix}${(aoErr || ffErr || `推流器进程异常中断 (ffmpeg=${ffCode}, audio-out=${aoCode})`).trim()}`;
      state.status = "error";
      state.phase = "idle";
      state.error = msg;
      addLog("error", msg);
      broadcastState();
      return;
    }

    if (state.queue.length > 0 && state.queueIndex >= 0) {
      state.stats.completedCount += 1;
      state.stats.lastCompletedFile = file.name;
      state.stats.lastCompletedAt = new Date().toLocaleTimeString("zh-CN", { hour12: false });

      await withOpLock(async () => {
        if (runId !== activeRunId) return;
        const qLen = state.queue.length;
        if (qLen === 0) return;

        let candidateIdx = state.queueIndex + 1;
        let wrapped = false;

        while (true) {
          if (candidateIdx >= qLen) {
            if (state.mode === "loop") {
              if (wrapped) {
                state.status = "error";
                state.phase = "idle";
                state.error = "队列中的音频文件均不存在或不可读取";
                addLog("error", state.error);
                broadcastState();
                return;
              }
              wrapped = true;
              candidateIdx = 0;
              state.queueLoopCount += 1;
              addLog(
                "info",
                `列表循环第 ${state.queueLoopCount + 1} 轮 · 重新从第 1/${qLen} 首开始推流`
              );
            } else {
              state.positionSec = file.duration;
              state.status = "completed";
              state.phase = "completed";
              addLog(
                "info",
                `批量顺序推流全部完成 (共 ${qLen} 个文件，末首「${file.name}」)`
              );
              broadcastState();
              return;
            }
          }

          const nextFile = state.queue[candidateIdx];
          if (nextFile && fs.existsSync(nextFile.path)) {
            state.queueIndex = candidateIdx;
            await startPipeline(nextFile, 0);
            return;
          }

          addLog(
            "warn",
            `[队列 ${candidateIdx + 1}/${qLen}] 文件不存在，已跳过「${nextFile?.name ?? "未知文件"}」`
          );
          candidateIdx += 1;
        }
      });
      return;
    }

    const shouldLoopSingle = opts?.forceOneshot ? false : state.mode === "loop";
    if (shouldLoopSingle) {
      addLog("info", `循环续播「${file.name}」`);
      await withOpLock(async () => {
        if (runId !== activeRunId) return;
        await startPipeline(file, 0, opts);
      });
      return;
    }

    state.positionSec = file.duration;
    state.status = "completed";
    state.phase = "completed";
    state.stats.completedCount += 1;
    state.stats.lastCompletedFile = file.name;
    state.stats.lastCompletedAt = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    addLog(
      "info",
      `单次完整推流完成「${file.name}」(共排空 ${state.stats.playedFrames} 帧 / ${state.stats.streamedWallSec.toFixed(2)}s 实播)`
    );
    broadcastState();
  })();
}

function resolveFileInDirectory(filePath: string): AudioFileItem | null {
  const cached = probeCache.get(path.resolve(filePath))?.item;
  if (!cached) return null;
  const resolvedRoot = path.resolve(state.directory);
  const relPath = isSubPath(cached.path, resolvedRoot)
    ? toPosixRelPath(resolvedRoot, cached.path)
    : path.basename(cached.path);
  return cached.relPath === relPath ? cached : { ...cached, relPath };
}

function resolveAudioPath(opts: {
  relPath?: string | null;
  filePath?: string | null;
  allowTempTts?: boolean;
}): string | null {
  const rel = (opts.relPath ?? "").trim();
  const fp = (opts.filePath ?? "").trim();

  if (rel.includes("\0") || fp.includes("\0")) {
    throw new HttpError(400, "非法路径参数");
  }

  const baseDir = path.resolve(state.directory);

  const validateInsideBase = (candidate: string, displayName: string): string => {
    if (!isSubPath(candidate, baseDir)) {
      throw new HttpError(403, "禁止访问当前音频目录之外的路径");
    }
    if (!fs.existsSync(candidate)) {
      throw new HttpError(404, `文件不存在: ${displayName}`);
    }
    if (!isSafeInsideRealDir(candidate, baseDir)) {
      throw new HttpError(403, "禁止访问当前音频目录之外的路径");
    }
    const st = fs.statSync(candidate);
    if (!st.isFile()) {
      throw new HttpError(400, "目标路径不是文件");
    }
    if (!SUPPORTED_EXTS.has(path.extname(candidate).toLowerCase())) {
      throw new HttpError(400, "不支持的音频文件类型");
    }
    return candidate;
  };

  if (rel) {
    if (path.isAbsolute(rel) || rel.startsWith("/") || rel.startsWith("\\")) {
      throw new HttpError(403, "relPath 必须为相对路径");
    }
    const candidate = path.resolve(baseDir, rel);
    return validateInsideBase(candidate, rel);
  }

  if (fp) {
    if (path.isAbsolute(fp)) {
      const candidate = path.resolve(fp);
      if (
        opts.allowTempTts &&
        currentTempTtsDir &&
        state.currentFile?.path === candidate &&
        isSafeInsideRealDir(candidate, currentTempTtsDir)
      ) {
        if (!fs.existsSync(candidate)) {
          throw new HttpError(404, "临时 TTS 文件不存在");
        }
        return candidate;
      }
      return validateInsideBase(candidate, fp);
    }
    const candidate = path.resolve(baseDir, fp);
    return validateInsideBase(candidate, fp);
  }

  return null;
}

const MAX_QUEUE_ITEMS = 500;

interface QueueInputRef {
  relPath?: string | null;
  filePath?: string | null;
}

async function resolveQueuePayloadItems(body: {
  items?: QueueInputRef[];
  relPaths?: string[];
  filePaths?: string[];
}): Promise<AudioFileItem[]> {
  const rawRefs: QueueInputRef[] = [];
  if (Array.isArray(body.items)) {
    for (const it of body.items) {
      if (it && typeof it === "object") {
        rawRefs.push({ relPath: it.relPath, filePath: it.filePath });
      }
    }
  } else if (Array.isArray(body.relPaths)) {
    for (const rel of body.relPaths) {
      if (typeof rel === "string") rawRefs.push({ relPath: rel });
    }
  } else if (Array.isArray(body.filePaths)) {
    for (const fp of body.filePaths) {
      if (typeof fp === "string") rawRefs.push({ filePath: fp });
    }
  }

  if (rawRefs.length > MAX_QUEUE_ITEMS) {
    throw new HttpError(400, `单次批量队列最多支持 ${MAX_QUEUE_ITEMS} 个音频文件`);
  }

  const seenPaths = new Set<string>();
  const resolvedPaths: string[] = [];

  for (const ref of rawRefs) {
    const resolved = resolveAudioPath({
      relPath: ref.relPath,
      filePath: ref.filePath,
      allowTempTts: false,
    });
    if (!resolved) continue;
    if (seenPaths.has(resolved)) continue;
    seenPaths.add(resolved);
    resolvedPaths.push(resolved);
  }

  const out: AudioFileItem[] = [];
  for (const p of resolvedPaths) {
    const cached = resolveFileInDirectory(p);
    const item = cached ?? (await probeAudioFile(p, fs.statSync(p)));
    out.push(item);
  }
  return out;
}

export interface DoctorCheckItem {
  id: string;
  title: string;
  status: "ok" | "warn" | "error";
  summary: string;
  detail: string;
  fixCmd?: string;
  fixHint?: string;
}

async function probeBinaryLine(cmd: string[]): Promise<{ ok: boolean; firstLine: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", windowsHide: true });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const line = (out || err).split(/\r?\n/)[0]?.trim() || "";
    return { ok: code === 0, firstLine: line };
  } catch (e) {
    return { ok: false, firstLine: e instanceof Error ? e.message : String(e) };
  }
}

function findWindowsCscPath(): string | null {
  if (!IS_WIN) return null;
  const winDir = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const candidates = [
    path.join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

async function runEnvironmentDoctor() {
  const lanIps = getLanIpv4List();
  const osLabel = IS_MAC
    ? `macOS (${process.arch})`
    : IS_WIN
    ? `Windows (${process.arch})`
    : `${process.platform} (${process.arch})`;

  const bundledDriver = resolveBundledDriverPath();
  const [ffProbeRes, ffprobeBinRes, compilerRes, devicesOutcome, voicesOutcome] =
    await Promise.all([
      probeBinaryLine([FFMPEG_BIN, "-version"]),
      probeBinaryLine([FFPROBE_BIN, "-version"]),
      IS_MAC
        ? probeBinaryLine(["swiftc", "--version"])
        : IS_WIN
        ? Promise.resolve({
            ok: Boolean(findWindowsCscPath()),
            firstLine: findWindowsCscPath() || "未检测到 .NET Framework csc.exe",
          })
        : Promise.resolve({ ok: false, firstLine: "仅支持 macOS / Windows 原生声卡引擎" }),
      refreshDevices().then(
        (res) => ({ ok: true as const, res }),
        (err) => ({ ok: false as const, err: err instanceof Error ? err.message : String(err) })
      ),
      listMacOsVoices().then(
        (res) => ({ ok: true as const, res }),
        (err) => ({ ok: false as const, err: err instanceof Error ? err.message : String(err) })
      ),
    ]);

  const checks: DoctorCheckItem[] = [];

  // 1. Bun & Host Runtime
  const netBindingLabel = LAN_MODE_ENABLED
    ? `局域网授权开启 (${HOST}:${PORT} · Token 鉴权保护)`
    : `仅本机安全监听 (${HOST}:${PORT})`;
  checks.push({
    id: "runtime",
    title: IS_STANDALONE_CLIENT ? "独立桌面客户端运行时 & 网络安全绑定" : "Bun 服务运行时 & 网络安全绑定",
    status: "ok",
    summary: `${IS_STANDALONE_CLIENT ? "内置独立引擎" : `Bun v${Bun.version}`} · ${osLabel}`,
    detail: `宿主机 ${os.hostname()} · ${netBindingLabel}${lanIps.length > 0 ? ` · 本机网卡 IP: ${lanIps.join(", ")}` : ""}`,
  });

  // 2. FFmpeg & FFprobe
  const ffOk = ffProbeRes.ok && ffprobeBinRes.ok;
  const ffBundledNote =
    FFMPEG_RESOLVED.isBundled && FFPROBE_RESOLVED.isBundled ? "（客户端已内置，免外部安装）" : "";
  checks.push({
    id: "ffmpeg",
    title: `FFmpeg / FFprobe 音频解码与变速管线${ffBundledNote}`,
    status: ffOk ? "ok" : "error",
    summary: ffOk ? ffProbeRes.firstLine.slice(0, 56) || "ffmpeg & ffprobe 已就绪" : "缺少 ffmpeg 或 ffprobe",
    detail: ffOk
      ? "支持 mp3/wav/m4a/aac/flac/ogg/opus 解码、48kHz 重采样与 0.75x~4x 保音调变速"
      : `请先安装 FFmpeg 并加入 PATH（ffmpeg=${ffProbeRes.ok ? "正常" : "缺失"}, ffprobe=${ffprobeBinRes.ok ? "正常" : "缺失"}）`,
    fixCmd: ffOk
      ? undefined
      : IS_WIN
      ? "winget install --id Gyan.FFmpeg -e"
      : "brew install ffmpeg",
  });

  // 3. Native Audio-Out Engine
  const binExists = fs.existsSync(AUDIO_OUT_BIN);
  const aoOk = binExists && devicesOutcome.ok;
  checks.push({
    id: "audio_out",
    title: IS_WIN ? "原生音频推流器 (audio-out.exe / WinMM)" : "原生音频推流器 (audio-out / CoreAudio)",
    status: aoOk ? "ok" : "error",
    summary: aoOk
      ? `已就绪 · 识别到 ${devicesOutcome.res.devices.length} 个输出声卡`
      : binExists
      ? "二进制执行异常"
      : "尚未编译原生音频推流二进制",
    detail: aoOk
      ? `编译器状态：${compilerRes.ok ? compilerRes.firstLine.slice(0, 58) : "使用预编译二进制"}`
      : devicesOutcome.ok
      ? "请运行启动脚本自动编译"
      : devicesOutcome.err,
    fixCmd: aoOk || IS_STANDALONE_CLIENT
      ? undefined
      : IS_WIN
      ? "powershell -ExecutionPolicy Bypass -File .\\start.ps1"
      : "./start.sh",
  });

  // 4. Virtual Soundcard Driver
  if (!devicesOutcome.ok) {
    checks.push({
      id: "virtual_mic",
      title: IS_WIN ? "虚拟声卡驱动 (VB-CABLE / VoiceMeeter)" : "虚拟声卡驱动 (BlackHole 2ch)",
      status: "error",
      summary: "因推流器未就绪，暂无法枚举声卡驱动",
      detail: "请先修复上方原生音频推流器后再重新检测。",
    });
  } else {
    const vName = devicesOutcome.res.virtualMicName;
    const curDev = devicesOutcome.res.devices.find((d) => d.uid === state.deviceUid);
    const curIsVirtual = curDev ? isVirtualMicDeviceName(curDev.name) : false;

    if (!vName) {
      checks.push({
        id: "virtual_mic",
        title: IS_WIN ? "虚拟声卡驱动 (推荐 VB-CABLE)" : "虚拟声卡驱动 (推荐 BlackHole 2ch)",
        status: "warn",
        summary: IS_WIN ? "未检测到 VB-Audio Virtual Cable" : "未检测到 BlackHole 2ch 虚拟声卡",
        detail: bundledDriver
          ? `客户端已内置官方驱动安装包（${path.basename(bundledDriver)}），可直接点击上方「⚡ 一键安装内置声卡驱动」图形化安装，装完点「重新检测」。`
          : IS_WIN
          ? "安装 VB-CABLE 后点「重新检测」，面板选「CABLE Input」，被测软件麦克风选「CABLE Output」即可回环采集。"
          : "安装 BlackHole 2ch 后点「重新检测」，面板声卡选「BlackHole 2ch」，被测端麦克风同样选「BlackHole 2ch」。",
        fixCmd: bundledDriver
          ? undefined
          : IS_WIN
          ? "winget install --id VB-Audio.Cable -e  # 或下载官方 VBCABLE_Setup_x64.exe 以管理员运行"
          : "brew install blackhole-2ch",
        fixHint: bundledDriver
          ? undefined
          : IS_WIN
          ? "若 winget 源无此包，可直接访问 https://vb-audio.com/Cable/ 下载 VBCABLE_Driver_Pack45.zip，右键以管理员身份运行 VBCABLE_Setup_x64.exe 后重启音频服务。"
          : "若 brew 安装后仍未识别，可在终端执行 sudo killall coreaudiod 刷新 macOS 音频服务。",
      });
    } else if (!curIsVirtual) {
      checks.push({
        id: "virtual_mic",
        title: "虚拟声卡驱动 & 当前输出路由",
        status: "warn",
        summary: `已安装「${vName}」，但当前顶部声卡选的是「${curDev?.name || "其他设备"}」`,
        detail: `如需推流进被测客户端麦克风，请在顶部「声卡」下拉框切换为「${vName}」（想自己同时听见可开启右侧「监听」）。`,
      });
    } else {
      checks.push({
        id: "virtual_mic",
        title: "虚拟声卡驱动 & 麦克风回环路由",
        status: "ok",
        summary: `已锁定推流目标「${vName}」`,
        detail: IS_WIN
          ? `请在被测软件/浏览器的麦克风输入设备中选择「CABLE Output (VB-Audio Virtual Cable)」`
          : `请在会议客户端 / 浏览器的麦克风输入设备中选择「${vName}」`,
      });
    }
  }

  // 5. Local Offline TTS Voices
  if (voicesOutcome.ok) {
    const totalV = voicesOutcome.res.voices.length;
    const zhV = voicesOutcome.res.multiSpeakerPool.length;
    checks.push({
      id: "local_tts",
      title: IS_WIN ? "本机离线语音库 (Windows System.Speech)" : "本机离线语音库 (macOS say 多语种)",
      status: totalV > 0 && zhV > 0 ? "ok" : "warn",
      summary:
        totalV > 0
          ? `共 ${totalV} 个系统离线音色（中文可用 ${zhV} 个）`
          : "未检测到本机离线 TTS 音色",
      detail:
        zhV >= 3
          ? "免配 Key 即可直接合成多角色对话；也可随时切换 AI TTS 获取更高拟真度。"
          : "系统离线中文音色较少，建议在系统「设置 → 时间和语言/辅助功能 → 语音」添加中文语音包，或直接配置 AI TTS（如硅基流动 CosyVoice2 / 本地 Edge-TTS）。",
    });
  } else {
    checks.push({
      id: "local_tts",
      title: "本机离线语音库",
      status: "warn",
      summary: "离线语音枚举异常（仍可使用音频文件推流与 AI TTS）",
      detail: voicesOutcome.err,
    });
  }

  const overall: "ok" | "warn" | "error" = checks.some((c) => c.status === "error")
    ? "error"
    : checks.some((c) => c.status === "warn")
    ? "warn"
    : "ok";

  return {
    overall,
    checkedAt: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
    host: {
      platform: process.platform,
      osLabel,
      arch: process.arch,
      hostname: os.hostname(),
      listenHost: HOST,
      lanEnabled: LAN_MODE_ENABLED,
      port: PORT,
      lanIps,
      lanUrls: LAN_MODE_ENABLED
        ? lanIps.map((ip) => `http://${ip}:${PORT}/?token=${encodeURIComponent(LAN_ACCESS_TOKEN)}`)
        : [],
      isStandaloneClient: IS_STANDALONE_CLIENT,
      hasBundledDriver: Boolean(bundledDriver),
      bundledDriverName: bundledDriver ? path.basename(bundledDriver) : null,
      audioDir: state.directory,
      virtualMicName: state.virtualMicName,
      currentDeviceName: state.deviceName,
      clientInputGuide: IS_WIN
        ? "CABLE Output (VB-Audio Virtual Cable)"
        : state.virtualMicName || "BlackHole 2ch",
    },
    checks,
  };
}

function openDesktopClientWindow(targetUrl: string) {
  if (IS_WIN) {
    const edgeCandidates = [
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(process.env["ProgramFiles"] || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(process.env["ProgramFiles"] || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    ];
    const appBrowser = edgeCandidates.find((p) => fs.existsSync(p));
    if (appBrowser) {
      Bun.spawn([appBrowser, `--app=${targetUrl}`, "--window-size=1220,820"], {
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      });
      return;
    }
    Bun.spawn(["cmd.exe", "/c", "start", "", targetUrl], {
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
  } else if (IS_MAC) {
    Bun.spawn(["open", targetUrl], { stdout: "ignore", stderr: "ignore" });
  }
}

async function pickDirectoryDialogNative(startDir?: string): Promise<string | null> {
  const initial = startDir && fs.existsSync(startDir) ? path.resolve(startDir) : state.directory;
  if (IS_MAC) {
    const script = [
      "on run argv",
      "  set initPath to item 1 of argv",
      "  try",
      "    set defaultLoc to POSIX file initPath",
      '    set chosenFolder to choose folder with prompt "请选择录音素材文件夹" default location defaultLoc',
      "  on error number errNum",
      '    if errNum is -128 then return ""',
      '    set chosenFolder to choose folder with prompt "请选择录音素材文件夹"',
      "  end try",
      "  return POSIX path of chosenFolder",
      "end run",
    ].join("\n");
    const proc = Bun.spawn(["osascript", "-e", script, "--", initial], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, , code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) return null;
    const picked = out.trim();
    return picked ? path.resolve(picked) : null;
  }

  if (IS_WIN) {
    const ps = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "Add-Type -AssemblyName System.Windows.Forms",
      "$top = New-Object System.Windows.Forms.Form",
      "$top.TopMost = $true",
      "$top.ShowInTaskbar = $false",
      "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$dlg.Description = '请选择录音素材文件夹'",
      "$dlg.ShowNewFolderButton = $false",
      "if ($env:VMIC_START_DIR -and (Test-Path -LiteralPath $env:VMIC_START_DIR)) { $dlg.SelectedPath = $env:VMIC_START_DIR }",
      "$res = $dlg.ShowDialog($top)",
      "$top.Dispose()",
      "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }",
    ].join("; ");
    const proc = Bun.spawn(["powershell", "-NoProfile", "-Sta", "-Command", ps], {
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
      env: { ...process.env, VMIC_START_DIR: initial },
    });
    const [out, , code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) return null;
    const picked = out.trim();
    return picked ? path.resolve(picked) : null;
  }

  throw new HttpError(400, "当前操作系统不支持原生目录弹窗，请在输入框粘贴路径后点击切换");
}

function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function timingSafeTokenMatch(candidate: string | null | undefined, expected: string): boolean {
  const a = Buffer.from(String(candidate || ""), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.byteLength !== b.byteLength || b.byteLength === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function isLoopbackAddress(addr: string | null | undefined): boolean {
  if (!addr) return false;
  const clean = addr.trim().toLowerCase();
  return (
    clean === "127.0.0.1" ||
    clean === "::1" ||
    clean === "::ffff:127.0.0.1" ||
    clean === "localhost"
  );
}

function validateRequestSecurity(
  req: Request,
  url: URL,
  isFromLoopback: boolean
): { setAuthCookie: boolean } {
  const rawHostHeader = (req.headers.get("host") || "").trim();
  if (!rawHostHeader) {
    throw new HttpError(400, "缺少 Host 请求头");
  }
  let hostNameOnly = rawHostHeader.toLowerCase();
  if (hostNameOnly.startsWith("[")) {
    const closeBracket = hostNameOnly.indexOf("]");
    hostNameOnly = closeBracket !== -1 ? hostNameOnly.slice(1, closeBracket) : hostNameOnly;
  } else {
    hostNameOnly = hostNameOnly.split(":")[0] || "";
  }
  const localHostName = os.hostname().toLowerCase();
  const allowedHosts = new Set<string>([
    "127.0.0.1",
    "localhost",
    "::1",
    localHostName,
    `${localHostName}.local`,
    ...getLanIpv4List().map((ip) => ip.toLowerCase()),
  ]);
  if (HOST && HOST !== "0.0.0.0" && HOST !== "::") {
    allowedHosts.add(HOST.toLowerCase());
  }
  if (!allowedHosts.has(hostNameOnly)) {
    throw new HttpError(403, `非法 Host 请求头已被安全策略拒绝 (${hostNameOnly})`);
  }

  let setAuthCookie = false;
  if (!isFromLoopback) {
    if (!LAN_MODE_ENABLED) {
      throw new HttpError(
        403,
        "局域网远程访问默认已关闭，请在宿主机使用 --lan 或 VMIC_LAN=1 启动"
      );
    }
    const queryToken = url.searchParams.get("token");
    const headerToken =
      req.headers.get("x-vmic-token") ||
      (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim() ||
      null;
    const cookieToken = parseCookies(req.headers.get("cookie"))["vmic_token"] || null;

    const queryMatched = timingSafeTokenMatch(queryToken, LAN_ACCESS_TOKEN);
    const headerMatched = timingSafeTokenMatch(headerToken, LAN_ACCESS_TOKEN);
    const cookieMatched = timingSafeTokenMatch(cookieToken, LAN_ACCESS_TOKEN);

    if (!queryMatched && !headerMatched && !cookieMatched) {
      throw new HttpError(
        401,
        "局域网遥控需携带授权访问令牌，请从宿主机「环境检测」弹窗或终端启动日志复制带 ?token= 的完整链接"
      );
    }
    if (queryMatched && !cookieMatched) {
      setAuthCookie = true;
    }
  }

  if (req.method === "POST" && url.pathname.startsWith("/api/")) {
    const secFetchSite = (req.headers.get("sec-fetch-site") || "").trim().toLowerCase();
    if (secFetchSite === "cross-site") {
      throw new HttpError(403, "跨站请求已被安全策略拦截 (Sec-Fetch-Site)");
    }

    const originHeader = (req.headers.get("origin") || "").trim();
    if (originHeader) {
      if (originHeader === "null") {
        throw new HttpError(403, "匿名来源跨站请求已被拦截 (Origin: null)");
      }
      let originHost = "";
      try {
        originHost = new URL(originHeader).host.toLowerCase();
      } catch {
        throw new HttpError(403, "非法 Origin 请求头");
      }
      if (originHost !== rawHostHeader.toLowerCase()) {
        throw new HttpError(403, `跨站请求来源已被拦截 (${originHeader})`);
      }
    } else {
      const refererHeader = (req.headers.get("referer") || "").trim();
      if (refererHeader) {
        let refHost = "";
        try {
          refHost = new URL(refererHeader).host.toLowerCase();
        } catch {
          throw new HttpError(403, "非法 Referer 请求头");
        }
        if (refHost !== rawHostHeader.toLowerCase()) {
          throw new HttpError(403, "跨站 Referer 请求已被拦截");
        }
      }
    }

    const contentType = (req.headers.get("content-type") || "").toLowerCase();
    const hasCustomHeader = req.headers.get("x-vmic-request") === "1";
    if (!hasCustomHeader && !contentType.includes("application/json")) {
      throw new HttpError(
        403,
        "拒绝未携带 JSON Content-Type 或 X-VMic-Request 标识的跨站表单请求"
      );
    }
  }

  return { setAuthCookie };
}

function formatSrtTimestamp(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const hours = Math.floor(totalMs / 3600000);
  const mins = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

function sanitizeRttmToken(raw: string, fallback: string): string {
  const cleaned = (raw || "")
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^\w\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af.\-]/g, "_");
  return cleaned || fallback;
}

// Single-instance reuse for standalone Windows GUI executable
if (IS_WIN && IS_COMPILED_BINARY && !process.argv.includes("--headless")) {
  try {
    const probe = await fetch(`http://127.0.0.1:${PORT}/api/status`, {
      signal: AbortSignal.timeout(650),
    });
    if (probe.ok) {
      openDesktopClientWindow(`http://127.0.0.1:${PORT}`);
      process.exit(0);
    }
  } catch {
    // No existing server instance on PORT; continue booting
  }
}

await refreshDevices().catch((err) => {
  addLog("warn", `初始化设备列表失败: ${String(err)}`);
});

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 0,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const clientIp = srv.requestIP(req)?.address ?? null;
    const isFromLoopback = isLoopbackAddress(clientIp);

    try {
      const { setAuthCookie } = validateRequestSecurity(req, url, isFromLoopback);

      if (pathname === "/" || pathname === "/index.html") {
        const htmlFile = Bun.file(path.join(PUBLIC_DIR, "index.html.tmpl"));
        const headers: Record<string, string> = {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
        };
        if (setAuthCookie) {
          headers["Set-Cookie"] = `vmic_token=${encodeURIComponent(LAN_ACCESS_TOKEN)}; Path=/; HttpOnly; SameSite=Strict`;
        }
        return new Response(htmlFile, { headers });
      }

      if (pathname === "/favicon.ico") {
        const icoPath = path.join(ASSETS_DIR, "AppIcon.ico");
        if (fs.existsSync(icoPath)) {
          return new Response(Bun.file(icoPath), {
            headers: { "Content-Type": "image/x-icon", "Cache-Control": "public, max-age=86400" },
          });
        }
      }

      if (pathname === "/favicon.png") {
        const pngPath = path.join(ASSETS_DIR, "favicon.png");
        if (fs.existsSync(pngPath)) {
          return new Response(Bun.file(pngPath), {
            headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
          });
        }
      }

      if (pathname === "/assets/icon-master.png") {
        const masterPath = path.join(ASSETS_DIR, "icon-master.png");
        if (fs.existsSync(masterPath)) {
          return new Response(Bun.file(masterPath), {
            headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
          });
        }
      }

      if (pathname === "/api/doctor" && req.method === "GET") {
        const report = await runEnvironmentDoctor();
        if (!isFromLoopback) {
          report.host.lanUrls = [];
        }
        broadcastState();
        return Response.json(report);
      }

      if (pathname === "/api/doctor/install-driver" && req.method === "POST") {
        if (!isFromLoopback) {
          throw new HttpError(403, "安全限制：仅允许在宿主机本机拉起声卡驱动安装器");
        }
        const driverPath = resolveBundledDriverPath();
        if (!driverPath) {
          throw new HttpError(
            404,
            "当前运行环境未内置声卡驱动安装包，请复制弹窗中的安装命令或使用独立客户端安装包"
          );
        }
        if (IS_WIN) {
          Bun.spawn(
            [
              "powershell",
              "-NoProfile",
              "-Command",
              "Start-Process -FilePath $env:VMIC_DRIVER_PATH -Verb RunAs",
            ],
            {
              stdout: "ignore",
              stderr: "ignore",
              windowsHide: true,
              env: { ...process.env, VMIC_DRIVER_PATH: driverPath },
            }
          );
        } else if (IS_MAC) {
          Bun.spawn(["open", driverPath], { stdout: "ignore", stderr: "ignore" });
        }
        addLog("info", `已拉起内置虚拟声卡驱动安装向导: ${path.basename(driverPath)}`);
        broadcastState();
        return Response.json({
          ok: true,
          driverName: path.basename(driverPath),
        });
      }

      if (pathname === "/api/app/quit" && req.method === "POST") {
        if (!isFromLoopback) {
          throw new HttpError(403, "安全限制：仅允许在宿主机本机退出客户端服务");
        }
        addLog("info", "正在退出客户端服务…");
        setTimeout(() => {
          shutdown();
        }, 120);
        return Response.json({ ok: true });
      }

      if (pathname === "/api/doctor/tone" && req.method === "POST") {
        const tempToneDir = fs.mkdtempSync(path.join(os.tmpdir(), "vmic-tone-"));
        const toneWav = path.join(tempToneDir, "test_chime.wav");
        try {
          await runCheckedCommand(
            [
              "ffmpeg",
              "-y",
              "-hide_banner",
              "-loglevel",
              "error",
              "-f",
              "lavfi",
              "-i",
              `sine=frequency=523.25:sample_rate=${SAMPLE_RATE}:duration=0.55`,
              "-f",
              "lavfi",
              "-i",
              `sine=frequency=659.25:sample_rate=${SAMPLE_RATE}:duration=0.65`,
              "-filter_complex",
              "[0:a]afade=t=in:st=0:d=0.04,afade=t=out:st=0.48:d=0.07,volume=0.35[a0];[1:a]afade=t=in:st=0:d=0.04,afade=t=out:st=0.52:d=0.12,volume=0.35[a1];[a0][a1]concat=n=2:v=0:a=1,aformat=sample_fmts=s16:channel_layouts=stereo[out]",
              "-map",
              "[out]",
              "-ar",
              String(SAMPLE_RATE),
              "-ac",
              String(CHANNELS),
              "-c:a",
              "pcm_s16le",
              toneWav,
            ],
            "生成测试提示音"
          );
          const probed = await probeAudioFile(toneWav, fs.statSync(toneWav));
          const toneItem: AudioFileItem = {
            ...probed,
            name: "🔊 虚拟声卡链路自检测试音 (1.2s)",
          };
          const resultState = await withOpLock(async () => {
            await killActiveProcesses();
            disposeLiveTtsSession();
            cleanupTempDir(currentTempTtsDir);
            currentTempTtsDir = tempToneDir;
            resetQueueState();
            await startPipeline(toneItem, 0, {
              forceOneshot: true,
              forceNoSilencePad: true,
              forceAcousticClean: true,
            });
            return state;
          });
          return Response.json({
            ok: true,
            deviceName: state.deviceName,
            state: resultState,
          });
        } catch (err) {
          cleanupTempDir(tempToneDir);
          throw err;
        }
      }

      if (pathname === "/api/tts/voices" && req.method === "GET") {
        const info = await listMacOsVoices();
        return Response.json(info);
      }

      if (pathname === "/api/ai/models" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          baseUrl?: string;
          apiKey?: string;
        };
        const res = await fetchOpenAiWithFallback(
          body.baseUrl ?? "",
          body.apiKey ?? "",
          "/models",
          { method: "GET" },
          15000
        );
        const payload = (await res.json()) as {
          data?: Array<{ id?: string }>;
          models?: Array<{ id?: string } | string>;
        };
        const rawItems = Array.isArray(payload.data)
          ? payload.data
          : Array.isArray(payload.models)
          ? payload.models
          : [];
        const modelSet = new Set<string>();
        for (const item of rawItems) {
          if (typeof item === "string" && item.trim()) {
            modelSet.add(item.trim());
          } else if (item && typeof item === "object" && typeof item.id === "string" && item.id.trim()) {
            modelSet.add(item.id.trim());
          }
        }
        const models = Array.from(modelSet).sort((a, b) => a.localeCompare(b));
        return Response.json({ models });
      }

      if (pathname === "/api/ai/generate" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          baseUrl?: string;
          apiKey?: string;
          model?: string;
          prompt?: string;
          speakersCount?: number;
          minChars?: number;
          langMix?: "zh" | "zh_en" | "multilang" | "yue_zh_en" | "en";
          durationHint?: string;
        };

        const model = (body.model ?? "").trim();
        const prompt = (body.prompt ?? "").trim();
        if (!model) {
          return Response.json({ error: "请先选择或填写模型 Model" }, { status: 400 });
        }
        if (!prompt) {
          return Response.json({ error: "请输入需要生成的语音主题或场景提示" }, { status: 400 });
        }

        const speakersCount = Math.max(
          1,
          Math.min(20, Math.round(Number(body.speakersCount ?? 2) || 2))
        );
        const minChars = Math.max(
          0,
          Math.min(15000, Math.round(Number(body.minChars ?? 0) || 0))
        );
        const langMix = body.langMix || "zh";

        const speakerLabels: string[] = [];
        const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        for (let i = 0; i < speakersCount; i++) {
          speakerLabels.push(i < alpha.length ? `说话人${alpha[i]}` : `说话人${i + 1}`);
        }

        let langRule = "全部使用自然中文口语表达（可保留必要技术英文专有名词）。";
        if (langMix === "zh_en") {
          langRule =
            "模拟中英双语团队会议：约三分之二角色使用中文（自然穿插英文专业词），约三分之一外籍角色（如 Speaker_EN1：、Speaker_EN2：）直接使用地道英文口语发言。";
        } else if (langMix === "multilang") {
          langRule =
            "模拟跨国多语种会议：请安排不同角色分别使用【中文、英文、日语、韩语】发言（例如中文角色用「说话人A：」、英文角色用「Alex：」说英文、日语角色用「佐藤：」说自然日语、韩语角色用「김민수：」说自然韩语，其余角色按人数分配不同语言或口音），确保多语种交替自然衔接。";
        } else if (langMix === "yue_zh_en") {
          langRule =
            "模拟大湾区跨区团队讨论：安排部分角色用普通话、部分香港角色用地道粤语口语字词（如「呢个方案」「冇问题」「喺度」）、部分角色用英文发言。";
        } else if (langMix === "en") {
          langRule =
            "All speakers must speak natural, idiomatic conversational English (use SpeakerA:, SpeakerB:, etc. as line prefixes).";
        }

        const speakerRule =
          speakersCount >= 2
            ? `请编写一段 ${speakersCount} 人参与的自然会议/对话脚本（每位角色都要有实质性多轮发言，共 ${speakersCount} 位独立说话人；默认使用 ${speakerLabels.slice(0, Math.min(6, speakersCount)).map((s) => `「${s}：」`).join("")}${speakersCount > 6 ? `…直到「${speakerLabels[speakersCount - 1]}：」` : ""} 作为每行开头，一行一句，便于多角色独立音色合成）。`
            : "请编写一段单人口语独白或专题汇报（不要加说话人前缀，按语义自然分段换行，方便逐句高亮跟读）。";

        const estMinutes = minChars > 0 ? Math.max(0.5, Number((minChars / 240).toFixed(1))) : 0;
        const minTurns = speakersCount >= 2 && minChars > 0 ? Math.max(speakersCount * 2, Math.ceil(minChars / 42)) : 0;
        const lengthRule =
          minChars > 0
            ? `篇幅硬性要求：去除说话人前缀后，纯朗读正文总字数【必须不少于 ${minChars} 字】（目标区间 ${minChars}~${Math.round(minChars * 1.25)} 字，预计约 ${estMinutes} 分钟${minTurns > 0 ? `，至少 ${minTurns} 轮以上深入交锋与细节展开` : ""}），绝对禁止草草收尾或字数不足！`
            : `目标时长与篇幅：${(body.durationHint ?? "").trim() || "约 60 秒（260~400 字）"}。`;

        const systemPrompt = [
          "你是一位专门为语音识别(ASR)、说话人分离与会议纪要测试编写高拟真口语脚本的专家。",
          speakerRule,
          `语言与多语种设定：${langRule}`,
          lengthRule,
          "严格格式要求：",
          "1. 语言自然口语化，适合直接 TTS 朗读，包含真实的追问、补充、数字指标与上下文呼应。",
          "2. 严禁输出 Markdown 标记（如 **、#、列表符号 - / 1.）、代码块、括号动作/旁白（如（笑）、[停顿]）或任何开头结尾解释。",
          "3. 只输出可直接朗读的脚本正文。",
        ].join("\n");

        const countSpokenLength = (raw: string): number => {
          const stripped = raw
            .replace(/^[^\n:：]{1,28}[:：]\s*/gm, "")
            .replace(/\s+/g, "");
          return stripped.length;
        };

        const cleanLlmOutput = (raw: string): string =>
          raw.replace(/^```[\w-]*\n?/, "").replace(/\n?```$/, "").trim();

        const perCallTimeoutMs = Math.max(60000, Math.min(180000, 45000 + minChars * 22));
        const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt },
        ];

        const firstRes = await fetchOpenAiWithFallback(
          body.baseUrl ?? "",
          body.apiKey ?? "",
          "/chat/completions",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model,
              temperature: 0.72,
              messages,
            }),
          },
          perCallTimeoutMs
        );

        const firstData = (await firstRes.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        let combinedText = cleanLlmOutput(String(firstData?.choices?.[0]?.message?.content ?? ""));
        if (!combinedText) {
          throw new Error("AI 返回内容为空");
        }

        // Auto-continue up to 2 rounds if minChars requirement was not met
        let rounds = 0;
        while (minChars >= 150 && countSpokenLength(combinedText) < minChars * 0.92 && rounds < 2) {
          rounds += 1;
          const curLen = countSpokenLength(combinedText);
          const deficit = Math.max(120, minChars - curLen);
          messages.push({ role: "assistant", content: combinedText });
          messages.push({
            role: "user",
            content: `当前有效朗读正文仅 ${curLen} 字，距离最低 ${minChars} 字要求还差至少 ${deficit} 字。请紧接上一句继续自然深入展开后续讨论（不要重复前面已说的话，不要写总结开场白，保持完全一致的${speakersCount >= 2 ? "说话人前缀与多角色轮流发言" : "分段独白"}格式，直接输出续写正文，至少再写 ${deficit + 80} 字）：`,
          });

          try {
            const contRes = await fetchOpenAiWithFallback(
              body.baseUrl ?? "",
              body.apiKey ?? "",
              "/chat/completions",
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  model,
                  temperature: 0.72,
                  messages,
                }),
              },
              perCallTimeoutMs
            );
            const contData = (await contRes.json()) as {
              choices?: Array<{ message?: { content?: string } }>;
            };
            const more = cleanLlmOutput(String(contData?.choices?.[0]?.message?.content ?? ""));
            if (!more) break;
            combinedText = `${combinedText}\n${more}`;
          } catch {
            break;
          }
        }

        return Response.json({
          text: combinedText,
          spokenChars: countSpokenLength(combinedText),
          continuationRounds: rounds,
        });
      }

      if (pathname === "/api/tts/test-openai" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          baseUrl?: string;
          apiKey?: string;
          model?: string;
          voice?: string;
          text?: string;
        };
        const baseUrl = (body.baseUrl ?? "").trim();
        const apiKey = (body.apiKey ?? "").trim();
        const model = (body.model ?? "").trim() || "tts-1";
        const voice = (body.voice ?? "").trim() || "alloy";
        const sampleText =
          (body.text ?? "").trim() || "你好，AI 语音合成接口连接成功，现在可以推流到虚拟声卡。";

        const res = await fetchOpenAiWithFallback(
          baseUrl,
          apiKey,
          "/audio/speech",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model,
              input: sampleText,
              voice,
              response_format: "mp3",
            }),
          },
          30000
        );
        const buf = await res.arrayBuffer();
        if (buf.byteLength === 0) {
          throw new Error("AI TTS 接口返回了空音频数据");
        }
        return Response.json({
          ok: true,
          mime: "audio/mpeg",
          byteLength: buf.byteLength,
          audioBase64: Buffer.from(buf).toString("base64"),
        });
      }

      if (pathname === "/api/tts/speak" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          text?: string;
          engine?: "macos" | "openai";
          voice?: string;
          multiSpeaker?: boolean;
          speakerVoices?: Record<string, SpeakerVoiceOverride>;
          startIndex?: number;
          deviceUid?: string;
          monitorEnabled?: boolean;
          monitorUid?: string;
          speed?: number;
          gain?: number;
          volumePct?: number;
          padSilence?: boolean;
          silencePad?: boolean;
          mode?: PlayMode;
          acousticPreset?: AcousticPreset;
          saveToLibrary?: boolean;
          saveName?: string;
          openai?: {
            baseUrl?: string;
            apiKey?: string;
            model?: string;
            voice?: string;
            voicePool?: string[];
          };
        };

        const text = (body.text ?? "").trim();
        if (!text) {
          return Response.json({ error: "请输入要推送的文本内容" }, { status: 400 });
        }
        if (text.length > 40000) {
          return Response.json({ error: "文本过长，请控制在 40000 字以内" }, { status: 400 });
        }

        const engine = body.engine === "openai" ? "openai" : "macos";
        const multiSpeaker = body.multiSpeaker !== false;
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vmic-live-tts-"));

        try {
          let primaryVoice = (body.voice ?? "").trim();
          if (engine === "openai") {
            primaryVoice = (body.openai?.voice ?? "").trim() || "alloy";
          } else {
            const vInfo = await listMacOsVoices();
            const installed = new Set(vInfo.voices.map((v) => v.name));
            primaryVoice =
              primaryVoice && installed.has(primaryVoice) ? primaryVoice : vInfo.defaultVoice;
          }

          const parsedLines = parseFlexibleLinesForLive(text, multiSpeaker, false);
          if (parsedLines.length === 0) {
            throw new HttpError(400, "未解析出可朗读的文本段落");
          }

          const isMultiDetected = parsedLines.some((x) => Boolean(x.speaker));
          const snippet = text
            .replace(/^[^\n:：]{1,24}[:：]\s*/gm, "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 18);
          const sessionId = `tts_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

          const session: LiveTtsSession = {
            id: sessionId,
            tempDir,
            virtualFilePath: path.join(tempDir, "live_stream.wav"),
            titleName: `TTS 分片 · ${snippet}${snippet.length >= 18 ? "…" : ""}`,
            engine,
            primaryVoice,
            multiSpeaker,
            speakerVoices: body.speakerVoices ? { ...body.speakerVoices } : {},
            speakerAssignCache: new Map(),
            openaiCfg: body.openai ? { ...body.openai } : {},
            saveToLibrary: Boolean(body.saveToLibrary),
            saveName: body.saveName,
            pauseBetweenSec: isMultiDetected ? 0.34 : 0.2,
            segments: [],
            inflightMap: new Map(),
            activeIndex: 0,
            activeSegProgress: 0,
            committedIndex: 0,
            pausedSegIdx: 0,
            pausedSegOffsetSec: 0,
            savedFile: null,
            prefetchActive: 0,
            disposed: false,
          };

          session.segments = await assignVoicesAndBuildChunks(session, parsedLines, 0);
          const voicesUsed = Array.from(new Set(session.segments.map((s) => s.voice)));
          const reqStartIdx = Math.max(
            0,
            Math.min(
              session.segments.length - 1,
              Math.floor(Number(body.startIndex ?? 0) || 0)
            )
          );

          const resultState = await withOpLock(async () => {
            await killActiveProcesses();
            disposeLiveTtsSession();
            cleanupTempDir(currentTempTtsDir);
            currentTempTtsDir = null;
            activeLiveTts = session;

            if (typeof body.speed === "number") {
              state.speed = Math.max(0.25, Math.min(4.0, body.speed));
            }
            const nextVol = typeof body.gain === "number" ? body.gain : body.volumePct;
            if (typeof nextVol === "number") {
              state.volumePct = Math.max(0, Math.min(200, nextVol));
            }
            const nextPad =
              typeof body.padSilence === "boolean"
                ? body.padSilence
                : typeof body.silencePad === "boolean"
                ? body.silencePad
                : undefined;
            if (typeof nextPad === "boolean") {
              state.silencePad = nextPad;
            }
            state.mode = body.mode === "loop" ? "loop" : "oneshot";
            const nextAcoustic = normalizeAcousticPreset(body.acousticPreset);
            if (nextAcoustic) {
              state.acousticPreset = nextAcoustic;
            }
            if (typeof body.deviceUid === "string" && body.deviceUid) {
              state.deviceUid = body.deviceUid;
            }
            if (typeof body.monitorEnabled === "boolean") {
              state.monitorEnabled = body.monitorEnabled;
            }
            if (typeof body.monitorUid === "string" && body.monitorUid) {
              state.monitorUid = body.monitorUid;
            }

            resetQueueState();
            await startLiveTtsStream(session, reqStartIdx, 0);
            return state;
          });

          return Response.json({
            ok: true,
            sessionId,
            isLiveChunked: true,
            engine,
            segmentsCount: session.segments.length,
            voicesUsed,
            savedFile: null,
            state: resultState,
          });
        } catch (err) {
          if (activeLiveTts?.tempDir === tempDir) {
            disposeLiveTtsSession();
          } else {
            cleanupTempDir(tempDir);
          }
          throw err;
        }
      }

      if (pathname === "/api/tts/live-update" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          replaceFromIndex?: number;
          tailText?: string;
          fullText?: string;
          tailSegments?: Array<{
            speaker?: string;
            voice?: string;
            ratePct?: number;
            text?: string;
          }>;
          voice?: string;
          multiSpeaker?: boolean;
          speakerVoices?: Record<string, SpeakerVoiceOverride>;
          saveToLibrary?: boolean;
          openai?: {
            baseUrl?: string;
            apiKey?: string;
            model?: string;
            voice?: string;
            voicePool?: string[];
          };
        };

        const result = await withOpLock(async () => {
          const session = activeLiveTts;
          if (!session || session.disposed) {
            throw new HttpError(400, "当前没有活跃的 TTS 分片会话");
          }

          if (typeof body.saveToLibrary === "boolean") {
            session.saveToLibrary = body.saveToLibrary;
          }
          if (typeof body.multiSpeaker === "boolean") {
            session.multiSpeaker = body.multiSpeaker;
          }
          if (body.openai) {
            session.openaiCfg = { ...session.openaiCfg, ...body.openai };
          }
          if (body.voice && body.voice.trim()) {
            if (session.engine === "macos") {
              session.primaryVoice = await resolveSafeLocalVoiceName(body.voice);
            } else {
              session.primaryVoice = body.voice.trim();
            }
            session.savedFile = null;
          }
          if (body.speakerVoices) {
            let validVoicesSet: Set<string> | null = null;
            if (session.engine === "macos") {
              const vInfo = await listMacOsVoices();
              validVoicesSet = new Set(vInfo.voices.map((v) => v.name));
            }
            const sanitizedOverrides: Record<string, SpeakerVoiceOverride> = {};
            for (const [spk, ov] of Object.entries(body.speakerVoices)) {
              const rawV = ov?.voice?.trim();
              if (rawV && (!validVoicesSet || validVoicesSet.has(rawV))) {
                sanitizedOverrides[spk] = { voice: rawV, ratePct: ov?.ratePct };
                session.speakerAssignCache.set(spk, { voice: rawV, ratePct: ov?.ratePct });
              } else {
                session.speakerAssignCache.delete(spk);
              }
            }
            session.speakerVoices = { ...session.speakerVoices, ...sanitizedOverrides };
            session.savedFile = null;
          }

          const minEditableIdx =
            state.status === "playing"
              ? session.committedIndex + 1
              : state.status === "paused"
              ? session.pausedSegIdx
              : 0;

          const hasExplicitReqFrom =
            typeof body.replaceFromIndex === "number" && Number.isFinite(body.replaceFromIndex);
          const reqFrom = hasExplicitReqFrom
            ? Math.max(0, Math.floor(body.replaceFromIndex!))
            : minEditableIdx;
          const replaceStart = Math.max(minEditableIdx, reqFrom);
          const staleShift = hasExplicitReqFrom ? Math.max(0, replaceStart - reqFrom) : 0;

          let parsedTail: Array<{
            speaker: string;
            inlineVoice?: string;
            content: string;
            explicitVoice?: string;
            explicitRatePct?: number;
          }> = [];

          const isContentEdited =
            Array.isArray(body.tailSegments) ||
            typeof body.tailText === "string" ||
            typeof body.fullText === "string";

          if (Array.isArray(body.tailSegments)) {
            parsedTail = body.tailSegments
              .map((s) => ({
                speaker: (s.speaker ?? "").trim(),
                content: (s.text ?? "").trim(),
                explicitVoice: s.voice?.trim() || undefined,
                explicitRatePct: s.ratePct,
              }))
              .filter((s) => s.content.length > 0);
            if (staleShift > 0) {
              parsedTail = parsedTail.slice(staleShift);
            }
          } else if (typeof body.tailText === "string") {
            parsedTail = parseFlexibleLinesForLive(body.tailText, session.multiSpeaker, true);
            if (staleShift > 0) {
              parsedTail = parsedTail.slice(staleShift);
            }
          } else if (typeof body.fullText === "string") {
            const allParsed = parseFlexibleLinesForLive(body.fullText, session.multiSpeaker, true);
            parsedTail = allParsed.slice(replaceStart);
          } else {
            parsedTail = session.segments.slice(replaceStart).map((s) => ({
              speaker: s.speaker,
              inlineVoice: s.inlineVoice,
              content: s.text,
            }));
          }

          if (replaceStart === 0 && parsedTail.length === 0) {
            throw new HttpError(400, "至少需要保留 1 句可朗读的台词（如需清空请先点击停止）");
          }

          if (isContentEdited) {
            session.savedFile = null;
          }

          const newTailChunks = await assignVoicesAndBuildChunks(
            session,
            parsedTail,
            replaceStart
          );
          session.segments.splice(
            replaceStart,
            Math.max(0, session.segments.length - replaceStart),
            ...newTailChunks
          );

          if (state.status === "paused" && replaceStart <= session.pausedSegIdx) {
            session.pausedSegOffsetSec = 0;
          }

          recomputeLiveTimeline(session);
          pumpLivePrefetch(session);
          addLog(
            "info",
            `⚡ 已实时热更新未推流内容：从第 ${replaceStart + 1} 句起共 ${newTailChunks.length} 句（总计 ${session.segments.length} 句）`
          );
          broadcastState();
          return {
            ok: true,
            replaceFromIndex: replaceStart,
            updatedTailCount: newTailChunks.length,
            totalSegments: session.segments.length,
            state,
          };
        });

        return Response.json(result);
      }

      if (pathname === "/api/tts/jump" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          segmentIndex?: number;
          offsetSec?: number;
        };

        const result = await withOpLock(async () => {
          const session = activeLiveTts;
          if (!session || session.disposed || session.segments.length === 0) {
            throw new HttpError(400, "当前没有活跃的 TTS 分片会话");
          }
          const targetIdx = Math.max(
            0,
            Math.min(
              session.segments.length - 1,
              Math.floor(Number(body.segmentIndex ?? 0) || 0)
            )
          );
          const offset = Math.max(0, Number(body.offsetSec ?? 0) || 0);
          await startLiveTtsStream(session, targetIdx, offset);
          return state;
        });

        return Response.json(result);
      }

      if (pathname === "/api/tts/export" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          format?: "srt" | "json" | "rttm";
          text?: string;
          multiSpeaker?: boolean;
          speed?: number;
          silencePad?: boolean;
          includeSpeakerInSrt?: boolean;
          forceFromText?: boolean;
        };

        const fmt = body.format === "rttm" ? "rttm" : body.format === "json" ? "json" : "srt";
        const safeSpeed = Math.max(
          0.25,
          Math.min(
            4.0,
            typeof body.speed === "number" && Number.isFinite(body.speed) ? body.speed : state.speed
          )
        );
        const usePad = typeof body.silencePad === "boolean" ? body.silencePad : state.silencePad;
        const leadOffsetSec = usePad ? LEAD_TAIL_SILENCE_SEC : 0;
        const includeSpeakerInSrt = body.includeSpeakerInSrt !== false;

        interface GroundTruthSeg {
          index: number;
          speaker: string;
          voice: string;
          lang: string;
          text: string;
          wallStartSec: number;
          wallEndSec: number;
          wallDurationSec: number;
          sourceStartSec: number;
          sourceEndSec: number;
          isExact: boolean;
        }

        let gtSegments: GroundTruthSeg[] = [];
        let isAllExact = false;
        let recordingId = "vmic_groundtruth";
        let engineUsed: "macos" | "openai" | "draft" = "draft";

        const live =
          !body.forceFromText && activeLiveTts && !activeLiveTts.disposed ? activeLiveTts : null;
        if (live && live.segments.length > 0) {
          recomputeLiveTimeline(live);
          recordingId = sanitizeRttmToken(live.id, "vmic_live_tts");
          engineUsed = live.engine;
          isAllExact = live.segments.every((s) => s.isExactDuration);
          gtSegments = live.segments.map((s, idx) => {
            const hasMeasuredWall =
              typeof s.actualWallStartSec === "number" &&
              typeof s.actualWallEndSec === "number" &&
              Math.abs(safeSpeed - state.speed) < 0.001;
            const wStart = hasMeasuredWall
              ? s.actualWallStartSec!
              : Number((leadOffsetSec + s.startSec / safeSpeed).toFixed(3));
            const wEnd = hasMeasuredWall
              ? s.actualWallEndSec!
              : Number((leadOffsetSec + s.endSec / safeSpeed).toFixed(3));
            return {
              index: idx,
              speaker: s.speaker,
              voice: s.voice,
              lang: detectDominantLangKey(s.text, s.speaker),
              text: s.text,
              wallStartSec: wStart,
              wallEndSec: Math.max(wStart + 0.05, wEnd),
              wallDurationSec: Number(Math.max(0.05, wEnd - wStart).toFixed(3)),
              sourceStartSec: s.startSec,
              sourceEndSec: s.endSec,
              isExact: s.isExactDuration,
            };
          });
        } else if (
          !body.forceFromText &&
          state.ttsTimeline &&
          state.ttsTimeline.segments.length > 0
        ) {
          const tl = state.ttsTimeline;
          const baseStem = state.currentFile?.name
            ? path.basename(state.currentFile.name, path.extname(state.currentFile.name))
            : tl.sessionId || "vmic_saved_tts";
          recordingId = sanitizeRttmToken(baseStem, "vmic_saved_tts");
          engineUsed = tl.engine;
          isAllExact = true;
          gtSegments = tl.segments.map((s, idx) => {
            const wStart = Number((leadOffsetSec + s.startSec / safeSpeed).toFixed(3));
            const wEnd = Number((leadOffsetSec + s.endSec / safeSpeed).toFixed(3));
            return {
              index: idx,
              speaker: s.speaker,
              voice: s.voice,
              lang: detectDominantLangKey(s.text, s.speaker),
              text: s.text,
              wallStartSec: wStart,
              wallEndSec: Math.max(wStart + 0.05, wEnd),
              wallDurationSec: Number(Math.max(0.05, wEnd - wStart).toFixed(3)),
              sourceStartSec: s.startSec,
              sourceEndSec: s.endSec,
              isExact: true,
            };
          });
        } else {
          const draftText = (body.text ?? "").trim();
          if (!draftText) {
            throw new HttpError(400, "暂无可导出的 TTS 时间轴，请先输入文本或推流一段语音");
          }
          const parsed = parseFlexibleLinesForLive(draftText, body.multiSpeaker !== false, false);
          if (parsed.length === 0) {
            throw new HttpError(400, "未解析出可导出的有效台词段落");
          }
          const pauseSec = parsed.some((p) => Boolean(p.speaker)) ? 0.34 : 0.2;
          let srcCursor = 0;
          gtSegments = parsed.map((p, idx) => {
            const estDur = Math.max(
              0.55,
              Number((estimateSpokenWeight(p.content) * 0.21).toFixed(3))
            );
            const srcStart = Number(srcCursor.toFixed(3));
            const srcEnd = Number((srcCursor + estDur).toFixed(3));
            srcCursor += estDur + (idx < parsed.length - 1 ? pauseSec : 0);
            const wStart = Number((leadOffsetSec + srcStart / safeSpeed).toFixed(3));
            const wEnd = Number((leadOffsetSec + srcEnd / safeSpeed).toFixed(3));
            return {
              index: idx,
              speaker: p.speaker,
              voice: p.inlineVoice || "",
              lang: detectDominantLangKey(p.content, p.speaker),
              text: p.content,
              wallStartSec: wStart,
              wallEndSec: Math.max(wStart + 0.05, wEnd),
              wallDurationSec: Number(Math.max(0.05, wEnd - wStart).toFixed(3)),
              sourceStartSec: srcStart,
              sourceEndSec: srcEnd,
              isExact: false,
            };
          });
        }

        const totalWallDurationSec =
          gtSegments.length > 0
            ? Number(
                (
                  gtSegments[gtSegments.length - 1].wallEndSec +
                  (usePad ? LEAD_TAIL_SILENCE_SEC : 0)
                ).toFixed(3)
              )
            : 0;

        const now = new Date();
        const stamp = [
          now.getFullYear(),
          String(now.getMonth() + 1).padStart(2, "0"),
          String(now.getDate()).padStart(2, "0"),
          "_",
          String(now.getHours()).padStart(2, "0"),
          String(now.getMinutes()).padStart(2, "0"),
          String(now.getSeconds()).padStart(2, "0"),
        ].join("");

        let content = "";
        let ext = ".srt";
        let mimeType = "text/plain; charset=utf-8";

        if (fmt === "srt") {
          ext = ".srt";
          content =
            gtSegments
              .map((seg, i) => {
                const prefix = includeSpeakerInSrt && seg.speaker ? `[${seg.speaker}] ` : "";
                return `${i + 1}\n${formatSrtTimestamp(seg.wallStartSec)} --> ${formatSrtTimestamp(seg.wallEndSec)}\n${prefix}${seg.text}`;
              })
              .join("\n\n") + "\n";
        } else if (fmt === "rttm") {
          ext = ".rttm";
          content =
            gtSegments
              .map((seg) => {
                const spkId = sanitizeRttmToken(seg.speaker || "speaker_0", "speaker_0");
                return `SPEAKER ${recordingId} 1 ${seg.wallStartSec.toFixed(3)} ${seg.wallDurationSec.toFixed(3)} <NA> <NA> ${spkId} <NA> <NA>`;
              })
              .join("\n") + "\n";
        } else {
          ext = ".groundtruth.json";
          mimeType = "application/json; charset=utf-8";
          const speakers = Array.from(new Set(gtSegments.map((s) => s.speaker).filter(Boolean)));
          content = JSON.stringify(
            {
              schema: "virtual-mic-ground-truth/v1",
              exportedAt: now.toISOString(),
              recordingId,
              engine: engineUsed,
              speed: safeSpeed,
              silencePad: usePad,
              leadSilenceSec: leadOffsetSec,
              acousticPreset: state.acousticPreset,
              isExactDuration: isAllExact,
              totalWallDurationSec,
              speakersCount: speakers.length || 1,
              speakers,
              fullReferenceText: gtSegments.map((s) => s.text).join("\n"),
              fullDialogueText: gtSegments
                .map((s) => (s.speaker ? `${s.speaker}：${s.text}` : s.text))
                .join("\n"),
              segments: gtSegments,
            },
            null,
            2
          );
        }

        const fileName = `GroundTruth_${stamp}${ext}`;
        if (url.searchParams.get("raw") === "1") {
          return new Response(content, {
            headers: {
              "Content-Type": mimeType,
              "Content-Disposition": `attachment; filename="${fileName}"`,
            },
          });
        }

        return Response.json({
          ok: true,
          format: fmt,
          fileName,
          mimeType,
          isExactDuration: isAllExact,
          segmentsCount: gtSegments.length,
          totalWallDurationSec,
          content,
        });
      }

      if (pathname === "/api/devices" && req.method === "GET") {
        const info = await refreshDevices();
        broadcastState();
        return Response.json(info);
      }

      if (pathname === "/api/files" && req.method === "GET") {
        const rawDirParam = url.searchParams.get("dir");
        const resolved = rawDirParam ? path.resolve(rawDirParam) : path.resolve(state.directory);
        if (!isFromLoopback && resolved !== path.resolve(state.directory)) {
          throw new HttpError(403, "安全限制：局域网遥控端仅允许浏览宿主机当前已选定的音频目录");
        }
        const refreshParam = url.searchParams.get("refresh") || "";
        const mode: "incremental" | "full" = refreshParam === "full" ? "full" : "incremental";
        const { files, tree, scanStats } = await scanDirectory(resolved, mode);
        state.directory = resolved;
        state.directoryScanned = true;
        return Response.json({
          directory: resolved,
          files,
          tree,
          totalCount: files.length,
          scanStats,
        });
      }

      if (pathname === "/api/directory" && req.method === "POST") {
        if (!isFromLoopback) {
          throw new HttpError(403, "安全限制：仅允许在宿主机本机切换音频素材目录");
        }
        const body = (await req.json()) as { directory?: string };
        const dirParam = (body.directory ?? "").trim();
        if (!dirParam) {
          return Response.json({ error: "目录路径不能为空" }, { status: 400 });
        }
        const resolved = path.resolve(dirParam);
        const prevDir = path.resolve(state.directory);
        const { files, tree, scanStats } = await scanDirectory(resolved, "incremental");
        state.directory = resolved;
        state.directoryScanned = true;
        if (resolved !== prevDir && state.queue.length > 0) {
          resetQueueState();
        }
        addLog("info", `切换并扫描目录: ${resolved} (${files.length} 个音频 · ${scanStats.elapsedMs}ms)`);
        broadcastState();
        return Response.json({
          directory: resolved,
          files,
          tree,
          totalCount: files.length,
          scanStats,
        });
      }

      if (pathname === "/api/directory/pick" && req.method === "POST") {
        if (!isFromLoopback) {
          throw new HttpError(403, "安全限制：仅允许在宿主机本机唤起系统文件夹选择窗口");
        }
        const body = (await req.json().catch(() => ({}))) as { startDir?: string };
        const picked = await pickDirectoryDialogNative(body.startDir);
        if (!picked) {
          return Response.json({ cancelled: true });
        }
        const prevDir = path.resolve(state.directory);
        const { files, tree, scanStats } = await scanDirectory(picked, "incremental");
        state.directory = picked;
        state.directoryScanned = true;
        if (picked !== prevDir && state.queue.length > 0) {
          resetQueueState();
        }
        addLog("info", `选择并扫描目录: ${picked} (${files.length} 个音频 · ${scanStats.elapsedMs}ms)`);
        broadcastState();
        return Response.json({
          cancelled: false,
          directory: picked,
          files,
          tree,
          totalCount: files.length,
          scanStats,
        });
      }

      if (pathname === "/api/waveform" && req.method === "GET") {
        const relParam = url.searchParams.get("relPath");
        const pathParam = url.searchParams.get("path");
        if (
          !relParam &&
          pathParam &&
          activeLiveTts &&
          !activeLiveTts.disposed &&
          path.resolve(pathParam) === path.resolve(activeLiveTts.virtualFilePath)
        ) {
          const syntheticPeaks = Array.from({ length: 96 }, (_, i) =>
            Number((0.22 + 0.52 * Math.abs(Math.sin(i * 0.43 + 0.7))).toFixed(3))
          );
          return Response.json({
            path: activeLiveTts.virtualFilePath,
            peaks: syntheticPeaks,
          });
        }
        const resolvedPath = resolveAudioPath({
          relPath: relParam,
          filePath: pathParam,
          allowTempTts: true,
        });
        if (!resolvedPath) {
          return Response.json({ error: "缺少文件路径参数" }, { status: 400 });
        }
        const peaks = await computeWaveform(resolvedPath);
        const resolvedRoot = path.resolve(state.directory);
        return Response.json({
          path: resolvedPath,
          relPath: isSubPath(resolvedPath, resolvedRoot)
            ? toPosixRelPath(resolvedRoot, resolvedPath)
            : undefined,
          peaks,
        });
      }

      if (pathname === "/api/status" && req.method === "GET") {
        updateDerivedFields();
        return Response.json(state);
      }

      if (pathname === "/api/events" && req.method === "GET") {
        let ctrlRef: ReadableStreamDefaultController<Uint8Array> | null = null;
        let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            ctrlRef = controller;
            sseClients.add(controller);
            updateDerivedFields();
            controller.enqueue(textEncoder.encode(`data: ${JSON.stringify(state)}\n\n`));
            keepaliveTimer = setInterval(() => {
              try {
                controller.enqueue(textEncoder.encode(": ping\n\n"));
              } catch {
                if (keepaliveTimer) clearInterval(keepaliveTimer);
                sseClients.delete(controller);
              }
            }, 15000);
          },
          cancel() {
            if (keepaliveTimer) clearInterval(keepaliveTimer);
            if (ctrlRef) sseClients.delete(ctrlRef);
          },
        });
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        });
      }

      if (pathname === "/api/queue/play" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          items?: QueueInputRef[];
          relPaths?: string[];
          filePaths?: string[];
          startIndex?: number;
          seekSec?: number;
          speed?: number;
          volumePct?: number;
          mode?: PlayMode;
          silencePad?: boolean;
          acousticPreset?: AcousticPreset;
          deviceUid?: string;
          monitorEnabled?: boolean;
          monitorUid?: string;
        };

        const queueItems = await resolveQueuePayloadItems(body);
        if (queueItems.length === 0) {
          throw new HttpError(400, "请至少勾选 1 个要推流的音频文件");
        }

        const result = await withOpLock(async () => {
          if (typeof body.speed === "number") state.speed = Math.max(0.25, Math.min(4.0, body.speed));
          if (typeof body.volumePct === "number") state.volumePct = Math.max(0, Math.min(200, body.volumePct));
          if (body.mode === "oneshot" || body.mode === "loop") state.mode = body.mode;
          if (typeof body.silencePad === "boolean") state.silencePad = body.silencePad;
          const nextAcoustic = normalizeAcousticPreset(body.acousticPreset);
          if (nextAcoustic) state.acousticPreset = nextAcoustic;
          if (typeof body.deviceUid === "string" && body.deviceUid) state.deviceUid = body.deviceUid;
          if (typeof body.monitorEnabled === "boolean") state.monitorEnabled = body.monitorEnabled;
          if (typeof body.monitorUid === "string") state.monitorUid = body.monitorUid;

          const startIdx = Math.max(
            0,
            Math.min(queueItems.length - 1, Math.floor(Number(body.startIndex ?? 0) || 0))
          );
          const startSeek =
            typeof body.seekSec === "number" && Number.isFinite(body.seekSec)
              ? Math.max(0, body.seekSec)
              : 0;

          state.queue = queueItems;
          state.queueIndex = startIdx;
          state.queueLoopCount = 0;

          addLog(
            "info",
            `开始批量顺序推流 (共 ${queueItems.length} 个文件，从第 ${startIdx + 1} 首「${queueItems[startIdx].name}」起播)`
          );
          await startPipeline(queueItems[startIdx], startSeek);
          return state;
        });

        return Response.json(result);
      }

      if (pathname === "/api/queue/update" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          items?: QueueInputRef[];
          relPaths?: string[];
          filePaths?: string[];
        };

        const queueItems = await resolveQueuePayloadItems(body);

        const result = await withOpLock(async () => {
          if (queueItems.length === 0) {
            resetQueueState();
            broadcastState();
            return state;
          }

          const prevIndex = state.queueIndex;
          const curPath = state.currentFile?.path ?? "";
          const foundIdx = curPath ? queueItems.findIndex((f) => f.path === curPath) : -1;

          state.queue = queueItems;

          if (foundIdx !== -1) {
            state.queueIndex = foundIdx;
            broadcastState();
            return state;
          }

          const fallbackIdx = Math.max(
            0,
            Math.min(queueItems.length - 1, prevIndex >= 0 ? prevIndex : 0)
          );
          state.queueIndex = fallbackIdx;

          if (state.status === "playing") {
            addLog(
              "info",
              `当前曲目已移出队列，自动切至第 ${fallbackIdx + 1}/${queueItems.length} 首「${queueItems[fallbackIdx].name}」`
            );
            await startPipeline(queueItems[fallbackIdx], 0);
          } else {
            state.currentFile = queueItems[fallbackIdx];
            state.positionSec = 0;
            broadcastState();
          }
          return state;
        });

        return Response.json(result);
      }

      if (pathname === "/api/queue/jump" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          index?: number;
          delta?: number;
          autoPlay?: boolean;
        };

        const result = await withOpLock(async () => {
          const qLen = state.queue.length;
          if (qLen === 0) {
            throw new HttpError(400, "当前没有顺序播放队列");
          }

          let nextIdx: number;
          if (typeof body.index === "number" && Number.isFinite(body.index)) {
            nextIdx = Math.max(0, Math.min(qLen - 1, Math.floor(body.index)));
          } else if (typeof body.delta === "number" && Number.isFinite(body.delta)) {
            const baseIdx = state.queueIndex >= 0 ? state.queueIndex : 0;
            const raw = baseIdx + Math.trunc(body.delta);
            if (state.mode === "loop") {
              nextIdx = ((raw % qLen) + qLen) % qLen;
            } else {
              if (raw < 0) {
                throw new HttpError(400, "已经是队列第 1 首");
              }
              if (raw >= qLen) {
                throw new HttpError(400, "已经是队列最后一首");
              }
              nextIdx = raw;
            }
          } else {
            nextIdx = Math.max(0, state.queueIndex);
          }

          const targetFile = state.queue[nextIdx];
          if (!targetFile || !fs.existsSync(targetFile.path)) {
            throw new HttpError(404, `队列第 ${nextIdx + 1} 首文件不存在`);
          }

          state.queueIndex = nextIdx;
          if (body.autoPlay !== false) {
            await startPipeline(targetFile, 0);
          } else {
            await killActiveProcesses();
            state.currentFile = targetFile;
            state.positionSec = 0;
            if (state.status === "completed") {
              state.status = "idle";
            }
            broadcastState();
          }
          return state;
        });

        return Response.json(result);
      }

      if (pathname === "/api/queue/clear" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { stop?: boolean };

        const result = await withOpLock(async () => {
          const hadQueue = state.queue.length > 0;
          resetQueueState();
          if (body.stop) {
            await killActiveProcesses();
            state.status = "idle";
            state.phase = "idle";
            state.positionSec = 0;
            state.stats.playedFrames = 0;
            state.stats.enqueuedFrames = 0;
            state.stats.streamedWallSec = 0;
            addLog("info", "已停止并清空顺序播放队列");
          } else if (hadQueue) {
            addLog(
              "info",
              state.status === "playing"
                ? "已清空待播队列（当前文件继续单曲推流）"
                : "已清空顺序播放队列"
            );
          }
          broadcastState();
          return state;
        });

        return Response.json(result);
      }

      if (pathname === "/api/play" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          relPath?: string;
          filePath?: string;
          seekSec?: number;
          speed?: number;
          volumePct?: number;
          mode?: PlayMode;
          silencePad?: boolean;
          acousticPreset?: AcousticPreset;
          deviceUid?: string;
          monitorEnabled?: boolean;
          monitorUid?: string;
          fromStart?: boolean;
          singleOnly?: boolean;
        };

        const isTargetingActiveLiveTts =
          Boolean(activeLiveTts && !activeLiveTts.disposed) &&
          !body.relPath &&
          (!body.filePath ||
            path.resolve(body.filePath) === path.resolve(activeLiveTts!.virtualFilePath));

        if (isTargetingActiveLiveTts) {
          const result = await withOpLock(async () => {
            const session = activeLiveTts;
            if (!session || session.disposed || session.segments.length === 0) {
              throw new HttpError(400, "当前没有活跃的 TTS 分片会话");
            }
            if (typeof body.speed === "number") state.speed = Math.max(0.25, Math.min(4.0, body.speed));
            if (typeof body.volumePct === "number") state.volumePct = Math.max(0, Math.min(200, body.volumePct));
            if (body.mode === "oneshot" || body.mode === "loop") state.mode = body.mode;
            if (typeof body.silencePad === "boolean") state.silencePad = body.silencePad;
            const nextAcoustic = normalizeAcousticPreset(body.acousticPreset);
            if (nextAcoustic) state.acousticPreset = nextAcoustic;
            if (typeof body.deviceUid === "string" && body.deviceUid) state.deviceUid = body.deviceUid;
            if (typeof body.monitorEnabled === "boolean") state.monitorEnabled = body.monitorEnabled;
            if (typeof body.monitorUid === "string") state.monitorUid = body.monitorUid;

            if (typeof body.seekSec === "number" && Number.isFinite(body.seekSec) && !body.fromStart) {
              const clamped = Math.max(0, Math.min(state.durationSec, body.seekSec));
              let targetIdx = 0;
              let localOffset = 0;
              for (let i = 0; i < session.segments.length; i++) {
                const s = session.segments[i];
                if (clamped >= s.startSec) {
                  targetIdx = i;
                  localOffset = Math.max(0, Math.min(s.durationSec - 0.05, clamped - s.startSec));
                } else {
                  break;
                }
              }
              await startLiveTtsStream(session, targetIdx, localOffset);
            } else if (!body.fromStart && state.status === "paused") {
              await startLiveTtsStream(session, session.pausedSegIdx, session.pausedSegOffsetSec);
            } else {
              await startLiveTtsStream(session, 0, 0);
            }
            return state;
          });
          return Response.json(result);
        }

        const resolvedTargetPath = resolveAudioPath({
          relPath: body.relPath,
          filePath: body.filePath,
          allowTempTts: true,
        });

        const result = await withOpLock(async () => {
          if (typeof body.speed === "number") state.speed = Math.max(0.25, Math.min(4.0, body.speed));
          if (typeof body.volumePct === "number") state.volumePct = Math.max(0, Math.min(200, body.volumePct));
          if (body.mode === "oneshot" || body.mode === "loop") state.mode = body.mode;
          if (typeof body.silencePad === "boolean") state.silencePad = body.silencePad;
          const nextAcoustic = normalizeAcousticPreset(body.acousticPreset);
          if (nextAcoustic) state.acousticPreset = nextAcoustic;
          if (typeof body.deviceUid === "string" && body.deviceUid) state.deviceUid = body.deviceUid;
          if (typeof body.monitorEnabled === "boolean") state.monitorEnabled = body.monitorEnabled;
          if (typeof body.monitorUid === "string") state.monitorUid = body.monitorUid;

          let targetFile: AudioFileItem | null = null;
          if (resolvedTargetPath) {
            const cached = resolveFileInDirectory(resolvedTargetPath);
            targetFile =
              cached ?? (await probeAudioFile(resolvedTargetPath, fs.statSync(resolvedTargetPath)));
          } else {
            targetFile = state.currentFile;
          }

          if (!targetFile) {
            throw new HttpError(400, "请先选择一个音频文件");
          }

          if (body.singleOnly) {
            resetQueueState();
          } else if (state.queue.length > 0) {
            if (state.queue[state.queueIndex]?.path !== targetFile.path) {
              const foundIdx = state.queue.findIndex((f) => f.path === targetFile!.path);
              if (foundIdx !== -1) {
                state.queueIndex = foundIdx;
              } else {
                resetQueueState();
              }
            }
          }

          const startPos =
            typeof body.seekSec === "number"
              ? body.seekSec
              : body.fromStart
              ? 0
              : state.currentFile?.path === targetFile.path && state.status === "paused"
              ? state.positionSec
              : 0;

          await startPipeline(targetFile, startPos);
          return state;
        });
        return Response.json(result);
      }

      if (pathname === "/api/pause" && req.method === "POST") {
        const result = await withOpLock(async () => {
          if (state.status !== "playing") return state;
          const savedPos = state.positionSec;
          if (activeLiveTts && !activeLiveTts.disposed) {
            activeLiveTts.pausedSegIdx = Math.max(0, activeLiveTts.activeIndex);
            const curSeg = activeLiveTts.segments[activeLiveTts.pausedSegIdx];
            if (curSeg) {
              activeLiveTts.pausedSegOffsetSec = Math.max(
                0,
                Math.min(curSeg.durationSec - 0.05, activeLiveTts.activeSegProgress * curSeg.durationSec)
              );
            }
            for (let i = activeLiveTts.pausedSegIdx + 1; i < activeLiveTts.segments.length; i++) {
              activeLiveTts.segments[i].locked = false;
            }
            activeLiveTts.committedIndex = activeLiveTts.pausedSegIdx;
            recomputeLiveTimeline(activeLiveTts);
          }
          await killActiveProcesses();
          state.status = "paused";
          state.phase = "idle";
          state.positionSec = savedPos;
          addLog("info", `已暂停于 ${savedPos.toFixed(1)}s`);
          broadcastState();
          return state;
        });
        return Response.json(result);
      }

      if (pathname === "/api/resume" && req.method === "POST") {
        const result = await withOpLock(async () => {
          if (activeLiveTts && !activeLiveTts.disposed) {
            if (activeLiveTts.segments.length === 0) {
              throw new HttpError(400, "当前 TTS 会话没有可朗读的台词，请重新输入文本推流");
            }
            if (state.status === "completed") {
              await startLiveTtsStream(activeLiveTts, 0, 0);
            } else {
              await startLiveTtsStream(
                activeLiveTts,
                activeLiveTts.pausedSegIdx,
                activeLiveTts.pausedSegOffsetSec
              );
            }
            return state;
          }
          if (state.status === "completed" && state.queue.length > 0) {
            state.queueIndex = 0;
            state.queueLoopCount = 0;
            const firstFile = state.queue[0];
            await startPipeline(firstFile, 0);
            return state;
          }
          if (!state.currentFile) {
            throw new HttpError(400, "当前没有选中的音频文件");
          }
          const resumePos = state.status === "completed" ? 0 : state.positionSec;
          await startPipeline(state.currentFile, resumePos);
          return state;
        });
        return Response.json(result);
      }

      if (pathname === "/api/stop" && req.method === "POST") {
        const result = await withOpLock(async () => {
          await killActiveProcesses();
          state.status = "idle";
          state.phase = "idle";
          state.positionSec = 0;
          if (activeLiveTts && !activeLiveTts.disposed) {
            activeLiveTts.activeIndex = 0;
            activeLiveTts.activeSegProgress = 0;
            activeLiveTts.committedIndex = -1;
            activeLiveTts.pausedSegIdx = 0;
            activeLiveTts.pausedSegOffsetSec = 0;
            for (const s of activeLiveTts.segments) {
              s.locked = false;
              s.status = s.wavPath && s.isExactDuration ? "ready" : "pending";
            }
            recomputeLiveTimeline(activeLiveTts);
          } else if (state.queue.length > 0) {
            state.queueIndex = 0;
            state.currentFile = state.queue[0];
          }
          state.stats.playedFrames = 0;
          state.stats.enqueuedFrames = 0;
          state.stats.streamedWallSec = 0;
          addLog("info", "已停止推流");
          broadcastState();
          return state;
        });
        return Response.json(result);
      }

      if (pathname === "/api/seek" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          positionSec?: number;
          relPath?: string;
          filePath?: string;
        };
        const pos = Number(body.positionSec ?? 0);

        if (
          activeLiveTts &&
          !activeLiveTts.disposed &&
          !body.relPath &&
          (!body.filePath || body.filePath === activeLiveTts.virtualFilePath)
        ) {
          const result = await withOpLock(async () => {
            const session = activeLiveTts!;
            const clamped = Math.max(0, Math.min(state.durationSec, Number.isFinite(pos) ? pos : 0));
            let targetIdx = 0;
            let localOffset = 0;
            for (let i = 0; i < session.segments.length; i++) {
              const s = session.segments[i];
              if (clamped >= s.startSec) {
                targetIdx = i;
                localOffset = Math.max(0, Math.min(s.durationSec - 0.05, clamped - s.startSec));
              } else {
                break;
              }
            }
            if (state.status === "playing") {
              await startLiveTtsStream(session, targetIdx, localOffset);
            } else {
              session.activeIndex = targetIdx;
              session.activeSegProgress =
                session.segments[targetIdx]?.durationSec > 0
                  ? localOffset / session.segments[targetIdx].durationSec
                  : 0;
              session.pausedSegIdx = targetIdx;
              session.pausedSegOffsetSec = localOffset;
              state.positionSec = clamped;
              if (state.status === "completed") state.status = "paused";
              recomputeLiveTimeline(session);
              broadcastState();
            }
            return state;
          });
          return Response.json(result);
        }

        const resolvedTargetPath = resolveAudioPath({
          relPath: body.relPath,
          filePath: body.filePath,
          allowTempTts: true,
        });

        const result = await withOpLock(async () => {
          let targetFile = state.currentFile;
          if (resolvedTargetPath) {
            const cached = resolveFileInDirectory(resolvedTargetPath);
            targetFile =
              cached ?? (await probeAudioFile(resolvedTargetPath, fs.statSync(resolvedTargetPath)));
          }
          if (
            !targetFile ||
            (activeLiveTts && targetFile.path === activeLiveTts.virtualFilePath)
          ) {
            throw new HttpError(400, "当前没有选中的音频文件");
          }
          if (activeLiveTts) {
            disposeLiveTtsSession();
          }
          if (state.queue.length > 0 && state.queue[state.queueIndex]?.path !== targetFile.path) {
            const foundIdx = state.queue.findIndex((f) => f.path === targetFile!.path);
            if (foundIdx !== -1) {
              state.queueIndex = foundIdx;
            } else {
              resetQueueState();
            }
          }
          const clamped = Math.max(0, Math.min(targetFile.duration, Number.isFinite(pos) ? pos : 0));
          if (state.status === "playing") {
            await startPipeline(targetFile, clamped);
          } else {
            state.currentFile = targetFile;
            state.ttsTimeline = ttsTimelineCache.get(path.resolve(targetFile.path)) ?? null;
            state.positionSec = clamped;
            if (state.status === "completed") {
              state.status = "paused";
            }
            addLog("info", `定位到 ${clamped.toFixed(1)}s`);
            broadcastState();
          }
          return state;
        });
        return Response.json(result);
      }

      if (pathname === "/api/config" && req.method === "POST") {
        const body = (await req.json()) as {
          speed?: number;
          volumePct?: number;
          mode?: PlayMode;
          silencePad?: boolean;
          acousticPreset?: AcousticPreset;
          deviceUid?: string;
          monitorEnabled?: boolean;
          monitorUid?: string;
        };

        const result = await withOpLock(async () => {
          const wasPlaying = state.status === "playing";
          let needsRestart = false;

          if (typeof body.speed === "number") {
            const next = Math.max(0.25, Math.min(4.0, body.speed));
            if (next !== state.speed) {
              state.speed = next;
              needsRestart = true;
            }
          }
          if (typeof body.volumePct === "number") {
            const next = Math.max(0, Math.min(200, body.volumePct));
            if (next !== state.volumePct) {
              state.volumePct = next;
              needsRestart = true;
            }
          }
          if (body.mode === "oneshot" || body.mode === "loop") {
            if (body.mode !== state.mode) {
              state.mode = body.mode;
            }
          }
          if (typeof body.silencePad === "boolean" && body.silencePad !== state.silencePad) {
            state.silencePad = body.silencePad;
            if (!activeLiveTts) {
              needsRestart = true;
            }
          }
          const nextAcoustic = normalizeAcousticPreset(body.acousticPreset);
          if (nextAcoustic && nextAcoustic !== state.acousticPreset) {
            state.acousticPreset = nextAcoustic;
            needsRestart = true;
          }
          if (typeof body.deviceUid === "string" && body.deviceUid && body.deviceUid !== state.deviceUid) {
            state.deviceUid = body.deviceUid;
            state.deviceName = devicesCache.find((d) => d.uid === body.deviceUid)?.name ?? body.deviceUid;
            needsRestart = true;
          }
          if (typeof body.monitorEnabled === "boolean" && body.monitorEnabled !== state.monitorEnabled) {
            state.monitorEnabled = body.monitorEnabled;
            needsRestart = true;
          }
          if (typeof body.monitorUid === "string" && body.monitorUid !== state.monitorUid) {
            state.monitorUid = body.monitorUid;
            if (state.monitorEnabled) needsRestart = true;
          }

          if (wasPlaying && needsRestart && activeLiveTts && !activeLiveTts.disposed) {
            const curIdx = Math.max(0, activeLiveTts.activeIndex);
            const curSeg = activeLiveTts.segments[curIdx];
            const curOff = curSeg
              ? Math.max(0, Math.min(curSeg.durationSec - 0.05, activeLiveTts.activeSegProgress * curSeg.durationSec))
              : 0;
            await startLiveTtsStream(activeLiveTts, curIdx, curOff);
          } else if (wasPlaying && needsRestart && state.currentFile) {
            await startPipeline(state.currentFile, state.positionSec);
          } else {
            broadcastState();
          }
          return state;
        });
        return Response.json(result);
      }

      return Response.json({ error: "Not Found" }, { status: 404 });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      const msg = err instanceof Error ? err.message : String(err);
      return Response.json({ error: msg }, { status });
    }
  },
});

async function shutdown() {
  await killActiveProcesses();
  disposeLiveTtsSession();
  cleanupTempDir(currentTempTtsDir);
  currentTempTtsDir = null;
  server.stop(true);
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.error("[virtual-mic-panel] unhandledRejection:", msg);
  addLog("warn", `后台任务异常已拦截: ${msg.slice(0, 180)}`);
  broadcastState();
});
process.on("uncaughtException", (err) => {
  console.error("[virtual-mic-panel] uncaughtException:", err);
  addLog("error", `服务运行时异常已拦截: ${err.message.slice(0, 180)}`);
  broadcastState();
});

console.log(
  `Virtual Mic Feeder Panel listening at http://${HOST}:${server.port} (local: http://127.0.0.1:${server.port})`
);
if (LAN_MODE_ENABLED) {
  for (const ip of getLanIpv4List()) {
    console.log(
      `[virtual-mic-panel] LAN Token URL: http://${ip}:${server.port}/?token=${encodeURIComponent(LAN_ACCESS_TOKEN)}`
    );
  }
}

if (IS_WIN && IS_COMPILED_BINARY && !process.argv.includes("--headless")) {
  openDesktopClientWindow(`http://127.0.0.1:${server.port}`);
}
