import * as vscode from "vscode";
import { FABRIC_SCOPES } from "../core/constants";
import { AuthError } from "../core/errors";
import { FabricApiClient } from "../core/fabricApiClient";
import type { IFabricApiClient } from "../core/types";

interface Profile {
  readonly account: string;
  readonly accountId?: string;
  readonly tenantId?: string;
}

function unavailable(): AuthError {
  return new AuthError("No matching silent Microsoft session is available.", {
    operation: "refresh linked sessions",
    entity: "active Fabric account and tenant",
    remediation: "Check sign-in, then refresh Sessions.",
  });
}

/** No interactive provider, cached credentials or logger on the polling path. */
export function sessionPollingClient(
  current: () => Profile | undefined,
): IFabricApiClient {
  const client = new FabricApiClient({
    async getToken(tenantId) {
      const profile = current();
      const id = profile?.accountId;
      if (!id || profile.tenantId !== tenantId) throw unavailable();
      const scopes = [...FABRIC_SCOPES, `VSCODE_TENANT:${tenantId}`];
      let session: vscode.AuthenticationSession | undefined;
      try {
        session = await vscode.authentication.getSession("microsoft", scopes, {
          silent: true,
          account: { id, label: profile.account },
        });
      } catch {
        // Never propagate provider details into diagnostics or the view.
        throw unavailable();
      }
      const latest = current();
      if (
        latest?.accountId !== id ||
        latest.tenantId !== tenantId ||
        session?.account?.id !== id ||
        typeof session.accessToken !== "string" ||
        !session.accessToken.trim() ||
        !Array.isArray(session.scopes) ||
        session.scopes.length !== scopes.length ||
        !scopes.every((scope) => session.scopes.includes(scope))
      )
        throw unavailable();
      return session.accessToken;
    },
  });
  return {
    request(options) {
      if (options.method !== "GET" || options.service || options.scopes)
        throw unavailable();
      return client.request(options);
    },
  };
}
