/**
 * Shared type definitions for build scripts.
 * @module
 */

/**
 * Electron-builder build context.
 */
export type ElectronPlatformContext = {
  electronPlatformName: string;
  arch: number;
};

/**
 * ZIP buffer for archive parsing.
 */
export type ZipBuffer = Buffer & {
  length: number;
};

/**
 * ZIP central directory entry.
 */
export type ZipEntry = {
  localOffset: number;
  compressedSize: number;
  name: string;
  method: number;
  size: number;
};

/**
 * Rclone manifest loaded from `build/rclone.json`.
 */
export type Manifest = {
  version: string;
  baseUrl: string;
  targets: Record<string, TargetInfo>;
};

/**
 * Rclone target for platform-architecture combination.
 */
export type TargetInfo = {
  archive: string;
  binary: string;
  archiveSha256: string;
  binarySha256: string;
};

/**
 * CLI arguments for fetch-rclone.
 */
export type Argv = string[];
