import { execFile } from 'node:child_process';
import { lstat, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import semver from 'semver';
import { localCalls } from './local-syntax.mjs';

const git = promisify(execFile);
const maxFiles = 2000;
const maxFileBytes = 512 * 1024;
const maxTotalBytes = 32 * 1024 * 1024;
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE']);

function pathMatches(template, path) {
  const expected = template.split('/');
  const actual = path.split('/');
  return (
    expected.length === actual.length &&
    expected.every(
      (segment, index) =>
        segment === actual[index] || (/^\{[^{}/]+\}$/.test(segment) && Boolean(actual[index])),
    )
  );
}

async function readSource(root, file, limit) {
  const segments = file.split('/');
  if (
    segments.some(
      (segment) => !segment || segment === '.' || segment === '..' || segment.includes('\\'),
    )
  )
    return null;
  const path = join(root, ...segments);
  const target = await realpath(path);
  if (relative(root, target) !== segments.join(sep)) return null;
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > limit) return null;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const data = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    return bytesRead <= limit
      ? new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytesRead))
      : null;
  } finally {
    await handle.close();
  }
}

async function installedSdkVersion(root, file, module, packageName) {
  const parts = module.split('/');
  const name = parts.slice(0, module.startsWith('@') ? 2 : 1).join('/');
  if (!/^(?:@[A-Za-z0-9_.~-]+\/)?[A-Za-z0-9_.~-]+$/.test(name)) return null;
  let directory = dirname(join(root, file));
  for (let depth = 0; depth < 64; depth++) {
    const packageDirectory = join(directory, 'node_modules', name);
    try {
      await lstat(packageDirectory);
      const target = await realpath(join(packageDirectory, 'package.json'));
      const path = relative(root, target);
      if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) return null;
      const body = await readSource(root, path.split(sep).join('/'), 64 * 1024);
      const metadata = JSON.parse(body ?? 'null');
      return metadata?.name === packageName && semver.valid(metadata.version)
        ? metadata.version
        : null;
    } catch (error) {
      // Only a missing package directory permits ancestor resolution.
      if (error.code !== 'ENOENT' || (await lstat(packageDirectory).catch(() => null))) return null;
    }
    if (directory === root) return null;
    directory = dirname(directory);
  }
  return null;
}

function httpTargets(value, apiHost) {
  if (value === undefined) {
    const available = /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(apiHost ?? '');
    return {
      targets: available ? [{ origin: 'https://' + apiHost, basePath: '' }] : [],
      overrides: [],
      complete: false,
      reasons: [available ? 'legacy_configured_host' : 'missing_http_targets'],
    };
  }
  let count = 0;
  const targets = (items) =>
    Array.isArray(items) &&
    items.length <= 64 &&
    items.every((item) => {
      if (
        ++count > 64 ||
        typeof item?.origin !== 'string' ||
        item.origin.length > 2048 ||
        typeof item.basePath !== 'string' ||
        item.basePath.length > 2048 ||
        (item.basePath && !item.basePath.startsWith('/')) ||
        /[?#{}\s]/.test(item.basePath)
      )
        return false;
      try {
        const url = new URL(item.origin);
        return (
          url.origin === item.origin &&
          url.protocol === 'https:' &&
          /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(url.hostname) &&
          !url.username &&
          !url.password
        );
      } catch {
        return false;
      }
    });
  if (
    !value ||
    typeof value.complete !== 'boolean' ||
    !targets(value.targets) ||
    !Array.isArray(value.overrides) ||
    value.overrides.length > 64 ||
    !value.overrides.every(
      (override) =>
        typeof override?.path === 'string' &&
        override.path.startsWith('/') &&
        override.path.length <= 2000 &&
        methods.has(override.method) &&
        targets(override.targets),
    ) ||
    !Array.isArray(value.reasons) ||
    value.reasons.length > 16 ||
    !value.reasons.every((reason) => typeof reason === 'string' && /^[a-z_]{1,64}$/.test(reason))
  )
    throw new Error('Invalid captured HTTP target metadata');
  const keys = value.overrides.map((override) => override.method + ' ' + override.path);
  if (new Set(keys).size !== keys.length) throw new Error('Duplicate HTTP target overrides');
  return value;
}

export async function scanLocalHttp(
  directory,
  apiHost,
  changes,
  sdkMappings = [],
  capturedTargets,
) {
  const http = httpTargets(capturedTargets, apiHost);
  const httpMatchingAvailable =
    http.targets.length > 0 || http.overrides.some((override) => override.targets.length > 0);
  const sdkMatchingAvailable = sdkMappings.length > 0;
  if (!httpMatchingAvailable && !sdkMatchingAvailable)
    return {
      scannedFiles: 0,
      skippedFiles: 0,
      matches: [],
      httpMatchingAvailable,
      sdkMatchingAvailable,
      httpTargetsComplete: http.complete,
      httpTargetReasons: http.reasons,
      reason: 'no_exact_http_host',
    };
  const root = await realpath(resolve(directory));
  const listing = await git(
    'git',
    [
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.untrackedCache=false',
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
    ],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 10000,
      windowsHide: true,
    },
  );
  const files = [...new Set(listing.stdout.split('\0'))].filter(
    (file) =>
      /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) &&
      !/(?:^|\/)(?:node_modules|dist|build|vendor)\//.test(file) &&
      !/\.d\.[cm]?ts$/.test(file),
  );
  let bytes = 0;
  let skipped = files.length - Math.min(maxFiles, files.length);
  const matches = [];
  let scanned = 0;
  let unresolvedCalls = 0;
  let excludedSdkCalls = 0;
  const versions = new Map();
  for (const file of files.slice(0, maxFiles)) {
    const limit = Math.min(maxFileBytes, maxTotalBytes - bytes);
    const source = limit > 0 ? await readSource(root, file, limit).catch(() => null) : null;
    if (source === null) {
      skipped++;
      continue;
    }
    bytes += Buffer.byteLength(source);
    const analysis = localCalls(file, source, sdkMappings);
    if (!analysis) {
      skipped++;
      continue;
    }
    scanned++;
    unresolvedCalls += analysis.unresolvedCalls;
    const seen = new Set();
    for (const call of analysis.calls) {
      if (matches.length >= 1000) break;
      let method = call.method,
        path,
        httpUrl;
      if (call.sdk) {
        method = call.sdk.method;
        path = call.sdk.path;
      } else {
        let url;
        try {
          url = new URL(call.url);
        } catch {
          continue;
        }
        if (url.protocol !== 'https:' || url.username || url.password) continue;
        httpUrl = url;
        path = url.pathname;
      }
      if (!methods.has(method)) {
        unresolvedCalls++;
        continue;
      }
      const findings = changes.filter((change) => {
        if (change.method !== method) return false;
        if (call.sdk) return pathMatches(change.path, path);
        const override = http.overrides.find(
          (item) => item.path === change.path && item.method === method,
        );
        return (override?.targets ?? http.targets).some(
          (target) =>
            target.origin === httpUrl.origin && pathMatches(target.basePath + change.path, path),
        );
      });
      if (!findings.length) continue;
      let installedVersion;
      if (call.sdk) {
        const key = JSON.stringify([dirname(file), call.sdkModule, call.sdk.packageName]);
        if (!versions.has(key))
          versions.set(
            key,
            await installedSdkVersion(root, file, call.sdkModule, call.sdk.packageName),
          );
        installedVersion = versions.get(key);
        if (
          installedVersion &&
          semver.validRange(call.sdk.affectedRange) !== null &&
          !semver.satisfies(installedVersion, call.sdk.affectedRange)
        ) {
          excludedSdkCalls++;
          continue;
        }
      }
      const key = JSON.stringify([
        call.line,
        method,
        findings.map((finding) => finding.id),
        call.sdk?.symbol,
        call.sdkModule,
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({
        file,
        line: call.line,
        method,
        findingIds: findings.map((finding) => finding.id),
        ...(call.sdk
          ? {
              sdkPackage: call.sdk.packageName,
              sdkSymbol: call.sdk.symbol,
              affectedRange: call.sdk.affectedRange,
              ...(installedVersion ? { installedVersion } : {}),
              versionGate:
                installedVersion && semver.validRange(call.sdk.affectedRange) !== null
                  ? 'affected'
                  : 'unresolved',
            }
          : {}),
      });
    }
  }
  return {
    scannedFiles: scanned,
    httpMatchingAvailable,
    sdkMatchingAvailable,
    httpTargetsComplete: http.complete,
    httpTargetReasons: http.reasons,
    skippedFiles: skipped,
    matches,
    unresolvedCalls,
    excludedSdkCalls,
    truncated: matches.length >= 1000,
  };
}
