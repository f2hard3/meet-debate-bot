# meet-debate-bot

[English](README.md) | [한국어](README.ko.md) | [日本語](README.ja.md)

**Recall.ai・有料サーバー・トンネリング(`ngrok`/`cloudflared`)不要の完全無料（0円）**で、1台のMacから自分とAIディベートパネリスト（**Alex**）の両方がGoogle Meetの英語ディベート勉強会に参加できるリアルタイム音声ボットです。

---

## アーキテクチャ

```text
[自分のChrome - 自分のアカウント]
  - マイク:     自分のヘッドセット / MacBookマイク
  - スピーカー: 自分のヘッドセット / スピーカー（参加者 + Alexの音声を聴取）

[ボット用Chrome - 専用プロファイル (.bot-chrome-profile)]
  - スピーカー: BlackHole 2ch   (Meet参加者 + 自分の声 → ボット入力)
  - マイク:     BlackHole 16ch  (Alexの音声 → Google Meetへ出力)
           │                           ▲
           ▼ (16kHz PCM リアルタイム取得) │ (24kHz → 48kHz ドリフト補正リアルタイム再生)
      [meet-debate-bot (sox + Node.js)]
           ▲                           │
           └──── Gemini Live API ──────┘
             (BidiGenerateContent WebSocket)
```

### 主な機能
- **完全無料（0円）:** Gemini Live API Free Tier + オープンソース仮想オーディオ（`BlackHole`）+ `sox` を使用
- **複数人ディベート向けターンテイキング:** 通常は沈黙して全員の議論を聞き、名前（`Alex`）を呼ばれたときや直接意見を求められたときのみ3〜4文以内で簡潔に回答
- **Webダッシュボード（`http://localhost:3000`）:** 今日のディベートテーマや参考資料・記事を貼り付け、音声プリセット選択、Half-Duplex切り替え、リアルタイム状態・ログ（SSE）表示、専用Chromeウィンドウの起動をワンクリックで操作
- **長時間セッション対応:** Gemini Liveの `contextWindowCompression`（`slidingWindow`）と `sessionResumption`（`GoAway`・切断時の自動再接続）を有効化し、1時間以上の勉強会でも文脈を保持したまま継続可能
- **ドリフト補正・低遅延オーディオ:** `BlackHole` の48kHzクロックに合わせた20ms連続ストリーミング、割り込み（`interrupted`）時の即時停止、スピーカーフォン利用時のエコー防止 `HALF_DUPLEX` モードに対応
- **音声プロバイダー抽象化:** `src/voice/types.ts` の `RealtimeVoiceClient` インターフェースにより、将来的に他のリアルタイム音声APIへ差し替え可能

---

## 事前準備（macOS）

1. **Node.js 20+**（ESM）
2. **Homebrew**、**SoX**、**BlackHole（2ch + 16ch）** のインストール:
   ```bash
   brew install sox
   brew install --cask blackhole-2ch blackhole-16ch
   ```
   再起動不要でCoreAudioのみ再読み込みし、仮想デバイスを認識させます:
   ```bash
   sudo killall coreaudiod
   ```
3. **Google AI Studio APIキー取得（Free Tier）:**
   - [Google AI Studio](https://aistudio.google.com) → **API keys** → **Create API key**（課金未設定のFree Tier新規プロジェクト）

---

## クイックスタート

```bash
npm install
cp .env.example .env
# .env の GEMINI_API_KEY に取得したキーを貼り付け
```

### 方法1: Webダッシュボード（推奨）
```bash
npm run ui
```
ブラウザで **http://localhost:3000** を開きます:
1. **Google Meet URL**（オープンルーム）を入力
2. **今日のディベートテーマ** と **参考資料**（任意）を入力
3. **開始 & Meetウィンドウを開く** をクリック（専用プロファイル `.bot-chrome-profile` で通常のChromeが起動）
4. **初回のみ** ボット用Chromeウィンドウで設定:
   - **マイクとカメラを許可** → *サイトへのアクセス時に許可* を選択
   - **マイク:** `BlackHole 16ch`、**スピーカー:** `BlackHole 2ch`、**Studio sound:** `OFF`、**カメラ:** `OFF`
   - ゲスト（`Alex`）またはボット用Googleアカウントで参加（設定はプロファイルに自動保存されます）
5. 自分のChromeからも同じMeetに参加して話しかけてみてください:
   > *"Hey Alex, what do you think about today's topic?"*

### 方法2: CLIモード
```bash
npm run dev -- --topic "Should AI replace homework in schools?"
```

### 型チェック・ビルド
```bash
npm run typecheck
npm run build
npm run start:ui   # 本番Webダッシュボード
npm start          # 本番CLI
```

---

## 環境変数

| 変数 | 必須 | デフォルト | 説明 |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | 必須 | - | Google AI Studio APIキー |
| `PORT` | 任意 | `3000` | Webダッシュボードのポート番号 |
| `GEMINI_MODEL` | 任意 | `gemini-2.5-flash-native-audio-preview-12-2025` | Gemini LiveモデルID |
| `GEMINI_VOICE_NAME` | 任意 | `Puck` | 音声プリセット（`Puck`, `Charon`, `Kore`, `Fenrir`, `Aoede`） |
| `BOT_NAME` | 任意 | `Alex` | パネリストの呼びかけ名 |
| `DEBATE_TOPIC` | 任意 | - | デフォルトのディベートテーマ |
| `INPUT_DEVICE` | 任意 | `BlackHole 2ch` | Meetの音声を受け取る仮想デバイス（ボットChromeスピーカー） |
| `OUTPUT_DEVICE` | 任意 | `BlackHole 16ch` | Alexの音声を送る仮想デバイス（ボットChromeマイク） |
| `HALF_DUPLEX` | 任意 | `false` | スピーカー使用時は `true`（エコー防止）、イヤホン使用時は `false` |

---

## ディレクトリ構成

```text
meet-debate-bot/
├── public/
│   └── index.html           # WebダッシュボードUI（テーマ、参考資料、SSEログ）
├── src/
│   ├── config.ts            # Zodによる環境変数バリデーション
│   ├── index.ts             # CLIエントリーポイント
│   ├── server.ts            # node:http ダッシュボード & SSEサーバー
│   ├── audio/
│   │   └── localAudio.ts    # ドリフト補正 SoX CoreAudio キャプチャ/再生
│   ├── bridge/
│   │   └── localBridge.ts   # LocalAudioIO <-> RealtimeVoiceClient ブリッジ
│   ├── meet/
│   │   └── guestBrowser.ts  # 専用Chromeプロファイルランチャー
│   ├── prompts/
│   │   └── debatePanel.ts   # 英語ディベートパネリスト用プロンプト生成
│   └── voice/
│       ├── types.ts         # RealtimeVoiceClient インターフェース
│       └── geminiLive.ts    # Gemini Live API WebSocketクライアント（圧縮 + 自動再接続）
├── .env.example
├── package.json
└── tsconfig.json
```
