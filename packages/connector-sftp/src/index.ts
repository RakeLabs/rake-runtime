/**
 * @rake/connector-sftp
 *
 * A root-confined SFTP connector. Advertises `storage.list`, `storage.stat`,
 * `storage.read`, `storage.write`, and `storage.delete`. Host keys are always
 * verified.
 */

export { type SftpConfig, sftpConfigSchema, sftpConfigValidator } from "./config.js";
export { createSftpConnector, sftpConnector } from "./connector.js";
export {
  deleteRemotePath,
  listRemoteFiles,
  readRemoteFile,
  statRemoteFile,
  writeRemoteFile,
} from "./helpers.js";
export {
  collectHostKeyIssues,
  createHostKeyVerifier,
  type HostKeyConfig,
  knownHostsEntryMatches,
  normalizeSha256Fingerprint,
  parseKnownHostsEntry,
  parseOpenSshHostKey,
  type ParsedKnownHostsEntry,
  sha256Fingerprint,
} from "./hostkey.js";
export { sftpCapabilities, sftpManifest } from "./manifest.js";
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
export {
  isAbsoluteRemotePath,
  isWithinRemoteRoot,
  resolveRemotePath,
  toRemoteRelativePath,
} from "./paths.js";
export type {
  SftpAttributes,
  SftpConnectOptions,
  SftpDirectoryEntry,
  SftpReadOptions,
  SftpRenameOptions,
  SftpTransport,
  SftpTransportFactory,
  SftpWriteOptions,
} from "./transport.js";
export { ssh2TransportFactory } from "./transport.js";
