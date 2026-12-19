import * as vscode from "vscode";
import { ComputeError } from "../core/errors";
import {
  type NamedItem,
  listLakehouses,
  listUsableCapacities,
} from "../core/fabricCatalog";
import {
  type FabricRequestOptions,
  type IFabricApiClient,
  isRecord,
} from "../core/types";

export type WorkspaceDirectory = Awaited<
  ReturnType<typeof listUsableCapacities>
>;

export interface LakehouseFilter {
  query: string;
  /** null: the workspace itself matched but its listing failed. */
  matches: Map<string, NamedItem[] | null>;
  failed: string[];
}

const MAX_READS = 4;

/** Catalog fallback names and empty pages cannot establish search coverage. */
function validatePage(body: unknown): void {
  if (
    !isRecord(body) ||
    !Array.isArray(body.value) ||
    (body.continuationToken != null &&
      typeof body.continuationToken !== "string") ||
    !body.value.every(
      (item: unknown) =>
        isRecord(item) &&
        typeof item.id === "string" &&
        item.id.trim() !== "" &&
        typeof item.displayName === "string" &&
        item.displayName.trim() !== "",
    )
  ) {
    throw new ComputeError(
      "Cannot filter Lakehouses: Fabric returned an invalid workspace or Lakehouse listing.",
      {
        operation: "filter Lakehouses",
        entity: "signed-in tenant",
        remediation: "Refresh the listing and retry the filter.",
      },
    );
  }
}

export class LakehouseSearch {
  private readonly pending = new Set<Promise<unknown>>();
  // Keyed by tenant; account changes clear it via signIn.onDidChange ->
  // LakehousesView.identityChanged() -> clearFilter() -> clear().
  private sweep?: {
    tenantId: string;
    directory: WorkspaceDirectory;
    lists: Map<string, NamedItem[] | null>;
  };

  constructor(private readonly api: IFabricApiClient) {}

  /** Share slots across replacement searches; check cancellation between pages too. */
  private async read<T>(
    options: FabricRequestOptions,
    cancelled: () => boolean,
  ) {
    while (this.pending.size >= MAX_READS && !cancelled()) {
      await Promise.race(this.pending);
    }
    if (cancelled()) throw new vscode.CancellationError();
    const response = this.api.request<T>(options);
    const settled = response.catch(() => undefined);
    this.pending.add(settled);
    try {
      const page = await response;
      if (options.path.startsWith("/workspaces")) validatePage(page.body);
      return page;
    } finally {
      this.pending.delete(settled);
    }
  }

  /** Forget the last sweep; the next query re-reads every workspace. */
  clear(): void {
    this.sweep = undefined;
  }

  /** Later queries filter the last complete sweep in memory until clear(). */
  async run(tenantId: string, query: string, obsolete: () => boolean) {
    const sweep =
      this.sweep?.tenantId === tenantId
        ? this.sweep
        : await this.readAll(tenantId, obsolete);
    if (!sweep || obsolete()) return;
    const { directory, lists } = sweep;
    const filter: LakehouseFilter = { query, matches: new Map(), failed: [] };
    const needle = query.toLowerCase();
    const matches = (item: NamedItem) =>
      item.displayName.toLowerCase().includes(needle);
    for (const workspace of directory.workspaces) {
      const all = matches(workspace);
      const items = lists.get(workspace.id);
      if (!items) filter.failed.push(workspace.displayName);
      const children = all ? (items ?? null) : (items ?? []).filter(matches);
      if (all || children?.length) filter.matches.set(workspace.id, children);
    }
    return { directory, filter };
  }

  private readAll(tenantId: string, obsolete: () => boolean) {
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Filtering Lakehouses across workspaces",
        cancellable: true,
      },
      async (progress, token) => {
        const cancelled = () => obsolete() || token.isCancellationRequested;
        const api: IFabricApiClient = {
          request: (options) => this.read(options, cancelled),
        };
        const directory = await listUsableCapacities(api, tenantId).catch(
          (error) => {
            if (!cancelled()) throw error;
          },
        );
        if (!directory || cancelled()) return;
        const { workspaces } = directory;
        // null: listing failed; kept until clear() so "Refresh to retry" holds.
        const lists = new Map<string, NamedItem[] | null>();
        const remaining = workspaces.values();
        let completed = 0;
        async function worker() {
          for (const workspace of remaining) {
            if (cancelled()) return;
            lists.set(
              workspace.id,
              await listLakehouses(api, tenantId, workspace.id).catch(
                () => null,
              ),
            );
            if (!cancelled())
              progress.report({
                message: `${++completed} of ${workspaces.length} workspaces`,
                increment: 100 / workspaces.length,
              });
          }
        }
        await Promise.all(Array.from({ length: MAX_READS }, worker));
        // A cancelled sweep is partial: never cache it.
        if (cancelled()) return;
        return (this.sweep = { tenantId, directory, lists });
      },
    );
  }
}
