import type { NextRequest } from "next/server";
import { readCrmJson } from "@/lib/crm/categories";
import { callVoiceEngine, mintElevenLabsCallToken } from "@/lib/calls/elevenlabs/agent.server";
import { mintAgentToken, parseAgentTokenRequest } from "@/lib/calls/liveAgent";
import { CallApiError, callApiErrorResponse, withRecorderScope } from "@/lib/calls/sessions";
import { AI_CALLING_AVAILABLE, AI_CALLING_OFF_MESSAGE } from "@/lib/calls/aiCalling";

/**
 * The AI voice agent's session for this call: a Gemini Live token, or an
 * ElevenLabs conversation when the call's campaign talks through ElevenLabs
 * (its voice engine). Called by
 * the recorder extension's service worker with the per-call bearer token,
 * like the rest of this prefix (see the started/ route's comment).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await withRecorderScope(request, (await params).id, async (row) => {
      // No AI voice session while AI calling is off: covers the laptop's "Call with AI agent" and any queued cloud call.
      if (!AI_CALLING_AVAILABLE) throw new CallApiError(409, AI_CALLING_OFF_MESSAGE);
      const body = parseAgentTokenRequest(await readCrmJson(request));
      const { engine, voice } = await callVoiceEngine(row.campaignContactId);
      return Response.json(engine === "elevenlabs" ? await mintElevenLabsCallToken(row, body, voice) : await mintAgentToken(row, body));
    });
  } catch (error) {
    return callApiErrorResponse(error);
  }
}
