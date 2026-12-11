/**
 * Whether attached Lakehouses still exist in Fabric, for the Lakehouses and
 * Repo views: a Lakehouse is live once a workspace listing shows it or a
 * GET on it succeeds, missing on a 404, and unknown otherwise (not checked
 * yet, no workspace to check in, no access, offline). Read-only: GETs only.
 */

import * as vscode from "vscode";
import { FabricApiError } from "../core/errors";
import type { LakehouseAttachment } from "../core/notebookCodec";
import type { IFabricApiClient } from "../core/types";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class LakehouseLiveness implements vscode.Disposable {
  /** Lakehouse ID (lower case) → whether it exists. */
  private readonly state = new Map<string, boolean>();
  private readonly checking = new Set<string>();
  /** Checked without an answer (no access, offline): not asked again. */
  private readonly unanswered = new Set<string>();
  private generation = 0;
  private readonly changed = new vscode.EventEmitter<void>();
  /** Fires when a Lakehouse's state becomes known or changes. */
  readonly onDidChange = this.changed.event;

  constructor(
    private readonly api: IFabricApiClient,
    private readonly tenant: () => Promise<string | undefined>,
  ) {}

  dispose(): void {
    this.changed.dispose();
  }

  /** True when it exists, false when Fabric says it is gone, else unknown. */
  isLive(id: string): boolean | undefined {
    return this.state.get(id.toLowerCase());
  }

  /** Lakehouses a workspace listing just returned exist. */
  markListed(ids: readonly string[]): void {
    let changed = false;
    for (const id of ids) {
      const key = id.toLowerCase();
      changed ||= this.state.get(key) !== true;
      this.state.set(key, true);
    }
    if (changed) {
      this.changed.fire();
    }
  }

  /**
   * Checks, in the background, attached Lakehouses whose state is unknown
   * and whose workspace is known; fires `onDidChange` when an answer
   * changes what is shown.
   */
  check(
    lakehouses: readonly LakehouseAttachment[],
    workspaceOf: (lakehouse: LakehouseAttachment) => string | undefined,
  ): void {
    for (const lakehouse of lakehouses) {
      const key = lakehouse.id.toLowerCase();
      const workspaceId = workspaceOf(lakehouse);
      if (
        this.state.has(key) ||
        this.checking.has(key) ||
        this.unanswered.has(key) ||
        workspaceId === undefined ||
        !GUID.test(lakehouse.id) ||
        !GUID.test(workspaceId)
      ) {
        continue;
      }
      this.checking.add(key);
      void this.probe(key, lakehouse.id, workspaceId, this.generation);
    }
  }

  /** Forgets every answer, so the next render checks again. */
  clear(): void {
    this.generation += 1;
    this.state.clear();
    this.checking.clear();
    this.unanswered.clear();
  }

  private async probe(
    key: string,
    lakehouseId: string,
    workspaceId: string,
    generation: number,
  ): Promise<void> {
    let live: boolean | undefined;
    try {
      const tenantId = await this.tenant();
      if (tenantId !== undefined) {
        await this.api.request({
          method: "GET",
          path: `/workspaces/${workspaceId}/lakehouses/${lakehouseId}`,
          tenantId,
        });
        live = true;
      }
    } catch (error) {
      if (error instanceof FabricApiError && error.status === 404) {
        live = false;
      }
    }
    if (generation !== this.generation) {
      return; // cleared meanwhile: this answer may be stale
    }
    this.checking.delete(key);
    if (live === undefined) {
      this.unanswered.add(key); // until the refresh button or a sign-in change
      return;
    }
    if (this.state.has(key)) {
      return; // a listing answered first; it wins
    }
    this.state.set(key, live);
    this.changed.fire();
  }
}
