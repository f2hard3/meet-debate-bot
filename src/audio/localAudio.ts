import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface LocalAudioIOOptions {
  inputDevice: string;
  outputDevice: string;
  onInputChunk: (pcm16kBase64: string) => void;
  onError?: (error: Error) => void;
}

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
// 20ms chunk of 16kHz mono s16le PCM = 320 samples * 2 bytes = 640 bytes
const INPUT_CHUNK_BYTES = (INPUT_SAMPLE_RATE * 2) / 50;

// Drift-compensated 20ms frames at 24kHz mono s16le = 480 samples * 2 bytes = 960 bytes
const PLAYBACK_TICK_MS = 20;
const PLAYBACK_FRAME_BYTES = (OUTPUT_SAMPLE_RATE * 2 * PLAYBACK_TICK_MS) / 1000;
const SILENCE_FRAME = Buffer.alloc(PLAYBACK_FRAME_BYTES);
// 40ms prebuffer ONLY at the start of a new turn (snappy start with drift-free clock)
const PREBUFFER_BYTES = PLAYBACK_FRAME_BYTES * 2;

export class LocalAudioIO {
  private readonly inputDevice: string;
  private readonly outputDevice: string;
  private readonly onInputChunk: (pcm16kBase64: string) => void;
  private readonly onError: ((error: Error) => void) | undefined;

  private captureProcess: ChildProcessWithoutNullStreams | null = null;
  private playbackProcess: ChildProcessWithoutNullStreams | null = null;
  private playbackTimer: NodeJS.Timeout | null = null;
  private nextTickAt = 0;

  private pendingInput: Buffer = Buffer.alloc(0);
  private outputQueue: Buffer = Buffer.alloc(0);
  private isPrebuffering = true;
  private turnEnded = false;
  private isStopped = false;

  constructor(options: LocalAudioIOOptions) {
    this.inputDevice = options.inputDevice;
    this.outputDevice = options.outputDevice;
    this.onInputChunk = options.onInputChunk;
    this.onError = options.onError;
  }

  public startCapture(): void {
    if (this.captureProcess || this.isStopped) {
      return;
    }

    // Start warm continuous playback immediately so first syllable never stutters.
    this.startPlayback();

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
      String(INPUT_SAMPLE_RATE),
      "-e",
      "signed-integer",
      "-b",
      "16",
      "-c",
      "1",
      "-L",
      "-",
      "rate",
      "-l",
      String(INPUT_SAMPLE_RATE),
    ];

    const proc = spawn("sox", args, { stdio: ["pipe", "pipe", "pipe"] });
    this.captureProcess = proc;

    proc.stdout.on("data", (chunk: Buffer) => {
      if (this.isStopped || chunk.length === 0) {
        return;
      }

      this.pendingInput = Buffer.concat([this.pendingInput, chunk]);
      while (this.pendingInput.length >= INPUT_CHUNK_BYTES) {
        const frame = this.pendingInput.subarray(0, INPUT_CHUNK_BYTES);
        this.pendingInput = this.pendingInput.subarray(INPUT_CHUNK_BYTES);
        this.onInputChunk(frame.toString("base64"));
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

  public writeOutput(pcm24k: Buffer): void {
    if (this.isStopped || pcm24k.length === 0) {
      return;
    }

    this.turnEnded = false;
    this.outputQueue = Buffer.concat([this.outputQueue, pcm24k]);
    if (this.isPrebuffering && this.outputQueue.length >= PREBUFFER_BYTES) {
      this.isPrebuffering = false;
    }
  }

  public finishTurnOutput(): void {
    this.turnEnded = true;
    if (this.outputQueue.length > 0) {
      this.isPrebuffering = false;
    } else {
      this.isPrebuffering = true;
    }
  }

  public interruptOutput(): void {
    this.outputQueue = Buffer.alloc(0);
    this.isPrebuffering = true;
    this.turnEnded = true;
  }

  public stop(): void {
    this.isStopped = true;
    this.pendingInput = Buffer.alloc(0);
    this.outputQueue = Buffer.alloc(0);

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

  private startPlayback(): void {
    if (this.playbackProcess || this.isStopped) {
      return;
    }

    // Use --ignore-length + prime stdin with silence so sox never treats an early short pipe read as EOF.
    const args = [
      "-q",
      "--buffer",
      "8192",
      "--ignore-length",
      "-t",
      "raw",
      "-r",
      String(OUTPUT_SAMPLE_RATE),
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
      "rate",
      "-l",
      "48000",
    ];

    const proc = spawn("sox", args, { stdio: ["pipe", "pipe", "pipe"] });
    this.playbackProcess = proc;
    // Prime pipe with 160ms of silence so sox initializes CoreAudio smoothly without premature EOF.
    proc.stdin.write(Buffer.alloc(PLAYBACK_FRAME_BYTES * 8));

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

    // Drift-compensated pump: checks every 10ms and emits exact 20ms frames on true wall-clock schedule.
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
      // Cap catch-up to 4 frames (80ms) if the event loop paused briefly.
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
    if (this.isPrebuffering || this.outputQueue.length === 0) {
      if (this.turnEnded && this.outputQueue.length === 0) {
        this.isPrebuffering = true;
      }
      stdin.write(SILENCE_FRAME);
      return;
    }

    if (this.outputQueue.length >= PLAYBACK_FRAME_BYTES) {
      const frame = this.outputQueue.subarray(0, PLAYBACK_FRAME_BYTES);
      this.outputQueue = this.outputQueue.subarray(PLAYBACK_FRAME_BYTES);
      stdin.write(frame);
      if (this.turnEnded && this.outputQueue.length === 0) {
        this.isPrebuffering = true;
      }
    } else {
      const padded = Buffer.alloc(PLAYBACK_FRAME_BYTES);
      this.outputQueue.copy(padded, 0);
      this.outputQueue = Buffer.alloc(0);
      if (this.turnEnded) {
        this.isPrebuffering = true;
      }
      stdin.write(padded);
    }
  }
}
