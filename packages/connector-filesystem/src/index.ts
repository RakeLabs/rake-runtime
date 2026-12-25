/**
 * @rake/connector-filesystem
 *
 * A root-confined local filesystem connector. Advertises `storage.list`,
 * `storage.stat`, `storage.read`, `storage.write`, and `storage.delete`.
 */

export {
  type FilesystemConfig,
  filesystemConfigSchema,
  filesystemConfigValidator,
} from "./config.js";
export { filesystemConnector } from "./connector.js";
export { deletePath, listFiles, readFile, statFile, writeFile } from "./helpers.js";
export { filesystemCapabilities, filesystemManifest } from "./manifest.js";
export {
  type DeleteInput,
  type DeleteResult,
  deleteInputSchema,
  type FileEntry,
  type FileEntryType,
  type FileStat,
  type ListInput,
  type ListResult,
  listInputSchema,
  type ReadInput,
  readInputSchema,
  type StatInput,
  statInputSchema,
  type WriteInput,
  type WriteResult,
  writeInputSchema,
} from "./operations.js";
export { isWithin, resolveWithinRoot, toRelativePath } from "./paths.js";
