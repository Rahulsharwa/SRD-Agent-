import { describe, expect, test } from "bun:test";
import { authMailer } from "./email";

describe("authMailer", () => {
  test("Emailit when its key is set, even beside Resend", () => {
    expect(authMailer({ EMAILIT_API_KEY: "em", RESEND_API_KEY: "re" })?.name).toBe("Emailit");
    expect(authMailer({ EMAILIT_API_KEY: "em" })?.url).toBe("https://api.emailit.com/v2/emails");
  });
  test("Resend when only its key is set", () => {
    expect(authMailer({ RESEND_API_KEY: "re" })?.name).toBe("Resend");
  });
  test("none: emails are logged", () => {
    expect(authMailer({})).toBeNull();
  });
});
