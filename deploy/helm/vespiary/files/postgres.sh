#!/bin/bash
# Starts the PostgreSQL that the Compose files and the Helm chart bring, before the image's own entrypoint. A new
# database gets random passwords, kept with its data, and the role `vespiary`, which owns one database and nothing
# else (postgres-role.sql). The daemon reads its URL, password included, from a file in /run/vespiary-db. A database
# that is there already keeps its roles and passwords.
set -eu
# Nothing made here is for anybody else.
umask 077

kept=/var/lib/postgresql/vespiary
share=/run/vespiary-db
data=${PGDATA:-/var/lib/postgresql/18/docker}
# Kept from the first start until postgres-role.sql has run to its end.
unfinished=$kept/setting-up

random() {
  head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \n'
}

# keep <file> <value>: written whole or not at all, for the database's own user.
keep() {
  rm -f "$1.new"
  printf '%s' "$2" >"$1.new"
  [ "$(id -u)" != 0 ] || chown postgres:postgres "$1.new"
  chmod 0400 "$1.new"
  mv -f "$1.new" "$1"
}

# The image runs its setup on an empty folder only: a first start that was cut off would leave a database that looks
# healthy and lets nobody in, for good.
if [ -e "$unfinished" ] && [ -s "$data/PG_VERSION" ]; then
  echo 'vespiary: the first start of this database was cut off before it was ready, so there is nothing of Vespiary in it. Remove its volume (Compose: docker compose down, then docker volume rm <project>_postgres-data; Kubernetes: delete the database claim) and start again.' >&2
  exit 1
fi

if [ ! -s "$data/PG_VERSION" ]; then
  if [ "${POSTGRES_PASSWORD:-}" = change-me ]; then
    echo 'vespiary: POSTGRES_PASSWORD is "change-me", from an example. Take it out of .env: a password is made here.' >&2
    exit 1
  fi
  mkdir -p "$kept"
  chmod 0755 "$kept"
  # The database's own user takes the mark away again.
  [ "$(id -u)" != 0 ] || chown postgres:postgres "$kept"
  # Beside the database of another PostgreSQL major this is no first start: the image stops, and the database is
  # there again with the image that made it.
  compgen -G '/var/lib/postgresql/*/docker/PG_VERSION' >/dev/null || : >"$unfinished"
  [ -s "$kept/admin-password" ] || keep "$kept/admin-password" "$(random)"
  # One given now is the one the role gets, also after an earlier start that failed.
  if [ -n "${POSTGRES_PASSWORD:-}" ] || [ ! -s "$kept/password" ]; then
    keep "$kept/password" "${POSTGRES_PASSWORD:-$(random)}"
  fi
  export POSTGRES_USER=postgres POSTGRES_PASSWORD_FILE="$kept/admin-password"
  # The image trusts whoever connects from inside its container, which in a pod is every program of the daemon's.
  export POSTGRES_INITDB_ARGS='--auth-local=peer --auth-host=scram-sha-256'
fi

# A password in .env wins: a database from before this script has no file of one.
password=${POSTGRES_PASSWORD:-}
if [ -z "$password" ] && [ -s "$kept/password" ]; then
  password=$(cat "$kept/password")
fi
unset POSTGRES_PASSWORD

if [ -n "$password" ]; then
  encoded=$(printf '%s' "$password" | od -An -v -tx1 | tr -d '\n' | tr ' ' '%')
  rm -f "$share/url.new"
  printf 'postgres://vespiary:%s@%s:5432/vespiary?sslmode=disable' \
    "$encoded" "${VESPIARY_DB_HOST:-postgres}" >"$share/url.new"
  chgrp "${VESPIARY_GID:-10001}" "$share/url.new"
  chmod 0440 "$share/url.new"
  mv -f "$share/url.new" "$share/url"
elif [ ! -s "$share/url" ]; then
  echo "vespiary: no password of this database is kept here, so none is written to $share/url. If Vespiary reads its URL from that file, give the role vespiary a password (ALTER ROLE vespiary PASSWORD) and set POSTGRES_PASSWORD to it." >&2
fi

# The image's entrypoint makes folders as root that the database's user has to pass.
umask 022
exec docker-entrypoint.sh "$@"
