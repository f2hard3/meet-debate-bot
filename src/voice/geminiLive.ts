import WebSocket, { type RawData } from "ws";
import type { RealtimeVoiceClient, RealtimeVoiceClientOptions } from "./types.js";

const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const SETUP_TIMEOUT_MS = 15_000;
const RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_ATTEMPTS = 5;

interface GeminiInlineData {
  mimeType?: string;
  data?: string;
}

interface GeminiPart {
  inlineData?: GeminiInlineData;
  text?: string;
}

interface GeminiServerMessage {
  setupComplete?: Record<string, unknown>;
  serverContent?: {
    modelTurn?: {
      parts?: GeminiPart[];
    };
    turnComplete?: boolean;
    interrupted?: boolean;
  };
  sessionResumptionUpdate?: {
    newHandle?: string;
    resumable?: boolean;
  };
  voiceActivity?: {
    type?: string;
    audioOffset?: string;
  };
  goAway?: {
    timeLeft?: string;
  };
}

export interface GeminiLiveClientOptions extends RealtimeVoiceClientOptions {
  apiKey: string;
  model: string;
  voiceName: string;
}

export class GeminiLiveClient implements RealtimeVoiceClient {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly voiceName: string;
  private readonly systemInstruction: string;
  private readonly callbacks: RealtimeVoiceClientOptions["callbacks"];

  private ws: WebSocket | null = null;
  private isReady = false;
  private isClosed = false;
  private isReconnecting = false;
  private reconnectAttempts = 0;
  private resumptionHandle: string | null = null;

  constructor(options: GeminiLiveClientOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.voiceName = options.voiceName;
    this.systemInstruction = options.systemInstruction;
    this.callbacks = options.callbacks;
  }

  public connect(): Promise<void> {
    if (this.ws) {
      return Promise.reject(new Error("GeminiLiveClient is already connected or connecting."));
    }

    this.isClosed = false;
    return this.openSocket();
  }

  public sendAudio(pcm16kBase64: string): void {
    if (!this.ws || !this.isReady || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    if (!pcm16kBase64) {
      return;
    }

    const payload = {
      realtimeInput: {
        audio: {
          mimeType: "audio/pcm;rate=16000",
          data: pcm16kBase64,
        },
      },
    };

    this.ws.send(JSON.stringify(payload));
  }

  public close(): void {
    this.isClosed = true;
    this.isReady = false;
    this.isReconnecting = false;

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(1000, "Session closed");
      }
    }
  }

  private openSocket(): Promise<void> {
    const url = `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(this.apiKey)}`;

    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const ws = new WebSocket(url);
      this.ws = ws;

      const setupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.close();
          reject(new Error(`Gemini Live setup timed out after ${SETUP_TIMEOUT_MS}ms.`));
        }
      }, SETUP_TIMEOUT_MS);

      const finishResolve = () => {
        if (!settled) {
          settled = true;
          clearTimeout(setupTimer);
          this.reconnectAttempts = 0;
          resolve();
        }
      };

      const finishReject = (error: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(setupTimer);
          reject(error);
        }
      };

      ws.on("open", () => {
        const modelPath = this.model.startsWith("models/")
          ? this.model
          : `models/${this.model}`;

        const generationConfig: Record<string, unknown> = {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: this.voiceName,
              },
            },
          },
        };

        // Only Gemini 2.5 native audio models support thinkingBudget: 0; Gemini 3.8/4 Live reject it.
        if (this.model.includes("2.5")) {
          generationConfig.thinkingConfig = {
            thinkingBudget: 0,
          };
        }

        const setupMessage = {
          setup: {
            model: modelPath,
            generationConfig,
            realtimeInputConfig: {
              automaticActivityDetection: {
                disabled: false,
                startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
                endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
                prefixPaddingMs: 20,
                silenceDurationMs: 200,
              },
            },
            contextWindowCompression: {
              slidingWindow: {},
            },
            sessionResumption: this.resumptionHandle
              ? { handle: this.resumptionHandle }
              : {},
            systemInstruction: {
              parts: [{ text: this.systemInstruction }],
            },
          },
        };

        ws.send(JSON.stringify(setupMessage));
      });

      ws.on("message", (raw: RawData) => {
        const message = this.parseMessage(raw);
        if (!message) {
          return;
        }

        if (message.setupComplete !== undefined) {
          this.isReady = true;
          finishResolve();
          return;
        }

        if (message.sessionResumptionUpdate) {
          const update = message.sessionResumptionUpdate;
          if (update.resumable && update.newHandle) {
            this.resumptionHandle = update.newHandle;
          }
        }

        if (message.goAway) {
          console.log(
            `[voice] Received GoAway (timeLeft=${message.goAway.timeLeft ?? "unknown"}) - resuming session seamlessly...`,
          );
          this.scheduleReconnect();
          return;
        }

        if (message.voiceActivity?.type === "ACTIVITY_START") {
          this.callbacks.onUserSpeechStart?.();
        }

        const serverContent = message.serverContent;
        if (!serverContent) {
          return;
        }

        if (serverContent.interrupted) {
          this.callbacks.onInterrupted();
        }

        const parts = serverContent.modelTurn?.parts;
        if (parts) {
          for (const part of parts) {
            const inlineData = part.inlineData;
            if (
              inlineData?.data &&
              inlineData.mimeType?.toLowerCase().startsWith("audio/pcm")
            ) {
              const pcmBuffer = Buffer.from(inlineData.data, "base64");
              if (pcmBuffer.length > 0) {
                this.callbacks.onAudioChunk(pcmBuffer);
              }
            }
          }
        }

        if (serverContent.turnComplete) {
          this.callbacks.onTurnComplete();
        }
      });

      ws.on("error", (error: Error) => {
        if (!settled) {
          finishReject(error);
        }
        this.callbacks.onError?.(error);
      });

      ws.on("close", (code: number, reasonBuffer: Buffer) => {
        clearTimeout(setupTimer);
        if (this.ws === ws) {
          this.ws = null;
          this.isReady = false;
        }
        const reason = reasonBuffer.toString("utf8");

        if (!settled) {
          finishReject(
            new Error(
              `Gemini Live WebSocket closed before setupComplete (code=${code}${reason ? `, reason=${reason}` : ""}).`,
            ),
          );
          return;
        }

        if (this.isClosed || this.isReconnecting) {
          return;
        }

        // Attempt automatic seamless resumption on unexpected drops if we have a handle.
        if (this.resumptionHandle && this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          console.log(
            `[voice] Connection closed unexpectedly (code=${code}${reason ? `, reason=${reason}` : ""}) - attempting session resumption...`,
          );
          this.scheduleReconnect();
          return;
        }

        this.callbacks.onClose?.(code, reason);
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.isClosed || this.isReconnecting) {
      return;
    }

    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.callbacks.onClose?.(1011, "Exceeded max session resumption attempts");
      return;
    }

    this.isReconnecting = true;
    this.isReady = false;
    this.reconnectAttempts += 1;

    const oldSocket = this.ws;
    this.ws = null;
    if (oldSocket && (oldSocket.readyState === WebSocket.OPEN || oldSocket.readyState === WebSocket.CONNECTING)) {
      oldSocket.close(1000, "Resuming session");
    }

    const attempt = this.reconnectAttempts;
    const delayMs = RECONNECT_DELAY_MS * attempt;

    setTimeout(() => {
      if (this.isClosed) {
        return;
      }

      void this.openSocket()
        .then(() => {
          this.isReconnecting = false;
          console.log(
            `[voice] Session resumed seamlessly (attempt ${attempt}, context preserved!)`,
          );
        })
        .catch((error: unknown) => {
          this.isReconnecting = false;
          const err = error instanceof Error ? error : new Error(String(error));
          this.callbacks.onError?.(
            new Error(`Session resumption failed (attempt ${attempt}): ${err.message}`),
          );
          if (attempt < MAX_RECONNECT_ATTEMPTS && !this.isClosed) {
            this.scheduleReconnect();
          } else {
            this.callbacks.onClose?.(1011, "Session resumption failed");
          }
        });
    }, delayMs);
  }

  private parseMessage(raw: RawData): GeminiServerMessage | null {
    try {
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString("utf8")
              : Buffer.from(raw).toString("utf8");

      return JSON.parse(text) as GeminiServerMessage;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.callbacks.onError?.(new Error(`Failed to parse Gemini Live message: ${err.message}`));
      return null;
    }
  }
}
