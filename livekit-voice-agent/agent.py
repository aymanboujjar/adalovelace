"""
LiveKit voice pipeline (phone mic + PTT → Ada voice out on kiosk):

  1. Audio in: WebRTC from the linked room participant (see _attach_prefer_phone_mic for phone-*).
  2. STT: ElevenLabs Scribe (livekit.plugins.elevenlabs.STT).
  3. LLM: OpenAI, Gemini or Groq via the LangGraph workflow in graph.py.
  4. TTS: ElevenLabs, or Gemini with the Kore voice when TTS_PROVIDER=gemini.

Push-to-talk: turn_detection=manual; only phone-* participants send lk-avatar-ptt (press/release).

Requires ElevenLabs for STT, the selected LLM/TTS provider keys, and LiveKit credentials.
"""
import asyncio
import json
import os
from dotenv import load_dotenv
from livekit import agents, rtc
from livekit.agents import AgentSession, Agent, JobProcess, room_io, APIConnectOptions
from livekit.agents.voice.agent_session import SessionConnectOptions
from livekit.agents.log import logger
from livekit.plugins import silero, langchain, elevenlabs
from graph import create_workflow
from persona import ADA_INSTRUCTIONS

load_dotenv(".env.local")


def _make_tts():
    """Select the configured voice provider without silently changing Ada's voice."""
    provider = os.getenv("TTS_PROVIDER", "elevenlabs").strip().lower()
    if provider == "gemini":
        from livekit.plugins import google

        if not os.getenv("GOOGLE_API_KEY", "").strip():
            raise ValueError("GOOGLE_API_KEY is required when TTS_PROVIDER=gemini")
        return google.beta.GeminiTTS(
            api_key=os.environ["GOOGLE_API_KEY"],
            model=os.getenv("GEMINI_TTS_MODEL", "gemini-3.1-flash-tts-preview"),
            voice_name=os.getenv("GEMINI_TTS_VOICE", "Kore"),
            instructions=(
                "Read only the supplied text, exactly, without adding or omitting words. "
                "Use a composed adult woman's voice for an Ada Lovelace portrayal: "
                "warm, intelligent, gently curious and dignified, with restrained emotion. "
                "Use a natural conversational pace and crisp articulation, without theatrical exaggeration. "
                "For English, use refined British pronunciation inspired by an educated Victorian woman. "
                "For French or Moroccan Arabic (Darija), pronounce the language naturally and fluently; "
                "preserve the wording and language without translating or forcing a British accent."
            ),
        )
    if provider != "elevenlabs":
        raise ValueError(f"Unsupported TTS_PROVIDER: {provider}")
    return elevenlabs.TTS(
        api_key=os.getenv("ELEVEN_API_KEY") or os.getenv("ELEVENLABS_API_KEY"),
        model=os.getenv("ELEVENLABS_TTS_MODEL", "eleven_turbo_v2_5"),
        voice_id=os.getenv("ELEVENLABS_VOICE_ID", "Xb7hH8MSUJpSbSDYk0k2"),
        encoding="pcm_24000",
    )


class Assistant(Agent):

    def __init__(self) -> None:
        super().__init__(instructions=ADA_INSTRUCTIONS)
       


def prewarm(proc: JobProcess):
    """Pre-load Silero VAD once before accepting any jobs."""
    proc.userdata["vad"] = silero.VAD.load()


PHONE_MIC_ID_PREFIX = "phone-"
PTT_DATA_TOPIC = "lk-avatar-ptt"


def _attach_prefer_phone_mic(session: AgentSession, room: rtc.Room) -> None:
    """
    STT listens only to identity phone-* (mic client). Kiosk user-* is never used for input.
    When no phone is in the room, RoomIO input is detached until a phone joins.
    """
    try:
        rio = session.room_io
    except RuntimeError:
        return

    def switch_to_phone(p: rtc.RemoteParticipant) -> None:
        logger.info("Agent audio input: phone participant %s", p.identity)
        rio.set_participant(p.identity)

    def detach_stt_input() -> None:
        """STT / push-to-talk only use the phone; never the kiosk browser mic."""
        logger.info("Agent audio input: detached (no phone mic in use)")
        rio.unset_participant()

    def on_participant_connected(p: rtc.RemoteParticipant) -> None:
        linked = rio.linked_participant
        # RoomIO may auto-link the kiosk (user-*); a phone must always take over input.
        if p.identity.startswith(PHONE_MIC_ID_PREFIX) and (
            linked is None or not linked.identity.startswith(PHONE_MIC_ID_PREFIX)
        ):
            switch_to_phone(p)

    def on_participant_disconnected(p: rtc.RemoteParticipant) -> None:
        linked = rio.linked_participant
        if not p.identity.startswith(PHONE_MIC_ID_PREFIX) or (linked and linked.identity != p.identity):
            return
        session.input.set_audio_enabled(False)
        session.clear_user_turn()
        detach_stt_input()
        for candidate in room.remote_participants.values():
            if candidate.identity != p.identity and candidate.identity.startswith(PHONE_MIC_ID_PREFIX):
                switch_to_phone(candidate)
                break

    room.on("participant_connected", on_participant_connected)
    room.on("participant_disconnected", on_participant_disconnected)

    # No phone yet: leave RoomIO as is. Unsetting the participant at startup stalls the
    # greeting; audio input is already disabled until the phone presses push-to-talk.
    for rp in room.remote_participants.values():
        if rp.identity.startswith(PHONE_MIC_ID_PREFIX):
            switch_to_phone(rp)
            break


def _register_ptt_data_handler(room: rtc.Room, session: AgentSession) -> None:
    """Phone PushToTalkBar sends lk-avatar-ptt; release ends the user turn (STT → Groq → TTS)."""
    loop = asyncio.get_running_loop()
    ptt_owner = None

    def on_data_received(dp: rtc.DataPacket) -> None:
        nonlocal ptt_owner
        topic = getattr(dp, "topic", None) or ""
        if topic != PTT_DATA_TOPIC:
            return
        part = dp.participant
        if part is None or not part.identity.startswith(PHONE_MIC_ID_PREFIX):
            return
        linked = session.room_io.linked_participant
        if linked is None or linked.identity != part.identity:
            return
        try:
            payload = json.loads(dp.data.decode("utf-8"))
        except Exception:
            return
        if not isinstance(payload, dict) or payload.get("v") != 1:
            return
        action = payload.get("e")
        logger.info("Push-to-talk %s from %s", action, part.identity)
        if action == "release":
            if ptt_owner != part.identity:
                return
            ptt_owner = None

            def _commit() -> None:
                session.input.set_audio_enabled(False)
                session.commit_user_turn(transcript_timeout=3.0, stt_flush_duration=0.8)

            loop.call_soon_threadsafe(_commit)
        elif action == "press":
            if ptt_owner == part.identity:
                return
            ptt_owner = part.identity

            def _press() -> None:
                try:
                    session.interrupt(force=False)
                except Exception:
                    pass
                session.clear_user_turn()
                session.input.set_audio_enabled(True)

            loop.call_soon_threadsafe(_press)

    room.on("data_received", on_data_received)

    def on_disconnect(participant):
        nonlocal ptt_owner
        if participant.identity == ptt_owner:
            ptt_owner = None
            session.input.set_audio_enabled(False)

    room.on("participant_disconnected", on_disconnect)


KIOSK_ID_PREFIX = "user-"


def _end_when_kiosk_leaves(room: rtc.Room, shutdown) -> None:
    """Each kiosk visit has its own room; when its screen leaves, Ada's job is done."""

    def on_participant_disconnected(p: rtc.RemoteParticipant) -> None:
        if not p.identity.startswith(KIOSK_ID_PREFIX):
            return
        if any(rp.identity.startswith(KIOSK_ID_PREFIX) for rp in room.remote_participants.values()):
            return
        logger.info("Kiosk left room; ending session")
        shutdown("kiosk left")

    room.on("participant_disconnected", on_participant_disconnected)


async def my_agent(ctx: agents.JobContext):
    await ctx.connect()

    session = AgentSession(
        stt=elevenlabs.STT(
            api_key=os.getenv("ELEVEN_API_KEY") or os.getenv("ELEVENLABS_API_KEY"),
            model_id="scribe_v2_realtime",
            server_vad={"vad_silence_threshold_secs": 0.5, "min_silence_duration_ms": 500},
        ),
        llm=langchain.LLMAdapter(graph=create_workflow(), stream_mode="custom"),
        tts=_make_tts(),
        vad=ctx.proc.userdata["vad"],
        turn_detection="manual",
        preemptive_generation=False,
        # Push-to-talk sends no audio between presses, so ElevenLabs closes the idle
        # socket (~15s). The default 3 retries would end the session after ~45s of
        # silence; keep reconnecting instead (count resets on each final transcript).
        conn_options=SessionConnectOptions(
            stt_conn_options=APIConnectOptions(max_retry=1_000_000, retry_interval=1.0),
        ),
    )

    session.input.set_audio_enabled(False)
    await session.start(
        room=ctx.room, agent=Assistant(),
        room_options=room_io.RoomOptions(close_on_disconnect=False),
    )
    _register_ptt_data_handler(ctx.room, session)
    _attach_prefer_phone_mic(session, ctx.room)
    _end_when_kiosk_leaves(ctx.room, ctx.shutdown)

    @session.on("user_input_transcribed")
    def _log_user(ev) -> None:
        if ev.is_final:
            logger.info("User said: %s", ev.transcript[:200])

    @session.on("conversation_item_added")
    def _log_reply(ev) -> None:
        if getattr(ev.item, "role", None) == "assistant":
            logger.info("Ada replied: %s", (ev.item.text_content or "")[:200])
    await session.generate_reply(instructions=(
        "This is the opening greeting only. Speak in Moroccan Arabic (Darija). "
        "Start with this exact Arabic sentence: السلام عليكم. "
        "Immediately after, say (briefly) that you are Ada Lovelace and that you are speaking from LionsGeek in Casablanca. "
        "Then stop. Do not add extra details unless you are asked. "
        "No bullet points. Plain text only."
    ))


if __name__ == "__main__":
    agents.cli.run_app(
        agents.WorkerOptions(
            entrypoint_fnc=my_agent,
            prewarm_fnc=prewarm,
            num_idle_processes=1,
            agent_name=os.getenv("LIVEKIT_AGENT_NAME", "default"),
        ))
