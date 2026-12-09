import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  APP_VERSION,
  assertVersionFitsBytes32,
  readBuildInfo,
  readPackageVersion,
} from './app.constants';

describe('build info', () => {
  const dir = mkdtempSync(join(tmpdir(), 'council-build-info-'));

  it('reads branch and commit from the file', () => {
    const path = join(dir, 'present.json');
    writeFileSync(path, JSON.stringify({ branch: 'main', commit: 'abc1234' }));

    expect(readBuildInfo(path)).toEqual({ branch: 'main', commit: 'abc1234' });
  });

  it('fails when the file is missing', () => {
    const path = join(dir, 'missing.json');

    expect(() => readBuildInfo(path)).toThrow(
      `Cannot read build info from ${path}`,
    );
  });

  it('fails when a field is missing', () => {
    const path = join(dir, 'no-commit.json');
    writeFileSync(path, JSON.stringify({ branch: 'main' }));

    expect(() => readBuildInfo(path)).toThrow('has no commit');
  });

  it('reads the version from a package file', () => {
    const path = join(dir, 'package.json');
    writeFileSync(path, JSON.stringify({ name: 'app', version: '4.2.0' }));

    expect(readPackageVersion(path)).toBe('4.2.0');
  });

  it('fails when the package file has no version', () => {
    const path = join(dir, 'no-version.json');
    writeFileSync(path, JSON.stringify({ name: 'app' }));

    expect(() => readPackageVersion(path)).toThrow('has no version');
  });

  it('takes the app version from package.json of the repository', () => {
    expect(APP_VERSION).toBe(
      JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'))
        .version,
    );
  });

  it('accepts a version of 31 bytes', () => {
    expect(() => assertVersionFitsBytes32('v'.repeat(31))).not.toThrow();
  });

  it('rejects a version of 32 bytes', () => {
    expect(() => assertVersionFitsBytes32('v'.repeat(32))).toThrow(
      'is longer than 31 bytes',
    );
  });
});
