import { describe, expect, it } from "vitest";
import { checkHandoff } from "../../src/tools/builtin/handoff.js";

/**
 * Handoff constraints are enforced in code, not in prompts. These tests are the
 * mechanism that keeps that true.
 */

function target(overrides: Partial<{ id: string; enabled: boolean; canReceive: boolean }> = {}) {
  const { id = "vault", enabled = true, canReceive = true } = overrides;
  return { manifest: { id, enabled, handoff: { canReceive } } };
}

const base = {
  fromId: "general",
  targetId: "vault",
  fromCanInitiate: true,
  depth: 0,
  maxDepth: 2,
  callStack: ["general"],
};

describe("handoff guard rails", () => {
  it("allows a permitted handoff at depth 0", () => {
    expect(checkHandoff({ ...base, target: target() })).toBeNull();
  });

  it("refuses when the caller may not initiate", () => {
    expect(checkHandoff({ ...base, target: target(), fromCanInitiate: false })).toMatch(
      /not permitted to initiate/,
    );
  });

  it("refuses when the target does not exist", () => {
    expect(checkHandoff({ ...base, target: null })).toMatch(/No agent with id "vault"/);
  });

  it("refuses a disabled target", () => {
    expect(checkHandoff({ ...base, target: target({ enabled: false }) })).toMatch(/is disabled/);
  });

  it("refuses a target that does not accept handoffs", () => {
    expect(checkHandoff({ ...base, target: target({ canReceive: false }) })).toMatch(
      /does not accept handoffs/,
    );
  });

  it("refuses a second hop, so a sub-agent cannot hand off again", () => {
    const refusal = checkHandoff({
      ...base,
      fromId: "vault",
      targetId: "coder",
      target: target({ id: "coder" }),
      depth: 1,
      callStack: ["general", "vault"],
    });
    expect(refusal).toMatch(/depth limit of 2 reached/);
  });

  it("refuses a cycle back to an agent already on the stack", () => {
    const refusal = checkHandoff({
      ...base,
      targetId: "general",
      target: target({ id: "general" }),
      callStack: ["general"],
    });
    expect(refusal).toMatch(/would cycle/);
  });

  it("honours a raised depth limit from config", () => {
    expect(
      checkHandoff({
        ...base,
        fromId: "vault",
        targetId: "coder",
        target: target({ id: "coder" }),
        depth: 1,
        maxDepth: 3,
        callStack: ["general", "vault"],
      }),
    ).toBeNull();
  });

  it("checks permission before anything else, so a refusal names the real reason", () => {
    const refusal = checkHandoff({
      ...base,
      fromCanInitiate: false,
      target: null,
      depth: 5,
    });
    expect(refusal).toMatch(/not permitted to initiate/);
  });
});
