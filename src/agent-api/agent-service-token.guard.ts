import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { timingSafeStringEqual } from "../common/utils/timing-safe-compare";
import {
  AGENT_SCOPES,
  AGENT_SCOPE_KEY,
  AgentPrincipal,
  AgentScope,
  ParsedAgentToken,
  parseAgentTokens,
} from "./agent-principal";

/**
 * Authenticates the AI agent (n8n) with a service token: Authorization: Bearer <token>.
 *
 * RIV-REV-005
 *  - AGENT_SERVICE_TOKENS lists named, scoped tokens ("id|read+orders:write|token,..."): a read-only workflow cannot
 *    change orders, several tokens can be valid during a rotation, and removing one revokes it.
 *  - The legacy single AGENT_SERVICE_TOKEN keeps working (all scopes, principal "legacy") so nothing breaks on deploy,
 *    but only when AGENT_SERVICE_TOKENS is not set; moving to scoped tokens is the documented target (docs/AGENT_API.md).
 *  - Every endpoint must declare the scope it needs; one that does not is refused.
 *  - The matched principal is stored on the request so audit entries name WHICH credential acted.
 *  - No usable token configured (or a malformed setting) = API switched off (503).
 */
@Injectable()
export class AgentServiceTokenGuard implements CanActivate {
  private readonly logger = new Logger(AgentServiceTokenGuard.name);
  private legacyWarned = false;

  constructor(private readonly reflector: Reflector = new Reflector()) {}

  private configuredTokens(): ParsedAgentToken[] {
    let scoped: ParsedAgentToken[];
    try {
      scoped = parseAgentTokens(process.env.AGENT_SERVICE_TOKENS);
    } catch (error) {
      this.logger.error(`Agent API disabled: ${(error as Error).message}`);
      throw new ServiceUnavailableException("Agent API is not enabled");
    }
    if (scoped.length > 0) return scoped;
    const legacy = process.env.AGENT_SERVICE_TOKEN;
    if (process.env.NODE_ENV === "production" && legacy) {
      // P2-D-002: the all-scope legacy token is not accepted in production; set scoped AGENT_SERVICE_TOKENS.
      this.logger.error(
        "Agent API disabled: production requires scoped AGENT_SERVICE_TOKENS (the legacy token is ignored)",
      );
      throw new ServiceUnavailableException("Agent API is not enabled");
    }
    if (legacy && legacy.length >= 32) {
      if (!this.legacyWarned) {
        this.legacyWarned = true;
        this.logger.warn(
          "Agent API is using the legacy all-powerful AGENT_SERVICE_TOKEN; switch to scoped AGENT_SERVICE_TOKENS",
        );
      }
      return [{ id: "legacy", scopes: AGENT_SCOPES, token: legacy }];
    }
    throw new ServiceUnavailableException("Agent API is not enabled");
  }

  canActivate(context: ExecutionContext): boolean {
    const tokens = this.configuredTokens();
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      agentPrincipal?: AgentPrincipal;
    }>();
    const header = request.headers["authorization"];
    const value = Array.isArray(header) ? header[0] : header;
    const presented = value?.startsWith("Bearer ") ? value.slice("Bearer ".length) : undefined;

    // Compare against every configured token (no early exit) so timing does not reveal which one matched.
    let matched: ParsedAgentToken | undefined;
    for (const candidate of tokens) {
      if (timingSafeStringEqual(presented, candidate.token) && !matched) matched = candidate;
    }
    if (!matched) throw new UnauthorizedException("Invalid agent token");

    const needed = this.reflector.getAllAndOverride<AgentScope | undefined>(AGENT_SCOPE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!needed || !matched.scopes.includes(needed)) {
      throw new ForbiddenException("This agent token is not allowed to do that");
    }
    request.agentPrincipal = { id: matched.id, scopes: matched.scopes };
    return true;
  }
}
