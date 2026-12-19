import { LocalAudioIO } from "../audio/localAudio.js";
import type { RealtimeVoiceCallbacks, RealtimeVoiceClient } from "../voice/types.js";

export type BridgeStatus = "idle" | "connecting" | "listening" | "speaking" | "stopped" | "error";

export interface LocalDebateBridgeOptions {
  inputDevice: string;
  outputDevice: string;
  halfDuplex?: boolean;
  createVoiceClient: (callbacks: RealtimeVoiceCallbacks) => RealtimeVoiceClient;
  onStatus?: (status: BridgeStatus) => void;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

function ts(): string {
  return new Date().toISOString().slice(11, 23);
}

const SILENT_16K_20MS_BASE64 = Buffer.alloc(640).toString("base64");

export class LocalDebateBridge {
  private readonly voiceClient: RealtimeVoiceClient;
  private readonly audioIO: LocalAudioIO;
  private readonly halfDuplex: boolean;
  private readonly onStatus: ((status: BridgeStatus) => void) | undefined;
  private readonly onLog: ((level: "info" | "warn" | "error", message: string) => void) | undefined;

  private isSpeaking = false;
  private isStopped = false;
  private lastOutputAt = 0;
  private readonly echoTailMs = 250;

  constructor(options: LocalDebateBridgeOptions) {
    this.halfDuplex = options.halfDuplex ?? false;
    this.onStatus = options.onStatus;
    this.onLog = options.onLog;

    this.audioIO = new LocalAudioIO({
      inputDevice: options.inputDevice,
      outputDevice: options.outputDevice,
      onInputChunk: (pcm16kBase64) => {
        if (this.isStopped) {
          return;
        }
        // In half-duplex mode, send digital silence instead of dropping frames so Gemini VAD stays locked & snappy.
        if (this.halfDuplex && (this.isSpeaking || Date.now() - this.lastOutputAt < this.echoTailMs)) {
          this.voiceClient.sendAudio(SILENT_16K_20MS_BASE64);
          return;
        }
        this.voiceClient.sendAudio(pcm16kBase64);
      },
      onError: (error) => {
        this.log("error", `[audio] ${error.message}`);
      },
    });

    this.voiceClient = options.createVoiceClient({
      onAudioChunk: (pcm24k) => {
        if (this.isStopped) {
          return;
        }
        if (!this.isSpeaking) {
          this.isSpeaking = true;
          this.onStatus?.("speaking");
          this.log("info", `[bot] Speaking...`);
        }
        this.lastOutputAt = Date.now();
        this.audioIO.writeOutput(pcm24k);
      },
      onTurnComplete: () => {
        this.audioIO.finishTurnOutput();
        if (this.isSpeaking) {
          this.isSpeaking = false;
          this.lastOutputAt = Date.now();
          this.onStatus?.("listening");
          this.log("info", `[bot] Done speaking (listening...)`);
        }
      },
      onInterrupted: () => {
        if (this.halfDuplex) {
          return;
        }
        this.isSpeaking = false;
        this.audioIO.interruptOutput();
        this.onStatus?.("listening");
        this.log("info", `[bot] Interrupted - stopped playback immediately`);
      },
      onError: (error) => {
        this.log("error", `[voice] Error: ${error.message}`);
      },
      onClose: (code, reason) => {
        this.log("warn", `[voice] Disconnected (code=${code}${reason ? `, reason=${reason}` : ""})`);
        this.stop();
      },
    });
  }

  public async start(): Promise<void> {
    this.onStatus?.("connecting");
    await this.voiceClient.connect();
    this.log("info", "[voice] Gemini Live connected (setupComplete)");

    this.audioIO.startCapture();
    this.onStatus?.("listening");
    this.log("info", "[audio] Live bridge started.");
  }

  public stop(): void {
    if (this.isStopped) {
      return;
    }
    this.isStopped = true;
    this.audioIO.stop();
    this.voiceClient.close();
    this.onStatus?.("stopped");
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    const line = `[${ts()}] ${message}`;
    if (level === "error") {
      console.error(line);
    } else if (level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
    this.onLog?.(level, message);
  }
}
