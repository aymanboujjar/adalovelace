import { NextRequest, NextResponse } from "next/server";
import { AccessToken, AgentDispatchClient, RoomServiceClient } from "livekit-server-sdk";

const dispatchesInFlight = new Map<string, Promise<void>>();

/** LiveKit API host (https) from env wss URL. */
function liveKitHost(): string | null {
  const url = process.env.NEXT_PUBLIC_LIVEKIT_URL || process.env.LIVEKIT_URL;
  if (!url) return null;
  return url.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
}

function isLikelyVoiceAgentIdentity(identity: string | undefined | null): boolean {
  const id = (identity ?? "").toLowerCase();
  return id.startsWith("agent") || id.includes("agent_");
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { roomName, participantName, skipAgentDispatch } = body as {
      roomName?: string;
      participantName?: string;
      /** Set true for phone "mic only" clients so the kiosk can dispatch the agent once. */
      skipAgentDispatch?: boolean;
    };

    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;

    if (!apiKey || !apiSecret) {
      return NextResponse.json(
        { error: "LiveKit credentials not configured" },
        { status: 500 }
      );
    }

    // One room per kiosk visit (see app/page.tsx); a shared room piles up agents.
    if (!roomName || !/^ada-[a-z0-9]{6,24}$/.test(roomName)) {
      return NextResponse.json({ error: "Invalid or missing room. Reload the page." }, { status: 400 });
    }
    const room = roomName;
    const identity = participantName || `user-${Date.now()}`;

    const at = new AccessToken(apiKey, apiSecret, {
      identity,
      name: participantName || identity,
      ttl: "2h",
    });
    at.addGrant({
      roomJoin: true,
      room,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    const token = await at.toJwt();

    // Explicitly request the voice agent to join this room (so Ada responds).
    let dispatchWarning: string | undefined;
    const host = liveKitHost();
    const serverUrl = process.env.NEXT_PUBLIC_LIVEKIT_URL || process.env.LIVEKIT_URL;
    const agentName = process.env.LIVEKIT_AGENT_NAME || "default";
    if (host && !skipAgentDispatch) {
      try {
        const ensureAgent = async () => {
        const roomClient = new RoomServiceClient(host, apiKey, apiSecret);
        // createDispatch requires the room to exist; ensure it before listing/dispatching.
        try {
          await roomClient.createRoom({ name: room, emptyTimeout: 60 * 60, maxParticipants: 20 });
        } catch (createErr: unknown) {
          const createMsg = createErr instanceof Error ? createErr.message : String(createErr);
          // Room already exists is fine; anything else still try dispatch after list fails soft.
          if (!/already exists|room exists/i.test(createMsg)) {
            console.warn("createRoom:", createMsg);
          }
        }

        // Prevent multiple agents from being dispatched into the same room (double voices).
        let agentAlreadyInRoom = false;
        try {
          const participants = await roomClient.listParticipants(room);
          agentAlreadyInRoom = participants.some((p: any) => {
            if (p?.kind != null && (p.kind === "AGENT" || p.kind === 2)) return true;
            if (p?.isAgent === true) return true;
            return isLikelyVoiceAgentIdentity(p?.identity);
          });
        } catch (listErr: unknown) {
          const listMsg = listErr instanceof Error ? listErr.message : String(listErr);
          console.warn("listParticipants:", listMsg);
        }

        if (agentAlreadyInRoom) {
          console.log("Agent already in room — skipping dispatch");
        } else {
          const dispatchClient = new AgentDispatchClient(host, apiKey, apiSecret);
          const existingDispatches = await dispatchClient.listDispatch(room);
          const pendingOrRunning = existingDispatches.some((dispatch) =>
            dispatch.agentName === agentName &&
            (!dispatch.state?.jobs.length || dispatch.state.jobs.some((job) => !job.state?.endedAt))
          );
          if (pendingOrRunning) return;
          const dispatch = await dispatchClient.createDispatch(room, agentName);
          console.log("Agent dispatch OK:", JSON.stringify(dispatch));
        }
        };
        let task = dispatchesInFlight.get(room);
        if (!task) {
          task = ensureAgent();
          dispatchesInFlight.set(room, task);
        }
        try { await task; }
        finally { if (dispatchesInFlight.get(room) === task) dispatchesInFlight.delete(room); }
      } catch (dispatchErr: unknown) {
        const msg = dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr);
        console.error("AGENT DISPATCH FAILED:", msg);
        dispatchWarning = "Agent may not join. Is the voice agent worker running? (See README troubleshooting.)";
      }
    } else if (!skipAgentDispatch) {
      console.error("NO LIVEKIT HOST — cannot dispatch agent");
      dispatchWarning = "LiveKit URL not set; agent will not be dispatched.";
    }

    return NextResponse.json({
      token,
      serverUrl: serverUrl ?? null,
      ...(dispatchWarning && { dispatchWarning }),
    });
  } catch (e) {
    console.error("Token error:", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Token generation failed" },
      { status: 500 }
    );
  }
}
