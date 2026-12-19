# Architecture

Fabric Connect is a local-first VS Code extension: code stays in a git working
tree and executes on Microsoft Fabric through Lakehouse-hosted Livy sessions
or batches. Queries use existing remote data services. The extension does not
publish, deploy, create, update or delete workspace items.

This describes the **current source**, including features under
[Unreleased](../CHANGELOG.md#unreleased). A released VSIX may not contain all of
them. For repository layout and build commands, see [Development](development.md);
for exact user-facing behavior, see the [user guide](user-guide.md).

## Boundaries

`src/extension.ts` is the composition root. It constructs services and registers
commands, serializers, kernels, tree views, code lenses and GUID hovers through
the stable VS Code API. Wiring is explicit; there is no DI container.

| Layer         | Responsibilities and representative modules                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/core/`   | VS Code-independent codecs, validated configuration, API/write policy, host resolution, session lifecycle, queries, item indexing, module bundles and Spark job requests |
| `src/vscode/` | VS Code authentication, filesystem/state adapters, notebook and text execution, execution-host selection, local bindings, views, webviews and module staging             |
| `test/`       | Native `node:test` tests, scripted HTTP and VS Code stand-ins; no live tenant needed                                                                                     |

Shared types in `src/core/types.ts` include `IAuthProvider`, `ITargetResolver`,
`IFabricApiClient`, request/response types and a structural cancellation token.
Other boundaries live beside their implementations, including
`ILivySessionManager` in `livySessionManager.ts`. Core modules may use Node APIs,
but never import `vscode`. There is no universal Spark transport/plugin framework.

## Execution flow

```text
Notebook editor / source-text code lens / file or selection
  -> resolve tenant and Lakehouse host
  -> prepare cell language and local %run expansion
-> prepare a Local source bundle or keyed Local wheel setup
  -> acquire/reuse/reattach a Livy session (or high-concurrency REPL)
     and bootstrap display()
  -> serialize statements through the session queue
  -> submit and poll through FabricApiClient
  -> decode text, tables and errors into notebook/output/results UI
```

The Livy version is explicit in `src/core/constants.ts` (`2023-12-01`):
`/workspaces/{workspace}/lakehouses/{lakehouse}/livyapi/versions/{version}`.
This is remote execution of local code, **not** a local Python process with a
remote Spark Connect `spark` object. Microsoft describes
[Livy sessions and batches](https://learn.microsoft.com/en-us/fabric/data-engineering/api-livy-overview)
as Spark compute associated with a Lakehouse, without requiring notebook or
Spark Job Definition items.

### Session modes

The Configuration session details and status indicator share a local
snapshot. The Sessions pane checks the host's [paginated session list](https://learn.microsoft.com/en-us/rest/api/fabric/lakehouse/livy-sessions/list-livy-sessions)
against saved links for the active account in this VS Code workspace.
The account key is not a Fabric submitter object ID. A host listing alone
does not establish ownership. `InProgress` includes cancelling work;
`NotStarted` includes queued and starting work. A missing `isHighConcurrency`
flag does not establish isolation. Join must verify the existing session or
REPL without entering the normal acquisition path, which can create compute.

**Timeout boundary.** Microsoft documents a [notebook portal timeout
control](https://learn.microsoft.com/en-us/fabric/data-engineering/author-execute-notebook#session-timeout-config)
and a [workspace Spark timeout setting](https://learn.microsoft.com/en-us/fabric/data-engineering/workspace-admin-settings).
Neither establishes a public operation to extend a running
[Livy session](https://learn.microsoft.com/en-us/fabric/data-engineering/get-started-api-livy)
or [HC context](https://learn.microsoft.com/en-us/fabric/data-engineering/high-concurrency-livy).
The required permissions and effect on other REPLs remain unverified. The
extension does not add a write route or submit keepalive statements.
Client request timeouts do not change Spark session expiry.

`fabric-connect.sessionMode` selects how runs share Spark, read once per
session operation by `LivySessionManager` so every caller (notebooks,
files, Explorer previews and session commands) agrees:

- **Isolated** (default): one standard Livy session per notebook URI, and
  one for plain files, per tenant/workspace/Lakehouse/Environment.
- **High concurrency**: Fabric's
  [high-concurrency Livy API](https://learn.microsoft.com/en-us/fabric/data-engineering/high-concurrency-livy).
  Each notebook (and the plain-file runner) acquires its own REPL via
  `POST …/highConcurrencySessions`, polls until the REPL has a Livy session
  and REPL ID, then runs statements at
  `…/highConcurrencySessions/{livySessionId}/repls/{replId}/statements`.
  Compatible acquires for a host send the same hashed `sessionTag` and the same
  `conf` (`spark.highConcurrency.max` = `HC_MAX_REPLS`, plus the Environment),
  requesting reuse of an eligible active Livy session under the same account.
  Distinct HC handles and REPL IDs can reference the same underlying `sessionId`;
  matching tags alone do not prove packing. A fresh-session setup
  (a Local wheel) adds its key to the tag, so different wheels never share
  a Livy session. Acquires for one tag are serialized in the client because
  Fabric documents that rapid concurrent acquires may start extra sessions;
  Fabric controls packing and can return another underlying session if the
  existing one is full, unavailable or incompatible, or other clients race.
  Statements always use the returned Livy session and REPL IDs without replay
  to force sharing.
  Restart acquires the new REPL before deleting the old one, because
  deleting the last REPL ends the shared Livy session; restarts of one
  notebook queue, and a failed restart keeps the old REPL. Cancelling a
  queued acquire or restart returns at once without a request. Saved REPL handles
  use a separate `livy-hc-session/…` workspace-state key. An empty successful
  saved-handle GET polls that same resource rather than discarding the handle
  and acquiring again; timeout leaves the handle and setup state tracked.
  A failed submit
  asks Fabric for the HC session; only a 404 or a `Dead`/`Killed`/`Failed`
  state drops the handle.

### Host and tenant resolution

Selecting an execution host saves a **workspace and Lakehouse**, plus an
optional Environment. The workspace's capacity is derived metadata used for
status, validation and billing context; it is not a separate selection.

Notebook execution uses these rules:

1. A per-notebook local Lakehouse binding, when present, supplies the default
   without rewriting the notebook.
2. Otherwise the notebook's default Lakehouse and its **metadata workspace**
   are used. Missing workspace metadata is an error, not a target-workspace
   fallback. An unbound placeholder/logical default is refused instead of
   silently running against the execution host.
3. With no default, use the selected execution host, prompting for one when
   needed. A legacy capacity-only profile is incomplete and does not enable
   execution.

The tenant comes from the mapped folder target, else the repo sign-in, else the
execution host. When using the execution host, a mapped target in a different
tenant is refused. A valid notebook default can run without an execution host
when its tenant is known. Its own host workspace determines billing; another
selected execution host does not relocate that default.

The `.platform` item index identifies local logical IDs. Fabric documents the
use of logical identifiers for attached notebook resources in
[notebook source control](https://learn.microsoft.com/en-us/fabric/data-engineering/notebook-source-control-deployment).
Local bindings bridge those IDs to physical Lakehouses on this machine.

**Spark Job Definitions differ:** their settings provide a default Lakehouse ID
but no workspace. If that ID is bound, the folder's target workspace supplies
the workspace; without a suitable target execution fails. A job with no bound
default uses the execution host. Main files and libraries are staged and submitted
as a Livy batch, separate from interactive notebook state.

### Sessions, modules and fidelity

- `LivySessionManager` queues statements, reuses sessions and persists IDs through
  a VS Code workspace-state adapter for reattachment. Reuse is per execution
  tenant, workspace, Lakehouse and optional Environment, not statement
  language. Notebooks additionally use a hashed local notebook URI, so other
  notebooks and loose files cannot reuse their globals. The notebook and source
  editors for one URI share its session.
  Reattachment replaces a saved session only on HTTP 404, an empty
  answer or a dead session state; any other failure to check it fails the run with recovery steps
  and keeps the saved ID. `stopSession` clears the saved ID before its
  DELETE, so stopping drops it even when the DELETE fails.
- HTTP 404 and the specifically recognized HTTP 400 terminal/dead-session
  rejection invalidate only the matching local generation. Original errors
  remain visible; failed code is never replayed automatically. The next
  explicit run acquires a fresh session and setup state must be rebuilt.
- Local Python modules are bundled into a deterministic ZIP that travels
  base64-encoded inside the statement; the driver writes it to its temp
  folder and adds it to the session. Nothing is written to OneLake, so the
  host needs no write access, and the statement size limit bounds the
  bundle. A content-hashed name makes resending unchanged sources a no-op in
  the session. Remote mode stages nothing; switching to it does not undo
  prior staging in an already-running session.
- Local Wheel mode discovers direct sibling wheels as a strict offline wheelhouse, streams their bytes through sequential Livy statements in 256 KiB chunks, reconstructs and hash-verifies them in driver-local temporary storage, and installs the selected pure-Python wheel with pip restricted to that wheelhouse. The driver adds the installed target to `sys.path`, packages it as a ZIP, and distributes it with `SparkContext.addPyFile`; one Spark task checks a unique manifest sentinel. This preflight does not visit every executor: Spark `addPyFile` behavior covers reused and future workers. Wheel bytes are never written to OneLake. Temporary wheel files remain for the Livy session lifetime. Remote mode continues using the attached Fabric Environment and never uses the local wheelhouse. Setup failure or cancellation blocks user code and leaves setup inactive; a later attempt replaces the session. Pure-Python wheels only; native extensions, meaningful `.pth` files, unpacked-resource assumptions, network dependency resolution and total transfer caps are unsupported. shortcut: wheelhouse transfer is unbounded, add a cap after live Fabric limits are measured.

- Module bundles live on the driver and end with the session; Spark job files are removed by their own run
  once the job has ended, its cancellation was accepted (a 404 on the
  cancel counts as accepted: the batch is gone) or Fabric provably did
  not accept its submit (a 4xx answer, a never-sent socket code, a sign-in failure
  or the write policy). They are kept when the submit may have reached
  Fabric, the extension loses track of the job or Fabric refuses to cancel
  it. Cleanup
  is best effort; service-side expiry
  is not a guaranteed scratch-deletion trigger.
- `notebookCodec.ts` and `notebookSourceCodec.ts` preserve unknown metadata and
  untouched source representations. Fidelity/minimal-diff tests cover portal
  JSON and Fabric git source formats; execution outputs are transient.
- `CachedItemIndex` is invalidated by `.platform` file changes and supports
  local `%run`, logical-ID detection and hovers. `%run` inlines local Python
  cells by item display name; it never runs a deployed copy.
- The private versioned `_fabric_connect_execution` descriptor is prepended to
  Python notebook cells at module level, without modifying notebook sources or
  Fabric's read-only runtime context. It records real host IDs, notebook scope,
  module mode and explicitly selected Variable Library values. The opt-in
  `variableLibraries` setting maps library names to variable-name lists.
  Existing definition-read/LRO helpers retrieve the active value set; no
  repository-default fallback, item mutation or authentication change is made.
  The source prelude separately records the uploaded archive. Consumer wheels
  decide how to validate this development metadata; it is not authentication.

## Other surfaces

- `queryExecutors.ts` registers KQL, DAX and GraphQL executors. The adapter saves
  a target per query file and renders escaped results in a script-free webview.
- The Explorer **Fabric** tree browses capacities, workspaces, remote items,
  OneLake and connections. The Activity Bar **Fabric** container has
  **Configuration**, **Repo** and **Lakehouses** views; connections stay in
  the main Explorer tree.
  Repo discovers item folders through `.platform`, not a remote workspace.
- Lakehouse attach/default/detach edits local notebook metadata. Machine-local
  Bind/Unbind edits `local.json` instead. Neither changes a remote item.
- Pull into Repo reads an item definition (including long-running-operation
  polling), validates its part paths and writes a new local item directory;
  it refuses an existing destination. It is a copy, not synchronization.
- `.fabnb` API notebooks evaluate `%api`/`%cmd` cells through the same client
  and write policy. Requests are not categorically GET-only: explicitly
  allowlisted operations can run.

## Local state and observability

`.fabric/targets.json` holds committed folder/target/tenant mappings.
Gitignored `.fabric/local.json` holds per-repo sign-in metadata, compute,
workspace overrides, query bindings and notebook Lakehouse bindings. Module
mode/source folders use VS Code settings. Session IDs use workspace state;
recent tenants use global state; VS Code manages authentication sessions.
See [Security and data](security.md) for exact endpoints, scopes and storage.

The shared opt-in logger redacts HTTP paths. Execution diagnostics measure
client-observed, nested phases across notebook and text/file execution. They
are not pure Spark timings or a latency fix. Runtime errors retain their
tracebacks; the specific Variable Library missing-notebook-state hint supplies
guidance, not a fallback or proof of cause. See the
[diagnostic comparison](testing.md#diagnosing-slow-cells-and-variable-library-errors).

## Preserved design decisions

The original local-first decisions remain in force:

- **D1: no remote item runs.** Pipelines, Dataflow Gen2, copy jobs and job
  scheduler runs execute a deployed item, not this working tree; they are out
  of scope. Browsing/pulling an item is not permission to execute it remotely.
- **D2: T-SQL belongs to `mssql`.** Copy SQL connection details for Warehouse,
  SQL analytics endpoint or SQL database workflows; no TDS client is bundled.
- **D3: no Lakehouse provisioning.** Lakehouses are existing infrastructure.
  No workspace item-create/update/delete endpoint is on the write allowlist.
- **D4: Python-only notebooks use Livy Spark.** There is no separate local
  Python-only kernel; its runtime may differ from the portal's Python runtime.

Local-first is enforced by `writePolicy.ts` before acquiring tokens/network
requests for the shared client, and by the scratch-path guard for OneLake
writes. Read-like POSTs such as `getDefinition` and query execution are explicitly
listed. Changing an allowlist is a deliberate architecture and test change,
not an implicit exception. User Spark code and GraphQL mutations can still
change **data** with the user's permissions; this is not a data sandbox.

Keep zero runtime dependencies, explicit wiring, stable VS Code APIs,
actionable errors and compatibility tests. There is no committed promise of a
pipeline canvas, Spark Connect transport, automatic session prewarming or
full portal-runtime equivalence.
