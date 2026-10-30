#!/usr/bin/env bash
# ============================================================================
# Agent Platform - remote database initialization (Linux / openEuler)
#
# PostgreSQL runs on a REMOTE server; the app runs on THIS host.
# This script:
#   1) reads deploy.conf (copied from deploy.conf.example)
#   2) connects to the remote server over TCP as an admin/superuser
#   3) creates the runtime role and the platform database:
#        agent_platform  -> schema + seed from app/migrations/*.sql
#                           (the single source of truth; runtime does NO DDL)
#   4) renders .env for the platform (root + app/.env) from the same config,
#      so you do not edit those files by hand.
#
# The platform talks to LLM providers directly (LLM_MODE=auto); there is no
# LiteLLM gateway or separate litellm database.
#
# Idempotent: safe to run multiple times; it never drops existing data.
#
# Options:
#   --migrate-only    skip .env rendering (use when updating schema only,
#                     preserves existing DB password / AUTH_SECRET)
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")"

MIGRATE_ONLY=0
for a in "$@"; do
  case "$a" in
    --migrate-only) MIGRATE_ONLY=1 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
  esac
done

echo "============================================"
echo "  Agent Platform | Remote PostgreSQL setup"
echo "============================================"
echo

if ! command -v psql >/dev/null 2>&1; then
  echo "[ERROR] psql not found. Install the PostgreSQL client on THIS host:"
  echo "  openEuler/RHEL : sudo dnf install -y postgresql python3"
  echo "  Debian/Ubuntu  : sudo apt install -y postgresql-client python3"
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "[ERROR] python3 is required (used to render .env files)."; exit 1
fi

if [ ! -f deploy.conf ]; then
  echo "[ERROR] deploy.conf not found. Create it first:"
  echo "          cp deploy.conf.example deploy.conf && vi deploy.conf"
  exit 1
fi

# Load config (simple KEY=VALUE)
set -a
# shellcheck disable=SC1091
source <(sed -e 's/\r$//' -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' \
  -e 's/^[[:space:]]*export[[:space:]]*//' deploy.conf)
set +a

: "${DB_HOST:?deploy.conf: DB_HOST is required}"
: "${DB_PORT:?deploy.conf: DB_PORT is required}"
: "${DB_ADMIN_USER:?deploy.conf: DB_ADMIN_USER is required}"
: "${DB_APP_USER:?deploy.conf: DB_APP_USER is required}"
: "${DB_NAME_PLATFORM:?deploy.conf: DB_NAME_PLATFORM is required}"
: "${DB_SSLMODE:=require}"
: "${PLATFORM_HOST:=0.0.0.0}"; : "${PLATFORM_PORT:=3000}"

# Prompt for missing secrets
if [ -z "${DB_ADMIN_PASSWORD:-}" ]; then
  read -r -s -p "Password for REMOTE admin role '$DB_ADMIN_USER' (hidden): " DB_ADMIN_PASSWORD; echo
fi
if [ "$DB_APP_USER" != "$DB_ADMIN_USER" ] && [ -z "${DB_APP_PASSWORD:-}" ]; then
  GEN_APP_PWD=1
  DB_APP_PASSWORD="$(openssl rand -hex 16 2>/dev/null || python3 -c 'import secrets;print(secrets.token_hex(16))')"
  echo "[i] Generated a random password for runtime role '$DB_APP_USER'."
else
  GEN_APP_PWD=0
  [ -z "${DB_APP_PASSWORD:-}" ] && DB_APP_PASSWORD="$DB_ADMIN_PASSWORD"
fi

export PGSSLMODE="$DB_SSLMODE"
export PGCONNECT_TIMEOUT=10

# ---------------------------------------------------------------------------
# 1) Connectivity + role + database (as admin)
# ---------------------------------------------------------------------------
echo
echo "[1/5] Testing TCP connection to $DB_HOST:$DB_PORT ..."
admin_psql() {
  PGSSLMODE="$DB_SSLMODE" PGPASSWORD="$DB_ADMIN_PASSWORD" \
    psql -v ON_ERROR_STOP=1 -h "$DB_HOST" -p "$DB_PORT" -U "$DB_ADMIN_USER" -d postgres "$@"
}
if ! admin_psql -tAc 'SELECT 1' >/dev/null 2>&1; then
  echo "[ERROR] Cannot connect to remote PostgreSQL as '$DB_ADMIN_USER'."
  echo "        Check: reachability/security group, pg_hba.conf (host entry for"
  echo "        this client IP), the role password, and DB_SSLMODE."
  exit 1
fi
echo "    connected."

if [ "$DB_APP_USER" != "$DB_ADMIN_USER" ]; then
  echo "[2/5] Ensuring runtime role '$DB_APP_USER' ..."
  if admin_psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='$DB_APP_USER'" | grep -q 1; then
    admin_psql -c "ALTER ROLE \"$DB_APP_USER\" WITH LOGIN PASSWORD '$DB_APP_PASSWORD';" >/dev/null
    echo "    role exists; password synced."
  else
    admin_psql -c "CREATE ROLE \"$DB_APP_USER\" LOGIN PASSWORD '$DB_APP_PASSWORD';" >/dev/null
    echo "    role created."
  fi
else
  echo "[2/5] Using admin role '$DB_ADMIN_USER' as the runtime role."
fi

db_exists() { admin_psql -tAc "SELECT 1 FROM pg_database WHERE datname='$1'" | grep -q 1; }
ensure_db() { # $1 db  $2 owner
  if db_exists "$1"; then
    echo "    database '$1' already exists, skipping create."
    admin_psql -c "GRANT ALL PRIVILEGES ON DATABASE \"$1\" TO \"$2\";" >/dev/null 2>&1 || true
  else
    admin_psql -c "CREATE DATABASE \"$1\" WITH ENCODING 'UTF8' OWNER \"$2\";" >/dev/null
    echo "    database '$1' created (owner $2)."
  fi
}

echo "[3/5] Creating database ..."
ensure_db "$DB_NAME_PLATFORM" "$DB_APP_USER"

# ---------------------------------------------------------------------------
# 2) Schema + seed (connect AS the runtime role so it owns all objects)
# ---------------------------------------------------------------------------
app_psql() { # $1 db, then args / stdin
  PGSSLMODE="$DB_SSLMODE" PGPASSWORD="$DB_APP_PASSWORD" \
    psql -v ON_ERROR_STOP=1 -h "$DB_HOST" -p "$DB_PORT" -U "$DB_APP_USER" -d "$1"
}
# Schema + seed live in app/migrations/*.sql (the single source of truth).
# Runtime only does read-only existence checks (assertTablesExist), so these
# migrations MUST be applied before the platform starts.
MIGRATIONS_DIR="app/migrations"
if [ ! -d "$MIGRATIONS_DIR" ]; then
  echo "[ERROR] $MIGRATIONS_DIR not found. The app migrations are required to create the schema."
  exit 1
fi
echo "[4/5] Applying migrations from $MIGRATIONS_DIR into $DB_NAME_PLATFORM ..."
for m in $(ls "$MIGRATIONS_DIR"/*.sql 2>/dev/null | sort); do
  echo "    -> $(basename "$m")"
  app_psql "$DB_NAME_PLATFORM" < "$m"
done
# Ensure grants even if the DB pre-existed with admin-owned objects
admin_psql -d "$DB_NAME_PLATFORM" \
  -c "GRANT ALL ON ALL TABLES IN SCHEMA public TO \"$DB_APP_USER\"; GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO \"$DB_APP_USER\";" >/dev/null 2>&1 || true

# ---------------------------------------------------------------------------
# 3) Render .env files
# ---------------------------------------------------------------------------
if [ "$MIGRATE_ONLY" != "1" ]; then
  echo "[5/5] Rendering .env files ..."
export DB_HOST DB_PORT DB_APP_USER DB_APP_PASSWORD DB_NAME_PLATFORM DB_SSLMODE
export PLATFORM_HOST PLATFORM_PORT
python3 - <<'PY'
import os, pathlib, secrets, urllib.parse as u
root = pathlib.Path(".")
def url(db):
    pwd = u.quote_plus(os.environ["DB_APP_PASSWORD"])
    return (f"postgresql://{os.environ['DB_APP_USER']}:{pwd}"
            f"@{os.environ['DB_HOST']}:{os.environ['DB_PORT']}/{db}"
            f"?sslmode={os.environ['DB_SSLMODE']}")

# AUTH_SECRET: reuse existing root .env value if present, else generate
auth_secret = "CHANGE_ME"
root_env = root / ".env"
if root_env.exists():
    for line in root_env.read_text(encoding="utf-8").splitlines():
        if line.startswith("AUTH_SECRET=") and "CHANGE_ME" not in line:
            auth_secret = line.split("=",1)[1].strip()
if auth_secret == "CHANGE_ME":
    auth_secret = secrets.token_hex(32)

platform_env = f"""# Generated by 1_init_database.sh - platform runtime config
DATABASE_URL={url(os.environ['DB_NAME_PLATFORM'])}
LLM_MODE=auto
AUTH_SECRET={auth_secret}
PORT={os.environ['PLATFORM_PORT']}
HOSTNAME={os.environ['PLATFORM_HOST']}
"""
root_env.write_text(platform_env, encoding="utf-8")
(root / "app" / ".env").write_text(platform_env, encoding="utf-8")
print("    wrote .env, app/.env")
PY
  chmod 600 .env app/.env
else
  echo "[5/5] Skipped (.env rendering disabled by --migrate-only)."
fi

echo
echo "============================================"
echo "  Remote database setup complete."
echo "  - $DB_NAME_PLATFORM : schema + seed applied from app/migrations/*.sql"
[ "$GEN_APP_PWD" = "1" ] && echo "  - runtime role '$DB_APP_USER' password was generated and saved into both .env files."
echo
echo "  Next: run ./2_start_platform.sh"
echo "============================================"
