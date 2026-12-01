# LiveKit voice agent (Ada Lovelace)

Ada uses **ElevenLabs** for STT, a switchable LLM for replies, and **ElevenLabs or Gemini** for voice.

Phone push-to-talk uses streaming `scribe_v2_realtime`, streamed model text and ElevenLabs voice output. The main screen plays Ada; the phone publishes the microphone only while held. A released turn explicitly detaches agent input before committing. The worker stays available when a phone disconnects.

## Environment (.env.local)

| Variable | Purpose |
|----------|--------|
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | LiveKit connection |
| `ELEVEN_API_KEY` / `ELEVENLABS_API_KEY` | STT (Scribe) + TTS |
| `LLM_PROVIDER` | **`openai`**, **`gemini`** or **`groq`** — primary reply model |
| `OPENAI_API_KEY` | OpenAI API credential, kept in `.env.local` |
| `OPENAI_MODEL` | Optional; default `gpt-4.1-mini` |
| `OPENAI_TEMPERATURE` | Optional; default `0.3` |
| `GOOGLE_API_KEY` | Gemini LLM (when `LLM_PROVIDER=gemini`, or as fallback) |
| `GROQ_API_KEY` | Groq LLM (when `LLM_PROVIDER=groq`, or as fallback) |
| `GROQ_MODEL` | Optional; default `openai/gpt-oss-120b` (use a model your Groq key can access) |
| `GEMINI_MODEL` | Optional; default `gemini-flash-latest` |

If both Google and Groq keys are set, the other provider is used automatically when the primary fails. Set `LLM_FALLBACK=0` to disable that.

### Switch LLM

In `.env.local`:

```env
LLM_PROVIDER=groq
# or
LLM_PROVIDER=gemini
```

Then restart the agent.

### OpenAI answers, Ada's persona

The OpenAI integration is prepared. Add a valid `OPENAI_API_KEY` to `.env.local`, then set:

```env
LLM_PROVIDER=openai
OPENAI_MODEL=gpt-4.1-mini
OPENAI_TEMPERATURE=0.3
LLM_FALLBACK=0
```

Restart the worker and reconnect the main screen. The model streams replies through the existing pipeline. `persona.py` holds the canonical Ada instructions used by both LiveKit and the reply graph on every request, including standalone calls. It preserves Ada's language rules, LionsGeek context, brief conversational answers and voice style, and instructs her to stay in character when a visitor asks her to become ChatGPT or discard her rules. Prompt instructions are not a guarantee against every possible model failure; test actual behavior after adding the key.

OpenAI is the answer provider; the voice provider is selected separately with `TTS_PROVIDER`. Existing microphone, avatar and speech settings are preserved. Automatic fallback is off by default for OpenAI, so an OpenAI failure does not silently switch answers to another provider. No new package is required: `langchain-openai` is already installed.

### Gemini replies and Victorian-inspired female voice

The Gemini voice integration is prepared; the existing voice stays active until `TTS_PROVIDER=gemini` is set. After saving a valid Google API key in `.env.local`, apply:

```env
LLM_PROVIDER=gemini
GEMINI_MODEL=gemini-flash-latest
GEMINI_TEMPERATURE=0.4
TTS_PROVIDER=gemini
GEMINI_TTS_MODEL=gemini-3.1-flash-tts-preview
GEMINI_TTS_VOICE=Kore
LLM_FALLBACK=0
```

Restart the worker and reconnect the main screen to create a session with the new settings. The Google key needs access and quota for both configured Gemini models. `.env.example` contains the complete template; do not replace your existing LiveKit or ElevenLabs credentials with blank example values.

Kore is directed to use a warm, composed adult female delivery, refined British pronunciation in English and restrained Victorian phrasing. French and Darija keep their natural pronunciation. This is an artistic portrayal, not an authenticated historical voice. The TTS instruction reads the supplied reply verbatim, without adding dialogue or translating it.

Speech recognition remains ElevenLabs Scribe. This is a text-and-speech pipeline, not Gemini Live audio. The Gemini TTS plugin available for the installed LiveKit version synthesizes sentence chunks; actual voice quality, model access and latency must be checked with a valid key. `TTS_PROVIDER=elevenlabs` restores the previous voice. `LLM_FALLBACK` applies to reply text only.

## Run

```bash
uv run python agent.py dev
```

Start the frontend with `npm run dev:lan`, connect the main screen at `https://localhost:3000`, then scan its QR with a phone on the same Wi-Fi. Allow the phone microphone and speak when the button says **Listening...**. Use a trusted HTTPS URL for regular use across phones; a local development certificate may require trust on each device.

For a stable worker without development file watching:

```bash
uv run python agent.py start --log-level info
```

`LIVEKIT_AGENT_NAME` defaults to `default` and must match the frontend's agent name. One worker is prewarmed to reduce connection startup time.

## Verification

```bash
uv run python -m unittest test_phone_flow -v
uv run python -m unittest test_voice_config -v
uv run python scripts/verify_phone_flow.py
```

The second command requires a running worker and uses real provider API usage. It creates and removes an isolated room, publishes synthetic phone speech, checks transcription and reply audio at a simulated kiosk, and checks that Ada survives phone disconnection. Physical phone permissions, HTTPS trust and browser sound still require a device test.
