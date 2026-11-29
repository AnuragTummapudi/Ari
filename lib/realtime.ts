import { z } from "zod";

/**
 * Real-time message protocol between the Python agent and the browser.
 *
 * Transport: the browser and the agent are both participants in a LiveKit room. Audio/video travel over
 * WebRTC; LiveKit's signalling runs over a WebSocket; these JSON control messages are sent with
 * `local_participant.publish_data(..., reliable=True)` (agent/worker.py) and arrive in the browser as
 * RoomEvent.DataReceived (components/ari-voice-router.tsx). Every packet is validated here first, so a
 * malformed or unexpected message is dropped instead of breaking the UI.
 */

const persistedTurn = z.object({
  id: z.string().nullable().optional(),
  speaker: z.enum(["ARI", "CANDIDATE"]),
  text: z.string().max(10_000),
  stage: z.string().max(64).optional(),
  stageIndex: z.number().int().min(0).max(10).optional(),
  startedAt: z.string().max(64).optional(),
});

export const agentMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("turn_persisted"), turn: persistedTurn }),
  z.object({ type: z.literal("agent_state"), state: z.enum(["speaking", "listening", "thinking"]) }),
  z.object({ type: z.literal("agent_interrupted") }),
  z.object({ type: z.literal("user_transcription"), transcript: z.string().min(1).max(4_000), is_final: z.boolean().optional() }),
]);

export type AgentMessage = z.infer<typeof agentMessageSchema>;

const MAX_PACKET_BYTES = 64 * 1024;
const decoder = new TextDecoder();

/** Decode and validate one data packet. Returns null for oversized, non-JSON or unknown messages. */
export function parseAgentMessage(payload: Uint8Array): AgentMessage | null {
  if (payload.byteLength === 0 || payload.byteLength > MAX_PACKET_BYTES) return null;
  let raw: unknown;
  try { raw = JSON.parse(decoder.decode(payload)); } catch { return null; }
  const parsed = agentMessageSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
