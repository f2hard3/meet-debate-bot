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

// Local RMS barge-in tuning (only active when halfDuplex === false, i.e., earphone mode)
const BARGE_IN_RMS_THRESHOLD = 750;
const BARGE_IN_CONSECUTIVE_FRAMES = 7; // 7 * 20ms = 140ms of continuous speech
const BARGE_IN_START_GRACE_MS = 300; // Ignore brief start-of-turn glitches
const SUPPRESS_FAILSAFE_MS = 2_500; // Max time to suppress trailing chunks of an interrupted turn

export class LocalDebateBridge {
  private readonly voiceClient: RealtimeVoiceClient;
  private readonly audioIO: LocalAudioIO;
  private readonly halfDuplex: boolean;
  private readonly onStatus: ((status: BridgeStatus) => void) | undefined;
  private readonly onLog: ((level: "info" | "warn" | "error", message: string) => void) | undefined;

  private isSpeaking = false;
  private serverTurnActive = false;
  private suppressCurrentTurnAudio = false;
  private suppressResetTimer: NodeJS.Timeout | null = null;
  private speakingStartedAt = 0;
  private lastPlaybackEndAt = 0;
  private consecutiveVoiceFrames = 0;
  private isStopped = false;
  private readonly echoTailMs = 250;

  constructor(options: LocalDebateBridgeOptions) {
    this.halfDuplex = options.halfDuplex ?? false;
    this.onStatus = options.onStatus;
    this.onLog = options.onLog;

    this.audioIO = new LocalAudioIO({
      inputDevice: options.inputDevice,
      outputDevice: options.outputDevice,
      onInputChunk: (pcm16kBase64, rms) => {
        if (this.isStopped) {
          return;
        }

        // In half-duplex mode, send digital silence while bot is audibly speaking (+ echo tail).
        if (
          this.halfDuplex &&
          (this.isSpeaking || Date.now() - this.lastPlaybackEndAt < this.echoTailMs)
        ) {
          this.consecutiveVoiceFrames = 0;
          this.voiceClient.sendAudio(SILENT_16K_20MS_BASE64);
          return;
        }

        // In full-duplex (earphone) mode, detect human speech locally to cut off queued audio instantly,
        // even after Gemini has already sent turnComplete for the current reply.
        if (!this.halfDuplex && this.isSpeaking) {
          const pastGrace = Date.now() - this.speakingStartedAt >= BARGE_IN_START_GRACE_MS;
          if (pastGrace && rms >= BARGE_IN_RMS_THRESHOLD) {
            this.consecutiveVoiceFrames += 1;
            if (this.consecutiveVoiceFrames >= BARGE_IN_CONSECUTIVE_FRAMES) {
              this.consecutiveVoiceFrames = 0;
              this.interruptPlayback("local voice detected");
            }
          } else {
            this.consecutiveVoiceFrames = 0;
          }
        } else {
          this.consecutiveVoiceFrames = 0;
        }

        this.voiceClient.sendAudio(pcm16kBase64);
      },
      onPlaybackDrain: () => {
        if (this.isStopped) {
          return;
        }
        if (this.isSpeaking) {
          this.isSpeaking = false;
          this.lastPlaybackEndAt = Date.now();
          this.consecutiveVoiceFrames = 0;
          this.onStatus?.("listening");
          this.log("info", "[bot] Done speaking (listening...)");
        }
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
        // Drop trailing chunks from a turn that was already interrupted locally or manually.
        if (this.suppressCurrentTurnAudio) {
          return;
        }

        this.serverTurnActive = true;
        if (!this.isSpeaking) {
          this.isSpeaking = true;
          this.speakingStartedAt = Date.now();
          this.consecutiveVoiceFrames = 0;
          this.onStatus?.("speaking");
          this.log("info", "[bot] Speaking...");
        }
        this.audioIO.writeOutput(pcm24k);
      },
      onTurnComplete: () => {
        this.serverTurnActive = false;
        this.clearSuppressState();
        // Let remaining buffered audio finish playing; onPlaybackDrain updates status to listening.
        this.audioIO.finishTurnOutput();
      },
      onInterrupted: () => {
        this.serverTurnActive = false;
        this.clearSuppressState();
        if (this.halfDuplex) {
          return;
        }
        this.interruptPlayback("Gemini interrupted");
      },
      onUserSpeechStart: () => {
        if (this.halfDuplex || !this.isSpeaking) {
          return;
        }
        this.interruptPlayback("Gemini voiceActivity");
      },
      onError: (error) => {
        this.log("error", `[voice] Error: ${error.message}`);
      },
      onClose: (code, reason) => {
        this.log(
          "warn",
          `[voice] Disconnected (code=${code}${reason ? `, reason=${reason}` : ""})`,
        );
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

  public interruptPlayback(reason = "interrupted"): boolean {
    if (this.isStopped) {
      return false;
    }

    const wasPlaying = this.isSpeaking || this.audioIO.isPlayingAudio();
    this.audioIO.interruptOutput();
    this.isSpeaking = false;
    this.lastPlaybackEndAt = Date.now();
    this.consecutiveVoiceFrames = 0;

    // If the server is still streaming chunks for this interrupted turn, suppress trailing chunks
    // until turnComplete/interrupted arrives (with a failsafe timeout).
    if (this.serverTurnActive) {
      this.suppressCurrentTurnAudio = true;
      if (this.suppressResetTimer) {
        clearTimeout(this.suppressResetTimer);
      }
      this.suppressResetTimer = setTimeout(() => {
        this.suppressCurrentTurnAudio = false;
        this.suppressResetTimer = null;
      }, SUPPRESS_FAILSAFE_MS);
    }

    if (wasPlaying) {
      this.onStatus?.("listening");
      this.log("info", `[bot] Stopped playback immediately (${reason})`);
    }
    return wasPlaying;
  }

  public stop(): void {
    if (this.isStopped) {
      return;
    }
    this.isStopped = true;
    this.clearSuppressState();
    this.audioIO.stop();
    this.voiceClient.close();
    this.onStatus?.("stopped");
  }

  private clearSuppressState(): void {
    this.suppressCurrentTurnAudio = false;
    if (this.suppressResetTimer) {
      clearTimeout(this.suppressResetTimer);
      this.suppressResetTimer = null;
    }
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
