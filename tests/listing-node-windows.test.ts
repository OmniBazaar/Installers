/**
 * Invariants of the Windows packaging, as tests.
 *
 * These are cheap and they guard the two things that would be an ASK-class mistake
 * to ship: an installer that needs an administrator, and an uninstall that deletes a
 * node's on-chain identity without being asked. Both are text properties of the
 * `.iss` and of the staging script, so they can be asserted here without Windows.
 *
 * The bundle's completeness check is the reason `config/` and `pgsql/lib` are in the
 * list: each was found by running the installer, not by reading it.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = join(__dirname, "..", "listing-node-windows");
const INSTALLERS = join(__dirname, "..");
const RUNTIME_MANIFEST = join(INSTALLERS, "listing-node", "runtime");

/**
 * Read one packaging file as text.
 * @param name - File name inside the packaging directory.
 * @returns Its contents.
 */
function read(name: string): string {
  return readFileSync(join(ROOT, name), "utf8");
}

describe("the NSIS installer", () => {
  const iss = read("omnibazaar-listing-node.nsi");

  it("installs for one user and never asks for elevation", () => {
    expect(iss).toContain("RequestExecutionLevel user");
    expect(iss).not.toContain("RequestExecutionLevel admin");
    expect(iss).toContain('InstallDir "$LOCALAPPDATA\\OmniBazaar\\ListingNode"');
    // Per-user context for Start Menu / Startup / registry.
    expect(iss).toContain("SetShellVarContext current");
  });

  it("writes nothing machine-wide", () => {
    // Directives, not prose: the header comment mentions these words to explain why
    // they are not used, and a test that greps prose would fail on its own rationale.
    for (const forbidden of [
      "WriteRegStr HKLM",
      "WriteRegDWORD HKLM",
      "$PROGRAMFILES",
      "$COMMONAPPDATA",
      "$COMMONPROGRAMS",
    ]) {
      expect(iss).not.toContain(forbidden);
    }
    // The uninstall entry is per user, which is what makes it removable by the
    // account that installed it.
    expect(iss).toContain("WriteRegStr HKCU");
    expect(iss).toContain("$SMPROGRAMS");
  });

  it("asks about deleting the data, and the default answer keeps it", () => {
    expect(iss).toContain("MB_DEFBUTTON2");
    expect(iss).toContain("IDNO keepData");
    // Silent uninstall cannot ask, so it must not delete.
    expect(iss).toContain("IfSilent keepData");
    // The deletion sits between the MessageBox and the label the NO answer jumps to,
    // so reaching it requires an explicit YES. (The label is after the block because
    // that is where the jump lands — reading it the other way round is the mistake
    // this assertion exists to prevent.)
    const jumpOnNo = iss.indexOf("IDNO keepData");
    const labelAt = iss.indexOf("keepData:");
    const deleteAt = iss.indexOf('RMDir /r "$INSTDIR\\data"');
    expect(jumpOnNo).toBeGreaterThan(-1);
    expect(deleteAt).toBeGreaterThan(jumpOnNo);
    expect(deleteAt).toBeLessThan(labelAt);
  });

  it("starts the node at logon from the user's own startup folder", () => {
    // Supervision without a service: a service needs an administrator and runs as an
    // account that does not own the database files.
    expect(iss).toContain("$SMSTARTUP");
    expect(iss).toContain("CreateShortCut");
  });

  it("captures the install output instead of a console window that closes", () => {
    // The first Windows install showed "could not start server" in a window that
    // vanished; nothing was left to read. ExecToLog streams into the installer's
    // detail pane, and the manager keeps its own log file.
    expect(iss).toContain("nsExec::ExecToLog");
    expect(iss).not.toMatch(/ExecWait '\"\$INSTDIR\\app\\\$\{APPEXE\}\" install/);
    expect(iss).toContain("logs\\install.log");
  });

  it("checks the install exit code and does not start a node that failed to install", () => {
    const install = iss.indexOf("install --root");
    const pop = iss.indexOf("Pop $0", install);
    const failBranch = iss.indexOf("The node could not finish installing");
    const start = iss.indexOf(" start --root");
    expect(pop).toBeGreaterThan(install);
    expect(failBranch).toBeGreaterThan(pop);
    // `start` is only reached through the success label.
    expect(start).toBeGreaterThan(failBranch);
    expect(iss).toContain('StrCmp $0 "0" installOk');
  });

  it("offers one diagnostic screen an operator can paste", () => {
    expect(iss).toContain("doctor --root");
  });

  it("stops the node with bundled node.exe before removing files and launchers", () => {
    const uninstall = iss.slice(iss.indexOf('Section "Uninstall"'));
    const stopAt = uninstall.indexOf("stop --root");
    const firstDeleteAt = uninstall.indexOf("RMDir /r");
    expect(stopAt).toBeGreaterThan(-1);
    expect(firstDeleteAt).toBeGreaterThan(stopAt);
    expect(uninstall).not.toContain("${APPEXE}");
    expect(uninstall).not.toContain("ExecWait");
    expect(uninstall).toContain("listingNodeManage.js\" stop --root");
    expect(uninstall).toContain("listingNodeManage.js\" uninstall --root");
    expect(uninstall).toContain("Nothing was removed");
    expect(uninstall).toContain('Delete "$INSTDIR\\start-node.bat"');
    expect(uninstall).toContain('Delete "$INSTDIR\\start-hidden.vbs"');
  });

  it("pins the exact legal signer identity in the self-signature check", () => {
    expect(iss).toContain('O=Omni Administration Ltd');
    expect(iss).toContain('CN=Omni Administration Ltd');
    expect(iss).toContain('CN=Certum Code Signing 2021 CA');
    expect(iss).not.toContain('SignerCertificate.Subject -notmatch $\\"Omni$\\"');
  });

  it("does not create shortcuts or an uninstall entry after a failed manager install", () => {
    const failJump = iss.indexOf("Goto installFailed");
    const shortcutAt = iss.indexOf('CreateShortCut "$SMPROGRAMS');
    const failLabel = iss.indexOf("installFailed:");
    expect(failJump).toBeGreaterThan(-1);
    expect(shortcutAt).toBeGreaterThan(failJump);
    expect(failLabel).toBeGreaterThan(shortcutAt);
    expect(iss).toContain("The installer did not create shortcuts or an uninstall entry");
    expect(iss).toContain("Check $INSTDIR\\config\\listing-node.env");
    expect(iss).not.toContain("no key was created");
  });

  it("names the signing legal entity in the version resource and Add/Remove Programs", () => {
    expect(iss).toContain('VIAddVersionKey "CompanyName" "Omni Administration Ltd"');
    expect(iss).toContain('VIAddVersionKey "LegalCopyright" "© 2026 Omni Administration Ltd"');
    expect(iss).toContain('WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "Omni Administration Ltd"');
    expect(iss).not.toContain('"Publisher" "OmniBazaar"');
  });

  it("supports the ten console languages in the installer wizard", () => {
    for (const language of [
      "English",
      "Spanish",
      "French",
      "German",
      "Italian",
      "Portuguese",
      "SimpChinese",
      "Japanese",
      "Korean",
      "Russian",
    ]) {
      expect(iss).toContain(`!insertmacro MUI_LANGUAGE "${language}"`);
    }
  });

  it("uses the normalized -DVERSION for the installer file and product metadata", () => {
    expect(iss).toContain('OutFile "${OUTDIR}\\omnibazaar-listing-node-${VERSION}-win-x64-setup.exe"');
    expect(iss).toContain('VIProductVersion "${VERSION}.0"');
    expect(iss).toContain('VIAddVersionKey "FileVersion" "${VERSION}"');
    expect(iss).toContain('VIAddVersionKey "ProductVersion" "${VERSION}"');
  });

  it("runs the same manager the Linux installer drives through bundled node.exe", () => {
    // nsExec/Exec use CreateProcess and cannot run a .cmd wrapper directly;
    // calling ${APPEXE} there fails before the manager starts and writes no
    // install.log. Run node.exe + the manager script, exactly like uninstall.
    expect(iss).toContain(
      'nsExec::ExecToLog \'"$INSTDIR\\app\\node.exe" "$INSTDIR\\app\\dist\\cli\\listingNodeManage.js" install --root "$INSTDIR"\'',
    );
    expect(iss).toContain(
      'nsExec::ExecToLog \'"$INSTDIR\\app\\node.exe" "$INSTDIR\\app\\dist\\cli\\listingNodeManage.js" start --root "$INSTDIR"\'',
    );
    expect(iss).toContain(
      'Exec \'"$INSTDIR\\app\\node.exe" "$INSTDIR\\app\\dist\\cli\\listingNodeManage.js" dashboard --root "$INSTDIR"\'',
    );
    expect(iss).not.toContain('nsExec::ExecToLog \'"$INSTDIR\\app\\${APPEXE}"');
    expect(iss).not.toContain('Exec \'"$INSTDIR\\app\\${APPEXE}"');
  });
});

describe("the staging script", () => {
  const script = read("build-bundle.mjs");
  const helper = readFileSync(
    join(INSTALLERS, "listing-node", "runtime-manifest.mjs"),
    "utf8",
  );

  it("requires the files whose absence breaks a first run", () => {
    // config/ is read at boot; pgsql/lib and pgsql/share are what initdb needs; all
    // three server executables must be present.
    expect(script).toContain("config/listing-node-surface.json");
    expect(script).toContain("pgsql/lib");
    expect(script).toContain("pgsql/share");
    expect(script).toContain("pgsql/bin/initdb.exe");
    expect(script).toContain("pgsql/bin/pg_ctl.exe");
    expect(script).toContain("pgsql/bin/postgres.exe");
    expect(script).toContain("app/package-lock.json");
  });

  it("fails the build when the node was never built", () => {
    expect(script).toContain("npm run build");
  });

  it("installs production dependencies from the lockfile with npm ci instead of npm install", () => {
    expect(helper).toContain('["ci", "--omit=dev", "--no-audit", "--no-fund"]');
    expect(helper).not.toContain('["install", "--omit=dev"');
    expect(script).not.toContain("npm\", [\"install\"");
    expect(script).not.toContain('"ethers": "^');
  });

  it("derives the install root in the Windows wrappers and only pauses interactively", () => {
    expect(script).toContain('--root "%OBZ_ROOT%"');
    expect(script).toContain('for %%I in ("%~dp0..")');
    expect(script).toContain('OBZ_NO_PAUSE pause');
    expect(script).not.toContain("if errorlevel 1 pause");
  });
});

describe("version handling across the Windows packaging path", () => {
  it("passes one normalized version to the bundle builder and NSIS -DVERSION", () => {
    const source = readFileSync(
      join(INSTALLERS, "listing-node", "build-artifacts.mjs"),
      "utf8",
    );
    expect(source).toContain('"--version", version');
    expect(source).toContain("`-DVERSION=${version}`");
    expect(source).toContain("omnibazaar-listing-node-${version}-win-x64-setup.exe");
  });

  it("strips the tag prefix before writing Validator/package.json.version in CI", () => {
    const workflow = readFileSync(
      join(INSTALLERS, ".github", "workflows", "listing-node-windows.yml"),
      "utf8",
    );
    const stripAt = workflow.indexOf('version="${VERSION#listing-node-v}"');
    const secondStripAt = workflow.indexOf('version="${version#v}"');
    const writeAt = workflow.indexOf("pkg.version = process.env.VERSION");
    expect(stripAt).toBeGreaterThan(-1);
    expect(secondStripAt).toBeGreaterThan(stripAt);
    expect(writeAt).toBeGreaterThan(secondStripAt);
    expect(workflow).toContain('VERSION="$version" node -e');
    expect(workflow).toContain('--version "$version"');
  });
});

describe("the Windows bundle staging", () => {
  let work = "";

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "obz-win-bundle-"));
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  /** Build fake minimal inputs for build-bundle.mjs. */
  function makeInputs(options: { omitPostgres?: boolean } = {}): {
    validator: string;
    node: string;
    pg: string;
  } {
    const validator = join(work, "validator");
    for (const file of [
      "dist/listing-node.js",
      "dist/cli/listingNodeManage.js",
      "dist/api/ListingNodeConsole.js",
      "dist/gateway-validator.js",
      "config/listing-node-surface.json",
      "config/gateway-validator.json",
      "migrations/listing-node/001_listings.sql",
      "migrations/listing-node/002_node_state.sql",
      "migrations/listing-node/003_listings_status_suspended.sql",
      "migrations/listing-node/004_node_gas_drips_pending.sql",
      "migrations/20260101_gateway.sql",
    ]) {
      const path = join(validator, file);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "fake\n", "utf8");
    }
    writeFileSync(join(validator, "package.json"), '{"name":"fake","version":"invalid"}\n', "utf8");
    const node = join(work, "node");
    mkdirSync(node, { recursive: true });
    writeFileSync(join(node, "node.exe"), "fake", "utf8");
    const pg = join(work, "pg");
    mkdirSync(join(pg, "bin"), { recursive: true });
    mkdirSync(join(pg, "lib"), { recursive: true });
    mkdirSync(join(pg, "share"), { recursive: true });
    writeFileSync(join(pg, "lib", "x"), "lib", "utf8");
    writeFileSync(join(pg, "share", "postgres.bki"), "bki", "utf8");
    for (const exe of ["initdb.exe", "pg_ctl.exe", "postgres.exe"]) {
      if (options.omitPostgres === true && exe === "postgres.exe") continue;
      writeFileSync(join(pg, "bin", exe), "MZfakeexe", "utf8");
    }
    return { validator, node, pg };
  }

  /** Run build-bundle.mjs. */
  function runBundle(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [join(ROOT, "build-bundle.mjs"), ...args], {
      encoding: "utf8",
      timeout: 120_000,
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  it("fails on an invalid version before staging anything", () => {
    const inputs = makeInputs();
    const result = runBundle([
      "--validator",
      inputs.validator,
      "--out",
      join(work, "out"),
      "--version",
      "not-a-version",
      "--node-runtime",
      inputs.node,
      "--pg-dir",
      inputs.pg,
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid version");
    expect(existsSync(join(work, "out", "app"))).toBe(false);
  });

  it("requires postgres.exe in the Windows PostgreSQL distribution", () => {
    const inputs = makeInputs({ omitPostgres: true });
    const result = runBundle([
      "--validator",
      inputs.validator,
      "--out",
      join(work, "out"),
      "--version",
      "1.0.22",
      "--node-runtime",
      inputs.node,
      "--pg-dir",
      inputs.pg,
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing bin/postgres.exe");
  });

  it("stages only the allow-list, with a normalized version, lockfile and Windows wrapper", () => {
    const inputs = makeInputs();
    const out = join(work, "out");
    const result = runBundle([
      "--validator",
      inputs.validator,
      "--out",
      out,
      "--version",
      "v1.0.22",
      "--node-runtime",
      inputs.node,
      "--pg-dir",
      inputs.pg,
    ]);
    expect(result.status).toBe(0);
    const app = join(out, "app");
    const pkg = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as {
      version?: string;
      dependencies?: Record<string, string>;
    };
    const manifest = JSON.parse(
      readFileSync(join(RUNTIME_MANIFEST, "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(pkg.version).toBe("1.0.22");
    expect(pkg.dependencies).toEqual(manifest.dependencies);
    expect(readFileSync(join(app, "package-lock.json"), "utf8")).toBe(
      readFileSync(join(RUNTIME_MANIFEST, "package-lock.json"), "utf8"),
    );
    expect(existsSync(join(app, "dist", "gateway-validator.js"))).toBe(false);
    expect(existsSync(join(app, "dist", "listing-node.js"))).toBe(true);
    expect(existsSync(join(app, "config", "gateway-validator.json"))).toBe(false);
    expect(existsSync(join(app, "config", "listing-node-surface.json"))).toBe(true);
    expect(existsSync(join(app, "migrations", "20260101_gateway.sql"))).toBe(false);
    expect(existsSync(join(app, "migrations", "listing-node", "001_listings.sql"))).toBe(true);
    expect(existsSync(join(out, "obz-listing-node.cmd"))).toBe(true);
    expect(existsSync(join(app, "obz-listing-node.cmd"))).toBe(true);
    expect(existsSync(join(out, "pgsql", "bin", "postgres.exe"))).toBe(true);
    const bundleManifest = JSON.parse(readFileSync(join(out, "bundle-manifest.json"), "utf8")) as {
      files: Array<{ path: string }>;
    };
    expect(bundleManifest.files.some((entry) => entry.path === "app/package.json")).toBe(true);
    const rootWrapper = readFileSync(join(out, "obz-listing-node.cmd"), "utf8");
    const appWrapper = readFileSync(
      join(app, "obz-listing-node.cmd"),
      "utf8",
    );
    expect(rootWrapper).toContain("listingNodeManage.js");
    expect(rootWrapper).toContain("app\\node.exe");
    expect(rootWrapper).toContain('--root "%OBZ_ROOT%"');
    expect(appWrapper).toContain('for %%I in ("%~dp0..")');
    expect(appWrapper).toContain('--root "%OBZ_ROOT%"');
    expect(appWrapper).toContain("OBZ_NO_PAUSE");
  }, 60_000);
});
