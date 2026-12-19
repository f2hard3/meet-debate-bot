# meet-debate-bot

[English](README.md) | [한국어](README.ko.md) | [日本語](README.ja.md)

**Recall.ai·유료 서버·터널링(`ngrok`/`cloudflared`) 없이 완전 무료(0원)**로, 내 Mac 한 대에서 나도 참여하고 AI 영어 토론 패널(**Alex**)도 함께 Google Meet에 참가할 수 있는 실시간 음성 봇입니다.

---

## 아키텍처

```text
[내 Chrome - 내 계정]
  - 마이크: 내 실제 마이크 (이어폰/헤드셋 권장)
  - 스피커: 내 실제 이어폰/헤드셋  ← 다른 참가자 + 봇(Alex) 음성 청취

[봇 Chrome - 전용 프로필 (.bot-chrome-profile)]
  - 스피커: BlackHole 2ch   (Meet 참가자 + 내 목소리 → 봇 입력)
  - 마이크: BlackHole 16ch  (봇 Alex가 말하는 소리 → Meet 출력)
           │                           ▲
           ▼ (16kHz PCM 실시간 캡처)    │ (24kHz → 48kHz 드리프트 보정 실시간 재생)
      [meet-debate-bot (sox + Node.js)]
           ▲                           │
           └──── Gemini Live API ──────┘
             (BidiGenerateContent WebSocket)
```

### 주요 기능
- **완전 무료(0원):** Gemini Live API Free Tier + 오픈소스 가상 오디오(`BlackHole`) + `sox` 사용
- **다자간 토론 Turn-taking:** 기본은 침묵 상태로 대화 전체를 듣고 있다가, 봇 이름(`Alex`)을 부르거나 직접 의견을 물을 때만 3~4문장 이내로 자연스럽게 응답
- **웹 대시보드 (`http://localhost:3000`):** 오늘의 토론 주제와 참고 자료/기사 붙여넣기, 음성 선택, Half-Duplex 토글, 실시간 상태·로그(SSE) 확인 및 전용 Chrome 창 원클릭 실행
- **장시간 토론 지원:** Gemini Live의 `contextWindowCompression`(`slidingWindow`)과 `sessionResumption`(`GoAway`/끊김 자동 재연결)을 활성화해 1시간 이상 스터디도 컨텍스트를 유지하며 연결 유지
- **클럭 드리프트 보정 저지연 오디오:** `BlackHole`의 48kHz 클럭에 맞춘 20ms 연속 스트리밍, 즉각적인 끼어들기(`interrupted`) 처리, 스피커폰 사용자를 위한 `HALF_DUPLEX` 에코 방지 모드 지원
- **음성 엔진 추상화:** `src/voice/types.ts`의 `RealtimeVoiceClient` 인터페이스로 추후 다른 실시간 음성 모델로 교체 가능

---

## 사전 준비 (macOS)

1. **Node.js 20+** (ESM)
2. **Homebrew**, **SoX**, **BlackHole (2ch + 16ch)** 설치:
   ```bash
   brew install sox
   brew install --cask blackhole-2ch blackhole-16ch
   ```
   재부팅 없이 CoreAudio만 한 번 재시작해 장치를 인식시킵니다:
   ```bash
   sudo killall coreaudiod
   ```
3. **Google AI Studio 무료 API 키 발급:**
   - [Google AI Studio](https://aistudio.google.com) → **API keys** → **Create API key** (결제 계정 미연결 Free Tier 새 프로젝트)

---

## 빠른 시작

```bash
npm install
cp .env.example .env
# .env 파일의 GEMINI_API_KEY에 발급받은 키 입력
```

### 방법 1: 웹 대시보드 실행 (추천)
```bash
npm run ui
```
브라우저에서 **http://localhost:3000** 접속 후:
1. **Google Meet 주소**(오픈룸) 입력
2. **오늘의 토론 주제** 및 **참고 자료/핵심 논점**(선택) 입력
3. **`시작 & Meet 창 열기`** 클릭 (전용 프로필 `.bot-chrome-profile`로 일반 Chrome 창 실행)
4. **최초 1회만** 봇 Chrome 창에서 설정:
   - **`Allow microphone and camera`** → *사이트 방문 시 허용* 선택
   - **마이크:** `BlackHole 16ch`, **스피커:** `BlackHole 2ch`, **Studio sound:** `OFF`, **카메라:** `OFF`
   - 게스트(`Alex`) 또는 봇용 구글 계정으로 입장 (다음부터는 설정이 프로필에 저장됨)
5. 본인 Chrome 창에서도 같은 Meet에 입장해 말을 걸어보세요:
   > *"Hey Alex, what do you think about today's topic?"*

### 방법 2: CLI 모드 실행
```bash
npm run dev -- --topic "Should AI replace homework in schools?"
```

### 타입 체크 및 빌드
```bash
npm run typecheck
npm run build
npm run start:ui   # 프로덕션 웹 대시보드
npm start          # 프로덕션 CLI
```

---

## 환경변수

| 변수 | 필수 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | 필수 | - | Google AI Studio API 키 |
| `PORT` | 선택 | `3000` | 웹 대시보드 포트 |
| `GEMINI_MODEL` | 선택 | `gemini-2.5-flash-native-audio-preview-12-2025` | Gemini Live 모델 ID |
| `GEMINI_VOICE_NAME` | 선택 | `Puck` | 음성 프리셋 (`Puck`, `Charon`, `Kore`, `Fenrir`, `Aoede`) |
| `BOT_NAME` | 선택 | `Alex` | 토론 패널 호출명 |
| `DEBATE_TOPIC` | 선택 | - | 기본 토론 주제 |
| `INPUT_DEVICE` | 선택 | `BlackHole 2ch` | 봇이 듣는 가상 장치 (봇 Chrome 스피커) |
| `OUTPUT_DEVICE` | 선택 | `BlackHole 16ch` | 봇이 말하는 가상 장치 (봇 Chrome 마이크) |
| `HALF_DUPLEX` | 선택 | `false` | 스피커폰 사용 시 `true`(에코 방지), 이어폰 사용 시 `false` |

---

## 디렉토리 구조

```text
meet-debate-bot/
├── public/
│   └── index.html           # 웹 대시보드 UI (주제, 참고 자료, 실시간 SSE 로그)
├── src/
│   ├── config.ts            # Zod 환경변수 검증
│   ├── index.ts             # CLI 실행 엔트리
│   ├── server.ts            # node:http 대시보드 및 SSE 서버
│   ├── audio/
│   │   └── localAudio.ts    # 드리프트 보정 SoX CoreAudio 캡처/재생
│   ├── bridge/
│   │   └── localBridge.ts   # LocalAudioIO <-> RealtimeVoiceClient 브리지
│   ├── meet/
│   │   └── guestBrowser.ts  # 전용 Chrome 프로필 실행기
│   ├── prompts/
│   │   └── debatePanel.ts   # 영어 토론 패널 시스템 프롬프트 생성기
│   └── voice/
│       ├── types.ts         # RealtimeVoiceClient 인터페이스
│       └── geminiLive.ts    # Gemini Live API WebSocket 클라이언트 (압축 + 자동 재연결)
├── .env.example
├── package.json
└── tsconfig.json
```
