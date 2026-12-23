import * as appRoot from 'app-root-path';
import { readFileSync } from 'fs';
import { join } from 'path';
import { formatBytes32String } from 'ethers/lib/utils';

export interface BuildInfo {
  branch: string;
  commit: string;
}

/**
 * The image holds `build-info.json` with the branch and the commit of its
 * build. The repository keeps the file with placeholders: a build pipeline
 * fills them in the checkout, or the image build writes the file from its
 * build args.
 */
export const readBuildInfo = (
  path = join(appRoot.path, 'build-info.json'),
): BuildInfo => {
  let info: Partial<BuildInfo>;
  try {
    info = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    throw new Error(`Cannot read build info from ${path}: ${error}`);
  }

  for (const field of ['branch', 'commit'] as const) {
    if (typeof info[field] !== 'string' || info[field] === '') {
      throw new Error(`Build info in ${path} has no ${field}`);
    }
  }

  return info as BuildInfo;
};

/**
 * Guardian messages carry the version as `bytes32`, which holds at most 31
 * bytes of text.
 */
export const assertVersionFitsBytes32 = (version: string): void => {
  try {
    formatBytes32String(version);
  } catch {
    throw new Error(
      `App version "${version}" is longer than 31 bytes and does not fit into guardian messages`,
    );
  }
};

/**
 * The image starts the app with `node`, without yarn, so
 * `npm_package_version` is not set. The version is read from `package.json`.
 */
export const readPackageVersion = (
  path = join(appRoot.path, 'package.json'),
): string => {
  let version: unknown;
  try {
    version = JSON.parse(readFileSync(path, 'utf-8')).version;
  } catch (error) {
    throw new Error(`Cannot read the app version from ${path}: ${error}`);
  }

  if (typeof version !== 'string' || version === '') {
    throw new Error(`${path} has no version`);
  }

  return version;
};

const buildInfo = readBuildInfo();

export const APP_NAME = 'lido-council-daemon';
export const APP_VERSION = readPackageVersion();
export const APP_BRANCH = buildInfo.branch;
export const APP_COMMIT = buildInfo.commit;
export const APP_DESCRIPTION = process.env.npm_package_description;

export const USER_AGENT = `${APP_NAME}/${APP_VERSION}`;
