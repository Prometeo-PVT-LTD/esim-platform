#!/bin/sh
# Creates the LOCAL secret files in .secrets/ that are missing. Safe to run again:
# it never overwrites a file, and it prints only file names, never values.
#
#   sh scripts/dev-secrets.sh
#
# Needs Node (for the two Ed25519 keys) and openssl (for the other keys and passwords). The two
# database URL files are built from PLATFORM_DB_USER, PLATFORM_DB_PASSWORD and
# PLATFORM_DB_NAME in the repo root .env, so set those first.
#
# For local development only. Servers get their secrets another way.
set -eu

cd "$(dirname "$0")/.."

DIR=.secrets
umask 077
mkdir -p "$DIR"
problems=0

# True (and says so) when the file is already there.
exists() {
  if [ -e "$1" ]; then
    echo "kept:    $1 (already exists)"
    return 0
  fi
  return 1
}

# An Ed25519 private key in PKCS#8 PEM. "wx" makes Node refuse to write over a file.
ed25519_key() {
  exists "$1" && return 0
  if node -e '
    const { generateKeyPairSync } = require("node:crypto");
    const { writeFileSync } = require("node:fs");
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(process.argv[1], privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
      flag: "wx",
    });
  ' "$1"; then
    echo "created: $1"
  else
    echo "failed:  $1 (Node could not create the key)" >&2
    problems=1
  fi
}

# 32 random bytes, base64.
encryption_key() {
  exists "$1" && return 0
  tmp="$1.tmp.$$"
  if openssl rand -base64 32 >"$tmp" 2>/dev/null; then
    mv "$tmp" "$1"
    echo "created: $1"
  else
    rm -f "$tmp"
    echo "failed:  $1 (openssl rand did not work)" >&2
    problems=1
  fi
}

# A random password or key: 32 bytes, hex.
password() {
  exists "$1" && return 0
  tmp="$1.tmp.$$"
  if openssl rand -hex 32 >"$tmp" 2>/dev/null; then
    mv "$tmp" "$1"
    echo "created: $1"
  else
    rm -f "$tmp"
    echo "failed:  $1 (openssl rand did not work)" >&2
    problems=1
  fi
}

# The URL the worker uses to create tenant databases, from the password file. The password
# is hex, so it needs no encoding.
tenant_admin_url() {
  exists "$1" && return 0
  if [ ! -s "$2" ]; then
    echo "skipped: $1 ($2 is missing)" >&2
    problems=1
    return 0
  fi
  printf 'postgresql://strata_provisioner:%s@%s/postgres\n' "$(cat "$2")" "$3" >"$1"
  echo "created: $1"
}

# A database URL for the given host and port, from the values in .env. The user, password
# and database name are URL-encoded, so special characters are safe.
database_url() {
  exists "$1" && return 0
  if node -e '
    const { readFileSync, writeFileSync } = require("node:fs");
    const { parseEnv } = require("node:util");
    const [file, host, port] = process.argv.slice(1);
    let env = {};
    try {
      env = parseEnv(readFileSync(".env", "utf8"));
    } catch {
      // no .env yet: reported below
    }
    const names = ["PLATFORM_DB_USER", "PLATFORM_DB_PASSWORD", "PLATFORM_DB_NAME"];
    const unset = names.filter((name) => !env[name]);
    if (unset.length > 0) {
      console.error(`skipped: ${file} (set ${unset.join(", ")} in .env first)`);
      process.exit(2);
    }
    const e = encodeURIComponent;
    const url = `postgresql://${e(env.PLATFORM_DB_USER)}:${e(env.PLATFORM_DB_PASSWORD)}@${host}:${port}/${e(env.PLATFORM_DB_NAME)}\n`;
    writeFileSync(file, url, { mode: 0o600, flag: "wx" });
  ' "$1" "$2" "$3"; then
    echo "created: $1"
  else
    problems=1
  fi
}

# Read by the app, Prisma and the tests on this machine.
database_url "$DIR/database_url.local" 127.0.0.1 5433
# Read inside the containers, where the database is the "postgres" service.
database_url "$DIR/database_url" postgres 5432
ed25519_key "$DIR/staff_jwt_signing_key.pem"
ed25519_key "$DIR/support_token_signing_key.pem"
encryption_key "$DIR/encryption_key"
# The API proves itself with this key when it calls the worker. Used for nothing else.
password "$DIR/worker_call_key"
# The tenant database server (the "tenant-postgres" service). It takes the two passwords only
# when its volume is empty, so a new password file also needs a new volume and a new URL file.
password "$DIR/tenant_db_superuser_password"
password "$DIR/tenant_db_provisioner_password"
# Read by the worker: on this machine, and inside its container.
tenant_admin_url "$DIR/tenant_db_admin_url.local" "$DIR/tenant_db_provisioner_password" 127.0.0.1:5435
tenant_admin_url "$DIR/tenant_db_admin_url" "$DIR/tenant_db_provisioner_password" tenant-postgres:5432

if [ "$problems" -ne 0 ]; then
  echo "Some files were not created. Fix the messages above and run the script again." >&2
  exit 1
fi
