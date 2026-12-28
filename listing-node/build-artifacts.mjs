#!/usr/bin/env node
/**
 * Build the three listing-node installers from one staged tree.
 *
 * One stage, three packages, because the node is one program: the same `app/` goes into
 * a Windows installer, a Linux archive and a macOS archive, and only the supervisor and
 * the PostgreSQL story differ. Building them from one script is what stops the three
 * drifting — the Windows bundle is already assembled by `build-bundle.mjs`, and this
 * calls it rather than copying its rules.
 *
 * What each package contains, and why:
 *
 * - **`app/`** — only the allow-listed listing-node runtime compiled modules (the
 *   transitive closure of the node entry point, CLI manager and operator console),
 *   `config/listing-node-surface.json`, `migrations/listing-node/`, `package.json`,
 *   `package-lock.json` and exact production dependencies installed with `npm ci`.
 * - **`pgsql/`** — required on Linux (the complete PostgreSQL server distribution,
 *   copied so Debian-style relative layouts keep working and made self-contained by
 *   bundling the server binaries' non-glibc shared libraries), never on macOS
 *   (Homebrew's `postgresql@16` or an external server is the documented path), always
 *   on Windows (by `build-bundle.mjs`).
 * - **`install.sh`** — chooses the database, calls the one manager and installs the
 *   `obz-listing-node` command in a user-writable bin directory.
 *
 * The bundle is refused when a required part is missing or when a Linux build is given
 * a PostgreSQL client-only directory, so a broken artefact fails here, on the build
 * machine, rather than on an operator's first run.
 *
 * Usage:
 *   node build-artifacts.mjs --validator ../../Validator --out ./out --version 1.0.25
 *   node build-artifacts.mjs … --platforms linux,macos --pg-dir /usr/lib/postgresql/16
 *   node build-artifacts.mjs … --platforms windows \
 *        --node-win-zip <zip> --pg-win-zip <zip>
 *
 * @module listing-node/build-artifacts
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";

import {
  assertAppComplete as assertRuntimeAppComplete,
  makePostgresSelfContained,
  normalizePostgresLayout,
  resolveVersion,
  stageRuntimeApp,
  validatePostgresDistribution,
  validateRuntimeSources,
} from "./runtime-manifest.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The install script shipped inside the Linux and macOS archives.
 *
 * It does four things and delegates everything else: verify the package manifest
 * (failing closed when no checksum tool exists), pick the database, call the manager,
 * and install the `obz-listing-node` command in a user-writable bin directory. The
 * refusal text is the documentation for the one external dependency a stranger will
 * hit.
 * @returns Shell script contents.
 */
export function installScript() {
  return `#!/bin/sh
# OmniBazaar listing node — installer for Linux and macOS.
#
# Everything after "which database" is the node's own manager, the same program the
# Windows installer runs, so the layout, the key, the schema and the autostart entry
# are identical on all three platforms.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# The package directory IS the install: extract the archive where you want the node
# to live, and everything it owns (app/, pgsql/, data/, config/, logs/) sits beside
# this script — the same shape the Windows installer creates in %LOCALAPPDATA%.
root="\${OBZ_ROOT:-$here}"
node_bin="\${OBZ_NODE:-}"
manager="$here/app/dist/cli/listingNodeManage.js"

if [ -z "$node_bin" ]; then
  if [ -x "$here/node/bin/node" ]; then
    node_bin="$here/node/bin/node"
  elif command -v node >/dev/null 2>&1; then
    node_bin=$(command -v node)
  else
    cat >&2 <<'MSG'
This package needs Node.js 20 or newer, and none was found.

  Option 1 (recommended): install Node from https://nodejs.org and run this again.
  Option 2: pass a Node installation with OBZ_NODE=/path/to/node, or place one in
            node/bin/node beside this script.

Nothing has been changed on this machine.
MSG
    exit 2
  fi
fi

# Every file this package will install, checked against the manifest written by the
# build. Catches a truncated download, a proxy that re-packed the archive, and any file
# edited after extraction. It does NOT prove who built it - that is the hash published
# on the OmniCoin chain (see the closing message). Fail closed when the manifest is
# missing OR when no checksum tool exists rather than silently skipping the check.
if [ ! -f "$here/SHA256SUMS" ]; then
  cat >&2 <<'MSG'
This package has no SHA256SUMS manifest, so its files cannot be verified.
Nothing has been installed. Delete it and extract the archive again, or download it
from https://get.omnibazaar.com/node-software/
MSG
  exit 3
fi
if command -v sha256sum >/dev/null 2>&1; then
  sums="sha256sum -c --quiet"
elif command -v shasum >/dev/null 2>&1; then
  sums="shasum -a 256 -c -s"
else
  cat >&2 <<'MSG'
No SHA-256 tool (sha256sum or shasum) was found, so this package's files cannot be verified.
Nothing has been installed.
MSG
  exit 3
fi
if ! ( cd "$here" && $sums SHA256SUMS ); then
  cat >&2 <<'MSG'
This package does not match its own file manifest, so nothing has been installed.

That means the download was damaged, or files inside it were changed after it was
built. Delete it and download it again from https://get.omnibazaar.com/node-software/
MSG
  exit 3
fi
# A checksum manifest only checks the files it names. Refuse an archive that carries
# extra unlisted files as well as one with a changed or missing listed file.
manifest_actual="$(mktemp "\${TMPDIR:-/tmp}/obz-listing-files.XXXXXX")"
manifest_expected="$(mktemp "\${TMPDIR:-/tmp}/obz-listing-manifest.XXXXXX")"
(
  cd "$here"
  find . \\( -type f -o -type l \\) ! -name SHA256SUMS -print | sed 's#^\\./##' | LC_ALL=C sort > "$manifest_actual"
  sed -E 's/^[0-9a-fA-F]{64}  //' SHA256SUMS | LC_ALL=C sort > "$manifest_expected"
)
if ! diff -q "$manifest_actual" "$manifest_expected" >/dev/null; then
  rm -f "$manifest_actual" "$manifest_expected"
  cat >&2 <<'MSG'
This package contains files not listed in SHA256SUMS (or omits listed files), so
nothing has been installed. Delete it and download it again from
https://get.omnibazaar.com/node-software/
MSG
  exit 3
fi
rm -f "$manifest_actual" "$manifest_expected"

# Optional, and the only check that proves provenance rather than integrity: compare the
# archive you downloaded with the hash this network published on chain. Off by default
# because it needs the network; pass the path to the file you downloaded:
#   OBZ_VERIFY_ARCHIVE=/home/you/Downloads/omnibazaar-listing-node-<v>-linux-x64.tar.gz
if [ -n "\${OBZ_VERIFY_ARCHIVE:-}" ]; then
  if ! "$node_bin" "$manager" verify --archive "$OBZ_VERIFY_ARCHIVE" --root "$root"; then
    cat >&2 <<'MSG'
The downloaded archive does not match the release published on the OmniCoin chain.
Nothing has been installed. Delete it and download it again from
https://get.omnibazaar.com/node-software/
MSG
    exit 4
  fi
fi

# An existing external-database installation keeps its NODE_DATABASE_URL in the
# protected identity file. Reinstalling (for example on macOS, which has no bundled
# PostgreSQL) must not require the operator to repeat OBZ_DB_URL; let the manager
# resolve the mode from the identity unless a new URL is supplied.
EXISTING_EXTERNAL_DB=0
if [ -z "\${OBZ_DB_URL:-}" ] && [ -f "$root/config/listing-node.env" ]; then
  existing_url=$(sed -n 's/^NODE_DATABASE_URL=//p' "$root/config/listing-node.env" | head -n 1)
  existing_mode=$(sed -n 's/^NODE_DATABASE_MODE=//p' "$root/config/listing-node.env" | head -n 1)
  if [ -n "$existing_url" ] && { [ "$existing_mode" = "external" ] || { [ -z "$existing_mode" ] && [ ! -x "$here/pgsql/bin/initdb" ]; }; }; then
    EXISTING_EXTERNAL_DB=1
  fi
fi

if [ ! -d "$root" ]; then
  echo "Install root is missing: $root" >&2
  exit 5
fi
root_abs=$(CDPATH= cd -- "$root" && pwd)
set -- --root "$root_abs" --pg-port "\${OBZ_PG_PORT:-55432}"
if [ -n "\${OBZ_DB_URL:-}" ]; then
  set -- "$@" --db-url "$OBZ_DB_URL"
elif [ "$EXISTING_EXTERNAL_DB" = "1" ]; then
  # Existing external identity: the manager uses NODE_DATABASE_URL from the file.
  :
elif [ -x "$here/pgsql/bin/initdb" ]; then
  # A bundled PostgreSQL: the manager creates the cluster inside the root.
  :
elif [ "$(uname -s)" = "Darwin" ]; then
  cat >&2 <<'MSG'
This package does not bundle PostgreSQL on macOS, because the package ships no Linux
database binaries. Install a native PostgreSQL server once:

  brew install postgresql@16
  brew services start postgresql@16

Then run this installer again and point it at that server:

  OBZ_DB_URL=postgres://user:password@127.0.0.1:5432/listing_node ./install.sh

Or use a server you already run with the same OBZ_DB_URL setting.

Nothing has been changed on this machine.
MSG
  exit 2
else
  cat >&2 <<'MSG'
This package does not bundle PostgreSQL, and none was found.

  Option 1: install PostgreSQL 14 or newer (for example
            sudo apt install postgresql-16), then run this again.
  Option 2: run PostgreSQL in Docker, then point the installer at it:
            docker run -d --name obz-listing-pg -e POSTGRES_PASSWORD=... -p 5432:5432 postgres:16
            OBZ_DB_URL=postgres://postgres:...@127.0.0.1:5432/postgres ./install.sh
  Option 3: use the package that bundles PostgreSQL, if one was offered for your system.

Nothing has been changed on this machine.
MSG
  exit 2
fi

# Write the obz-listing-node command, then install the node, then start it: writing the
# wrapper before the manager records its path guarantees that a failed bin directory or
# wrapper write never leaves OBZ_WRAPPER_PATH pointing at a file that does not exist.
bin_dir="\${OBZ_BIN_DIR:-$HOME/.local/bin}"
if ! mkdir -p "$bin_dir"; then
  cat >&2 <<MSG
Could not create the command directory:
  $bin_dir

Set OBZ_BIN_DIR to a writable directory and run this installer again.
MSG
  exit 5
fi
bin_dir=$(CDPATH= cd -- "$bin_dir" && pwd)
wrapper="$bin_dir/obz-listing-node"
manager_abs="$here/app/dist/cli/listingNodeManage.js"
node_abs=$(command -v "$node_bin" 2>/dev/null || true)
if [ -z "$node_abs" ]; then
  node_abs="$node_bin"
fi
case "$node_abs" in
  /*) ;;
  *) node_abs=$(CDPATH= cd -- "$(dirname -- "$node_abs")" && pwd)/$(basename -- "$node_abs") ;;
esac
quote_path() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}
node_q=$(quote_path "$node_abs")
manager_q=$(quote_path "$manager_abs")
root_q=$(quote_path "$root_abs")
wrapper_tmp="$wrapper.tmp.$$"
{
  printf '%s\\n' '#!/bin/sh'
  printf '%s\\n' '# OmniBazaar listing node command - generated by install.sh.'
  printf 'if [ "$#" -eq 0 ]; then\\n'
  printf '  exec %s %s\\n' "$node_q" "$manager_q"
  printf 'fi\\n'
  printf 'command="$1"\\n'
  printf 'shift\\n'
  printf 'exec %s %s "$command" --root %s "$@"\\n' "$node_q" "$manager_q" "$root_q"
} > "$wrapper_tmp"
chmod 755 "$wrapper_tmp"
mv "$wrapper_tmp" "$wrapper"

"$node_bin" "$manager" install "$@" --wrapper-path "$wrapper"

"$node_bin" "$manager" start "$@"

port=$("$node_bin" -e 'const p=process.argv[1];const fs=require("fs");const t=fs.readFileSync(p,"utf8");const m=/^NODE_PORT=(\\d+)$/m.exec(t);process.stdout.write(m?m[1]:"3200")' "$root/config/listing-node.env" 2>/dev/null || echo 3200)

path_note="PATH already includes $bin_dir"
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) path_note="Add $bin_dir to your PATH in your shell profile:
  export PATH=\\"$bin_dir:\\$PATH\\"" ;;
esac

cat <<MSG

The node is running. Open your dashboard:

  http://127.0.0.1:$port/

Register it from there — the network pays the gas, so there is nothing to buy.

The obz-listing-node command is installed at:

  $wrapper

$path_note

The command points at this extracted folder: $root_abs
If you move the folder, run this install.sh again to update the command.

Useful commands:
  obz-listing-node status
  obz-listing-node config
  obz-listing-node restart
  obz-listing-node dashboard
  obz-listing-node verify --archive <the file you downloaded>

This package checked its own files against the manifest it was built with. To also
check that the download is the release published on the OmniCoin chain, run:

  obz-listing-node verify --archive <the file you downloaded>
MSG
`;
}

/**
 * Print usage and exit.
 * @param message - Why.
 * @returns Never.
 */
function die(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

/**
 * Parse `--flag value` pairs.
 * @param argv - Arguments.
 * @returns Options.
 */
export function parseArgs(argv) {
  const options = {
    validator: "",
    out: "",
    version: "",
    platforms: ["linux", "macos"],
    pgDir: undefined,
    pgShareDir: undefined,
    nodeRuntime: undefined,
    nodeWinZip: undefined,
    pgWinZip: undefined,
    tar: true,
    signCommand: undefined,
    uninstSignCommand: undefined,
    expectSignature: false,
    manifestKeyFile: undefined,
    manifestSignature: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case "--validator":
        options.validator = value ?? "";
        i += 1;
        break;
      case "--out":
        options.out = value ?? "";
        i += 1;
        break;
      case "--version":
        options.version = value ?? "";
        i += 1;
        break;
      case "--platforms":
        options.platforms = (value ?? "").split(",").filter(Boolean);
        i += 1;
        break;
      case "--pg-dir":
        options.pgDir = value;
        i += 1;
        break;
      case "--pg-share-dir":
        options.pgShareDir = value;
        i += 1;
        break;
      case "--node-runtime":
        options.nodeRuntime = value;
        i += 1;
        break;
      case "--node-win-zip":
        options.nodeWinZip = value;
        i += 1;
        break;
      case "--pg-win-zip":
        options.pgWinZip = value;
        i += 1;
        break;
      case "--no-tar":
        options.tar = false;
        break;
      case "--sign-command":
        options.signCommand = value;
        i += 1;
        break;
      case "--uninst-sign-command":
        options.uninstSignCommand = value;
        i += 1;
        break;
      case "--verify-signature":
        options.expectSignature = true;
        break;
      case "--manifest-key-file":
        options.manifestKeyFile = value;
        i += 1;
        break;
      case "--manifest-signature":
        options.manifestSignature = value;
        i += 1;
        break;
      default:
        die(`Unknown option "${String(flag)}"`);
    }
  }
  if (options.validator === "") die("--validator <Validator dir> is required");
  if (options.out === "") die("--out <dir> is required");
  return options;
}

/**
 * Stage the allow-listed runtime and install exact production dependencies.
 * @param input - Source and destination.
 * @param input.validator - Validator directory.
 * @param input.app - Destination `app/` directory.
 * @param input.version - Version to stamp into the bundle's package.json.
 */
export function stageApp(input) {
  stageRuntimeApp(input);
}

/**
 * Check the staged `app/` is loadable, and name what is missing.
 * @param app - Destination `app/` directory.
 */
export function assertAppComplete(app) {
  assertRuntimeAppComplete(app);
}

/**
 * SHA-256 of a file.
 * @param file - Path.
 * @returns Hex digest.
 */
function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/**
 * Confirm a signature is present and valid, or stop the build.
 *
 * A build that reports "signed" without checking is how an unsigned installer gets
 * published under a signed release's hash.
 * @param file - Signed artifact.
 */
function verifySignature(file) {
  // A PE file is verified with whichever tool this HOST has: `signtool` exists only on
  // Windows, and the release build runs on Linux and macOS too (either via a Windows
  // runner or a cloud signer such as Certum SimplySign + ssign).
  const pe = file.endsWith(".exe") || file.endsWith(".dll");
  const win = pe && process.platform === "win32";
  // `osslsigncode` needs the issuing root to build the chain, and a second store for the
  // timestamp authority. Without them it reports "Signature verification: ok" but
  // "Timestamp Server Signature verification: failed" — a half-checked signature. The
  // bundle is the platform CA store; OBZ_SIGN_CAFILE overrides it for a host without one.
  const caBundle = process.env.OBZ_SIGN_CAFILE
    ?? ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"]
      .find((p) => existsSync(p));
  const argv = win
    ? ["verify", "/pa", "/v", file]
    : ["verify", "-in", file, ...(caBundle === undefined ? [] : ["-CAfile", caBundle, "-TSA-CAfile", caBundle])];
  const command = win ? (process.env.OBZ_SIGNTOOL ?? "signtool") : "osslsigncode";
  try {
    execFileSync(command, argv, { stdio: "inherit" });
  } catch {
    die(
      `The signature on ${basename(file)} did not verify. Refusing to publish: an ` +
        `attested hash of an unsigned or broken installer is worse than no release.`,
    );
  }
}

/**
 * Everything in a directory, relative, sorted. Symlinks to directories are skipped
 * because they cannot be hashed as files (their target tree is walked separately).
 * @param root - Directory.
 * @param base - Directory the paths are relative to.
 * @returns Relative paths.
 */
function walk(root, base = root) {
  const out = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full, base));
    } else if (entry.isSymbolicLink()) {
      let target;
      try {
        target = statSync(full);
      } catch {
        continue;
      }
      if (target.isDirectory()) continue;
      out.push(full.slice(base.length + 1));
    } else {
      out.push(full.slice(base.length + 1));
    }
  }
  return out.sort();
}

/**
 * Write `SHA256SUMS` for the staged package.
 *
 * Why a manifest inside the package: the archive is the only thing an operator has
 * before they run anything, and an archive that was truncated, re-packed by a proxy,
 * or edited by hand must be refused rather than installed. This is integrity — it
 * proves the files are the ones this build packed. Provenance comes from the hash
 * published on chain, which `obz-listing-node verify --archive` checks.
 * @param root - Package root.
 */
function writeSums(root) {
  const lines = walk(root)
    .filter((relativePath) => relativePath !== "SHA256SUMS")
    .map((relativePath) => `${sha256(join(root, relativePath))}  ${relativePath}`);
  writeFileSync(join(root, "SHA256SUMS"), `${lines.join("\n")}\n`, "utf8");
}

/**
 * List archive entries.
 * @param file - Archive path.
 * @param kind - tar or zip.
 * @returns Entry names.
 */
function archiveEntries(file, kind) {
  const output =
    kind === "zip"
      ? execFileSync("unzip", ["-Z1", file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      : execFileSync("tar", ["tzf", file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return output.split(/\r?\n/).filter(Boolean);
}

/**
 * Refuse a Linux archive that does not contain the PostgreSQL server binaries/data.
 * @param file - Built tar.gz.
 */
function assertLinuxArchive(file) {
  const entries = archiveEntries(file, "tar");
  const required = [
    /^listing-node\/pgsql\/(?:.*\/)?initdb$/,
    /^listing-node\/pgsql\/(?:.*\/)?pg_ctl$/,
    /^listing-node\/pgsql\/(?:.*\/)?postgres$/,
    /^listing-node\/pgsql\/(?:.*\/)?postgres\.bki$/,
  ];
  const missing = required.filter((pattern) => !entries.some((entry) => pattern.test(entry)));
  if (missing.length > 0) {
    die(
      `The Linux archive ${basename(file)} is missing PostgreSQL server files ` +
        `(${missing.map((pattern) => pattern.source).join(", ")})`,
    );
  }
}

/**
 * Refuse a macOS archive that contains a pgsql directory.
 * @param file - Built zip.
 */
function assertMacosArchive(file) {
  const entries = archiveEntries(file, "zip");
  const pgsqlEntry = entries.find((entry) => /^listing-node\/pgsql(?:\/|$)/.test(entry));
  if (pgsqlEntry !== undefined) {
    die(
      `The macOS archive contains a pgsql directory (${pgsqlEntry}); macOS must not ship Linux database binaries`,
    );
  }
}

/**
 * Refuse a package tree containing Linux ELF executables.
 * @param root - Package tree.
 */
function assertNoElfFiles(root) {
  const offenders = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = statSync(full);
        } catch {
          continue;
        }
        if (target.isDirectory()) continue;
      }
      let fd;
      try {
        fd = openSync(full, "r");
        const magic = Buffer.alloc(4);
        const bytes = readSync(fd, magic, 0, 4, 0);
        if (bytes === 4 && magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
          offenders.push(relative(root, full));
        }
      } catch {
        // Unreadable files are caught elsewhere; not an ELF claim.
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
        }
      }
    }
  };
  visit(root);
  if (offenders.length > 0) {
    die(
      `The macOS package contains Linux ELF binaries, so it was not built as a macOS-only package:\n` +
        offenders.map((entry) => `  ${entry}`).join("\n"),
    );
  }
}

/**
 * Entry point.
 */
async function main() {
  const options = parseArgs(process.argv.slice(2));
  let version;
  try {
    version = resolveVersion({
      explicit: options.version,
      validator: options.validator,
    });
  } catch (error) {
    die(error instanceof Error ? error.message : String(error));
  }
  options.version = version;

  const targets = options.platforms;
  const allowed = new Set(["linux", "macos", "windows"]);
  const unknown = targets.filter((target) => !allowed.has(target));
  if (unknown.length > 0) die(`Unknown platform "${unknown.join(", ")}"`);
  if (targets.length === 0) die("--platforms needs at least one of linux, macos, windows");

  // A build that asked to be signed is expected to BE signed: the installer refuses to
  // run unless its signature is valid, and the release hash then describes signed bytes.
  const expectSignature =
    options.expectSignature || options.signCommand !== undefined;
  const work = join(options.out, "listing-node");
  rmSync(work, { recursive: true, force: true });

  const posixTargets = targets.filter((target) => target === "linux" || target === "macos");
  const artifacts = [];

  if (posixTargets.length > 0) {
    try {
      validateRuntimeSources(options.validator);
    } catch (error) {
      die(error instanceof Error ? error.message : String(error));
    }
  }
  if (posixTargets.includes("linux")) {
    if (options.pgDir === undefined || options.pgDir === "") {
      die(
        "The Linux archive must bundle PostgreSQL server binaries: pass --pg-dir <PostgreSQL server distribution> (the same directory as OBZ_PG_DIR in the release environment)",
      );
    }
    process.stderr.write("validating PostgreSQL server distribution…\n");
    try {
      validatePostgresDistribution(options.pgDir, options.pgShareDir);
    } catch (error) {
      die(error instanceof Error ? error.message : String(error));
    }
  }

  if (posixTargets.length > 0) {
    const app = join(work, "app");
    mkdirSync(app, { recursive: true });

    process.stderr.write("staging the node…\n");
    try {
      stageApp({ validator: options.validator, app, version });
    } catch (error) {
      die(error instanceof Error ? error.message : String(error));
    }
    try {
      assertAppComplete(app);
    } catch (error) {
      die(error instanceof Error ? error.message : String(error));
    }
    writeFileSync(join(work, "install.sh"), installScript(), { encoding: "utf8", mode: 0o755 });

    // The integrity manifest is written per platform, after every optional part (node
    // runtime, pgsql, app dependencies) is in place, so it describes what is shipped.
    if (options.nodeRuntime !== undefined) {
      process.stderr.write("bundling the Node runtime…\n");
      cpSync(options.nodeRuntime, join(work, "node"), {
        recursive: true,
        dereference: false,
        verbatimSymlinks: true,
        preserveTimestamps: true,
      });
    }

    for (const platform of posixTargets) {
      if (platform === "linux") {
        process.stderr.write("bundling PostgreSQL…\n");
        rmSync(join(work, "pgsql"), { recursive: true, force: true });
        cpSync(options.pgDir, join(work, "pgsql"), {
          recursive: true,
          dereference: false,
          verbatimSymlinks: true,
          preserveTimestamps: true,
        });
        if (
          options.pgShareDir !== undefined &&
          !existsSync(join(work, "pgsql", "share", "postgres.bki"))
        ) {
          cpSync(options.pgShareDir, join(work, "pgsql", "share"), {
            recursive: true,
            dereference: false,
            verbatimSymlinks: true,
            preserveTimestamps: true,
          });
        }
        // A clean Linux image does not carry libpq/libicu/libssl/PAM etc. Copy the
        // server binaries' non-glibc shared-library dependencies into the package
        // and, for Debian-style layouts, wrap the three server entry points so they
        // find those libraries on any machine.
        process.stderr.write("bundling PostgreSQL shared libraries…\n");
        try {
          const stagedPg = join(work, "pgsql");
          const layout = normalizePostgresLayout(stagedPg, options.pgDir);
          const bundled = makePostgresSelfContained(stagedPg);
          if (bundled.copied.length === 0 && !bundled.wrapped) {
            process.stderr.write(
              "warning: PostgreSQL distribution linked no shared libraries; assuming it is static\n",
            );
          }
          // Validate the staged launcher/binaries execute from the staged tree before
          // archiving: a broken share relocation must fail the build, not the operator.
          const stagedInitdb = join(stagedPg, "bin", "initdb");
          const versionCheck = execFileSync(stagedInitdb, ["--version"], {
            encoding: "utf8",
            timeout: 30_000,
          });
          if (!/PostgreSQL/i.test(versionCheck)) {
            throw new Error(
              `staged initdb did not identify PostgreSQL: ${versionCheck.trim()}`,
            );
          }
          process.stderr.write(
            `PostgreSQL layout ${layout.layout}; ${String(bundled.copied.length)} bundled librar${bundled.copied.length === 1 ? "y" : "ies"}\n`,
          );
        } catch (error) {
          die(error instanceof Error ? error.message : String(error));
        }
      } else {
        // macOS requires an external PostgreSQL server; never ship Linux binaries.
        rmSync(join(work, "pgsql"), { recursive: true, force: true });
        assertNoElfFiles(work);
      }

      writeSums(work);
      // macOS ships as .zip because notarytool accepts .dmg/.pkg/.zip and a bare
      // .tar.gz cannot be notarized at all. Linux stays .tar.gz.
      // macOS carries no architecture in the name: the payload is JavaScript and
      // shell only, so one archive serves Intel and Apple silicon. The Windows name
      // keeps `-x64` because the installer bundles x64 Node and PostgreSQL.
      const suffix = platform === "macos" ? ".zip" : ".tar.gz";
      const name =
        platform === "macos"
          ? `omnibazaar-listing-node-${version}-macos.zip`
          : `omnibazaar-listing-node-${version}-linux-${process.arch}.tar.gz`;
      const file = join(options.out, name);
      if (platform === "macos") {
        // `-y` keeps the symlinks Node and PostgreSQL rely on; `-r` is not used on
        // purpose, so the payload stays a plain directory an operator can inspect.
        execFileSync("zip", ["-qry", file, "listing-node"], { cwd: options.out });
        assertMacosArchive(file);
      } else {
        execFileSync("tar", ["czf", file, "-C", options.out, "listing-node"]);
        assertLinuxArchive(file);
      }
      artifacts.push({
        platform,
        file: name,
        sha256: sha256(file),
        size: statSync(file).size,
      });
    }
  }

  if (targets.includes("windows")) {
    process.stderr.write("building the Windows installer…\n");
    const bundle = join(HERE, "..", "listing-node-windows", "build-bundle.mjs");
    if (!existsSync(bundle)) die(`no build-bundle.mjs at ${bundle}`);
    const bundleOut = join(options.out, "windows-bundle");
    const args = [bundle, "--validator", options.validator, "--out", bundleOut, "--version", version];
    // The Windows bundle takes its two third-party inputs as paths or, failing that,
    // from these variables — reused rather than reinvented, so the release step and a
    // hand-run bundle cannot disagree about which zip is meant.
    execFileSync(process.execPath, args, {
      stdio: "inherit",
      env: {
        ...process.env,
        ...(options.nodeWinZip === undefined
          ? {}
          : { NODE_WINDOWS_ZIP: options.nodeWinZip }),
        ...(options.pgWinZip === undefined ? {} : { PG_WINDOWS_ZIP: options.pgWinZip }),
      },
    });
    const installer = join(options.out, `omnibazaar-listing-node-${version}-win-x64-setup.exe`);
    execFileSync(
      "makensis",
      [
        `-DVERSION=${version}`,
        `-DOUTDIR=${options.out}`,
        `-DSRCDIR=${bundleOut}`,
        ...(options.uninstSignCommand === undefined
          ? []
          : [`-DUNINSTSIGN=${options.uninstSignCommand}`]),
        ...(expectSignature ? ["-DVERIFYSIGNATURE=1"] : []),
        join(HERE, "..", "listing-node-windows", "omnibazaar-listing-node.nsi"),
      ],
      { cwd: join(HERE, "..", "listing-node-windows"), stdio: "inherit" },
    );
    if (!existsSync(installer)) die(`makensis did not produce ${installer}`);
    // 🛑 Sign BEFORE hashing. The on-chain attestation describes the bytes an operator
    // downloads, and Authenticode changes those bytes; hash-then-sign would publish an
    // attestation for a file nobody ever receives.
    if (options.signCommand !== undefined) {
      process.stderr.write(`signing ${basename(installer)}…\n`);
      execFileSync("sh", ["-c", `${options.signCommand} "$1"`, "sign", installer], {
        stdio: "inherit",
      });
      verifySignature(installer);
    }
    artifacts.push({
      platform: "windows",
      file: basename(installer),
      sha256: sha256(installer),
      size: statSync(installer).size,
    });
  }

  // The manifest the release step attests. Written here, next to the artefacts, so a
  // hash can never describe a file this run did not produce. The per-platform manifest
  // is what macOS/Windows verify against; its detached EIP-191 signature must be made
  // by the on-chain publisher account (production key lives on the founder laptop; a
  // test build can pass a local key file). No key is embedded or generated here.
  const manifestPath = join(options.out, "listing-node-artifacts.json");
  const manifestText = `${JSON.stringify({ version, artifacts }, null, 2)}\n`;
  writeFileSync(manifestPath, manifestText, "utf8");
  let manifestSignature = options.manifestSignature;
  if (manifestSignature === undefined && options.manifestKeyFile !== undefined) {
    try {
      const key = readFileSync(options.manifestKeyFile, "utf8").trim();
      if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) {
        throw new Error(
          `--manifest-key-file ${options.manifestKeyFile} does not contain a 32-byte hex private key`,
        );
      }
      const wallet = new Wallet(key.startsWith("0x") ? key : `0x${key}`);
      manifestSignature = await wallet.signMessage(manifestText);
    } catch (error) {
      die(
        `Could not sign the platform artifact manifest: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (manifestSignature !== undefined) {
    if (!/^0x[0-9a-fA-F]{130}$/.test(manifestSignature.trim())) {
      die("--manifest-signature must be a hex EIP-191 signature");
    }
    writeFileSync(
      `${manifestPath}.sig`,
      `${manifestSignature.trim()}\n`,
      "utf8",
    );
  } else {
    process.stderr.write(
      "warning: listing-node-artifacts.json has no .sig; macOS/Windows chain-anchored verification will fail closed until\n" +
        "         the publisher signs it (pass --manifest-key-file on the publisher machine or --manifest-signature).\n",
    );
  }
  process.stderr.write(
    `\n${artifacts.length} artifact(s):\n` +
      artifacts
        .map((a) => `  ${a.file}  ${String(a.size)} bytes  sha256 ${a.sha256}`)
        .join("\n") +
      "\n",
  );
  process.stdout.write(JSON.stringify({ version, artifacts }));
}

if (process.argv[1] !== undefined && basename(process.argv[1]) === "build-artifacts.mjs") {
  main().catch((error) => {
    die(error instanceof Error ? error.message : String(error));
  });
}
