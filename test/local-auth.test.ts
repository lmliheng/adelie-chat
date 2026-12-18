import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  discoverLocalTokens,
  readLockPort,
  readTokenFile,
  tokenFileCandidates,
} from "../src/local-auth";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "adelie-local-auth-"));
}

test("tokenFileCandidates tries explicit path, env roots, then the home defaults", () => {
  const home = tempDir();
  const explicit = path.join(tempDir(), "custom-token");
  const envRoot = path.join(tempDir(), "env-root");
  const list = tokenFileCandidates({
    tokenFile: explicit,
    env: { ADELIE_HOME: envRoot },
    homedir: home,
  });
  assert.deepEqual(
    list.map((c) => c.tokenFile),
    [
      path.resolve(explicit),
      path.join(envRoot, "api-token"),
      path.join(home, ".adelie", "data", "api-token"),
      path.join(home, ".penguin", "data", "api-token"),
    ],
  );
  // PENGUIN_HOME is the legacy spelling and still read; duplicates collapse.
  const both = tokenFileCandidates({
    env: { ADELIE_HOME: envRoot, PENGUIN_HOME: envRoot },
    homedir: home,
  });
  assert.equal(both.filter((c) => c.tokenFile === path.join(envRoot, "api-token")).length, 1);
});

test("readTokenFile trims the newline and treats missing or empty files as null", () => {
  const dir = tempDir();
  const file = path.join(dir, "api-token");
  fs.writeFileSync(file, "secret-token\n");
  assert.equal(readTokenFile(file), "secret-token");
  fs.writeFileSync(file, "   \n");
  assert.equal(readTokenFile(file), null);
  assert.equal(readTokenFile(path.join(dir, "nope")), null);
});

test("readLockPort reads a valid server.lock and ignores broken ones", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "server.lock"), JSON.stringify({ pid: 1, port: 47182, startedAt: "" }));
  assert.equal(readLockPort(dir), 47182);
  fs.writeFileSync(path.join(dir, "server.lock"), "{not json");
  assert.equal(readLockPort(dir), null);
  fs.writeFileSync(path.join(dir, "server.lock"), JSON.stringify({ pid: 1, port: 0 }));
  assert.equal(readLockPort(dir), null);
  assert.equal(readLockPort(path.join(dir, "missing")), null);
});

test("discoverLocalTokens pairs each readable token with its data root's listening port", () => {
  const home = tempDir();
  const root = path.join(home, ".adelie", "data");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "api-token"), "tok-desktop\n");
  fs.writeFileSync(path.join(root, "server.lock"), JSON.stringify({ pid: 7, port: 4000 }));
  const legacy = path.join(home, ".penguin", "data");
  fs.mkdirSync(legacy, { recursive: true });
  // No api-token in the legacy root: it must not show up.
  assert.deepEqual(
    discoverLocalTokens({ env: {}, homedir: home }).map((s) => ({
      root: s.root,
      token: s.token,
      port: s.port,
    })),
    [{ root, token: "tok-desktop", port: 4000 }],
  );
});
