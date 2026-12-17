import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCredentials, saveCredentials, CREDENTIALS_FILENAME } from "./token-store.js";
import type { StoredCredentials } from "./types.js";

const credentials: StoredCredentials = {
  token: "gho_test_token_123",
  clientId: "Ov23test",
  host: "github.com",
  createdAt: "2026-12-17T00:00:00.000Z",
};

describe("token-store", () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "gpm-store-"));
    dir = path.join(root, "github-projects-mcp");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("round-trips credentials as plain JSON", () => {
    saveCredentials(credentials, dir);
    expect(loadCredentials(dir)).toEqual(credentials);
    const raw = fs.readFileSync(path.join(dir, CREDENTIALS_FILENAME), "utf8");
    expect(JSON.parse(raw)).toEqual(credentials);
  });

  it.skipIf(process.platform === "win32")(
    "writes the file 0600 in a 0700 directory",
    () => {
      saveCredentials(credentials, dir);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(dir, CREDENTIALS_FILENAME)).mode & 0o777).toBe(0o600);
    },
  );

  // Found in the live device-flow test: the directory already existed as 0755
  // and stayed that way, because mkdir's mode does not touch an existing one.
  it.skipIf(process.platform === "win32")(
    "tightens the mode of a pre-existing, wider directory",
    () => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
      fs.chmodSync(dir, 0o755);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
      saveCredentials(credentials, dir);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(loadCredentials(dir)).toEqual(credentials);
    },
  );

  it.skipIf(process.platform === "win32")(
    "tightens the mode of a pre-existing, wider file",
    () => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, CREDENTIALS_FILENAME), "{}", { mode: 0o644 });
      saveCredentials(credentials, dir);
      expect(fs.statSync(path.join(dir, CREDENTIALS_FILENAME)).mode & 0o777).toBe(0o600);
    },
  );

  it("does not depend on the hostname (the old key-derivation bug)", () => {
    saveCredentials(credentials, dir);
    const original = os.hostname;
    (os as any).hostname = () => "some-other-network.local";
    try {
      expect(loadCredentials(dir)).toEqual(credentials);
    } finally {
      (os as any).hostname = original;
    }
  });

  it("returns null when nothing is stored", () => {
    expect(loadCredentials(dir)).toBeNull();
  });

  it("returns null for garbage and leaves the file alone", () => {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, CREDENTIALS_FILENAME);
    fs.writeFileSync(file, "\u0000not json");
    expect(loadCredentials(dir)).toBeNull();
    expect(fs.existsSync(file)).toBe(true);
  });

  it("ignores a legacy credentials.enc: not read as a credential, not deleted", () => {
    fs.mkdirSync(dir, { recursive: true });
    const legacy = path.join(dir, "credentials.enc");
    const bytes = Buffer.from("undecryptable-legacy-bytes");
    fs.writeFileSync(legacy, bytes);
    expect(loadCredentials(dir)).toBeNull();
    saveCredentials(credentials, dir);
    expect(fs.readFileSync(legacy)).toEqual(bytes);
  });
});
