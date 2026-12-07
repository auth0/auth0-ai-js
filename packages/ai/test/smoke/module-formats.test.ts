import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageDir = fileURLToPath(new URL("../..", import.meta.url));
const built =
  existsSync(path.join(packageDir, "dist", "esm", "index.js")) &&
  existsSync(path.join(packageDir, "dist", "cjs", "index.js"));

// CI builds before testing, so a missing build there is a failure, not a skip.
if (process.env.CI === "true" && !built) {
  describe("built package formats", () => {
    it("requires dist to be built in CI", () => {
      expect.fail(
        "dist/esm and dist/cjs must exist; run the build before the smoke tests",
      );
    });
  });
}

const packageJson = JSON.parse(
  readFileSync(path.join(packageDir, "package.json"), "utf8"),
);
const entries = Object.keys(packageJson.exports)
  .filter((subpath) => subpath !== "./package.json")
  .map((subpath) => subpath.replace(/^\./, "@auth0/ai"));

// Runs plain Node in the package directory, so the package resolves itself through the exports map.
function node(args: string[]) {
  const result = spawnSync(process.execPath, args, {
    cwd: packageDir,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  };
}

function exportNames(entry: string, format: "esm" | "cjs"): string[] {
  const print = "(m) => console.log(JSON.stringify(Object.keys(m).sort()))";
  const result =
    format === "esm"
      ? node([
          "--input-type=module",
          "-e",
          `import(${JSON.stringify(entry)}).then(${print})`,
        ])
      : node(["-e", `(${print})(require(${JSON.stringify(entry)}))`]);

  // A warning such as MODULE_TYPELESS_PACKAGE_JSON means Node had to guess the format.
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

describe.skipIf(!built)("built package formats", () => {
  it("marks dist/esm as ES modules and dist/cjs as CommonJS", () => {
    const marker = (dir: string) =>
      JSON.parse(
        readFileSync(
          path.join(packageDir, "dist", dir, "package.json"),
          "utf8",
        ),
      );

    expect(marker("esm")).toEqual({ type: "module" });
    expect(marker("cjs")).toEqual({ type: "commonjs" });
  });

  it.each(entries)(
    "loads %s with a native import() and require(), with the same exports",
    (entry) => {
      expect(exportNames(entry, "esm")).toEqual(exportNames(entry, "cjs"));
    },
  );

  it("loads runtime exports from the root entry", () => {
    expect(exportNames("@auth0/ai", "esm")).toContain("SUBJECT_TOKEN_TYPES");
  });
});

describe.skipIf(!built)("type declarations", () => {
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  const fixtureConfig = path.join(
    packageDir,
    "test",
    "smoke",
    "fixtures",
    "tsconfig.json",
  );

  // node16 is the stricter one: a CommonJS file there cannot import ESM-only types.
  it.each([["node16"], ["nodenext"]])(
    "typechecks a CommonJS and an ESM consumer with module %s",
    (mode) => {
      const result = spawnSync(
        process.execPath,
        [
          tsc,
          "--noEmit",
          "-p",
          fixtureConfig,
          "--module",
          mode,
          "--moduleResolution",
          mode,
        ],
        { cwd: packageDir, encoding: "utf8" },
      );

      expect(result.stdout.trim()).toBe("");
      expect(result.status).toBe(0);
    },
  );
});
