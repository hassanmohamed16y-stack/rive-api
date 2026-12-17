import { SetMetadata } from "@nestjs/common";

/** RIV-REV-005: least privilege for the AI agent's tokens. */
/** `orders:cancel` is separate from `orders:write` on purpose (P2b-S2-4): free text from a customer reaches the agent, so cancelling must be a deliberate extra grant. */
export const AGENT_SCOPES = ["read", "orders:write", "orders:cancel", "alerts:write"] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

export interface AgentPrincipal {
  /** Stable, non-secret name of the credential; written to the audit log as the actor. */
  id: string;
  scopes: readonly AgentScope[];
}

export const AGENT_SCOPE_KEY = "agent:scope";
/** Declares the scope an agent endpoint needs. An endpoint without it is refused (fail closed). */
export const RequireAgentScope = (scope: AgentScope) => SetMetadata(AGENT_SCOPE_KEY, scope);

export interface ParsedAgentToken extends AgentPrincipal {
  token: string;
}

/**
 * AGENT_SERVICE_TOKENS = "id|scope+scope|token,id2|scope|token2"
 *   e.g. "n8n-read|read|<32+ chars>,n8n-ops|read+orders:write|<32+ chars>"
 * Several tokens can be valid at once, so a token is rotated without downtime (add the new one, move n8n over, delete the
 * old one = revoked). Any malformed entry invalidates the whole setting: the agent API then answers 503 instead of
 * silently running with a broader or different configuration than the owner meant.
 */
export function parseAgentTokens(raw: string | undefined): ParsedAgentToken[] {
  if (!raw || !raw.trim()) return [];
  const out: ParsedAgentToken[] = [];
  const ids = new Set<string>();
  for (const entry of raw.split(",")) {
    const [id, scopeList, token, ...extra] = entry.trim().split("|");
    if (extra.length > 0 || !id || !scopeList || !token)
      throw new Error("AGENT_SERVICE_TOKENS entry must be id|scopes|token");
    if (!/^[a-z0-9][a-z0-9_-]{1,39}$/i.test(id)) throw new Error("AGENT_SERVICE_TOKENS id is not valid");
    if (ids.has(id)) throw new Error("AGENT_SERVICE_TOKENS ids must be unique");
    if (token.length < 32) throw new Error("AGENT_SERVICE_TOKENS token must be at least 32 characters");
    const scopes = scopeList.split("+") as AgentScope[];
    if (scopes.length === 0 || scopes.some((s) => !(AGENT_SCOPES as readonly string[]).includes(s))) {
      throw new Error("AGENT_SERVICE_TOKENS scope is not valid");
    }
    ids.add(id);
    out.push({ id, scopes: [...new Set(scopes)], token });
  }
  return out;
}
