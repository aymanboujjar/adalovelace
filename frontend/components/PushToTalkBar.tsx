"use client";

import { useEffect, useMemo, useState } from "react";
import { useRoomContext, useConnectionState, useRemoteParticipants } from "@livekit/components-react";
import { ConnectionState } from "livekit-client";
import { createPushToTalk } from "@/lib/pushToTalk";
import { isVoiceAgentParticipant } from "@/lib/livekitParticipants";

export const PTT_DATA_TOPIC = "lk-avatar-ptt";

export function PushToTalkBar({ disabled = false }: { disabled?: boolean }) {
  const room = useRoomContext();
  const connectionState = useConnectionState();
  const participants = useRemoteParticipants();
  const [state, setState] = useState<"idle" | "preparing" | "listening" | "sending">("idle");
  const [error, setError] = useState<string | null>(null);
  const agentIdentity = participants.find(isVoiceAgentParticipant)?.identity;
  const controller = useMemo(() => createPushToTalk({
    microphone: (enabled) => room.localParticipant.setMicrophoneEnabled(enabled, {
      echoCancellation: true, noiseSuppression: true, autoGainControl: true,
    }),
    signal: async (action) => {
      if (!agentIdentity) throw new Error("Ada disconnected. Wait for her to rejoin.");
      await room.localParticipant.publishData(
        new TextEncoder().encode(JSON.stringify({ v: 1, e: action })),
        { reliable: true, topic: PTT_DATA_TOPIC, destinationIdentities: [agentIdentity] },
      );
    },
    state: setState,
    error: (err) => setError(err instanceof Error ? err.message : "Microphone failed. Check permission and reconnect."),
  }), [room, agentIdentity]);

  // Warm the mic as soon as the phone is connected so the first press is instant.
  const connected = connectionState === ConnectionState.Connected;
  useEffect(() => {
    if (connected) void controller.prepare();
  }, [connected, controller]);

  useEffect(() => {
    const stop = () => void controller.release();
    const hide = () => { if (document.hidden) stop(); };
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", stop);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
      document.removeEventListener("visibilitychange", hide);
      stop();
    };
  }, [controller]);

  const busy = disabled || connectionState !== ConnectionState.Connected || !agentIdentity ||
    typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia;
  const start = () => { if (!busy) { setError(null); void controller.press(); } };
  const stop = () => void controller.release();

  return (
    <div className="ptt-bar">
      <p className="ptt-hint" role="status">
        {state === "preparing" ? "Allow microphone access, then hold again if you released."
          : state === "listening" ? "Speak now. Release when finished."
          : state === "sending" ? "Sending your turn to Ada..."
          : "Hold to talk. Ada replies on the main screen."}
      </p>
      {error ? <p className="mic-only-err" role="alert">{error}</p> : null}
      <button type="button" className={`ptt-button ${state === "listening" ? "ptt-button--active" : ""}`}
        disabled={!!busy} aria-pressed={state === "listening"}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          start();
        }}
        onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}
        onKeyDown={(event) => {
          if ((event.key === " " || event.key === "Enter") && !event.repeat) { event.preventDefault(); start(); }
        }}
        onKeyUp={(event) => {
          if (event.key === " " || event.key === "Enter") { event.preventDefault(); stop(); }
        }}
        onBlur={stop} onContextMenu={(event) => event.preventDefault()}>
        {state === "listening" ? "Listening..." : state === "preparing" ? "Opening microphone..." : state === "sending" ? "Sending..." : busy ? "Waiting for Ada..." : "Push to talk"}
      </button>
    </div>
  );
}
