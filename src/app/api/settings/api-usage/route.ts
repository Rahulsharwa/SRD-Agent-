import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { budgetRulesSchema } from "@/lib/api-usage/budget-config";
import { InvalidBudgetAction, resumeBudget, saveBudgetRules } from "@/lib/api-usage/budgets";

export async function PUT(request: Request) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { aiSettings: ["manage"] });
      const data = budgetRulesSchema.safeParse(await request.json().catch(() => null));
      if (!data.success) return Response.json({ error: data.error.issues[0]?.message ?? "Check the budget rules." }, { status: 400 });
      return Response.json(await saveBudgetRules(data.data));
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json({ error: "Could not save budget settings." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { aiSettings: ["manage"] });
      const data = z.object({ key: z.string().min(1).max(400) }).safeParse(await request.json().catch(() => null));
      if (!data.success) return Response.json({ error: "Choose a budget." }, { status: 400 });
      return Response.json(await resumeBudget(data.data.key));
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json({
      error: error instanceof InvalidBudgetAction ? error.message : "Could not resume the budget.",
    }, { status: error instanceof InvalidBudgetAction ? 409 : 500 });
  }
}
