import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StoredCredentials } from "./types.js";

/**
 * Storage for the opt-in device-flow credential.
 *
 * Plain JSON, file mode 0600 inside a 0700 directory. There is deliberately
 * no encryption: the previous `credentials.enc` used a key derived from
 * os.hostname(), which changes with the network on macOS, so the file kept
 * becoming undecryptable. A leftover `credentials.enc` is ignored and left
 * in place — it is never read, migrated or deleted.
 */
export const CREDENTIALS_FILENAME = "credentials.json";

export function defaultConfigDir(): string {
  return path.join(os.homedir(), ".config", "github-projects-mcp");
}

export function saveCredentials(
  credentials: StoredCredentials,
  dir: string = defaultConfigDir(),
): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode only applies to a directory it creates: one that already
  // exists keeps its mode (seen live: 0755). Best effort, since the file's own
  // 0600 is what protects the token and saving must not fail over this.
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // not ours to change, or a filesystem without modes
  }
  const file = path.join(dir, CREDENTIALS_FILENAME);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(credentials, null, 2) + "\n", {
    mode: 0o600,
  });
  // writeFileSync's mode only applies on creation and is subject to umask
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/** Returns null for a missing, unreadable or malformed file. Never throws, never deletes. */
export function loadCredentials(
  dir: string = defaultConfigDir(),
): StoredCredentials | null {
  try {
    const raw = fs.readFileSync(path.join(dir, CREDENTIALS_FILENAME), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.token !== "string" || !parsed.token) {
      return null;
    }
    return {
      token: parsed.token,
      clientId: typeof parsed.clientId === "string" ? parsed.clientId : "",
      host: typeof parsed.host === "string" ? parsed.host : "github.com",
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
    };
  } catch {
    return null;
  }
}
