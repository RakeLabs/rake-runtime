/**
 * @rake/connector-rest
 *
 * A policy-bounded REST connector. Advertises `api.request` and `api.paginate`
 * only. Requests are confined to the configured origin and base path; redirects
 * and methods are opt-in, and credentials are resolved through the runtime
 * secret provider and never logged.
 */

export {
  type PaginationMode,
  type RestConfig,
  type RestPaginationConfig,
  paginationModes,
  restConfigSchema,
  restConfigValidator,
  restPaginationSchema,
} from "./config.js";
export { createRestConnector, restConnector } from "./connector.js";
export { paginateRest, requestRest } from "./helpers.js";
export {
  fetchHttpClient,
  type RestHttpBody,
  type RestHttpClient,
  type RestHttpRequest,
  type RestHttpResponse,
} from "./http.js";
export { restCapabilities, restManifest } from "./manifest.js";
export {
  type PaginateInput,
  paginateInputSchema,
  parseInput,
  type RequestInput,
  requestInputSchema,
  type RestMethod,
  type RestQueryScalar,
  type RestQueryValue,
  type RestResponse,
  restLimits,
  restMethodSchema,
  restMethods,
} from "./operations.js";
export {
  getJsonPath,
  normalizeBaseUrl,
  parseLinkNext,
  resolveRedirectUrl,
  resolveRequestUrl,
} from "./paths.js";
