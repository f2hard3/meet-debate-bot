export interface RealtimeVoiceCallbacks {
  onAudioChunk: (pcm24k: Buffer) => void;
  onTurnComplete: () => void;
  onInterrupted: () => void;
  onUserSpeechStart?: () => void;
  onError?: (error: Error) => void;
  onClose?: (code: number, reason: string) => void;
}

export interface RealtimeVoiceClientOptions {
  systemInstruction: string;
  callbacks: RealtimeVoiceCallbacks;
}

export interface RealtimeVoiceClient {
  connect(): Promise<void>;
  sendAudio(pcm16kBase64: string): void;
  close(): void;
}
