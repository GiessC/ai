import type { Config, RoleName } from "../config.js";
import type { Logger } from "../observability/log.js";
import { CapabilityCache } from "./capabilities.js";
import { OpenAICompatibleProvider, endpointId, type EndpointSpec } from "./openaiCompatible.js";
import {
  ProviderError,
  RoleUnavailableError,
  unknownCapabilities,
  type CompletionChunk,
  type CompletionRequest,
  type CompletionResult,
  type EndpointCapabilities,
} from "./types.js";

/**
 * Maps role names to ordered endpoint lists and runs requests against them.
 *
 * Roles resolve at request time, not at boot, so a config reload can repoint a
 * role without a restart. Multiple endpoints under one role are failover in
 * declaration order — this is not a load balancer and must not become one.
 */

export interface ModelCallRecord {
  role: RoleName;
  url: string;
  model: string;
  attempt: number;
  latencyMs: number;
  ok: boolean;
  error?: string;
}

export interface PoolOptions {
  getConfig: () => Config;
  logger: Logger;
  /** Called once per endpoint attempt, for the `model_call` span. */
  onCall?: (record: ModelCallRecord) => void;
}

export interface EndpointStatus {
  url: string;
  model: string;
  label: string;
  reachable: boolean;
  capabilities: EndpointCapabilities;
}

export interface RoleStatus {
  role: RoleName;
  reachable: boolean;
  endpoints: EndpointStatus[];
}

function toSpec(ep: {
  url: string;
  model: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeout_ms?: number;
  label?: string;
}): EndpointSpec {
  return {
    url: ep.url,
    model: ep.model,
    ...(ep.apiKey ? { apiKey: ep.apiKey } : {}),
    ...(ep.headers ? { headers: ep.headers } : {}),
    ...(ep.timeout_ms !== undefined ? { timeoutMs: ep.timeout_ms } : {}),
    ...(ep.label ? { label: ep.label } : {}),
  };
}

export class ProviderPool {
  private readonly caps: CapabilityCache;
  private readonly providers = new Map<string, OpenAICompatibleProvider>();

  constructor(private readonly opts: PoolOptions) {
    const cfg = opts.getConfig();
    this.caps = new CapabilityCache({
      timeoutMs: cfg.providers.probe_timeout_ms,
      ttlMs: cfg.providers.capability_ttl_ms,
    });
  }

  private get config(): Config {
    return this.opts.getConfig();
  }

  /** Endpoint specs declared for a role, in failover order. */
  endpointsFor(role: RoleName): EndpointSpec[] {
    const declared = this.config.roles[role];
    if (!declared) return [];
    return declared.endpoints.map(toSpec);
  }

  hasRole(role: RoleName): boolean {
    return Boolean(this.config.roles[role]);
  }

  roleNames(): RoleName[] {
    return Object.keys(this.config.roles);
  }

  /** Providers are memoized per endpoint identity so capability updates stick. */
  private providerFor(role: RoleName, ep: EndpointSpec): OpenAICompatibleProvider {
    const key = `${role}::${endpointId(ep)}`;
    let provider = this.providers.get(key);
    if (!provider) {
      provider = new OpenAICompatibleProvider({
        role,
        endpoint: ep,
        defaultTimeoutMs: this.config.gateway.request_timeout_ms,
        ...(this.caps.peek(ep) ? { capabilities: this.caps.peek(ep)! } : {}),
      });
      this.providers.set(key, provider);
    }
    const cached = this.caps.peek(ep);
    if (cached) provider.setCapabilities(cached);
    return provider;
  }

  /** Probes every endpoint of every declared role. Used at boot, reload, and by `doctor`. */
  async probeAll(force = false): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    for (const role of this.roleNames()) {
      for (const ep of this.endpointsFor(role)) {
        jobs.push(
          this.caps.get(ep, force).then((caps) => {
            this.providerFor(role, ep).setCapabilities(caps);
          }),
        );
      }
    }
    await Promise.all(jobs);
  }

  /** Capabilities of the first reachable endpoint for a role, or an unreachable stub. */
  async capabilitiesFor(role: RoleName): Promise<EndpointCapabilities> {
    for (const ep of this.endpointsFor(role)) {
      const caps = await this.caps.get(ep);
      if (caps.reachable) return caps;
    }
    return unknownCapabilities(`no reachable endpoint for role "${role}"`);
  }

  /** Cached-only view; never triggers a probe. Safe on hot paths. */
  peekCapabilities(role: RoleName): EndpointCapabilities {
    for (const ep of this.endpointsFor(role)) {
      const caps = this.caps.peek(ep);
      if (caps?.reachable) return caps;
    }
    return unknownCapabilities(`no reachable endpoint cached for role "${role}"`);
  }

  /**
   * Effective context length for budget math: what the endpoint reported, or the
   * configured conservative assumption when it reported nothing.
   */
  contextLengthFor(role: RoleName): number {
    return this.peekCapabilities(role).contextLength ?? this.config.providers.assumed_context;
  }

  async isRoleReachable(role: RoleName): Promise<boolean> {
    return (await this.capabilitiesFor(role)).reachable;
  }

  async status(): Promise<RoleStatus[]> {
    const out: RoleStatus[] = [];
    for (const role of this.roleNames()) {
      const endpoints: EndpointStatus[] = [];
      for (const ep of this.endpointsFor(role)) {
        const caps = await this.caps.get(ep);
        endpoints.push({
          url: ep.url,
          model: ep.model,
          label: endpointId(ep),
          reachable: caps.reachable,
          capabilities: caps,
        });
      }
      out.push({ role, reachable: endpoints.some((e) => e.reachable), endpoints });
    }
    return out;
  }

  /**
   * The error a caller should surface when a role has nothing reachable behind
   * it. Naming every URL attempted is the point: this is the most common
   * failure in the system and the message has to be actionable without opening
   * a log.
   */
  async describeUnavailable(role: RoleName): Promise<RoleUnavailableError> {
    const attempts: Array<{ ep: EndpointSpec; detail: string }> = [];
    for (const ep of this.endpointsFor(role)) {
      const caps = await this.caps.get(ep);
      attempts.push({ ep, detail: caps.detail ?? (caps.reachable ? "reachable" : "unreachable") });
    }
    return this.unavailable(role, attempts);
  }

  private unavailable(role: RoleName, attempts: Array<{ ep: EndpointSpec; detail: string }>): RoleUnavailableError {
    return new RoleUnavailableError(
      role,
      attempts.map((a) => ({ url: a.ep.url, model: a.ep.model, detail: a.detail })),
    );
  }

  /** Non-streaming completion with failover across a role's endpoints. */
  async complete(role: RoleName, req: CompletionRequest): Promise<CompletionResult> {
    const endpoints = this.endpointsFor(role);
    if (!endpoints.length) throw this.unavailable(role, []);
    const attempts: Array<{ ep: EndpointSpec; detail: string }> = [];

    for (const [i, ep] of endpoints.entries()) {
      const provider = this.providerFor(role, ep);
      // Ensure capabilities are known before shaping the body.
      provider.setCapabilities(await this.caps.get(ep));
      const started = Date.now();
      try {
        const result = await provider.complete(req);
        this.opts.onCall?.({
          role,
          url: ep.url,
          model: ep.model,
          attempt: i,
          latencyMs: Date.now() - started,
          ok: true,
        });
        return result;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.opts.onCall?.({
          role,
          url: ep.url,
          model: ep.model,
          attempt: i,
          latencyMs: Date.now() - started,
          ok: false,
          error: detail,
        });
        attempts.push({ ep, detail });
        if (err instanceof ProviderError && !err.retryable) throw err;
        this.caps.markUnreachable(ep, detail);
        this.opts.logger.warn(
          { role, url: ep.url, model: ep.model, err: detail },
          "endpoint failed, trying next in role",
        );
      }
    }
    throw this.unavailable(role, attempts);
  }

  /**
   * Streaming completion with failover. Failover only applies before the first
   * chunk reaches the caller — once bytes are out, a retry would duplicate them.
   */
  async *stream(role: RoleName, req: CompletionRequest): AsyncIterable<CompletionChunk> {
    const endpoints = this.endpointsFor(role);
    if (!endpoints.length) throw this.unavailable(role, []);
    const attempts: Array<{ ep: EndpointSpec; detail: string }> = [];

    for (const [i, ep] of endpoints.entries()) {
      const provider = this.providerFor(role, ep);
      provider.setCapabilities(await this.caps.get(ep));
      const started = Date.now();
      let emitted = false;
      try {
        for await (const chunk of provider.stream(req)) {
          emitted = true;
          yield chunk;
        }
        this.opts.onCall?.({
          role,
          url: ep.url,
          model: ep.model,
          attempt: i,
          latencyMs: Date.now() - started,
          ok: true,
        });
        return;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.opts.onCall?.({
          role,
          url: ep.url,
          model: ep.model,
          attempt: i,
          latencyMs: Date.now() - started,
          ok: false,
          error: detail,
        });
        if (emitted) throw err;
        attempts.push({ ep, detail });
        if (err instanceof ProviderError && !err.retryable) throw err;
        this.caps.markUnreachable(ep, detail);
        this.opts.logger.warn(
          { role, url: ep.url, model: ep.model, err: detail },
          "endpoint failed mid-stream setup, trying next in role",
        );
      }
    }
    throw this.unavailable(role, attempts);
  }

  invalidateCapabilities(): void {
    this.caps.invalidate();
    this.providers.clear();
  }
}
