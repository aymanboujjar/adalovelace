import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from agent import _register_ptt_data_handler, _attach_prefer_phone_mic, _end_when_kiosk_leaves


class Room:
    def __init__(self):
        self.handlers = {}
        self.remote_participants = {}

    def on(self, event, callback):
        self.handlers.setdefault(event, []).append(callback)

    def emit(self, event, data):
        for callback in self.handlers.get(event, []):
            callback(data)


class PhoneFlowTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.room = Room()
        self.phone = SimpleNamespace(identity="phone-test")
        self.session = Mock()
        self.session.room_io.linked_participant = self.phone
        _register_ptt_data_handler(self.room, self.session)

    async def packet(self, value, participant=None):
        self.room.emit("data_received", SimpleNamespace(
            topic="lk-avatar-ptt", participant=participant or self.phone,
            data=json.dumps(value).encode(),
        ))
        await asyncio.sleep(0)

    async def test_turn_detaches_audio_before_commit_and_deduplicates_release(self):
        await self.packet({"v": 1, "e": "press"})
        self.session.input.set_audio_enabled.assert_called_with(True)
        await self.packet({"v": 1, "e": "release"})
        self.session.input.set_audio_enabled.assert_called_with(False)
        await self.packet({"v": 1, "e": "release"})
        self.session.commit_user_turn.assert_called_once_with(transcript_timeout=3.0, stt_flush_duration=0.8)

    async def test_invalid_payload_and_other_phone_cannot_commit_turn(self):
        await self.packet([])
        await self.packet({"e": "press"})
        await self.packet({"v": 1, "e": "press"}, SimpleNamespace(identity="phone-other"))
        self.session.clear_user_turn.assert_not_called()
        self.session.commit_user_turn.assert_not_called()

    async def test_phone_disconnect_cancels_held_turn(self):
        await self.packet({"v": 1, "e": "press"})
        self.room.emit("participant_disconnected", self.phone)
        await self.packet({"v": 1, "e": "release"})
        self.session.input.set_audio_enabled.assert_called_with(False)
        self.session.commit_user_turn.assert_not_called()

    async def test_second_phone_does_not_steal_active_input(self):
        _attach_prefer_phone_mic(self.session, self.room)
        self.session.room_io.set_participant.reset_mock()
        self.room.emit("participant_connected", SimpleNamespace(identity="phone-other"))
        self.session.room_io.set_participant.assert_not_called()

    async def test_phone_takes_input_from_auto_linked_kiosk(self):
        self.session.room_io.linked_participant = SimpleNamespace(identity="user-kiosk")
        _attach_prefer_phone_mic(self.session, self.room)
        self.session.room_io.set_participant.reset_mock()
        self.room.emit("participant_connected", SimpleNamespace(identity="phone-new"))
        self.session.room_io.set_participant.assert_called_once_with("phone-new")

    async def test_session_ends_when_last_kiosk_leaves(self):
        shutdown = Mock()
        _end_when_kiosk_leaves(self.room, shutdown)
        self.room.emit("participant_disconnected", self.phone)
        shutdown.assert_not_called()
        self.room.remote_participants = {"k2": SimpleNamespace(identity="user-other")}
        self.room.emit("participant_disconnected", SimpleNamespace(identity="user-kiosk"))
        shutdown.assert_not_called()
        self.room.remote_participants = {}
        self.room.emit("participant_disconnected", SimpleNamespace(identity="user-kiosk"))
        shutdown.assert_called_once()


if __name__ == "__main__":
    unittest.main()
