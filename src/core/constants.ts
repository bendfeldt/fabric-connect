/**
 * Explicit API constants. The Fabric REST API version is a stated constant,
 * never inferred from response shape.
 */

export const FABRIC_API_BASE_URL = "https://api.fabric.microsoft.com/v1";

/** Livy API version segment used by Fabric Lakehouse Livy endpoints. */
export const LIVY_API_VERSION = "2023-12-01";

/**
 * `spark.highConcurrency.max`: REPLs (notebooks) one shared Livy session can
 * host in high-concurrency mode. Every acquire must send the same value for
 * Fabric to pack REPLs together (Fabric's maximum is 50).
 */
export const HC_MAX_REPLS = 10;

/**
 * Least-privilege delegated scope for the Fabric REST + Livy APIs. We
 * deliberately do not request broad Graph scopes; the management scope below
 * is requested only when the user asks to list their tenants.
 */
export const FABRIC_SCOPES: readonly string[] = [
  "https://api.fabric.microsoft.com/.default",
];

/** Power BI REST API (DAX queries against semantic models). */
export const POWERBI_API_BASE_URL = "https://api.powerbi.com";

export const POWERBI_SCOPES: readonly string[] = [
  "https://analysis.windows.net/powerbi/api/.default",
];

/** Kusto (Eventhouse / KQL database) queries; the generic Kusto audience. */
export const KUSTO_SCOPES: readonly string[] = [
  "https://kusto.kusto.windows.net/.default",
];

/** OneLake DFS endpoint (ADLS Gen2-compatible). */
export const ONELAKE_BASE_URL = "https://onelake.dfs.fabric.microsoft.com";

/** ADLS Gen2 REST API version sent as `x-ms-version`. */
export const ONELAKE_API_VERSION = "2023-11-03";

/** Delegated scope for OneLake (Azure Storage audience). */
export const STORAGE_SCOPES: readonly string[] = [
  "https://storage.azure.com/.default",
];

/** Azure Resource Manager, used for one call only: listing your tenants. */
export const ARM_BASE_URL = "https://management.azure.com";

export const ARM_SCOPES: readonly string[] = [
  "https://management.azure.com/.default",
];

/** ARM API version for `GET /tenants`. */
export const ARM_TENANTS_API_VERSION = "2022-12-01";

/**
 * Pseudo tenant ID meaning "the account's home tenant", used before any
 * tenant is selected (to list the tenants the account belongs to).
 */
export const HOME_TENANT = "organizations";

/**
 * How long a poll loop (a running cell, a Spark job) keeps polling through
 * network failures before it reports them; the remote work keeps running.
 */
export const NETWORK_OUTAGE_GRACE_MS = 2 * 60 * 1000;
