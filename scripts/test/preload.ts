/**
 * Loaded before every `bun test` file (bunfig.toml). Unit tests run without .env.local,
 * so Better Auth would start with no base URL and its OAuth provider plugin throws while
 * parsing an empty issuer. A local placeholder lets modules that import the auth server
 * load; no test talks to it. Real values (CI or a developer's shell) are left alone.
 */
process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
