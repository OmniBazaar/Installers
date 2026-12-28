/**
 * The listing-node Linux/macOS archives, built from one allow-listed staging tree.
 *
 * These tests pin the release-blocking packaging properties:
 * - Linux archives contain a runnable PostgreSQL server distribution (verbatim
 *   layout and symlinks), while macOS contains no pgsql directory and no ELF binary.
 * - `app/` is an explicit allow-list of listing-node runtime files with four exact
 *   dependencies installed from the committed lockfile with `npm ci`.
 * - One normalized version reaches every package metadata field.
 * - install.sh installs a working `obz-listing-node` wrapper and fails closed when
 *   no checksum tool exists.
 */

import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Wallet, verifyMessage } from "ethers";

const INSTALLERS = join(__dirname, "..");
const SCRIPT = join(INSTALLERS, "listing-node", "build-artifacts.mjs");
const HELPER = join(INSTALLERS, "listing-node", "runtime-manifest.mjs");
const RUNTIME_MANIFEST = join(INSTALLERS, "listing-node", "runtime");
const REAL_VALIDATOR = join(INSTALLERS, "..", "Validator");
const REAL_PG_DIR = process.env.OBZ_TEST_PG_DIR ?? "/tmp/opencode/pgtest2/pgsql";
const HAS_REAL_BUILD =
  existsSync(join(REAL_VALIDATOR, "dist", "listing-node.js")) &&
  existsSync(join(REAL_PG_DIR, "bin", "initdb"));
const CLEAN_SMOKE_SCRIPT = join(
  INSTALLERS,
  "scripts",
  "listing-node-clean-smoke.sh",
);
const HAS_PODMAN = spawnSync("podman", ["--version"], { encoding: "utf8" }).status === 0;

/** Run the build script with arguments. */
function run(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env,
    timeout: 120_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** A directory that removes itself. */
let work = "";

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "obz-package-"));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

/**
 * A Validator tree with the allow-listed parts plus gateway files that must be
 * excluded, and optional omissions.
 * @param options - What to leave out.
 * @returns The path.
 */
function fakeValidator(options: { skip?: string[] } = {}): string {
  const validator = join(work, "Validator");
  const parts: Record<string, string[]> = {
    dist: [
      "listing-node.js",
      "cli/listingNodeManage.js",
      "api/ListingNodeConsole.js",
      "gateway-validator.js",
      "service-node.js",
      "index.js",
    ],
    config: ["listing-node-surface.json", "gateway-validator.json", "contracts.json"],
    migrations: [
      "listing-node/001_listings.sql",
      "listing-node/002_node_state.sql",
      "listing-node/003_listings_status_suspended.sql",
      "listing-node/004_node_gas_drips_pending.sql",
      "20260101_gateway_only.sql",
    ],
    scripts: ["install-listing-node.sh"],
  };
  for (const [dir, files] of Object.entries(parts)) {
    if (options.skip?.includes(dir)) continue;
    for (const file of files) {
      const path = join(validator, dir, file);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "-- fake\n", "utf8");
    }
  }
  writeFileSync(join(validator, "package.json"), '{"name":"fake","version":"1.2.3"}\n', "utf8");
  return validator;
}

/**
 * A fake PostgreSQL layout for fast failure-path tests.
 * @param options - What to break.
 * @returns The root path.
 */
function fakePg(
  options: {
    omitBinaries?: string[];
    nonExecutable?: string[];
    versionOutput?: string;
    noShare?: boolean;
    noLib?: boolean;
  } = {},
): string {
  const root = join(work, "pgsql");
  mkdirSync(join(root, "bin"), { recursive: true });
  if (!options.noLib) mkdirSync(join(root, "lib"), { recursive: true });
  if (!options.noShare) {
    mkdirSync(join(root, "share"), { recursive: true });
    writeFileSync(join(root, "share", "postgres.bki"), "bki\n", "utf8");
  }
  for (const tool of ["initdb", "pg_ctl", "postgres"]) {
    if (options.omitBinaries?.includes(tool) === true) continue;
    const path = join(root, "bin", tool);
    writeFileSync(
      path,
      `#!/bin/sh\necho "${options.versionOutput ?? `${tool} (PostgreSQL) 16.0`}"\n`,
      "utf8",
    );
    chmodSync(path, options.nonExecutable?.includes(tool) === true ? 0o644 : 0o755);
  }
  return root;
}

/** Call the ESM helper in a child node process. */
function helper<T>(expression: string): { ok: boolean; value: T | undefined; error: string } {
  const code = `import * as m from ${JSON.stringify(pathToFileURL(HELPER).href)};
    try { const value = (${expression}); process.stdout.write(JSON.stringify({ value: value === undefined ? null : value })); }
    catch (error) { process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })); }`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    return { ok: false, value: undefined, error: result.stderr };
  }
  const parsed = JSON.parse(result.stdout) as { value?: T; error?: string };
  return { ok: parsed.error === undefined, value: parsed.value, error: parsed.error ?? "" };
}

/** List names inside a tar or zip archive. */
function archiveEntries(file: string, kind: "tar" | "zip"): string[] {
  const result =
    kind === "zip"
      ? spawnSync("unzip", ["-Z1", file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      : spawnSync("tar", ["tzf", file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  expect(result.status).toBe(0);
  return (result.stdout ?? "").split(/\r?\n/).filter(Boolean);
}

/** Find every regular file under a directory. */
function walkFiles(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile() || entry.isSymbolicLink()) out.push(full);
  }
  return out.sort();
}

/** Every file must lack the Linux ELF magic (`\x7fELF`). */
function assertNoElf(root: string): void {
  const offenders: string[] = [];
  for (const file of walkFiles(root)) {
    let st;
    try {
      st = statSync(file);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size < 4) continue;
    const magic = readFileSync(file).subarray(0, 4);
    if (magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) offenders.push(file);
  }
  expect(offenders).toEqual([]);
}

/** Deterministic signature of the installed dependency tree. */
function dependencySignature(app: string): string[] {
  const modules = join(app, "node_modules");
  const entries: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith("@")) {
          visit(full);
        } else if (existsSync(join(full, "package.json"))) {
          const pkg = JSON.parse(readFileSync(join(full, "package.json"), "utf8")) as {
            name?: string;
            version?: string;
          };
          entries.push(
            `${full.slice(modules.length + 1)}:${String(pkg.name)}@${String(pkg.version)}`,
          );
          const nested = join(full, "node_modules");
          if (existsSync(nested)) visit(nested);
        } else {
          visit(full);
        }
      }
    }
  };
  visit(modules);
  return entries.sort();
}

describe("the package build", () => {
  it("refuses a tree with no build, and says what to run", () => {
    const result = run([
      "--validator",
      join(work, "nothing-here"),
      "--out",
      join(work, "out"),
      "--version",
      "1.2.3",
      "--platforms",
      "linux",
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("npm run build");
  });

  it("says to build when a whole part is missing", () => {
    const result = run([
      "--validator",
      fakeValidator({ skip: ["config"] }),
      "--out",
      join(work, "out"),
      "--version",
      "1.2.3",
      "--platforms",
      "linux",
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("build it first");
  });

  it("refuses an incomplete stage rather than shipping it", () => {
    // The parts are there but one file inside them is not — the case that would
    // otherwise install cleanly and fail on the operator's first start.
    const validator = fakeValidator();
    rmSync(join(validator, "dist", "api", "ListingNodeConsole.js"));
    const result = run([
      "--validator",
      validator,
      "--out",
      join(work, "out"),
      "--version",
      "1.2.3",
      "--platforms",
      "linux",
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("incomplete");
    expect(result.stderr).toContain("dist/api/ListingNodeConsole.js");
  });

  it("refuses unexpected migration files instead of shipping an unlisted SQL file", () => {
    const validator = fakeValidator();
    writeFileSync(
      join(validator, "migrations", "listing-node", "999_wip.sql"),
      "-- not on the allow-list\n",
      "utf8",
    );
    const result = run([
      "--validator",
      validator,
      "--out",
      join(work, "out"),
      "--version",
      "1.2.3",
      "--platforms",
      "macos",
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unexpected listing-node migration");
    expect(result.stderr).toContain("999_wip.sql");
  });

  it("refuses a malformed or missing version instead of stamping it", () => {
    const result = run([
      "--validator",
      fakeValidator(),
      "--out",
      join(work, "out"),
      "--version",
      "not-a-version",
      "--platforms",
      "macos",
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Invalid version");

    const noVersion = join(work, "Validator-no-version");
    mkdirSync(noVersion, { recursive: true });
    writeFileSync(join(noVersion, "package.json"), '{"name":"fake"}\n', "utf8");
    const missing = run([
      "--validator",
      noVersion,
      "--out",
      join(work, "out"),
      "--platforms",
      "macos",
    ]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("--version");
  });
});

describe("PostgreSQL server validation before Linux packaging", () => {
  it("requires --pg-dir for a Linux archive", () => {
    const result = run([
      "--validator",
      fakeValidator(),
      "--out",
      join(work, "out"),
      "--version",
      "1.2.3",
      "--platforms",
      "linux",
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("must bundle PostgreSQL server binaries");
    expect(result.stderr).toContain("--pg-dir");
  });

  it("refuses a client-only PostgreSQL directory", () => {
    const pg = fakePg({ omitBinaries: ["initdb", "pg_ctl", "postgres"], noShare: true });
    const result = run([
      "--validator",
      fakeValidator(),
      "--out",
      join(work, "out"),
      "--version",
      "1.2.3",
      "--platforms",
      "linux",
      "--pg-dir",
      pg,
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("missing executable bin/initdb");
    expect(result.stderr).toContain("missing executable bin/pg_ctl");
    expect(result.stderr).toContain("missing executable bin/postgres");
    expect(result.stderr).toContain("postgres.bki");
  });

  it("refuses a non-executable server binary", () => {
    const pg = fakePg({ nonExecutable: ["initdb"] });
    const result = run([
      "--validator",
      fakeValidator(),
      "--out",
      join(work, "out"),
      "--version",
      "1.2.3",
      "--platforms",
      "linux",
      "--pg-dir",
      pg,
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("bin/initdb is not executable");
  });

  it("runs the server binaries and refuses one that is not PostgreSQL", () => {
    const pg = fakePg({ versionOutput: "not a database server" });
    const result = run([
      "--validator",
      fakeValidator(),
      "--out",
      join(work, "out"),
      "--version",
      "1.2.3",
      "--platforms",
      "linux",
      "--pg-dir",
      pg,
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("did not identify PostgreSQL");
  });

  it("requires the server bootstrap share data", () => {
    const pg = fakePg({ noShare: true });
    const result = run([
      "--validator",
      fakeValidator(),
      "--out",
      join(work, "out"),
      "--version",
      "1.2.3",
      "--platforms",
      "linux",
      "--pg-dir",
      pg,
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("postgres.bki");
  });

  it("rejects Linux ELF binaries in a macOS package", () => {
    const elfDir = join(work, "node-runtime");
    mkdirSync(elfDir, { recursive: true });
    writeFileSync(join(elfDir, "node"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));
    const result = run([
      "--validator",
      fakeValidator(),
      "--out",
      join(work, "out"),
      "--version",
      "1.2.3",
      "--platforms",
      "macos",
      "--node-runtime",
      elfDir,
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("ELF");
  });
});

describe("version normalization and the pinned runtime manifest", () => {
  it("strips listing-node-v and v tag prefixes and accepts a bare version", () => {
    for (const [input, expected] of [
      ["listing-node-v1.0.22", "1.0.22"],
      ["v1.0.22", "1.0.22"],
      ["1.0.22", "1.0.22"],
    ] as const) {
      const resolved = helper<string>(`m.normalizeVersion(${JSON.stringify(input)})`);
      expect(resolved.ok).toBe(true);
      expect(resolved.value).toBe(expected);
    }
  });

  it("refuses malformed versions", () => {
    for (const input of ["listing-node-v1.0", "1.0.22-rc1", "latest", "1.0.22.1", ""]) {
      const resolved = helper(`m.normalizeVersion(${JSON.stringify(input)})`);
      expect(resolved.ok).toBe(false);
      expect(resolved.error).toContain("Invalid version");
    }
  });

  it("normalizes a flat Debian PostgreSQL tree into the relocated usr layout", () => {
    const pg = join(work, "flat-debian-pg");
    mkdirSync(join(pg, "bin"), { recursive: true });
    mkdirSync(join(pg, "lib"), { recursive: true });
    mkdirSync(join(pg, "share"), { recursive: true });
    writeFileSync(
      join(pg, "bin", "pg_config"),
      '#!/bin/sh\ncase "$1" in --bindir) echo /usr/lib/postgresql/16/bin;; --sharedir) echo /usr/share/postgresql/16;; --libdir) echo /usr/lib/postgresql/16/lib;; esac\n',
      { mode: 0o755 },
    );
    writeFileSync(join(pg, "bin", "initdb"), "#!/bin/sh\necho initdb\n", { mode: 0o755 });
    writeFileSync(join(pg, "share", "postgres.bki"), "bki\n");
    writeFileSync(join(pg, "lib", "x.so"), "lib\n");
    const result = helper<{ layout: string }>(
      `m.normalizePostgresLayout(${JSON.stringify(pg)}, "/usr/lib/postgresql/16")`,
    );
    expect(result.ok).toBe(true);
    expect(result.value?.layout).toBe("debian-relocated");
    expect(existsSync(join(pg, "usr", "lib", "postgresql", "16", "bin", "initdb"))).toBe(true);
    expect(existsSync(join(pg, "usr", "share", "postgresql", "16", "postgres.bki"))).toBe(true);
    expect(existsSync(join(pg, "usr", "lib", "postgresql", "16", "lib", "x.so"))).toBe(true);
    expect(lstatSync(join(pg, "bin")).isSymbolicLink()).toBe(true);
  });

  it("has exactly four exact-version runtime dependencies and a committed lockfile", () => {
    const runtimePackage = JSON.parse(
      readFileSync(join(RUNTIME_MANIFEST, "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    const runtimeLock = JSON.parse(
      readFileSync(join(RUNTIME_MANIFEST, "package-lock.json"), "utf8"),
    ) as {
      lockfileVersion?: number;
      packages?: Record<string, { dependencies?: Record<string, string> }>;
    };
    const deps = runtimePackage.dependencies ?? {};
    expect(Object.keys(deps).sort()).toEqual(["ethers", "express", "pg", "winston"]);
    for (const version of Object.values(deps)) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    }
    expect(runtimeLock.lockfileVersion).toBe(3);
    expect(runtimeLock.packages?.[""]?.dependencies).toEqual(deps);
    const helperSource = readFileSync(HELPER, "utf8");
    expect(helperSource).toContain('["ci", "--omit=dev", "--no-audit", "--no-fund"]');
    expect(helperSource).not.toContain('["install", "--omit=dev"');
    const buildSource = readFileSync(SCRIPT, "utf8");
    expect(buildSource).not.toContain("RUNTIME_DEPS");
    expect(buildSource).not.toContain("npm\", [\"install\"");
  });
});

describe("the install script inside the archive", () => {
  it("delegates every decision to the manager", () => {
    // The rule that keeps three platforms identical. If this script ever grows a
    // schema load, a key, or a supervisor, that is the drift to refuse.
    const source = readFileSync(SCRIPT, "utf8");
    const start = source.indexOf("#!/bin/sh");
    const end = source.indexOf("`;", start);
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, end);
    expect(body).toContain('"$node_bin" "$manager" install "$@"');
    // Installed *and* started: an installer that leaves a program installed but not
    // running is the one this project replaced.
    expect(body).toContain('"$node_bin" "$manager" start "$@"');
    // It may *look* for a bundled initdb; it must never run one, write a key, talk SQL
    // or manage a unit — those are the manager's, and a second copy drifts.
    expect(body).not.toContain('"$here/pgsql/bin/initdb" --');
    expect(body).not.toContain("NODE_PRIVATE_KEY");
    expect(body).not.toContain("psql -");
    expect(body).not.toContain("systemctl");
    expect(body).not.toContain("launchctl");
  });

  it("names the database requirement on each platform instead of failing obscurely", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain("brew install postgresql@16");
    expect(source).toContain("apt install postgresql-16");
    expect(source).toContain("OBZ_DB_URL");
  });

  it("quotes the database URL and does not print it", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain('set -- "$@" --db-url "$OBZ_DB_URL"');
    expect(source).not.toContain("Database: $DB_URL");
    expect(source).not.toContain("echo $OBZ_DB_URL");
  });

  it("verifies a downloaded archive against the archive's own install root", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain(
      'verify --archive "$OBZ_VERIFY_ARCHIVE" --root "$root"',
    );
  });

  it("fails closed when no checksum tool exists", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain("No SHA-256 tool");
    expect(source).toContain("exit 3");
  });

  it("installs the obz-listing-node wrapper and prints its path and PATH instructions", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain('bin_dir="\\${OBZ_BIN_DIR:-$HOME/.local/bin}"');
    expect(source).toContain('wrapper="$bin_dir/obz-listing-node"');
    expect(source).toContain('--wrapper-path "$wrapper"');
    expect(source).toContain("--root %s");
    expect(source).toContain("The obz-listing-node command is installed at:");
    expect(source).toContain("to your PATH");
    expect(source).toContain("If you move the folder, run this install.sh again");
  });

  it("fails closed when SHA256SUMS is missing and reuses an existing external identity", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain("This package has no SHA256SUMS manifest");
    expect(source).toContain('if [ ! -f "$here/SHA256SUMS" ]');
    expect(source).toContain("EXISTING_EXTERNAL_DB=1");
    expect(source).toContain("NODE_DATABASE_URL=");
  });

  it("offers a bundled Node runtime when the package contains one", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain('"$here/node/bin/node"');
  });
});

describe("signing and notarization", () => {
  it("signs before hashing, so the attested hash is the file an operator gets", () => {
    const source = readFileSync(SCRIPT, "utf8");
    const signAt = source.indexOf('options.signCommand !== undefined');
    const hashAt = source.indexOf("sha256: sha256(installer)");
    expect(signAt).toBeGreaterThan(-1);
    expect(hashAt).toBeGreaterThan(signAt);
    expect(source).toContain("verifySignature(installer)");
  });

  it("refuses to publish when the signature does not verify", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain("Refusing to publish");
    expect(source).toContain('"/pa"');
  });

  it("ships macOS as a zip, because notarytool cannot accept a tarball", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain('platform === "macos" ? ".zip" : ".tar.gz"');
  });

  it("has a notarization script that signs every Mach-O and refuses to guess", () => {
    const script = readFileSync(
      join(INSTALLERS, "listing-node", "macos-notarize.sh"),
      "utf8",
    );
    expect(script.indexOf("codesign --force --options runtime")).toBeLessThan(
      script.indexOf("notarytool submit"),
    );
    expect(script).toContain("--keychain-profile");
    expect(script).toContain("notarytool log");
    expect(script).toContain("spctl --assess");
    expect(script).toContain('if [ "$(uname -s)" != "Darwin" ]');
    expect(script).toContain("still unsigned");
  });
});

const realDescribe = HAS_REAL_BUILD ? describe : describe.skip;

realDescribe("the real staged Linux and macOS archives", () => {
  /** Shared real build output. */
  let realRoot = "";
  let outDir = "";
  let linuxArchive = "";
  let macArchive = "";
  let linuxExtract = "";
  let macExtract = "";

  let manifestWallet: ReturnType<typeof Wallet.createRandom>;
  beforeAll(() => {
    realRoot = mkdtempSync(join(tmpdir(), "obz-real-package-"));
    outDir = join(realRoot, "out");
    // Test-only manifest signer; production signing happens on the publisher's key.
    manifestWallet = Wallet.createRandom();
    const manifestKeyFile = join(realRoot, "manifest-test-key.txt");
    writeFileSync(manifestKeyFile, manifestWallet.privateKey, { mode: 0o600 });
    const build = run([
      "--validator",
      REAL_VALIDATOR,
      "--out",
      outDir,
      "--version",
      "1.0.22",
      "--platforms",
      "linux,macos",
      "--pg-dir",
      REAL_PG_DIR,
      "--manifest-key-file",
      manifestKeyFile,
    ]);
    if (build.status !== 0) {
      throw new Error(`real build failed: ${build.stderr}\n${build.stdout}`);
    }
    linuxArchive = join(outDir, "omnibazaar-listing-node-1.0.22-linux-x64.tar.gz");
    macArchive = join(outDir, "omnibazaar-listing-node-1.0.22-macos.zip");
    linuxExtract = join(realRoot, "linux-extract");
    macExtract = join(realRoot, "macos-extract");
    mkdirSync(linuxExtract, { recursive: true });
    mkdirSync(macExtract, { recursive: true });
    const tar = spawnSync("tar", ["xzf", linuxArchive, "-C", linuxExtract], { encoding: "utf8" });
    expect(tar.status).toBe(0);
    const unzip = spawnSync("unzip", ["-q", macArchive, "-d", macExtract], { encoding: "utf8" });
    expect(unzip.status).toBe(0);
  }, 120_000);

  afterAll(() => {
    if (realRoot !== "") rmSync(realRoot, { recursive: true, force: true });
  });

  it("writes a detached manifest signature verifiable by the publisher signer", () => {
    const manifest = readFileSync(
      join(outDir, "listing-node-artifacts.json"),
      "utf8",
    );
    const signature = readFileSync(
      join(outDir, "listing-node-artifacts.json.sig"),
      "utf8",
    ).trim();
    expect(signature).toMatch(/^0x[0-9a-fA-F]{130}$/);
    expect(verifyMessage(manifest, signature)).toBe(manifestWallet.address);
    // Any changed byte fails verification.
    expect(verifyMessage(`${manifest} `, signature)).not.toBe(
      manifestWallet.address,
    );
  });

  it("ships an allow-listed app with no gateway entry point, config, migrations or scripts", () => {
    const entries = archiveEntries(linuxArchive, "tar");
    expect(entries.some((e) => e.includes("gateway-validator"))).toBe(false);
    expect(entries.some((e) => e.includes("service-node"))).toBe(false);
    expect(entries.includes("listing-node/app/dist/index.js")).toBe(false);
    expect(entries.some((e) => e.startsWith("listing-node/app/dist/") && !e.includes("node_modules"))).toBe(
      true,
    );
    expect(entries.some((e) => e.includes("app/config/gateway-validator"))).toBe(false);
    expect(entries.some((e) => e.includes("app/config/contracts.json"))).toBe(false);
    expect(entries.some((e) => /app\/migrations\/2026/.test(e))).toBe(false);
    const migrationFiles = entries
      .filter((e) => e.startsWith("listing-node/app/migrations/") && !e.endsWith("/"))
      .sort();
    expect(migrationFiles).toContain(
      "listing-node/app/migrations/listing-node/001_listings.sql",
    );
    expect(migrationFiles).toContain(
      "listing-node/app/migrations/listing-node/002_node_state.sql",
    );
    expect(migrationFiles).toContain(
      "listing-node/app/migrations/listing-node/003_listings_status_suspended.sql",
    );
    expect(migrationFiles).toContain(
      "listing-node/app/migrations/listing-node/004_node_gas_drips_pending.sql",
    );
    expect(migrationFiles).toEqual([
      "listing-node/app/migrations/listing-node/001_listings.sql",
      "listing-node/app/migrations/listing-node/002_node_state.sql",
      "listing-node/app/migrations/listing-node/003_listings_status_suspended.sql",
      "listing-node/app/migrations/listing-node/004_node_gas_drips_pending.sql",
    ]);
    expect(
      migrationFiles.every((e) => e.startsWith("listing-node/app/migrations/listing-node/")),
    ).toBe(true);
    expect(entries.some((e) => e.includes("app/scripts/"))).toBe(false);
    expect(
      entries.filter((e) => e.startsWith("listing-node/app/config/") && !e.endsWith("/")).sort(),
    ).toEqual(["listing-node/app/config/listing-node-surface.json"]);
  });

  it("contains the PostgreSQL server binaries and data with the original relative layout", () => {
    const entries = archiveEntries(linuxArchive, "tar");
    expect(entries.some((e) => /^listing-node\/pgsql\/(?:.*\/)?initdb$/.test(e))).toBe(true);
    expect(entries.some((e) => /^listing-node\/pgsql\/(?:.*\/)?pg_ctl$/.test(e))).toBe(true);
    expect(entries.some((e) => /^listing-node\/pgsql\/(?:.*\/)?postgres$/.test(e))).toBe(true);
    expect(entries.some((e) => /^listing-node\/pgsql\/(?:.*\/)?postgres\.bki$/.test(e))).toBe(
      true,
    );
    const root = join(linuxExtract, "listing-node");
    // Debian-layout server binaries keep their real nested path (so PostgreSQL's
    // relocation finds the bundled share data) and pgsql/bin holds launchers that
    // add the bundled shared-library path.
    expect(lstatSync(join(root, "pgsql", "bin")).isDirectory()).toBe(true);
    expect(existsSync(join(root, "pgsql", "bin", "initdb"))).toBe(true);
    expect(existsSync(join(root, "pgsql", "bin", "pg_ctl"))).toBe(true);
    expect(existsSync(join(root, "pgsql", "bin", "postgres"))).toBe(true);
    expect(
      existsSync(join(root, "pgsql", "usr", "lib", "postgresql", "16", "bin", "initdb")),
    ).toBe(true);
    expect(lstatSync(join(root, "pgsql", "bin", "initdb")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(root, "pgsql", "usr", "lib", "postgresql", "16", "bin", "initdb"))).toBe(
      true,
    );
    const bundledLibs = readdirSync(join(root, "pgsql", "lib", "obz-deps"));
    expect(bundledLibs.length).toBeGreaterThan(0);
    expect(entries.some((e) => /^listing-node\/pgsql\/lib\/obz-deps\/libpq\.so/.test(e))).toBe(
      true,
    );
    const launcher = readFileSync(join(root, "pgsql", "bin", "initdb"), "utf8");
    expect(launcher).toContain("LD_LIBRARY_PATH");
    expect(launcher).toContain("lib/obz-deps");
  });

  it("extracts cleanly, verifies its checksum manifest, and runs initdb --version", () => {
    const root = join(linuxExtract, "listing-node");
    const sums = spawnSync("sha256sum", ["-c", "--quiet", "SHA256SUMS"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(sums.status).toBe(0);
    const version = spawnSync(join(root, "pgsql", "bin", "initdb"), ["--version"], {
      encoding: "utf8",
    });
    expect(version.status).toBe(0);
    expect(`${version.stdout ?? ""}${version.stderr ?? ""}`).toContain("PostgreSQL");
  });

  it("starts and stops a temporary cluster from the extracted archive", () => {
    const pg = join(linuxExtract, "listing-node", "pgsql", "bin");
    const data = join(realRoot, "pgdata");
    const pgLog = join(realRoot, "pg.log");
    const port = 55600 + (process.pid % 300);
    mkdirSync(data, { recursive: true });
    let started = false;
    try {
      const initdb = spawnSync(
        join(pg, "initdb"),
        [
          "-D",
          data,
          "-U",
          "postgres",
          "--auth-local=trust",
          "--auth-host=scram-sha-256",
          "--encoding=UTF8",
          "--no-locale",
        ],
        { encoding: "utf8", timeout: 60_000 },
      );
      expect(initdb.status).toBe(0);
      const start = spawnSync(
        join(pg, "pg_ctl"),
        [
          "-D",
          data,
          "-l",
          pgLog,
          "-o",
          `-p ${String(port)} -c listen_addresses=127.0.0.1 -c unix_socket_directories='${data}'`,
          "-w",
          "start",
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      if (start.status !== 0) {
        throw new Error(`pg_ctl start failed: ${start.stdout ?? ""}\n${start.stderr ?? ""}`);
      }
      started = true;
      const status = spawnSync(join(pg, "pg_ctl"), ["-D", data, "status"], {
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(status.status).toBe(0);
    } finally {
      if (started) {
        spawnSync(join(pg, "pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"], {
          encoding: "utf8",
          timeout: 30_000,
        });
      }
      rmSync(data, { recursive: true, force: true });
    }
  }, 90_000);

  it("ships macOS without pgsql and with no ELF binaries", () => {
    const entries = archiveEntries(macArchive, "zip");
    expect(entries.some((e) => /^listing-node\/pgsql(?:\/|$)/.test(e))).toBe(false);
    const macRoot = join(macExtract, "listing-node");
    expect(lstatSync(macRoot).isDirectory()).toBe(true);
    assertNoElf(macRoot);
    const sums = spawnSync("sha256sum", ["-c", "--quiet", "SHA256SUMS"], {
      cwd: macRoot,
      encoding: "utf8",
    });
    expect(sums.status).toBe(0);
  });

  it("pins exact package metadata and installed dependency versions in the archive", () => {
    const root = join(linuxExtract, "listing-node");
    const app = join(root, "app");
    const pkg = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as {
      name?: string;
      version?: string;
      dependencies?: Record<string, string>;
    };
    const manifest = JSON.parse(
      readFileSync(join(RUNTIME_MANIFEST, "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(pkg.name).toBe("omnibazaar-listing-node");
    expect(pkg.version).toBe("1.0.22");
    expect(pkg.dependencies).toEqual(manifest.dependencies);
    expect(readFileSync(join(app, "package-lock.json"), "utf8")).toBe(
      readFileSync(join(RUNTIME_MANIFEST, "package-lock.json"), "utf8"),
    );
    for (const [name, version] of Object.entries(manifest.dependencies)) {
      const installed = JSON.parse(
        readFileSync(join(app, "node_modules", name, "package.json"), "utf8"),
      ) as { version?: string };
      expect(installed.version).toBe(version);
    }
  });

  it("install.sh installs a working obz-listing-node wrapper and prints PATH guidance", () => {
    const root = join(linuxExtract, "listing-node");
    const home = join(realRoot, "wrapper-home");
    const shimDir = join(realRoot, "shim-bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(shimDir, { recursive: true });
    const manager = join(root, "app", "dist", "cli", "listingNodeManage.js");
    const shim = join(shimDir, "node-shim");
    writeFileSync(
      shim,
      `#!/bin/sh
if [ "$1" = "-e" ]; then echo 3200; exit 0; fi
if [ "$1" = ${JSON.stringify(manager)} ] && [ "$2" = "--help" ]; then exec ${JSON.stringify(process.execPath)} "$@"; fi
exit 0
`,
      "utf8",
    );
    chmodSync(shim, 0o755);
    const installed = spawnSync("sh", [join(root, "install.sh")], {
      cwd: root,
      env: {
        ...process.env,
        HOME: home,
        OBZ_NODE: shim,
        OBZ_BIN_DIR: join(home, ".local", "bin"),
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(installed.status).toBe(0);
    const wrapper = join(home, ".local", "bin", "obz-listing-node");
    expect(existsSync(wrapper)).toBe(true);
    expect(statSync(wrapper).mode & 0o111).not.toBe(0);
    const wrapperText = readFileSync(wrapper, "utf8");
    expect(wrapperText).toContain(manager);
    expect(wrapperText).toContain(root);
    expect(wrapperText).toContain("--root");
    expect(installed.stdout).toContain(wrapper);
    expect(installed.stdout).toContain("PATH");

    const help = spawnSync(wrapper, ["--help"], {
      env: { ...process.env, HOME: home },
      encoding: "utf8",
      timeout: 15_000,
    });
    // The manager prints usage on --help and exits 1; reaching that proves the wrapper
    // invoked the real installed CLI rather than failing to find node or the manager.
    expect((help.stdout ?? "") + (help.stderr ?? "")).toContain(
      "obz-listing-node <install|start|stop|restart|status",
    );
  }, 60_000);

  (HAS_PODMAN ? it : it.skip)(
    "installs the real Linux archive in a clean Ubuntu 24.04 container with no system PostgreSQL or Docker",
    () => {
      const result = spawnSync("bash", [CLEAN_SMOKE_SCRIPT, linuxArchive], {
        encoding: "utf8",
        timeout: 300_000,
        env: { ...process.env, OBZ_NODE_BIN: process.execPath },
      });
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("CLEAN_SMOKE_OK");
    },
    300_000,
  );

  it("install.sh refuses extra unlisted files in an extracted archive", () => {
    const copy = join(work, "extra-files-extract");
    cpSync(linuxExtract, copy, { recursive: true });
    const root = join(copy, "listing-node");
    writeFileSync(join(root, "extra-unlisted.txt"), "tampered\n", "utf8");
    const home = join(work, "extra-home");
    mkdirSync(home, { recursive: true });
    try {
      const refused = spawnSync("sh", [join(root, "install.sh")], {
        cwd: root,
        env: {
          ...process.env,
          HOME: home,
          OBZ_NODE: "/bin/true",
          OBZ_BIN_DIR: join(home, ".local", "bin"),
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(refused.status).toBe(3);
      expect(refused.stderr).toContain("not listed in SHA256SUMS");
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it("install.sh refuses to skip checksum verification when no checksum tool exists", () => {
    const root = join(linuxExtract, "listing-node");
    const home = join(realRoot, "no-sum-home");
    const bin = join(realRoot, "minimal-bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    symlinkSync("/usr/bin/dirname", join(bin, "dirname"));
    symlinkSync("/usr/bin/cat", join(bin, "cat"));
    const shim = join(realRoot, "no-sum-shim");
    writeFileSync(shim, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(shim, 0o755);
    const refused = spawnSync("/bin/sh", [join(root, "install.sh")], {
      cwd: root,
      env: {
        PATH: bin,
        HOME: home,
        OBZ_NODE: shim,
      },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(refused.status).toBe(3);
    expect(refused.stderr).toContain("No SHA-256 tool");
    expect(existsSync(join(home, ".local", "bin", "obz-listing-node"))).toBe(false);
  });

  it("two clean builds produce the same version metadata and dependency tree", () => {
    const firstApp = join(outDir, "listing-node", "app");
    const firstPkg = readFileSync(join(firstApp, "package.json"), "utf8");
    const firstTree = dependencySignature(firstApp);
    const secondOut = join(realRoot, "out-2");
    const second = run([
      "--validator",
      REAL_VALIDATOR,
      "--out",
      secondOut,
      "--version",
      "listing-node-v1.0.22",
      "--platforms",
      "macos",
    ]);
    expect(second.status).toBe(0);
    const secondApp = join(secondOut, "listing-node", "app");
    expect(readFileSync(join(secondApp, "package.json"), "utf8")).toBe(firstPkg);
    expect(dependencySignature(secondApp)).toEqual(firstTree);
    expect(JSON.parse(readFileSync(join(secondOut, "listing-node-artifacts.json"), "utf8"))).toMatchObject(
      { version: "1.0.22" },
    );
    expect(existsSync(join(secondOut, "omnibazaar-listing-node-1.0.22-macos.zip"))).toBe(true);
  }, 120_000);
});
