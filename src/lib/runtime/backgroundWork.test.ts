import { describe, expect, test } from "bun:test";
import { internalSchedulerEnabled } from "@/lib/scheduler/config";
import { backgroundWorkersEnabled, isServerlessRuntime } from "./backgroundWork";

describe("background work", () => {
  test("a plain server or container runs it", () => {
    expect(backgroundWorkersEnabled({})).toBe(true);
    expect(backgroundWorkersEnabled({ BACKGROUND_WORKERS: "true" })).toBe(true);
  });

  test("BACKGROUND_WORKERS=false turns it off", () => {
    for (const value of ["false", "0", "off", " OFF ", "no"]) expect(backgroundWorkersEnabled({ BACKGROUND_WORKERS: value })).toBe(false);
  });

  test("never inside serverless functions, whatever BACKGROUND_WORKERS says", () => {
    for (const env of [
      { NETLIFY: "true" },
      { AWS_LAMBDA_FUNCTION_NAME: "___netlify-server-handler" },
      { NETLIFY_FUNCTIONS_TOKEN: "x" },
      { VERCEL: "1" },
      { SITE_ID: "abc", DEPLOY_ID: "def" },
    ]) {
      expect(isServerlessRuntime(env)).toBe(true);
      expect(backgroundWorkersEnabled({ ...env, BACKGROUND_WORKERS: "true" })).toBe(false);
    }
    expect(isServerlessRuntime({ NETLIFY: "false" })).toBe(false);
    expect(isServerlessRuntime({ SITE_ID: "abc" })).toBe(false);
  });

  test("the scheduler follows it", () => {
    expect(internalSchedulerEnabled({ NODE_ENV: "production" })).toBe(true);
    expect(internalSchedulerEnabled({ NODE_ENV: "production", BACKGROUND_WORKERS: "false" })).toBe(false);
    expect(internalSchedulerEnabled({ NODE_ENV: "production", AWS_LAMBDA_FUNCTION_NAME: "fn" })).toBe(false);
  });
});
