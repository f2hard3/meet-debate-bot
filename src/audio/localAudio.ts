import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface LocalAudioIOOptions {
  inputDevice: string;
  outputDevice: string;
  onInputChunk: (pcm16kBase64: string, rms: number) => void;
  onPlaybackDrain?: () => void;
  onError?: (error: Error) => void;
}

const DEVICE_SAMPLE_RATE = 48000;
const PLAYBACK_TICK_MS = 20;

// 20ms of 48kHz mono s16le = 960 samples * 2 bytes = 1920 bytes
// Downsamples cleanly 3:1 to 20ms of 16kHz mono s16le (320 samples = 640 bytes)
const CAPTURE_48K_FRAME_BYTES = (DEVICE_SAMPLE_RATE * 2 * PLAYBACK_TICK_MS) / 1000;

// 20ms of 48kHz mono s16le playback frame = 1920 bytes
const PLAYBACK_48K_FRAME_BYTES = (DEVICE_SAMPLE_RATE * 2 * PLAYBACK_TICK_MS) / 1000;
const SILENCE_48K_FRAME = Buffer.alloc(PLAYBACK_48K_FRAME_BYTES);
// 40ms prebuffer ONLY at the start of a new turn (never mid-turn!)
const PREBUFFER_48K_BYTES = PLAYBACK_48K_FRAME_BYTES * 2;

export class LocalAudioIO {
  private readonly inputDevice: string;
  private readonly outputDevice: string;
  private readonly onInputChunk: (pcm16kBase64: string, rms: number) => void;
  private readonly onPlaybackDrain: (() => void) | undefined;
  private readonly onError: ((error: Error) => void) | undefined;

  private captureProcess: ChildProcessWithoutNullStreams | null = null;
  private playbackProcess: ChildProcessWithoutNullStreams | null = null;
  private playbackTimer: NodeJS.Timeout | null = null;
  private nextTickAt = 0;

  private pendingCapture48k: Buffer = Buffer.alloc(0);
  private outputQueue48k: Buffer = Buffer.alloc(0);
  private lastOutputSample = 0;
  private isPrebuffering = true;
  private turnEnded = true;
  private drainNotified = true;
  private isStopped = false;

  constructor(options: LocalAudioIOOptions) {
    this.inputDevice = options.inputDevice;
    this.outputDevice = options.outputDevice;
    this.onInputChunk = options.onInputChunk;
    this.onPlaybackDrain = options.onPlaybackDrain;
    this.onError = options.onError;
  }

  public startCapture(): void {
    if (this.captureProcess || this.isStopped) {
      return;
    }

    // Start warm continuous playback immediately so first syllable never stutters.
    this.startPlayback();

    // Capture raw 48kHz directly from BlackHole (no sox `rate` effect buffering!).
    const args = [
      "-q",
      "--buffer",
      "1024",
      "-t",
      "coreaudio",
      this.inputDevice,
      "-t",
      "raw",
      "-r",
      String(DEVICE_SAMPLE_RATE),
      "-e",
      "signed-integer",
      "-b",
      "16",
      "-c",
      "1",
      "-L",
      "-",
    ];

    const proc = spawn("sox", args, { stdio: ["pipe", "pipe", "pipe"] });
    this.captureProcess = proc;

    proc.stdout.on("data", (chunk: Buffer) => {
      if (this.isStopped || chunk.length === 0) {
        return;
      }

      this.pendingCapture48k = Buffer.concat([this.pendingCapture48k, chunk]);
      while (this.pendingCapture48k.length >= CAPTURE_48K_FRAME_BYTES) {
        const frame48k = this.pendingCapture48k.subarray(0, CAPTURE_48K_FRAME_BYTES);
        this.pendingCapture48k = this.pendingCapture48k.subarray(CAPTURE_48K_FRAME_BYTES);
        const { pcm16k, rms } = downsample48kTo16kWithRms(frame48k);
        this.onInputChunk(pcm16k.toString("base64"), rms);
      }
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf8").trim();
      if (msg && !this.isStopped && !msg.includes("WARN")) {
        this.onError?.(new Error(`[sox:capture] ${msg}`));
      }
    });

    proc.on("error", (error: Error) => {
      this.onError?.(new Error(`Failed to start sox capture: ${error.message}`));
    });

    proc.on("close", (code: number | null) => {
      if (this.captureProcess === proc) {
        this.captureProcess = null;
      }
      if (!this.isStopped && code !== 0 && code !== null) {
        this.onError?.(
          new Error(
            `sox capture exited unexpectedly (code=${code}). Check that "${this.inputDevice}" exists in Audio MIDI Setup.`,
          ),
        );
      }
    });
  }

  public isPlayingAudio(): boolean {
    return !this.drainNotified || this.outputQueue48k.length > 0;
  }

  public writeOutput(pcm24k: Buffer): void {
    if (this.isStopped || pcm24k.length < 2) {
      return;
    }

    this.turnEnded = false;
    this.drainNotified = false;
    const pcm48k = this.upsample24kTo48k(pcm24k);
    this.outputQueue48k = Buffer.concat([this.outputQueue48k, pcm48k]);
    if (this.isPrebuffering && this.outputQueue48k.length >= PREBUFFER_48K_BYTES) {
      this.isPrebuffering = false;
    }
  }

  public finishTurnOutput(): void {
    this.turnEnded = true;
    if (this.outputQueue48k.length > 0) {
      this.isPrebuffering = false;
    } else {
      this.notifyDrainedIfNeeded();
    }
  }

  public interruptOutput(): void {
    this.outputQueue48k = Buffer.alloc(0);
    this.lastOutputSample = 0;
    this.isPrebuffering = true;
    this.turnEnded = true;
    this.drainNotified = true;
  }

  public stop(): void {
    this.isStopped = true;
    this.pendingCapture48k = Buffer.alloc(0);
    this.outputQueue48k = Buffer.alloc(0);
    this.lastOutputSample = 0;
    this.drainNotified = true;

    if (this.playbackTimer) {
      clearInterval(this.playbackTimer);
      this.playbackTimer = null;
    }

    if (this.captureProcess) {
      const proc = this.captureProcess;
      this.captureProcess = null;
      proc.kill("SIGTERM");
    }

    if (this.playbackProcess) {
      const proc = this.playbackProcess;
      this.playbackProcess = null;
      if (!proc.stdin.destroyed) {
        proc.stdin.end();
      }
      proc.kill("SIGTERM");
    }
  }

  private notifyDrainedIfNeeded(): void {
    this.isPrebuffering = true;
    this.lastOutputSample = 0;
    if (!this.drainNotified) {
      this.drainNotified = true;
      this.onPlaybackDrain?.();
    }
  }

  private startPlayback(): void {
    if (this.playbackProcess || this.isStopped) {
      return;
    }

    // Feed native 48kHz directly into BlackHole (no sox `rate` effect -> saves ~450ms latency!).
    const args = [
      "-q",
      "--buffer",
      "4096",
      "--ignore-length",
      "-t",
      "raw",
      "-r",
      String(DEVICE_SAMPLE_RATE),
      "-e",
      "signed-integer",
      "-b",
      "16",
      "-c",
      "1",
      "-L",
      "-",
      "-t",
      "coreaudio",
      this.outputDevice,
    ];

    const proc = spawn("sox", args, { stdio: ["pipe", "pipe", "pipe"] });
    this.playbackProcess = proc;
    // Prime pipe with 40ms of silence so sox initializes CoreAudio smoothly without adding extra FIFO lag.
    proc.stdin.write(Buffer.alloc(PLAYBACK_48K_FRAME_BYTES * 2));

    proc.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && !this.isStopped) {
        this.onError?.(new Error(`[sox:playback stdin] ${error.message}`));
      }
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf8").trim();
      if (msg && !this.isStopped && !msg.includes("WARN")) {
        this.onError?.(new Error(`[sox:playback] ${msg}`));
      }
    });

    proc.on("error", (error: Error) => {
      this.onError?.(new Error(`Failed to start sox playback: ${error.message}`));
    });

    proc.on("close", (code: number | null) => {
      if (this.playbackProcess === proc) {
        this.playbackProcess = null;
      }
      if (!this.isStopped) {
        this.onError?.(
          new Error(`[sox:playback] exited (code=${code ?? "null"}), restarting playback...`),
        );
        setTimeout(() => {
          if (!this.isStopped && !this.playbackProcess) {
            this.startPlayback();
          }
        }, 250);
      }
    });

    if (this.playbackTimer) {
      return;
    }

    // Drift-compensated pump: checks every 10ms and emits exact 20ms 48kHz frames on true wall-clock schedule.
    this.nextTickAt = performance.now();
    this.playbackTimer = setInterval(() => {
      if (this.isStopped) {
        return;
      }
      if (!this.playbackProcess) {
        this.startPlayback();
        return;
      }
      const stdin = this.playbackProcess.stdin;
      if (stdin.destroyed || !stdin.writable) {
        return;
      }
      // If sox ever stalls on CoreAudio (backpressure builds up), kill & restart it automatically.
      if (stdin.writableLength > 65_536) {
        const stalled = this.playbackProcess;
        this.playbackProcess = null;
        stalled.kill("SIGKILL");
        this.onError?.(new Error("[sox:playback] CoreAudio stalled, restarting playback..."));
        return;
      }

      const now = performance.now();
      let framesToWrite = 0;
      while (now >= this.nextTickAt && framesToWrite < 4) {
        this.nextTickAt += PLAYBACK_TICK_MS;
        framesToWrite += 1;
      }
      if (now - this.nextTickAt > 200) {
        this.nextTickAt = now;
      }

      for (let i = 0; i < framesToWrite; i += 1) {
        this.writeSingleFrame(stdin);
      }
    }, 10);
  }

  private writeSingleFrame(stdin: NodeJS.WritableStream): void {
    if (this.isPrebuffering || this.outputQueue48k.length === 0) {
      if (this.turnEnded && this.outputQueue48k.length === 0) {
        this.notifyDrainedIfNeeded();
      }
      stdin.write(SILENCE_48K_FRAME);
      return;
    }

    if (this.outputQueue48k.length >= PLAYBACK_48K_FRAME_BYTES) {
      const frame = this.outputQueue48k.subarray(0, PLAYBACK_48K_FRAME_BYTES);
      this.outputQueue48k = this.outputQueue48k.subarray(PLAYBACK_48K_FRAME_BYTES);
      stdin.write(frame);
      if (this.turnEnded && this.outputQueue48k.length === 0) {
        this.notifyDrainedIfNeeded();
      }
    } else {
      const padded = Buffer.alloc(PLAYBACK_48K_FRAME_BYTES);
      this.outputQueue48k.copy(padded, 0);
      this.outputQueue48k = Buffer.alloc(0);
      if (this.turnEnded) {
        this.notifyDrainedIfNeeded();
      }
      stdin.write(padded);
    }
  }

  // Phase-continuous 2x linear upsample (24kHz -> 48kHz) with zero chunk-boundary clicks.
  private upsample24kTo48k(pcm24k: Buffer): Buffer {
    const sampleCount = pcm24k.length >> 1;
    const out = Buffer.allocUnsafe(sampleCount * 4);
    let prev = this.lastOutputSample;

    for (let i = 0; i < sampleCount; i += 1) {
      const sample = pcm24k.readInt16LE(i * 2);
      out.writeInt16LE((prev + sample) >> 1, i * 4);
      out.writeInt16LE(sample, i * 4 + 2);
      prev = sample;
    }

    this.lastOutputSample = prev;
    return out;
  }
}

// 3-tap boxcar decimation (48kHz -> 16kHz) + RMS energy in a single pass.
function downsample48kTo16kWithRms(pcm48k: Buffer): { pcm16k: Buffer; rms: number } {
  const outSamples = Math.floor(pcm48k.length / 6);
  const pcm16k = Buffer.allocUnsafe(outSamples * 2);
  let sumSq = 0;

  for (let i = 0; i < outSamples; i += 1) {
    const offset = i * 6;
    const avg = Math.round(
      (pcm48k.readInt16LE(offset) +
        pcm48k.readInt16LE(offset + 2) +
        pcm48k.readInt16LE(offset + 4)) /
        3,
    );
    pcm16k.writeInt16LE(avg, i * 2);
    sumSq += avg * avg;
  }

  const rms = outSamples > 0 ? Math.sqrt(sumSq / outSamples) : 0;
  return { pcm16k, rms };
}
