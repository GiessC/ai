import { describe, expect, it, afterEach } from "vitest";
import { interpolate, parseConfig, ConfigError } from "../../src/config.js";

const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
});

function minimal(overrides: Record<string, unknown> = {}) {
  return {
    roles: {
      default: { endpoints: [{ url: "http://127.0.0.1:1", model: "m" }] },
      fast: { endpoints: [{ url: "http://127.0.0.1:1", model: "m" }] },
    },
    ...overrides,
  };
}

describe("environment interpolation", () => {
  it("substitutes set variables", () => {
    expect(interpolate("${FOO}", { FOO: "bar" })).toBe("bar");
  });

  it("uses the fallback when a variable is unset or empty", () => {
    expect(interpolate("${FOO:-fallback}", {})).toBe("fallback");
    expect(interpolate("${FOO:-fallback}", { FOO: "" })).toBe("fallback");
  });

  it("reports unresolved references instead of silently emptying them", () => {
    const unresolved: string[] = [];
    expect(interpolate("${MISSING}", {}, unresolved)).toBe("${MISSING}");
    expect(unresolved).toEqual(["MISSING"]);
  });

  it("walks nested structures", () => {
    const out = interpolate({ a: ["${X}", { b: "${Y:-d}" }] }, { X: "1" }) as any;
    expect(out.a[0]).toBe("1");
    expect(out.a[1].b).toBe("d");
  });
});

describe("config validation", () => {
  it("accepts a minimal config and applies defaults", () => {
    const { config } = parseConfig(minimal(), "/tmp");
    expect(config.name).toBe("conduit");
    expect(config.gateway.port).toBe(8080);
    expect(config.router.default_agent).toBe("general");
    expect(config.providers.assumed_context).toBe(8192);
    expect(config.agent.max_handoff_depth).toBe(2);
  });

  it("names the missing role when a required one is absent", () => {
    const raw = { roles: { default: { endpoints: [{ url: "http://x:1", model: "m" }] } } };
    expect(() => parseConfig(raw, "/tmp")).toThrow(/required role "fast"/);
  });

  it("accepts one endpoint serving both roles", () => {
    const shared = { url: "http://127.0.0.1:9", model: "only" };
    const { config } = parseConfig(
      { roles: { default: { endpoints: [shared] }, fast: { endpoints: [shared] } } },
      "/tmp",
    );
    expect(config.roles.default!.endpoints[0]!.url).toBe(config.roles.fast!.endpoints[0]!.url);
  });

  it("accepts free-form additional roles", () => {
    const { config } = parseConfig(
      minimal({
        roles: {
          default: { endpoints: [{ url: "http://a:1", model: "m" }] },
          fast: { endpoints: [{ url: "http://b:1", model: "m" }] },
          anything: { endpoints: [{ url: "http://c:1", model: "m" }] },
        },
      }),
      "/tmp",
    );
    expect(Object.keys(config.roles)).toContain("anything");
  });

  it("rejects an endpoint url left as an unresolved placeholder", () => {
    expect(() =>
      parseConfig(
        { roles: { default: { endpoints: [{ url: "${NOPE}", model: "m" }] }, fast: { endpoints: [{ url: "http://x:1", model: "m" }] } } },
        "/tmp",
      ),
    ).toThrow(/must start with http/);
  });

  it("mentions the unset variables in the error", () => {
    try {
      parseConfig(
        { roles: { default: { endpoints: [{ url: "${NOPE}", model: "m" }] }, fast: { endpoints: [{ url: "http://x:1", model: "m" }] } } },
        "/tmp",
      );
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toContain("NOPE");
    }
  });

  it("refuses auth without a token", () => {
    expect(() =>
      parseConfig(minimal({ gateway: { auth: { enabled: true } } }), "/tmp"),
    ).toThrow(/no token resolved/);
  });

  it("requires a command for a stdio mcp server", () => {
    expect(() =>
      parseConfig(minimal({ mcp: { servers: [{ id: "x", transport: "stdio" }] } }), "/tmp"),
    ).toThrow(/must set "command"/);
  });

  it("applies the environment overlay", () => {
    process.env.CONDUIT_PORT = "9999";
    process.env.CONDUIT_AUTH_TOKEN = "secret";
    const { config } = parseConfig(minimal(), "/tmp");
    expect(config.gateway.port).toBe(9999);
    expect(config.gateway.auth.enabled).toBe(true);
    expect(config.gateway.auth.token).toBe("secret");
  });
});
