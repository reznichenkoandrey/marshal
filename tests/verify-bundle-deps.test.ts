import { describe, expect, it } from "vitest";
import { findMissingDeps } from "../scripts/verify-bundle-deps.mjs";

function archive(manifests: Record<string, Record<string, unknown>>) {
  const files = new Set(Object.keys(manifests));
  return findMissingDeps(files, (file: string) => manifests[file] ?? {});
}

describe("findMissingDeps", () => {
  it("accepts hoisted and nested dependencies", () => {
    expect(
      archive({
        "/package.json": { dependencies: { sdk: "1" } },
        "/node_modules/sdk/package.json": { dependencies: { hooks: "1", inner: "1" } },
        "/node_modules/hooks/package.json": {},
        "/node_modules/sdk/node_modules/inner/package.json": { dependencies: { hooks: "1" } },
      }),
    ).toEqual([]);
  });

  it("reports a transitive dependency left out of the bundle", () => {
    expect(
      archive({
        "/package.json": { dependencies: { "@anthropic-ai/sdk": "1" } },
        "/node_modules/@anthropic-ai/sdk/package.json": { dependencies: { standardwebhooks: "1" } },
      }),
    ).toEqual([{ from: "@anthropic-ai/sdk", dep: "standardwebhooks" }]);
  });

  it("reports a direct dependency of the app", () => {
    expect(archive({ "/package.json": { dependencies: { dotenv: "1" } } })).toEqual([{ from: "app", dep: "dotenv" }]);
  });

  it("does not look into a sibling's nested node_modules", () => {
    expect(
      archive({
        "/node_modules/a/package.json": { dependencies: { c: "1" } },
        "/node_modules/b/node_modules/c/package.json": {},
      }),
    ).toEqual([{ from: "a", dep: "c" }]);
  });

  it("ignores optional dependencies", () => {
    expect(
      archive({
        "/node_modules/a/package.json": { dependencies: { fsevents: "1" }, optionalDependencies: { fsevents: "1" } },
      }),
    ).toEqual([]);
  });
});
