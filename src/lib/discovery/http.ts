import { z } from "zod";
import { authContextErrorResponse } from "@/lib/auth/context";
import { DiscoveryError } from "./store";

export function discoveryFailure(error: unknown) {
  const auth = authContextErrorResponse(error);
  if (auth) return auth;
  if (error instanceof DiscoveryError) return Response.json({ error: error.message }, { status: error.status });
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const field = issue?.path.join(".");
    return Response.json({ error: field ? `Check ${field}: ${issue.message}` : "Check the discovery campaign request." }, { status: 400 });
  }
  return Response.json({ error: "Could not complete the discovery campaign request." }, { status: 500 });
}
