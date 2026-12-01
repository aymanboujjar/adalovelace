# Ada Lovelace — Interactive 3D Voice Avatar

Talk to Ada Lovelace in real time. A realistic 3D Ada sits at her desk in a Victorian study, listens through your microphone (or your phone), and answers in her own voice with lip-synced speech.

## How it works

```
Browser (Next.js + React Three Fiber)
   │  3D scene, lip sync, camera views
   │  /api/livekit-token  → issues room token + dispatches the agent
   ▼
LiveKit Cloud  (real-time audio rooms)
   ▲
   │
Voice agent (Python, livekit-agents)
   speech-to-text → LLM (Ada persona) → text-to-speech
```

| Folder | What it is |
|---|---|
| `frontend/` | Next.js 14 app: 3D avatar scene, LiveKit client, token API, phone join QR |
| `livekit-voice-agent/` | Python worker: STT (ElevenLabs Scribe), LLM (OpenAI / Groq / Gemini), TTS (ElevenLabs or Gemini) |

## Features

- Realistic 3D avatar (physical skin, hair, eye and fabric materials) in a library scene
- Camera views: **Desk** (default), **Close-up**, **Portrait**, **The study** — with smooth transitions and a gentle push-in during conversation
- Lip sync driven by live transcription, with audio-frequency fallback
- Talk from your phone: scan the on-screen QR code; the avatar and voice stay on the main screen
- Ada persona kept in one place (`livekit-voice-agent/persona.py`)

## Requirements

- Node.js 18+
- Python 3.11 + [uv](https://docs.astral.sh/uv/)
- A [LiveKit Cloud](https://cloud.livekit.io) project
- API keys: ElevenLabs, OpenAI (optional: Groq, Google Gemini)

## Setup

### 1. Voice agent

```bash
cd livekit-voice-agent
cp .env.example .env.local   # fill in your keys
uv sync
uv run python agent.py dev
```

### 2. Frontend

```bash
cd frontend
cp .env.example .env.local   # LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET
npm install
npm run dev                  # http://localhost:3000
```

To join from a phone on the same Wi-Fi, use `npm run dev:lan` (HTTPS, required for the microphone) and scan the QR code.

## Environment variables

**Frontend (`frontend/.env.local`)**

| Variable | Purpose |
|---|---|
| `LIVEKIT_URL` / `NEXT_PUBLIC_LIVEKIT_URL` | Your LiveKit Cloud URL (`wss://…`) |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Used server-side to sign room tokens |
| `LIVEKIT_AGENT_NAME` | Must match the agent (default `default`) |
| `NEXT_PUBLIC_APP_URL`, `JOIN_QR_BASE_URL` | Public URL the phone QR code points to (production) |

**Agent (`livekit-voice-agent/.env.local`)** — see `.env.example` for the full list: `LIVEKIT_*`, `ELEVEN_API_KEY`, `OPENAI_API_KEY`, `LLM_PROVIDER`, `TTS_PROVIDER`, optional `GROQ_API_KEY` / `GOOGLE_API_KEY`.

Never commit `.env.local` files.

## Tests

```bash
cd frontend && npm test
cd livekit-voice-agent && uv run python -m unittest test_voice_config test_phone_flow
```

## Deployment

| Part | Recommended host |
|---|---|
| Frontend | Vercel (root directory: `frontend`) |
| Voice agent | LiveKit Cloud Agents (`lk agent create`), or any Docker host running `python agent.py start` |
| Real-time audio | LiveKit Cloud |

After deploying, set `NEXT_PUBLIC_APP_URL` and `JOIN_QR_BASE_URL` to the production domain so the phone QR code works over HTTPS.

## Author

Ayman Boujjar — [aymanboujjar.com](https://aymanboujjar.com)
