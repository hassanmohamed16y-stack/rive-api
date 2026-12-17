import {
  ExecutionContext,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { AgentPrincipal, RequireAgentScope, parseAgentTokens } from "./agent-principal";
import { AgentServiceTokenGuard } from "./agent-service-token.guard";
import { AgentApiController } from "./agent-api.controller";
import { AgentReturnsController } from "../returns/returns.controller";
import { AgentAlertsController } from "../push/push.controller";

const TOKEN = "a".repeat(32);
const READ = "r".repeat(40);
const WRITE = "w".repeat(40);

class Dummy {
  @RequireAgentScope("read") readOnly() {}
  @RequireAgentScope("orders:write") write() {}
  undeclared() {}
}

function ctx(authorization: string | string[] | undefined, handler: keyof Dummy = "readOnly") {
  const request: {
    headers: Record<string, unknown>;
    agentPrincipal?: AgentPrincipal;
  } = { headers: { authorization } };
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => Dummy.prototype[handler],
    getClass: () => Dummy,
  } as unknown as ExecutionContext;
  return { context, request };
}

describe("AgentServiceTokenGuard", () => {
  const saved = {
    legacy: process.env.AGENT_SERVICE_TOKEN,
    scoped: process.env.AGENT_SERVICE_TOKENS,
  };
  afterEach(() => {
    for (const [key, v] of [
      ["AGENT_SERVICE_TOKEN", saved.legacy],
      ["AGENT_SERVICE_TOKENS", saved.scoped],
    ] as const) {
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
  });
  beforeEach(() => {
    delete process.env.AGENT_SERVICE_TOKEN;
    delete process.env.AGENT_SERVICE_TOKENS;
  });
  const guard = new AgentServiceTokenGuard(new Reflector());

  describe("P2-D-002: the legacy all-scope token is not accepted in production", () => {
    const nodeEnv = process.env.NODE_ENV;
    afterEach(() => {
      process.env.NODE_ENV = nodeEnv;
    });
    it("P3-5-D002a: production + legacy token only => 503, even with the right token", () => {
      process.env.NODE_ENV = "production";
      process.env.AGENT_SERVICE_TOKEN = TOKEN;
      expect(() => guard.canActivate(ctx(`Bearer ${TOKEN}`).context)).toThrow(ServiceUnavailableException);
    });
    it("P3-5-D002b: production + scoped token works", () => {
      process.env.NODE_ENV = "production";
      process.env.AGENT_SERVICE_TOKENS = `n8n|read|${READ}`;
      expect(guard.canActivate(ctx(`Bearer ${READ}`).context)).toBe(true);
    });
  });

  describe("legacy single token (still supported, all scopes)", () => {
    it("is switched off (503) when no token is configured", () => {
      expect(() => guard.canActivate(ctx(`Bearer ${TOKEN}`).context)).toThrow(ServiceUnavailableException);
    });
    it("is switched off when the configured token is shorter than 32 chars", () => {
      process.env.AGENT_SERVICE_TOKEN = "short";
      expect(() => guard.canActivate(ctx("Bearer short").context)).toThrow(ServiceUnavailableException);
    });
    it("accepts the right bearer token and names the principal 'legacy'", () => {
      process.env.AGENT_SERVICE_TOKEN = TOKEN;
      const { context, request } = ctx(`Bearer ${TOKEN}`, "write");
      expect(guard.canActivate(context)).toBe(true);
      expect(request.agentPrincipal?.id).toBe("legacy");
    });
    it("accepts the header when sent as an array", () => {
      process.env.AGENT_SERVICE_TOKEN = TOKEN;
      expect(guard.canActivate(ctx([`Bearer ${TOKEN}`]).context)).toBe(true);
    });
    it.each([
      ["wrong token", `Bearer ${"b".repeat(32)}`],
      ["same prefix, longer", `Bearer ${TOKEN}x`],
      ["same prefix, shorter", `Bearer ${TOKEN.slice(1)}`],
      ["no scheme", TOKEN],
      ["lowercase scheme", `bearer ${TOKEN}`],
      ["Basic scheme", `Basic ${TOKEN}`],
      ["empty bearer", "Bearer "],
      ["missing header", undefined],
    ])("rejects: %s", (_name, header) => {
      process.env.AGENT_SERVICE_TOKEN = TOKEN;
      expect(() => guard.canActivate(ctx(header as string | undefined).context)).toThrow(UnauthorizedException);
    });
  });

  describe("RIV-REV-005 scoped tokens", () => {
    beforeEach(() => {
      process.env.AGENT_SERVICE_TOKENS = `n8n-read|read|${READ},n8n-ops|read+orders:write|${WRITE}`;
    });
    it("a read-only token can read but is refused (403) on a write endpoint", () => {
      expect(guard.canActivate(ctx(`Bearer ${READ}`, "readOnly").context)).toBe(true);
      expect(() => guard.canActivate(ctx(`Bearer ${READ}`, "write").context)).toThrow(ForbiddenException);
    });
    it("a read+write token can do both, and the request carries its id for the audit trail", () => {
      const { context, request } = ctx(`Bearer ${WRITE}`, "write");
      expect(guard.canActivate(context)).toBe(true);
      expect(request.agentPrincipal).toEqual({
        id: "n8n-ops",
        scopes: ["read", "orders:write"],
      });
    });
    it("the legacy token is ignored once scoped tokens exist (no hidden super-key)", () => {
      process.env.AGENT_SERVICE_TOKEN = TOKEN;
      expect(() => guard.canActivate(ctx(`Bearer ${TOKEN}`).context)).toThrow(UnauthorizedException);
    });
    it("rotation: both old and new are valid together; removing the old one revokes it", () => {
      const next = "n".repeat(40);
      process.env.AGENT_SERVICE_TOKENS = `n8n-ops|read+orders:write|${WRITE},n8n-ops-2|read+orders:write|${next}`;
      expect(guard.canActivate(ctx(`Bearer ${WRITE}`, "write").context)).toBe(true);
      expect(guard.canActivate(ctx(`Bearer ${next}`, "write").context)).toBe(true);
      process.env.AGENT_SERVICE_TOKENS = `n8n-ops-2|read+orders:write|${next}`;
      expect(() => guard.canActivate(ctx(`Bearer ${WRITE}`, "write").context)).toThrow(UnauthorizedException);
    });
    it("an endpoint that declares no scope is refused even for a valid token (fail closed)", () => {
      expect(() => guard.canActivate(ctx(`Bearer ${WRITE}`, "undeclared").context)).toThrow(ForbiddenException);
    });
    it("a malformed setting switches the API off (503) instead of guessing", () => {
      process.env.AGENT_SERVICE_TOKENS = `bad|read|short`;
      expect(() => guard.canActivate(ctx(`Bearer ${READ}`).context)).toThrow(ServiceUnavailableException);
    });
  });

  describe("parseAgentTokens", () => {
    it("rejects duplicate ids, unknown scopes, short tokens and extra fields", () => {
      expect(() => parseAgentTokens(`ab|read|${READ},ab|read|${WRITE}`)).toThrow(/unique/);
      expect(() => parseAgentTokens(`ab|root|${READ}`)).toThrow(/scope/);
      expect(() => parseAgentTokens(`ab|read|short`)).toThrow(/32/);
      expect(() => parseAgentTokens(`ab|read|${READ}|x`)).toThrow();
      expect(parseAgentTokens("")).toEqual([]);
    });
  });

  describe("every handler of every agent controller declares a scope", () => {
    const reflector = new Reflector();
    it.each([
      ["AgentApiController", AgentApiController],
      ["AgentReturnsController", AgentReturnsController],
      ["AgentAlertsController", AgentAlertsController],
    ])("%s", (_n, controller) => {
      const proto = (controller as unknown as { prototype: Record<string, unknown> }).prototype;
      const handlers = Object.getOwnPropertyNames(proto).filter(
        (k) => k !== "constructor" && typeof proto[k] === "function",
      );
      expect(handlers.length).toBeGreaterThan(0);
      for (const h of handlers) {
        expect(reflector.get("agent:scope", proto[h] as never)).toBeDefined();
      }
    });
  });
});
