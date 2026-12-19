# meet-debate-bot

[English](README.md) | [한국어](README.ko.md) | [日本語](README.ja.md)

A **100% free, zero-server-cost** local AI voice panelist (**Alex**) for Google Meet English debate studies on macOS.
Join Google Meet alongside your AI panelist from the **same Mac**—no Recall.ai, no paid proxy, no tunneling (`ngrok`/`cloudflared`), powered by **Gemini Live API (Free Tier)** and **BlackHole** virtual audio.

---

## Architecture

```text
[Your Chrome - Your Account]
  - Mic:     Your headset / MacBook mic
  - Speaker: Your headset / MacBook speakers  (hears participants + Alex)

[Bot Chrome - Dedicated Profile (.bot-chrome-profile)]
  - Speaker: BlackHole 2ch   (Meeting participants + your voice -> Bot input)
  - Mic:     BlackHole 16ch  (Alex's voice -> Google Meet)
           │                           ▲
           ▼ (16kHz PCM capture)       │ (24kHz -> 48kHz drift-free PCM playback)
      [meet-debate-bot (sox + Node.js)]
           ▲                           │
           └──── Gemini Live API ──────┘
             (BidiGenerateContent WebSocket)
```

### Key Features
- **Zero Cost:** Uses Gemini Live API Free Tier + free open-source virtual audio (`BlackHole`) + `sox`.
- **Multi-party Turn-Taking:** Stays silent by default during group discussions and responds concisely (3–4 sentences) only when addressed by name (`Alex`) or directly asked for an opinion.
- **Web Dashboard (`http://localhost:3000`):** Paste today's debate topic and reference materials/articles, choose a Gemini voice, toggle Half-Duplex mode, monitor real-time status & logs (SSE), and open the dedicated bot Chrome window with one click.
- **Long Session Support:** Enables Gemini Live `contextWindowCompression` (`slidingWindow`) and automatic `sessionResumption` on `GoAway` / transient drops so 1+ hour study sessions stay connected with context preserved.
- **Drift-Compensated Low-Latency Audio:** Continuous 20ms-paced playback matched to BlackHole's 48kHz clock with instant barge-in (`interrupted`) support and optional `HALF_DUPLEX` mode for speakerphone echo protection.
- **Provider Abstraction:** `src/voice/types.ts` defines `RealtimeVoiceClient` so other realtime voice providers can be swapped in cleanly.

---

## Prerequisites (macOS)

1. **Node.js 20+** (ESM)
2. **Homebrew**, **SoX**, and **BlackHole (2ch + 16ch)**:
   ```bash
   brew install sox
   brew install --cask blackhole-2ch blackhole-16ch
   ```
   Refresh macOS CoreAudio once (no reboot needed) so `BlackHole 2ch` and `BlackHole 16ch` appear:
   ```bash
   sudo killall coreaudiod
   ```
3. **Google AI Studio API Key (Free Tier):**
   - Go to [Google AI Studio](https://aistudio.google.com) → **API keys** → **Create API key** (in a new Free Tier project with no billing attached).

---

## Quick Start

```bash
npm install
cp .env.example .env
# Paste your GEMINI_API_KEY into .env
```

### Option 1: Web Dashboard (Recommended)
```bash
npm run ui
```
Open **http://localhost:3000** in your browser:
1. Enter your **Google Meet URL** (open room).
2. Enter **today's debate topic** and optional **reference materials**.
3. Click **Start & Open Meet Window** (launches a normal Chrome window with a dedicated `.bot-chrome-profile`).
4. **First time only** in the bot Chrome window:
   - Click **Allow microphone and camera** → choose *Allow while visiting the site*.
   - Set **Microphone:** `BlackHole 16ch`, **Speaker:** `BlackHole 2ch`, **Studio sound:** `OFF`, **Camera:** `OFF`.
   - Join as guest (e.g., `Alex`) or sign in with a bot Google account.
   - Chrome remembers these audio settings in `.bot-chrome-profile` for future sessions.
5. Join the same Meet from your normal Chrome window and say:
   > *"Hey Alex, what do you think about today's topic?"*

### Option 2: CLI Mode
```bash
npm run dev -- --topic "Should AI replace homework in schools?"
```

### Build & Typecheck
```bash
npm run typecheck
npm run build
npm run start:ui   # Production Web Dashboard
npm start          # Production CLI
```

---

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | Yes | - | Google AI Studio API key |
| `PORT` | No | `3000` | Web dashboard HTTP port |
| `GEMINI_MODEL` | No | `gemini-2.5-flash-native-audio-preview-12-2025` | Gemini Live model ID |
| `GEMINI_VOICE_NAME` | No | `Puck` | Voice preset (`Puck`, `Charon`, `Kore`, `Fenrir`, `Aoede`) |
| `BOT_NAME` | No | `Alex` | Panelist wake name |
| `DEBATE_TOPIC` | No | - | Default debate topic |
| `INPUT_DEVICE` | No | `BlackHole 2ch` | Virtual device receiving Meet audio (Bot Chrome Speaker) |
| `OUTPUT_DEVICE` | No | `BlackHole 16ch` | Virtual device sending Alex's voice (Bot Chrome Mic) |
| `HALF_DUPLEX` | No | `false` | Set `true` when using speakers (prevents echo); `false` with earphones |

---

## Project Structure

```text
meet-debate-bot/
├── public/
│   └── index.html           # Web dashboard UI (topic, materials, SSE logs)
├── src/
│   ├── config.ts            # Zod environment validation
│   ├── index.ts             # CLI entrypoint
│   ├── server.ts            # node:http dashboard & SSE server
│   ├── audio/
│   │   └── localAudio.ts    # Drift-compensated SoX CoreAudio capture/playback
│   ├── bridge/
│   │   └── localBridge.ts   # LocalAudioIO <-> RealtimeVoiceClient bridge
│   ├── meet/
│   │   └── guestBrowser.ts  # Dedicated Chrome profile launcher
│   ├── prompts/
│   │   └── debatePanel.ts   # Multi-party debate panelist prompt builder
│   └── voice/
│       ├── types.ts         # RealtimeVoiceClient interface
│       └── geminiLive.ts    # Gemini Live API WebSocket client (compression + resumption)
├── .env.example
├── package.json
└── tsconfig.json
```
