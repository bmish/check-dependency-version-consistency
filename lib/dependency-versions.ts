import { readFileSync, writeFileSync } from 'node:fs';
import semver from 'semver';
import { DEFAULT_DEP_TYPES } from './defaults.js';
import { Package } from './package.js';
import {
  compareVersionRanges,
  compareVersionRangesSafe,
  getHighestRangeType,
  getIncreasedLatestVersion,
  versionRangeToRange,
} from './semver.js';
import { DEPENDENCY_TYPE } from './types.js';
import type { DependencyType } from './types.js';

/** A version of a dependency seen in a particular package. */
type VersionSeen = {
  package: Package;
  version: string;
  isLocalPackageVersion: boolean;
};

type DependenciesToVersionsSeen = Map<
  string,
  VersionSeen[] // Array can't be readonly since we are adding to it.
>;

/** A dependency, the versions present of it, and the packages each of those versions are seen in. */
type DependencyAndVersions = {
  dependency: string;
  readonly versions: {
    version: string;
    packages: readonly Package[];
  }[];
};

/**
 * Creates a map of each dependency in the workspace to an array of the packages it is used in.
 *
 * Example of such a map represented as an object:
 *
 * {
 *  'ember-cli': [
 *     { package: Package...'@scope/package1', version: '~3.18.0' },
 *     { package: Package...'@scope/package2', version: '~3.18.0' }
 *  ]
 *  'eslint': [
 *     { package: Package...'@scope/package1', version: '^7.0.0' },
 *     { package: Package...'@scope/package2', version: '^7.0.0' }
 *  ]
 * }
 */
export function calculateVersionsForEachDependency(
  packages: readonly Package[],
  depType: readonly DependencyType[] = DEFAULT_DEP_TYPES,
): DependenciesToVersionsSeen {
  const dependenciesToVersionsSeen: DependenciesToVersionsSeen = new Map<
    string,
    VersionSeen[]
  >();
  for (const package_ of packages) {
    recordDependencyVersionsForPackageJson(
      dependenciesToVersionsSeen,
      package_,
      depType,
    );
  }
  return dependenciesToVersionsSeen;
}

function recordDependencyVersionsForPackageJson(
  dependenciesToVersionsSeen: DependenciesToVersionsSeen,
  package_: Package,
  depType: readonly DependencyType[],
) {
  if (package_.packageJson.name && package_.packageJson.version) {
    recordDependencyVersion(
      dependenciesToVersionsSeen,
      package_.packageJson.name,
      package_.packageJson.version,
      package_,
      true,
    );
  }

  for (const type of depType) {
    for (const [dependency, dependencyVersion] of Object.entries(
      package_.packageJson[type] ?? {},
    )) {
      if (dependencyVersion) {
        recordDependencyVersion(
          dependenciesToVersionsSeen,
          dependency,
          dependencyVersion,
          package_,
        );
      }
    }
  }
}

function recordDependencyVersion(
  dependenciesToVersionsSeen: DependenciesToVersionsSeen,
  dependency: string,
  version: string,
  package_: Package,
  isLocalPackageVersion = false,
) {
  let list = dependenciesToVersionsSeen.get(dependency);
  if (!list) {
    list = [];
    dependenciesToVersionsSeen.set(dependency, list);
  }
  list.push({ package: package_, version, isLocalPackageVersion });
}

export function calculateDependenciesAndVersions(
  dependencyVersions: DependenciesToVersionsSeen,
): readonly DependencyAndVersions[] {
  // Loop through all dependencies seen.
  return [...dependencyVersions.entries()]
    .toSorted((a, b) => a[0].localeCompare(b[0]))
    .flatMap(([dependency, versionObjectsForDep]) => {
      // Check what versions we have seen for this dependency.
      let versions = versionObjectsForDep
        .filter((versionObject) => !versionObject.isLocalPackageVersion)
        .map((versionObject) => versionObject.version);

      // Check if this dependency is a local package.
      const localPackageVersions = versionObjectsForDep
        .filter((versionObject) => versionObject.isLocalPackageVersion)
        .map((versionObject) => versionObject.version);
      const localPackageVersion = localPackageVersions[0];
      const allVersionsHaveWorkspacePrefix = versions.every((version) =>
        version.startsWith('workspace:'),
      );
      const hasIncompatibilityWithLocalPackageVersion =
        localPackageVersion !== undefined &&
        versions.some(
          (version) => !semver.satisfies(localPackageVersion, version),
        );
      if (
        localPackageVersions.length === 1 &&
        !allVersionsHaveWorkspacePrefix &&
        hasIncompatibilityWithLocalPackageVersion
      ) {
        // If we saw a version for this dependency that isn't compatible with its actual local package version, add the local package version to the list of versions seen.
        // Note that using the `workspace:` prefix to refer to the local package version is allowed.
        versions = [...versions, ...localPackageVersions];
      }

      // Calculate unique versions seen for this dependency.
      const uniqueVersions = [...new Set(versions)].toSorted(
        compareVersionRangesSafe,
      );

      const uniqueVersionsWithInfo = versionsObjectsWithSortedPackages(
        uniqueVersions,
        versionObjectsForDep,
      );
      return {
        dependency,
        versions: uniqueVersionsWithInfo,
      };
    });
}

function versionsObjectsWithSortedPackages(
  versions: readonly string[],
  versionObjects: readonly VersionSeen[],
) {
  return versions.map((version) => {
    const matchingVersionObjects = versionObjects.filter(
      (versionObject) => versionObject.version === version,
    );
    return {
      version,
      packages: matchingVersionObjects
        .map((object) => object.package)
        .toSorted((a, b) => Package.comparator(a, b)),
    };
  });
}

const HARDCODED_IGNORED_DEPENDENCIES = new Set([
  '//', // May be used to add comments to package.json files.
]);
export function filterOutIgnoredDependencies(
  mismatchingVersions: readonly DependencyAndVersions[],
  ignoredDependencies: readonly string[],
  ignoredDependencyPatterns: readonly RegExp[],
): readonly DependencyAndVersions[] {
  for (const ignoreDependency of ignoredDependencies) {
    if (
      !mismatchingVersions.some(
        (mismatchingVersion) =>
          mismatchingVersion.dependency === ignoreDependency,
      )
    ) {
      throw new Error(
        `Specified option '--ignore-dep ${ignoreDependency}', but no version mismatches detected for this dependency.`,
      );
    }
  }

  for (const ignoredDependencyPattern of ignoredDependencyPatterns) {
    if (
      !mismatchingVersions.some((mismatchingVersion) =>
        ignoredDependencyPattern.test(mismatchingVersion.dependency),
      )
    ) {
      throw new Error(
        `Specified option '--ignore-dep-pattern ${String(
          ignoredDependencyPattern,
        )}', but no matching dependencies with version mismatches detected.`,
      );
    }
  }

  if (
    ignoredDependencies.length > 0 ||
    ignoredDependencyPatterns.length > 0 ||
    mismatchingVersions.some((mismatchingVersion) =>
      HARDCODED_IGNORED_DEPENDENCIES.has(mismatchingVersion.dependency),
    )
  ) {
    return mismatchingVersions.filter(
      (mismatchingVersion) =>
        !ignoredDependencies.includes(mismatchingVersion.dependency) &&
        !ignoredDependencyPatterns.some((ignoreDependencyPattern) =>
          mismatchingVersion.dependency.match(ignoreDependencyPattern),
        ) &&
        !HARDCODED_IGNORED_DEPENDENCIES.has(mismatchingVersion.dependency),
    );
  }

  return mismatchingVersions;
}

/**
 * Finds the span of the string value of `key` inside the top-level object `section`.
 * Works on the raw text so that duplicate keys (such as `//` comments) and formatting are kept.
 * Returns the offsets of the contents between the quotes, or undefined if not found.
 */
function findDependencyValueSpan(
  source: string,
  section: string,
  key: string,
): { start: number; end: number } | undefined {
  let index = 0;
  function skipWhitespace() {
    while (index < source.length && /\s/.test(source[index] as string)) {
      index++;
    }
  }
  // Reads a string starting at the opening quote and returns its decoded value.
  function readString(): { value: string; start: number; end: number } {
    const start = index + 1;
    index++;
    while (index < source.length && source[index] !== '"') {
      index += source[index] === '\\' ? 2 : 1;
    }
    const end = index;
    index++;
    return {
      value: JSON.parse(source.slice(start - 1, end + 1)) as string,
      start,
      end,
    };
  }
  // Skips one JSON value of any type.
  function skipValue() {
    skipWhitespace();
    const char = source[index];
    if (char === '"') {
      readString();
    } else if (char === '{' || char === '[') {
      let depth = 0;
      while (index < source.length) {
        const current = source[index];
        if (current === '"') {
          readString();
          continue;
        }
        if (current === '{' || current === '[') {
          depth++;
        } else if (current === '}' || current === ']') {
          depth--;
          if (depth === 0) {
            index++;
            return;
          }
        }
        index++;
      }
    } else {
      while (
        index < source.length &&
        !/[\s,\]}]/.test(source[index] as string)
      ) {
        index++;
      }
    }
  }

  skipWhitespace();
  if (source[index] !== '{') {
    return undefined;
  }
  index++;
  while (index < source.length) {
    skipWhitespace();
    if (source[index] === '}') {
      return undefined;
    }
    if (source[index] === ',') {
      index++;
      continue;
    }
    const name = readString().value;
    skipWhitespace();
    index++; // ':'
    skipWhitespace();
    if (name !== section || source[index] !== '{') {
      skipValue();
      continue;
    }
    index++;
    while (index < source.length) {
      skipWhitespace();
      if (source[index] === '}') {
        return undefined;
      }
      if (source[index] === ',') {
        index++;
        continue;
      }
      const dependency = readString().value;
      skipWhitespace();
      index++; // ':'
      skipWhitespace();
      if (dependency === key && source[index] === '"') {
        const value = readString();
        return { start: value.start, end: value.end };
      }
      skipValue();
    }
  }
  return undefined;
}

function writeDependencyVersion(
  packageJsonPath: string,
  type: DependencyType,
  dependencyName: string,
  newVersion: string,
) {
  // Edit the version in place instead of re-serializing the file, which would
  // drop all but the last of any duplicate keys, such as `//` comments.
  const source = readFileSync(packageJsonPath, 'utf8');
  const span = findDependencyValueSpan(source, type, dependencyName);
  if (!span) {
    return;
  }
  const updated =
    source.slice(0, span.start) +
    JSON.stringify(newVersion).slice(1, -1) +
    source.slice(span.end);
  writeFileSync(packageJsonPath, updated);
}

export function fixVersionsMismatching(
  packages: readonly Package[],
  mismatchingVersions: readonly DependencyAndVersions[],
  dryrun = false,
): {
  fixable: readonly DependencyAndVersions[];
  notFixable: readonly DependencyAndVersions[];
} {
  const fixable: DependencyAndVersions[] = [];
  const notFixable: DependencyAndVersions[] = [];
  // Loop through each dependency that has a mismatching versions.
  for (const mismatchingVersion of mismatchingVersions) {
    // Decide what version we should fix to.
    const versions = mismatchingVersion.versions.map(
      (object) => object.version,
    );
    let fixedVersion;
    try {
      fixedVersion = getIncreasedLatestVersion(versions);
    } catch {
      // Skip this dependency.
      notFixable.push(mismatchingVersion);
      continue;
    }

    // If this dependency is from a local package and the version we want to fix to is higher than the actual package version, skip it.
    const localPackage = packages.find(
      (package_) => package_.name === mismatchingVersion.dependency,
    );
    if (
      localPackage &&
      localPackage.packageJson.version &&
      compareVersionRanges(fixedVersion, localPackage.packageJson.version) > 0
    ) {
      // Skip this dependency.
      notFixable.push(mismatchingVersion);
      continue;
    }

    if (localPackage && localPackage.packageJson.version === fixedVersion) {
      // When fixing to the version of a local package, don't just use the bare package version, but include the highest range type we have seen.
      const highestRangeTypeSeen = getHighestRangeType(
        versions.map((versionRange) => versionRangeToRange(versionRange)),
      );
      fixedVersion = `${highestRangeTypeSeen}${String(
        semver.coerce(fixedVersion),
      )}`;
    }

    // Update the dependency version in each package.json.
    let isFixed = false;
    for (const package_ of packages) {
      for (const type of [
        DEPENDENCY_TYPE.devDependencies,
        DEPENDENCY_TYPE.dependencies,
        DEPENDENCY_TYPE.optionalDependencies,
        DEPENDENCY_TYPE.peerDependencies,
        DEPENDENCY_TYPE.resolutions,
      ]) {
        const currentVersion =
          package_.packageJson[type]?.[mismatchingVersion.dependency];
        if (currentVersion && currentVersion !== fixedVersion) {
          if (!dryrun) {
            writeDependencyVersion(
              package_.pathPackageJson,
              type,
              mismatchingVersion.dependency,
              fixedVersion,
            );
          }
          isFixed = true;
        }
      }
    }

    if (isFixed) {
      fixable.push(mismatchingVersion);
    }
  }

  return {
    fixable,
    notFixable,
  };
}
