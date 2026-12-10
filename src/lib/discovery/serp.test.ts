import { expect, test } from "bun:test";
import { parseSerpPage, profileDetails, serpRequest } from "./serp";

test("uses the actor's single-page request and deterministic geography", () => {
  expect(serpRequest({ industry: "Automotive", position: "Procurement Manager", countryCode: "IN" }, 2)).toEqual({
    country: "IN", cr: "countryIN", gl: "IN", include_merged: false,
    keyword: "site:linkedin.com/in Automotive Procurement Manager India", limit: "10", page: 2,
  });
});
test("canonicalizes individual profiles and excludes sponsored and company URLs", () => {
  const parsed = parseSerpPage([{ next_page: 2, results: [
    { url: "https://uk.linkedin.com/in/Sample/?tracking=1#top" },
    { url: "https://www.linkedin.com/company/example" },
    {},
    { url: "https://www.linkedin.com/in/another-profile" },
    { url: "https://www.linkedin.com/in/promoted", sponsored: true },
  ] }], 1);
  expect(parsed).toMatchObject({ state: "covered", profiles: ["https://www.linkedin.com/in/sample", "https://www.linkedin.com/in/another-profile"], next: 2, returned: 5, invalid: 2, sponsored: 1 });
});
test("does not infer exhaustion from empty, malformed or incomplete payloads", () => {
  expect(parseSerpPage([], 1)).toMatchObject({ reason: "empty_response" });
  expect(parseSerpPage([{ results: [] }], 1)).toMatchObject({ reason: "exhaustion_unknown" });
  expect(parseSerpPage([{ page_number: 3, results: [] }], 3)).toMatchObject({ reason: "exhaustion_unknown" });
  expect(parseSerpPage([{ results: [], next_page: null }], 1)).toMatchObject({ state: "covered", next: null });
});

test("uses bearer auth and never resubmits an ambiguous provider response", async () => {
  const { apifySerpAdapter } = await import("./serp-apify");
  let calls = 0;
  const transport = (async (url: string, request: RequestInit) => {
    calls += 1;
    expect(url).toContain("/runs?maxTotalChargeUsd=0.001");
    expect(url).not.toContain("fixture-token");
    expect(new Headers(request.headers).get("Authorization")).toBe("Bearer fixture-token");
    return new Response("unavailable", { status: 503 });
  }) as typeof fetch;
  const adapter = apifySerpAdapter("fixture-token", transport);
  await expect(adapter.submit(serpRequest({ industry: "Automotive", position: "Manager", countryCode: "IN" }, 1), 1000))
    .rejects.toMatchObject({ reason: "submission_unknown" });
  expect(calls).toBe(1);
});

test("an empty page the actor answered for is the end of the results", () => {
  const raw = [{ page_number: 3, search_term: "GCCs Head of L&D India site:linkedin.com/in", results: [], related_keywords: { keywords: [] } }];
  expect(parseSerpPage(raw, 3)).toMatchObject({ state: "covered", profiles: [], next: null, returned: 0 });
  expect(parseSerpPage(raw, 2)).toMatchObject({ reason: "unexpected_page" });
});

test("reads the company from 'at', the snippet's Experience, or the title's last part", () => {
  const url = "https://www.linkedin.com/in/x";
  expect(profileDetails(url, "Manish Verma - VP HR at Citi - LinkedIn")).toMatchObject({ name: "Manish Verma", jobTitle: "VP HR", company: "Citi" });
  expect(profileDetails(url, "Jyothi Sridhar - Training Head - Mphasis | LinkedIn")).toMatchObject({ jobTitle: "Training Head", company: "Mphasis" });
  expect(profileDetails(url, "Dimple Kaloya - CHRO", "Experience: Mahindra Group · Location: Mumbai")).toMatchObject({ company: "Mahindra Group", location: "Mumbai" });
  expect(profileDetails(url, "Amit Shukla - L&D Solutions - Building teams that learn faster and ...")).toMatchObject({ company: null });
});
