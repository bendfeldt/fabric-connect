# Security and data

What Fabric Connect talks to, what it is allowed to change, and what it
keeps on your machine. Written for developers and for whoever reviews an
extension before it is allowed near client tenants. This describes the current
source, including [Unreleased](../CHANGELOG.md#unreleased) changes.

## The short version

- **It never deploys.** Code stays in your repo. The extension runs it on
  Fabric; it never creates, updates or deletes workspace items (Lakehouses
  included), never updates item definitions, never runs pipelines or
  scheduled jobs, and never touches git integration or deployment
  pipelines.
- **Writes are allowlisted in code**, checked before a token is requested
  or a request is sent. Anything not on the list fails with a
  `LocalFirstViolationError`. The list is fixed by a unit test, so
  changing it is a visible, reviewed change.
- **Tokens stay in VS Code.** Sign-in uses VS Code's built-in Microsoft
  account provider; the extension never writes tokens to disk or logs.
- **No telemetry.** The extension uses the Microsoft endpoints below.
  Activation, sign-in restoration, view expansion/refresh and execution
  can cause requests; a separate command is not required for every call.

## Sign-in and permissions

Sign-in goes through VS Code's Microsoft authentication provider, one
session per tenant (the tenant is part of the request, so a token for one
tenant is never used against another). Each repo signs in with one
Microsoft account, remembered in its `.fabric/local.json`, and every token
is requested for that account, so a repo never uses another account's
session. Scopes requested, per service, and
only when a feature needs them:

| Service                      | Scope                                               | Used for                                            |
| ---------------------------- | --------------------------------------------------- | --------------------------------------------------- |
| Fabric REST API (incl. Livy) | `https://api.fabric.microsoft.com/.default`         | everything below except the next three rows         |
| OneLake (ADLS Gen2 API)      | `https://storage.azure.com/.default`                | browsing files and previews; Spark job-file staging |
| Power BI REST API            | `https://analysis.windows.net/powerbi/api/.default` | `.dax` queries and capacity name lookup             |
| Kusto (Eventhouse / KQL DB)  | `https://kusto.kusto.windows.net/.default`          | `.kql` queries                                      |
| Azure Resource Manager       | `https://management.azure.com/.default`             | listing your tenants (see below)                    |

The first DAX or KQL query may show a consent prompt, because those
services use permissions separate from the Fabric API.

The Azure Resource Manager scope is requested only when you choose **Find
tenants on my account…** when switching tenant, for your home tenant, and
the policy below lets it make exactly one kind of request: `GET /tenants`
(the list of tenants your account belongs to). Every other Resource
Manager request — any subscription, resource or write — is refused before
a token is requested.

## Network endpoints

| Host                                      | When                                                                                                                  |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `api.fabric.microsoft.com`                | listing capacities/workspaces/items, Livy sessions and batches, GraphQL queries, item definition reads, API notebooks |
| `onelake.dfs.fabric.microsoft.com`        | explorer file listings and previews; staging Spark job files                                                          |
| `api.powerbi.com`                         | `.dax` queries and read-only capacity name lookup                                                                     |
| `*.kusto.fabric.microsoft.com`            | `.kql` queries — the origin is validated before a token is attached; any other host is refused, even for reads        |
| `management.azure.com`                    | `GET /tenants` only, when you ask to find your tenants while switching tenant                                         |
| `login.microsoftonline.com` (via VS Code) | sign-in                                                                                                               |
| `login.microsoftonline.com` (direct)      | looking up a typed domain's tenant ID from its public OpenID configuration; no token is sent                          |

All traffic is HTTPS; certificate validation is never disabled. API
notebooks accept only `https://api.fabric.microsoft.com/v1/…` URLs or
relative paths, so a cell cannot send your token to another host.

## What the extension may change

Every request except a read (`GET`) must match one of these rules. The
rules are anchored patterns over plain path segments, so path traversal,
encoded separators and extra query strings cannot satisfy them.

| Service  | Request                                                     | Why                                                                              |
| -------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Fabric   | `POST …/lakehouses/{id}/livyapi/…/sessions`                 | start a Livy session                                                             |
| Fabric   | `DELETE …/sessions/{id}`                                    | stop a Livy session                                                              |
| Fabric   | `POST …/sessions/{id}/statements`                           | run a cell, file or selection                                                    |
| Fabric   | `POST …/sessions/{id}/statements/{id}/cancel`               | cancel a running statement                                                       |
| Fabric   | `POST …/livyapi/…/highConcurrencySessions`                  | acquire a high-concurrency REPL (Session mode: High concurrency)                 |
| Fabric   | `DELETE …/highConcurrencySessions/{id}`                     | release that REPL                                                                |
| Fabric   | `POST …/highConcurrencySessions/{id}/repls/{id}/statements` | run a cell, file or selection in that REPL                                       |
| Fabric   | `POST …/repls/{id}/statements/{id}/cancel`                  | cancel a running statement in that REPL                                          |
| Fabric   | `POST …/livyapi/…/batches`                                  | run a Spark job from local files                                                 |
| Fabric   | `DELETE …/batches/{id}`                                     | cancel that job                                                                  |
| Fabric   | `POST /workspaces/{id}/items/{id}/getDefinition[?format=…]` | read an item definition (Pull into Repo)                                         |
| Fabric   | `POST /workspaces/{id}/graphqlapis/{id}/graphql`            | run a GraphQL query file                                                         |
| Power BI | `POST /v1.0/myorg/groups/{id}/datasets/{id}/executeQueries` | run a DAX query file                                                             |
| Kusto    | `POST /v1/rest/query`                                       | run a KQL query file (control commands, which use `/v1/rest/mgmt`, stay blocked) |

**OneLake writes** (upload, delete) are allowed only below
`Files/.fabric-connect/` in a Lakehouse, with plain path segments. This scratch prefix holds transient Spark job files only. Local Wheel never uploads wheel bytes to OneLake: it transfers wheel data through Livy statements and stores reconstructed files in driver-local temporary storage for the session lifetime. Livy statement code may expose those wheel bytes through Fabric statement APIs; no retention guarantee is claimed. Wheel selection permits the wheel and its dependencies to execute with the Fabric session permissions. Dependencies resolve strictly from the selected wheel and direct sibling `.whl` files; no network or Fabric Environment fallback is used. Only pure-Python wheels are supported.

Each VS Code window uses its own run directory. Job completion attempts
cleanup of its staged subfolder, which is kept when the extension loses
track of a job, or Fabric refuses to cancel it, while it may still be
running. Deletion is **best effort**, so failures
can leave files behind. Service-side expiry or closing VS Code does not
guarantee cleanup.

Note what the allowlist cannot constrain: code you run in a Spark session,
and GraphQL mutations you write, act on **data** with your permissions,
exactly as they would in the Fabric portal. The guarantee is about
workspace **items** — the extension itself never changes them.

Wheel files are executable code: selecting one permits its code to run with
the Fabric session's permissions. Review the wheel and its declared
dependencies before use. Dependency resolution may contact package sources
configured for that session; the extension does not add credentials or alter
package-source settings.

## What is stored on your machine

| Where                                                                    | What                                                                                                                                                                                                                                                                                                      | Shared?                                                                      |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `.fabric/local.json` (in the repo)                                       | `"signIn"`: account/tenant metadata (no token); `"compute"`: selected workspace/Lakehouse and optional Environment, with derived capacity metadata; `"targets"`: workspace ID per target; `"queryBindings"`: item per query file; `"lakehouseBindings"`: physical Lakehouse/workspace per notebook folder | **Never commit** — add it to `.gitignore` (the extension warns if you don't) |
| `.fabric/targets.json` (in the repo)                                     | folder → target mapping and tenant IDs                                                                                                                                                                                                                                                                    | Committed by design                                                          |
| VS Code workspace state                                                  | Livy session or high-concurrency REPL IDs per host (to reattach after a reload)                                                                                                                                                                                                                           | Local to VS Code                                                             |
| VS Code global state                                                     | up to 10 recently used tenants (ID, name, domain), offered when switching tenant                                                                                                                                                                                                                          | Local to VS Code                                                             |
| VS Code secret storage                                                   | sign-in sessions (managed by VS Code, not by the extension)                                                                                                                                                                                                                                               | Local to VS Code                                                             |
| VS Code settings (`.vscode/settings.json` when saved at workspace scope) | module mode, source folders and the workspace-relative wheel path; notebook labels are supplied by manifest defaults                                                                                                                                                                                      | Share deliberately; do not put secrets in settings                           |

Pulled items are written only into the folder you choose, only inside
their `<name>.<Type>/` folder (definition part paths that would escape it
are refused), and never over an existing folder.

## Logs

With `fabric-connect.debugLogging` on, the **Fabric Connect** output
channel shows each API call's method, path and status. Workspace, item and
tenant GUIDs are redacted from paths, and tokens, request bodies and cell
contents are never logged. Error messages are shown only to you, in VS
Code; some include the tenant ID (for example a failed sign-in) so you can
tell which tenant is involved.

Execution phase diagnostics use local sequence numbers, fixed phase names,
durations and `ok` / `error` / `cancelled` outcomes only. They do not log
Fabric session or statement IDs, local paths, code, library values or
returned data. They use the same opt-in debug setting and stay local to
VS Code; no telemetry endpoint is added. If writing a diagnostic fails,
a static warning is sent to the extension host console without error
details, and execution results are preserved.

Original runtime errors and tracebacks are still shown unchanged and can
contain resource IDs, paths or sensitive values. The static Variable
Library hint does not sanitize that original output. Review and redact
errors manually before sharing a support packet or public issue; never
include library contents or secret values.

## Webviews

The Lakehouse panel and the Results panel use a strict Content Security
Policy (no remote content; the Results panel runs no scripts at all), and
every value that comes from Fabric is HTML-escaped before rendering.

## Supply chain

The extension has **no runtime dependencies**: it uses VS Code's API and
Node's built-ins (including `fetch`; the ZIP writer for module staging is
part of the extension). development dependencies are TypeScript, Node/VS Code type definitions and
pinned Prettier. The package script invokes a pinned vsce version through
`npx`, which may download packaging tooling when it is not already available. The packaged `.vsix` contains only the compiled
extension, its manifest, README, changelog, license, icon and walkthrough
pages; CI checks this on every pull request.

## Reporting a problem

Open an issue at <https://github.com/bendfeldt/fabric-connect/issues>. For
anything that looks like a security issue, please don't include tenant,
workspace or item IDs in a public issue.
