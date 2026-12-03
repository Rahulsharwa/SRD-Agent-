import "server-only";

import { authContextErrorResponse } from "@/lib/auth/context";
import { ProviderCheckError } from "@/lib/v2/provider-checks";
import { ImportedLeadError } from "./errors";

export function leadErrorResponse(error: unknown) {
  const auth = authContextErrorResponse(error);
  if (auth) return auth;
  if (error instanceof ImportedLeadError) return Response.json({ error: error.message }, { status: error.status });
  if (error instanceof ProviderCheckError) return Response.json({ error: error.message }, { status: 422 });
  return Response.json({ error: "The CRM operation could not be completed." }, { status: 500 });
}
