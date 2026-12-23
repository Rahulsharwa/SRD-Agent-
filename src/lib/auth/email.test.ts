import { describe, expect, test } from "bun:test";
import { authEmail, authMailer } from "./email";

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

describe("authEmail branding", () => {
  const base = { to: "a@example.test", subject: "S", intro: "Hello", action: "Go", url: "https://app.example.test/x" };

  test("carries the brand it is given, escaped", () => {
    const email = authEmail({ ...base, brand: { name: "Acme <Growth>" } });
    expect(email.html).toContain("Acme &lt;Growth&gt;");
    expect(email.html).not.toContain("Acme <Growth>");
    expect(email.html).not.toMatch(/agentsdr|kandid/i);
  });

  test("the button takes a valid brand colour, else the default", () => {
    expect(authEmail({ ...base, brand: { name: "A", primaryColor: "#1f4fd8" } }).html).toContain("background:#1f4fd8");
    expect(authEmail({ ...base, brand: { name: "A", primaryColor: "red;x:y" } }).html).toContain("background:#335cff");
    expect(authEmail({ ...base, brand: { name: "A" } }).html).toContain("background:#335cff");
  });
});
