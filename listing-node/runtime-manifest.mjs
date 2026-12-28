/**
 * Shared listing-node runtime manifest, version handling, PostgreSQL validation and
 * dependency staging for the POSIX archive builder and the Windows bundle builder.
 *
 * Keeping these rules in one module is deliberate: the Linux/macOS archives and the
 * Windows installer must ship the same runtime file allow-list, the same pinned
 * dependency tree and the same normalized version.
 *
 * @module listing-node/runtime-manifest
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Directory containing this module (Installers/listing-node). */
export const HERE = dirname(fileURLToPath(import.meta.url));

/** Committed runtime package manifest and lockfile. */
export const RUNTIME_MANIFEST_DIR = join(HERE, "runtime");
export const RUNTIME_PACKAGE_JSON = join(RUNTIME_MANIFEST_DIR, "package.json");
export const RUNTIME_PACKAGE_LOCK = join(RUNTIME_MANIFEST_DIR, "package-lock.json");

/** Entry points the listing node actually runs. */
export const RUNTIME_DIST_ROOTS = [
  "dist/listing-node.js",
  "dist/cli/listingNodeManage.js",
  "dist/api/ListingNodeConsole.js",
];

/** The only non-JS runtime inputs copied out of the Validator checkout. */
export const RUNTIME_CONFIG_FILES = ["config/listing-node-surface.json"];
export const RUNTIME_MIGRATION_DIR = "migrations/listing-node";
export const REQUIRED_MIGRATIONS = [
  "001_listings.sql",
  "002_node_state.sql",
  "003_listings_status_suspended.sql",
  "004_node_gas_drips_pending.sql",
];

/** Parts every staged `app/` must have, checked after staging. */
export const REQUIRED_APP = [
  ...RUNTIME_DIST_ROOTS,
  ...RUNTIME_CONFIG_FILES,
  ...REQUIRED_MIGRATIONS.map((name) => `${RUNTIME_MIGRATION_DIR}/${name}`),
  "package.json",
  "package-lock.json",
  "node_modules/express/package.json",
  "node_modules/pg/package.json",
  "node_modules/ethers/package.json",
  "node_modules/winston/package.json",
];

/**
 * Normalize a version string and refuse anything that is not numeric x.y.z.
 *
 * Accepts the tag forms used in release automation (`listing-node-v1.0.22` and
 * `v1.0.22`) as well as a bare `1.0.22`.
 * @param raw - Version or tag.
 * @returns Numeric x.y.z version.
 * @throws {Error} When the version is malformed.
 */
export function normalizeVersion(raw) {
  let value = String(raw ?? "").trim();
  if (value.startsWith("listing-node-v")) {
    value = value.slice("listing-node-v".length);
  } else if (value.startsWith("v")) {
    value = value.slice(1);
  }
  if (!/^\d+\.\d+\.\d+$/.test(value)) {
    throw new Error(
      `Invalid version "${String(raw)}": expected numeric x.y.z (an optional "v" or "listing-node-v" prefix is stripped)`,
    );
  }
  return value;
}

/**
 * Resolve the one version used by every package metadata field.
 *
 * An explicit `--version` wins; otherwise the Validator's `package.json` version is
 * used, after the same validation and prefix stripping.
 * @param input - Explicit value and Validator directory.
 * @param input.explicit - `--version` value, if any.
 * @param input.validator - Validator checkout.
 * @returns Normalized numeric version.
 */
export function resolveVersion(input) {
  if (input.explicit !== undefined && input.explicit !== "") {
    return normalizeVersion(input.explicit);
  }
  const packagePath = join(input.validator, "package.json");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(packagePath, "utf8"));
  } catch {
    throw new Error(
      `--version <x.y.z> is required, or make ${packagePath} readable with a numeric version`,
    );
  }
  if (typeof parsed.version !== "string" || parsed.version.trim() === "") {
    throw new Error(`--version <x.y.z> is required (${packagePath} has no version)`);
  }
  try {
    return normalizeVersion(parsed.version);
  } catch {
    throw new Error(
      `--version <x.y.z> is required (${packagePath} has invalid version "${String(parsed.version)}")`,
    );
  }
}

/**
 * Collect the compiled JS files reachable from the listing-node roots.
 *
 * This is the allow-list replacement for copying the whole `Validator/dist`: only
 * modules the node and its CLI/console can require are included. The walk follows
 * literal relative `require(...)` calls in compiled CommonJS output and refuses a
 * missing dependency instead of silently shipping a tree that fails at boot.
 * @param validator - Validator checkout.
 * @returns Relative file paths, sorted.
 */
export function collectRuntimeDistFiles(validator) {
  const distDir = join(validator, "dist");
  if (!existsSync(distDir)) {
    throw new Error("Validator has no dist/ — build it first (npm run build)");
  }
  const missingEntries = RUNTIME_DIST_ROOTS.filter(
    (entry) => !existsSync(join(validator, entry)),
  );
  if (missingEntries.length > 0) {
    throw new Error(
      `The staged node is incomplete; refusing to build an installer that would fail on an operator's machine:\n` +
        missingEntries.map((entry) => `  missing ${entry}`).join("\n"),
    );
  }

  const seen = new Set();
  const stack = [...RUNTIME_DIST_ROOTS];
  while (stack.length > 0) {
    const rel = stack.pop();
    if (rel === undefined || seen.has(rel)) continue;
    const full = join(validator, rel);
    if (!existsSync(full)) {
      throw new Error(
        `The staged node is incomplete; missing runtime module ${rel} (build Validator first)`,
      );
    }
    seen.add(rel);
    if (!rel.endsWith(".js")) continue;
    const source = readFileSync(full, "utf8");
    const requirePattern = /require\(\s*["'](\.[^"']+)["']\s*\)/g;
    let match;
    while ((match = requirePattern.exec(source)) !== null) {
      const requested = match[1];
      if (requested === undefined) continue;
      let target = relative(validator, resolve(dirname(full), requested))
        .split("\\")
        .join("/");
      if (target.startsWith("..")) {
        throw new Error(`Runtime module ${rel} requires a file outside Validator: ${requested}`);
      }
      if (!target.endsWith(".js")) target += ".js";
      stack.push(target);
    }
  }
  return [...seen].sort();
}

/**
 * Verify that the Validator sources needed by the listing node exist.
 * @param validator - Validator checkout.
 */
export function validateRuntimeSources(validator) {
  collectRuntimeDistFiles(validator);
  for (const configFile of RUNTIME_CONFIG_FILES) {
    if (!existsSync(join(validator, configFile))) {
      throw new Error(
        `Validator has no ${configFile} — build it first (npm run build)`,
      );
    }
  }
  const migrationsDir = join(validator, RUNTIME_MIGRATION_DIR);
  if (!existsSync(migrationsDir)) {
    throw new Error(
      `Validator has no ${RUNTIME_MIGRATION_DIR}/ — build it first (npm run build)`,
    );
  }
  const missingMigrations = REQUIRED_MIGRATIONS.filter(
    (name) => !existsSync(join(migrationsDir, name)),
  );
  if (missingMigrations.length > 0) {
    throw new Error(
      `The staged node is incomplete; refusing to build an installer:\n` +
        missingMigrations
          .map((name) => `  missing ${RUNTIME_MIGRATION_DIR}/${name}`)
          .join("\n"),
    );
  }
}

/**
 * Copy the allow-listed runtime files into `app/`, write metadata from the committed
 * runtime package.json, copy the committed lockfile, and install exact dependencies
 * with `npm ci --omit=dev`.
 * @param input - Source, destination and version.
 * @param input.validator - Validator checkout.
 * @param input.app - Destination `app/` directory.
 * @param input.version - Version to stamp into the bundle's package.json.
 */
export function stageRuntimeApp(input) {
  const { validator, app, version } = input;
  const normalized = normalizeVersion(version);
  validateRuntimeSources(validator);
  mkdirSync(app, { recursive: true });

  for (const rel of collectRuntimeDistFiles(validator)) {
    const from = join(validator, rel);
    const to = join(app, rel);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { preserveTimestamps: true });
  }
  for (const configFile of RUNTIME_CONFIG_FILES) {
    const to = join(app, configFile);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(validator, configFile), to, { preserveTimestamps: true });
  }
  const migrationsFrom = join(validator, RUNTIME_MIGRATION_DIR);
  const migrationsTo = join(app, RUNTIME_MIGRATION_DIR);
  mkdirSync(migrationsTo, { recursive: true });
  const presentMigrations = existsSync(migrationsFrom)
    ? readdirSync(migrationsFrom, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
        .map((entry) => entry.name)
        .sort()
    : [];
  const unexpectedMigrations = presentMigrations.filter(
    (name) => !REQUIRED_MIGRATIONS.includes(name),
  );
  if (unexpectedMigrations.length > 0) {
    throw new Error(
      `Unexpected listing-node migration file(s): ${unexpectedMigrations.join(", ")}. ` +
        `Add each file explicitly to REQUIRED_MIGRATIONS so the packaged allow-list stays exact.`,
    );
  }
  for (const name of REQUIRED_MIGRATIONS) {
    const from = join(migrationsFrom, name);
    if (!existsSync(from)) {
      throw new Error(`Required listing-node migration is missing: ${from}`);
    }
    cpSync(from, join(migrationsTo, name), { preserveTimestamps: true });
  }

  let runtimePackage;
  try {
    runtimePackage = JSON.parse(readFileSync(RUNTIME_PACKAGE_JSON, "utf8"));
  } catch (error) {
    throw new Error(
      `The runtime package manifest at ${RUNTIME_PACKAGE_JSON} is unreadable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!existsSync(RUNTIME_PACKAGE_LOCK)) {
    throw new Error(
      `The runtime lockfile is missing at ${RUNTIME_PACKAGE_LOCK}; a reproducible build requires it`,
    );
  }
  writeFileSync(
    join(app, "package.json"),
    `${JSON.stringify({ ...runtimePackage, version: normalized }, null, 2)}\n`,
    "utf8",
  );
  cpSync(RUNTIME_PACKAGE_LOCK, join(app, "package-lock.json"), {
    preserveTimestamps: true,
  });

  execFileSync("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: app,
    stdio: "inherit",
  });
  assertAppComplete(app);
}

/**
 * Throw when any required staged `app/` file is missing.
 * @param app - Staged app directory.
 */
export function assertAppComplete(app) {
  const missing = REQUIRED_APP.filter((part) => !existsSync(join(app, part)));
  if (missing.length > 0) {
    throw new Error(
      `The staged node is incomplete; refusing to build an installer that would fail on an operator's machine:\n` +
        missing.map((part) => `  missing ${part}`).join("\n"),
    );
  }
}

/**
 * Check a POSIX PostgreSQL distribution is a server distribution and runs.
 *
 * A client-only package (psql, pg_dump, ...) passes a directory-existence check and
 * then fails on the operator's first `install`. This check requires the three server
 * programs under `bin/`, executes each `--version`, and requires PostgreSQL's server
 * bootstrap data `postgres.bki` in the share directory.
 * @param pgDir - Distribution root (for example .../pgtest2/pgsql).
 * @param pgShareDir - Optional separate share directory for split layouts.
 * @returns Paths to the validated server files.
 */
export function validatePostgresDistribution(pgDir, pgShareDir) {
  const problems = [];
  if (pgDir === undefined || pgDir === "" || !existsSync(pgDir)) {
    throw new Error(
      "The Linux package must bundle a PostgreSQL server distribution: --pg-dir <dir> is missing or does not exist",
    );
  }
  const binDir = join(pgDir, "bin");
  const requiredPrograms = ["initdb", "pg_ctl", "postgres"];
  for (const name of requiredPrograms) {
    const program = join(binDir, name);
    if (!existsSync(program)) {
      problems.push(`missing executable bin/${name}`);
      continue;
    }
    try {
      accessSync(program, constants.X_OK);
    } catch {
      problems.push(`bin/${name} is not executable`);
      continue;
    }
    const result = spawnSync(program, ["--version"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    if (result.error !== undefined || result.status !== 0) {
      problems.push(
        `bin/${name} --version failed (${result.error?.message ?? `exit ${String(result.status)}`})`,
      );
    } else if (!/PostgreSQL/i.test(output)) {
      problems.push(
        `bin/${name} --version did not identify PostgreSQL (got "${output.slice(0, 120)}")`,
      );
    }
  }

  const shareFile = findPostgresBki(pgDir, pgShareDir);
  if (shareFile === undefined) {
    problems.push(
      "missing PostgreSQL server data file share/postgres.bki (looked for share/postgres.bki and usr/share/postgresql/*/postgres.bki)",
    );
  }

  const libDir = findPostgresLibDir(pgDir);
  if (libDir === undefined) {
    problems.push("missing PostgreSQL library directory (expected lib/ or usr/lib/postgresql/*/lib)");
  }

  if (problems.length > 0) {
    throw new Error(
      `PostgreSQL at ${pgDir} is not a usable server distribution for the Linux package:\n` +
        problems.map((problem) => `  ${problem}`).join("\n") +
        "\nUse a PostgreSQL server distribution (not the client-only package).",
    );
  }
  return { binDir, shareFile, libDir };
}

/**
 * Find `postgres.bki` under the distribution root or an explicit share directory.
 * @param pgDir - Distribution root.
 * @param pgShareDir - Optional share directory.
 * @returns Path, or undefined.
 */
function findPostgresBki(pgDir, pgShareDir) {
  const candidates = [];
  if (pgShareDir !== undefined && pgShareDir !== "") {
    candidates.push(join(pgShareDir, "postgres.bki"));
    candidates.push(join(pgShareDir, "share", "postgres.bki"));
  }
  candidates.push(join(pgDir, "share", "postgres.bki"));
  const usrShare = join(pgDir, "usr", "share", "postgresql");
  if (existsSync(usrShare)) {
    for (const entry of readdirSync(usrShare, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        candidates.push(join(usrShare, entry.name, "postgres.bki"));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile() && statSync(candidate).size > 0) {
        return candidate;
      }
    } catch {
      // Try the next candidate.
    }
  }
  return findFileRecursive(pgDir, "postgres.bki", 6);
}

/**
 * Bounded recursive search for a regular file.
 * @param root - Root directory.
 * @param name - File name.
 * @param depth - Remaining depth.
 * @returns Path, or undefined.
 */
function findFileRecursive(root, name, depth) {
  if (depth < 0) return undefined;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isFile() && entry.name === name) {
      try {
        if (statSync(full).size > 0) return full;
      } catch {
        // ignore
      }
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findFileRecursive(join(root, entry.name), name, depth - 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Find the PostgreSQL library directory in either a flat or Debian-like layout.
 * @param pgDir - Distribution root.
 * @returns Path, or undefined.
 */
function findPostgresLibDir(pgDir) {
  const flat = join(pgDir, "lib");
  if (existsSync(flat) && statSync(flat).isDirectory()) return flat;
  const usrLib = join(pgDir, "usr", "lib", "postgresql");
  if (existsSync(usrLib)) {
    for (const entry of readdirSync(usrLib, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(usrLib, entry.name, "lib");
      if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
    }
  }
  return undefined;
}

/** Core glibc/loader libraries that must come from the target OS, never the bundle. */
const CORE_SYSTEM_LIBRARY =
  /^(?:linux-vdso\.so|ld-linux.*\.so|libc\.so|libm\.so|libdl\.so|libpthread\.so|librt\.so|libresolv\.so)/;

/**
 * Normalize a staged PostgreSQL tree into the configured Debian-style hierarchy.
 *
 * A Debian/Ubuntu PostgreSQL binary looks for `share` relative to its compiled
 * bindir suffix (`/usr/lib/postgresql/<ver>/bin`). Passing `--pg-dir /usr/lib/postgresql/16`
 * (flat `bin/` plus a separate `--pg-share-dir`) therefore produces a package whose
 * `share` is at the wrong relative path. When pg_config or the source path identifies
 * a Debian /usr layout, move the staged files into that relative tree and leave a
 * `bin` symlink so `makePostgresSelfContained` can add the library launchers.
 * @param destPgsql - Staged `pgsql` directory.
 * @param sourcePgDir - Original `--pg-dir` path (for layout detection).
 * @returns What layout was detected/produced.
 */
export function normalizePostgresLayout(destPgsql, sourcePgDir) {
  const binEntry = join(destPgsql, "bin");
  if (!existsSync(binEntry)) return { layout: "missing" };
  try {
    if (lstatSync(binEntry).isSymbolicLink()) {
      return { layout: "debian-nested" };
    }
  } catch {
    return { layout: "missing" };
  }
  let bindir = "";
  let sharedir = "";
  let libdir = "";
  const pgConfig = join(binEntry, "pg_config");
  if (existsSync(pgConfig)) {
    const query = (flag) => {
      const result = spawnSync(pgConfig, [flag], {
        encoding: "utf8",
        timeout: 10_000,
      });
      return result.status === 0 ? `${result.stdout ?? ""}`.trim() : "";
    };
    bindir = query("--bindir");
    sharedir = query("--sharedir");
    libdir = query("--libdir");
  }
  if (!bindir) {
    const normalizedSource = String(sourcePgDir ?? "").replace(/\/+$/, "");
    const match = /(?:^|\/)usr\/lib\/postgresql\/([^/]+)$/.exec(normalizedSource);
    if (match !== null) {
      bindir = `/usr/lib/postgresql/${match[1]}/bin`;
      sharedir = `/usr/share/postgresql/${match[1]}`;
      libdir = `/usr/lib/postgresql/${match[1]}/lib`;
    }
  }
  if (!bindir || !bindir.startsWith("/usr/")) {
    return { layout: "flat" };
  }
  const relBind = bindir.replace(/^\/+/, "");
  const targetBin = join(destPgsql, relBind);
  mkdirSync(targetBin, { recursive: true });
  for (const entry of readdirSync(binEntry)) {
    renameSync(join(binEntry, entry), join(targetBin, entry));
  }
  rmSync(binEntry, { recursive: true, force: true });
  if (sharedir) {
    const relShare = sharedir.replace(/^\/+/, "");
    const stagedShare = join(destPgsql, "share");
    if (
      relShare !== "share" &&
      existsSync(stagedShare) &&
      statSync(stagedShare).isDirectory()
    ) {
      const targetShare = join(destPgsql, relShare);
      mkdirSync(targetShare, { recursive: true });
      for (const entry of readdirSync(stagedShare)) {
        renameSync(join(stagedShare, entry), join(targetShare, entry));
      }
      rmSync(stagedShare, { recursive: true, force: true });
    }
  }
  if (libdir) {
    const relLib = libdir.replace(/^\/+/, "");
    const stagedLib = join(destPgsql, "lib");
    if (
      relLib !== "lib" &&
      existsSync(stagedLib) &&
      statSync(stagedLib).isDirectory()
    ) {
      const targetLib = join(destPgsql, relLib);
      mkdirSync(targetLib, { recursive: true });
      for (const entry of readdirSync(stagedLib)) {
        renameSync(join(stagedLib, entry), join(targetLib, entry));
      }
      rmSync(stagedLib, { recursive: true, force: true });
    }
  }
  symlinkSync(relative(destPgsql, targetBin), binEntry);
  return { layout: "debian-relocated", bindir: relBind, sharedir };
}

/**
 * Make a staged POSIX PostgreSQL tree self-contained for a clean Linux machine.
 *
 * A distribution built for Ubuntu (Debian layout) links against system libraries
 * such as `libpq.so.5`, `libicu*.so`, `libssl.so.3` and `libldap.so.2` that a bare
 * Linux image does not carry. Copy every non-glibc shared-library dependency of
 * `initdb`, `pg_ctl` and `postgres` into `pgsql/lib/obz-deps`, and — when the
 * distribution uses Debian's `bin -> usr/lib/postgresql/<ver>/bin` layout — replace
 * that symlink with small launchers that set `LD_LIBRARY_PATH` to the bundled
 * libraries before executing the real binary. The real binaries keep their
 * `/usr/lib/postgresql/<ver>/bin` path suffix, which PostgreSQL uses to locate
 * the bundled share directory (`postgres.bki`, timezone data) after relocation.
 *
 * Idempotent on the destination tree only (the source distribution is never
 * modified). Returns what it copied or wrapped for build logs/tests.
 * @param destPgsql - Staged destination `listing-node/pgsql` directory.
 * @returns Copied library names and whether launchers replaced a symlink.
 */
export function makePostgresSelfContained(destPgsql) {
  const binEntry = join(destPgsql, "bin");
  if (!existsSync(binEntry)) {
    throw new Error(`Cannot make PostgreSQL self-contained: ${binEntry} is missing`);
  }
  let symlinkedLayout = false;
  let realBinDir = binEntry;
  try {
    if (lstatSync(binEntry).isSymbolicLink()) {
      symlinkedLayout = true;
      realBinDir = realpathSync(binEntry);
    }
  } catch (error) {
    throw new Error(
      `Cannot inspect ${binEntry}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const tools = ["initdb", "pg_ctl", "postgres"];
  const realTools = {};
  for (const tool of tools) {
    const real = join(realBinDir, tool);
    if (!existsSync(real)) {
      throw new Error(`Cannot make PostgreSQL self-contained: ${real} is missing`);
    }
    realTools[tool] = real;
  }

  const depsDir = join(destPgsql, "lib", "obz-deps");
  mkdirSync(depsDir, { recursive: true });
  const copied = new Set();
  for (const tool of tools) {
    const ldd = spawnSync("ldd", [realTools[tool]], {
      encoding: "utf8",
      timeout: 15_000,
    });
    if (ldd.error !== undefined || ldd.status !== 0) {
      // A static binary has no dependencies to copy; ldd may still exit non-zero.
      continue;
    }
    for (const line of `${ldd.stdout ?? ""}`.split(/\r?\n/)) {
      const match =
        /^\s*(\S+)\s+=>\s+(\/\S+)/.exec(line) ?? /^\s*(\/\S+)\s+\(/.exec(line);
      if (match === null) continue;
      const name = match[1].replace(/^\/.*\//, "");
      const libraryPath =
        line.includes("=>") ? match[2] : match[1];
      if (libraryPath === undefined || !libraryPath.startsWith("/")) continue;
      if (CORE_SYSTEM_LIBRARY.test(name)) continue;
      const destination = join(depsDir, name);
      if (copied.has(name) || !existsSync(libraryPath)) continue;
      try {
        const source = realpathSync(libraryPath);
        cpSync(source, destination, { dereference: true });
        copied.add(name);
      } catch (error) {
        throw new Error(
          `Cannot bundle PostgreSQL library ${libraryPath} for ${tool}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  if (symlinkedLayout) {
    const pkgRoot = destPgsql;
    rmSync(binEntry, { recursive: true, force: true });
    mkdirSync(binEntry, { recursive: true, mode: 0o755 });
    for (const tool of tools) {
      const realRelative = relative(pkgRoot, realTools[tool])
        .split("\\")
        .join("/");
      const escapedReal = realRelative.replace(/'/g, `'\\''`);
      const script = `#!/bin/sh
# Generated by the OmniBazaar listing-node build: run bundled PostgreSQL with the
# bundled shared libraries so the package works on a clean Linux machine.
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
pkg=$(CDPATH= cd -- "$here/.." && pwd)
LD_LIBRARY_PATH=
for d in "$pkg/lib/obz-deps" "$pkg/lib" "$pkg"/usr/lib/postgresql/*/lib "$pkg"/usr/lib/*-linux-gnu; do
  if [ -d "$d" ]; then
    LD_LIBRARY_PATH="\${LD_LIBRARY_PATH:+\${LD_LIBRARY_PATH}:}$d"
  fi
done
export LD_LIBRARY_PATH
exec "$pkg/${escapedReal}" "$@"
`;
      const target = join(binEntry, tool);
      writeFileSync(target, script, { encoding: "utf8", mode: 0o755 });
      chmodSync(target, 0o755);
    }
  }
  return { copied: [...copied].sort(), wrapped: symlinkedLayout };
}

/**
 * Validate the Windows PostgreSQL directory's server binaries and data dirs.
 * @param pgDir - Extracted Windows PostgreSQL directory (`pgsql`).
 */
export function validateWindowsPostgresDistribution(pgDir) {
  const problems = [];
  for (const name of ["initdb.exe", "pg_ctl.exe", "postgres.exe"]) {
    const file = join(pgDir, "bin", name);
    if (!existsSync(file)) {
      problems.push(`missing bin/${name}`);
      continue;
    }
    try {
      const data = readFileSync(file);
      if (data.length < 2 || data[0] !== 0x4d || data[1] !== 0x5a) {
        problems.push(`bin/${name} is not a Windows PE executable`);
      }
    } catch (error) {
      problems.push(
        `bin/${name} is unreadable (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
  for (const directory of ["lib", "share"]) {
    const path = join(pgDir, directory);
    if (!existsSync(path) || !statSync(path).isDirectory()) {
      problems.push(`missing ${directory}/ directory`);
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `The Windows PostgreSQL distribution at ${pgDir} is incomplete:\n` +
        problems.map((problem) => `  ${problem}`).join("\n") +
        "\nUse the EDB Windows x64 binaries zip (it contains bin/initdb.exe, bin/pg_ctl.exe, bin/postgres.exe, lib/ and share/).",
    );
  }
}
