export async function schedulingRequest<T>(query = "", method = "GET", payload?: unknown): Promise<T> {
  const response = await fetch("/api/scheduling" + query, {
    method,
    ...(payload ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Scheduling request failed.");
  return data;
}
