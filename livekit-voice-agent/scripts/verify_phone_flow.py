"""Synthetic WebRTC phone -> STT -> LLM -> TTS -> kiosk smoke test.

Uses configured services (and their API usage) in a temporary, isolated room.
Run while the worker is running: uv run python scripts/verify_phone_flow.py
"""
import asyncio
import json
import os
import time
import uuid

import aiohttp
from dotenv import load_dotenv
from livekit import api, rtc
from livekit.plugins import elevenlabs

load_dotenv('.env.local')


async def main():
    room_name = f"ada-check-{uuid.uuid4().hex[:10]}"
    client = api.LiveKitAPI()
    kiosk, phone = rtc.Room(), rtc.Room()
    reply_audio, transcript = asyncio.Event(), asyncio.Event()
    released_at = None
    audio_tasks = set()

    async def consume(track):
        async for event in rtc.AudioStream(track, sample_rate=24000, num_channels=1):
            if released_at and any(abs(sample) > 150 for sample in event.frame.data):
                reply_audio.set()
                break

    @kiosk.on('track_subscribed')
    def track_subscribed(track, publication, participant):
        if track.kind == rtc.TrackKind.KIND_AUDIO and participant.kind == rtc.ParticipantKind.PARTICIPANT_KIND_AGENT:
            task = asyncio.create_task(consume(track))
            audio_tasks.add(task)
            task.add_done_callback(audio_tasks.discard)

    @kiosk.on('transcription_received')
    def transcription_received(segments, participant, publication):
        if participant and participant.identity.startswith('phone-') and any(segment.text.strip() for segment in segments):
            transcript.set()

    def token(identity):
        return api.AccessToken().with_identity(identity).with_grants(api.VideoGrants(
            room_join=True, room=room_name,
        )).to_jwt()

    try:
        await client.room.create_room(api.CreateRoomRequest(name=room_name, empty_timeout=30))
        await kiosk.connect(os.environ['LIVEKIT_URL'], token('user-flow-check'))
        await phone.connect(os.environ['LIVEKIT_URL'], token('phone-flow-check'))
        await client.agent_dispatch.create_dispatch(api.CreateAgentDispatchRequest(
            room=room_name, agent_name=os.getenv('LIVEKIT_AGENT_NAME', 'default'),
        ))
        async with asyncio.timeout(60):
            while True:
                agent = next((p for p in phone.remote_participants.values()
                              if p.kind == rtc.ParticipantKind.PARTICIPANT_KIND_AGENT), None)
                if agent and agent.attributes.get('lk.agent.state') == 'listening':
                    break
                await asyncio.sleep(0.1)
        print('PASS: dispatched worker joined and completed greeting', flush=True)

        # Prepare deterministic speech before timing the conversational turn.
        async with aiohttp.ClientSession() as http:
            tts = elevenlabs.TTS(api_key=os.getenv('ELEVEN_API_KEY') or os.getenv('ELEVENLABS_API_KEY'),
                                 model='eleven_turbo_v2_5', encoding='pcm_24000', http_session=http)
            frames = [event.frame async for event in tts.synthesize(
                'Hello Ada. Please tell me what two plus two is in one short English sentence.')]
            await tts.aclose()

        source = rtc.AudioSource(24000, 1)
        track = rtc.LocalAudioTrack.create_audio_track('phone-microphone', source)
        await phone.local_participant.publish_track(track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
        # Real visitors often wait before pressing; idle STT sockets must not end the session.
        idle_secs = float(os.getenv('PHONE_IDLE_SECS', '0'))
        if idle_secs:
            print(f'Waiting {idle_secs:.0f}s idle before speaking...', flush=True)
            await asyncio.sleep(idle_secs)
        await phone.local_participant.publish_data(json.dumps({'v': 1, 'e': 'press'}), topic='lk-avatar-ptt')
        # Silence starts the newly subscribed audio stream before the known speech.
        silence = rtc.AudioFrame(b'\0\0' * 2400, 24000, 1, 2400)
        for _ in range(5):
            await source.capture_frame(silence)
        for frame in frames:
            await source.capture_frame(frame)
        await source.wait_for_playout()
        released_at = time.perf_counter()
        await phone.local_participant.publish_data(json.dumps({'v': 1, 'e': 'release'}), topic='lk-avatar-ptt')
        async with asyncio.timeout(30):
            await asyncio.gather(transcript.wait(), reply_audio.wait())
        print(f'PASS: phone speech transcribed; kiosk received reply audio in {time.perf_counter()-released_at:.2f}s after release', flush=True)

        await phone.disconnect()
        await asyncio.sleep(1)
        participants = await client.room.list_participants(api.ListParticipantsRequest(room=room_name))
        assert any(p.kind == rtc.ParticipantKind.PARTICIPANT_KIND_AGENT for p in participants.participants), 'Agent closed after phone disconnected'
        print('PASS: Ada stays connected after phone disconnect', flush=True)
    finally:
        await phone.disconnect()
        await kiosk.disconnect()
        for task in audio_tasks:
            task.cancel()
        await asyncio.gather(*audio_tasks, return_exceptions=True)
        await client.room.delete_room(api.DeleteRoomRequest(room=room_name))
        await client.aclose()


if __name__ == '__main__':
    asyncio.run(main())
