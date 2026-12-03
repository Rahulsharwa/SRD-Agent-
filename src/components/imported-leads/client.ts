export async function crmRequest<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...options, cache: "no-store" });
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) throw new Error(data?.error ?? "Could not complete the CRM request.");
  return data;
}

export const crmApi = "/api/imported-leads";

export function leadAction<T>(id: number, options: object) {
  return crmRequest<T>(`${crmApi}/${id}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(options),
  });
}

export function deleteImportedLeads(ids: number[], tableRef: string) {
  return crmRequest<{ deleted: number }>(crmApi, {
    method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids, tableRef }),
  });
}
