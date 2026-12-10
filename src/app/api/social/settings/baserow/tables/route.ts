import type { NextRequest } from "next/server";
import { socialRoute } from "@/lib/social/http";
import { baserowClient, SocialSettingsError } from "@/lib/social/settings.server";

// GET /api/social/settings/baserow/tables[?tableId=] — tables the token can read, and one table's fields.
export async function GET(request: NextRequest) {
  return socialRoute(request, { manage: true }, async () => {
    const client = await baserowClient();
    if (!client) throw new SocialSettingsError("Save the Baserow connection first.", 409);
    const tableId = Number(request.nextUrl.searchParams.get("tableId"));
    const tables = await client.tables();
    const fields = Number.isInteger(tableId) && tableId > 0 && tables.some((t) => t.id === tableId)
      ? (await client.fields(tableId)).map(({ id, name, type, read_only }) => ({ id, name, type, readOnly: Boolean(read_only) }))
      : [];
    return { tables, fields };
  });
}
