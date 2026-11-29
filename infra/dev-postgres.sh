#!/usr/bin/env bash
# Starts (or reuses) a local Postgres 16 for development/tests on /tmp/pgsock port 5433, owned by the test user.
# TEST_DATABASE_ADMIN_URL=postgres://tp@localhost/postgres?host=/tmp/pgsock&port=5433
set -euo pipefail
PG=${PG_BIN:-/usr/lib/postgresql/16/bin}; DATA=${PG_DATA:-/home/claude/pgdata}; USER_=${PG_OS_USER:-tpuser}
mkdir -p /tmp/pgsock && chown "$USER_" /tmp/pgsock
if [ ! -f "$DATA/PG_VERSION" ]; then mkdir -p "$DATA" && chown "$USER_" "$DATA"; su "$USER_" -s /bin/bash -c "$PG/initdb -D $DATA -U tp --auth=trust -E UTF8 >/dev/null"; fi
if ! su "$USER_" -s /bin/bash -c "$PG/pg_ctl -D $DATA status" >/dev/null 2>&1; then
  rm -f "$DATA/postmaster.pid"
  su "$USER_" -s /bin/bash -c "$PG/pg_ctl -D $DATA -o '-k /tmp/pgsock -p 5433 -c listen_addresses= -c max_connections=300' -l /tmp/pg.log -w start" >/dev/null
fi
psql -h /tmp/pgsock -p 5433 -U tp -d postgres -tAc "select 'postgres ready'"
