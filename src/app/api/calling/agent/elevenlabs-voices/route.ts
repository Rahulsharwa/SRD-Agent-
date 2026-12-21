import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { AI_CALLING_AVAILABLE, AI_CALLING_OFF_MESSAGE } from "@/lib/calls/aiCalling";
import { listElevenLabsVoices } from "@/lib/calls/elevenlabs/agent.server";
import { callApiErrorResponse } from "@/lib/calls/sessions";

/** GET /api/calling/agent/elevenlabs-voices — Indian-English voices from ElevenLabs' library, for the Compare voices picker. */
export async function GET(request: NextRequest) {
  // AI calling is off (src/lib/calls/aiCalling.ts): rehearsals and voices are gone, not failing.
  if (!AI_CALLING_AVAILABLE) return Response.json({ error: AI_CALLING_OFF_MESSAGE }, { status: 410 });
  try {
    return await withOrgContext(request, async () => Response.json({ voices: await listElevenLabsVoices() }));
  } catch (error) {
    return callApiErrorResponse(error);
  }
}
