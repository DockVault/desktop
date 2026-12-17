/*
 * A local DockVault server to try the desktop app against, in Docker. It runs the published image of the
 * vault release that vendor/vault is pinned to, so the server matches the interface the app bundles.
 *
 *   npm run test-server          start it and print the address and the sign-in
 *   npm run test-server stop     stop it and keep its data
 *   npm run test-server reset    stop it and delete its data and its secrets
 *
 * The secrets are generated on the first start and kept in .local/test-server/.env, which git ignores.
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const COMPOSE_FILE = join(ROOT, "scripts", "test-server.compose.yml");
const ENV_FILE = join(ROOT, ".local", "test-server", ".env");
const VERSION_FILE = join(ROOT, "vendor", "vault", "VERSION");

function createSecrets() {
  const secret = (bytes: number) => randomBytes(bytes).toString("base64url");
  const values = {
    // A Fernet key: 32 bytes in URL-safe base64, with its padding.
    ENCRYPTION_KEY: `${secret(32)}=`,
    JWT_SECRET_KEY: secret(48),
    VAULT_DB_PASSWORD: secret(24),
    ADMIN_USERNAME: "admin",
    // The ending keeps every character class a password rule can ask for.
    ADMIN_PASSWORD: `${secret(12)}-Aa1`,
  };
  mkdirSync(dirname(ENV_FILE), { recursive: true });
  const text = Object.entries(values).map(
    ([name, value]) => `${name}=${value}\n`,
  );
  writeFileSync(ENV_FILE, text.join(""), { mode: 0o600 });
}

function readSecret(name: string) {
  return (
    new RegExp(`^${name}=(.*)$`, "m").exec(
      readFileSync(ENV_FILE, "utf8"),
    )?.[1] ?? ""
  );
}

function compose(...args: string[]) {
  if (!existsSync(VERSION_FILE)) {
    throw new Error("vendor/vault is empty; run: git submodule update --init");
  }
  const version = readFileSync(VERSION_FILE, "utf8").trim();
  const envFile = existsSync(ENV_FILE) ? ["--env-file", ENV_FILE] : [];
  const { status, error } = spawnSync(
    "docker",
    ["compose", "-f", COMPOSE_FILE, ...envFile, ...args],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        DOCKVAULT_IMAGE: `ghcr.io/dockvault/vault:v${version}`,
      },
    },
  );
  if (error) throw new Error(`could not run docker: ${error.message}`);
  if (status !== 0)
    throw new Error(
      `docker compose ${args[0] ?? ""} failed; see the output above`,
    );
}

function start() {
  if (!existsSync(ENV_FILE)) createSecrets();
  compose("up", "--detach", "--wait");
  console.log(`
The test server is running.

  Server address   http://localhost:8200
  File transfer    localhost:2322
  Username         ${readSecret("ADMIN_USERNAME")}
  Password         ${readSecret("ADMIN_PASSWORD")}
`);
}

function reset() {
  compose("down", "--volumes");
  rmSync(ENV_FILE, { force: true });
}

const command = process.argv[2] ?? "start";
try {
  if (command === "start") start();
  else if (command === "stop") compose("down");
  else if (command === "reset") reset();
  else
    throw new Error(`unknown command "${command}"; use start, stop or reset`);
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
