#!/bin/bash
# Runs once, as the Postgres superuser, when the database volume is first created.
# Creates a NON-superuser application role that owns the app databases, plus the
# restricted `docschat_app` role the API switches to (SET LOCAL ROLE) for tenant queries,
# so row-level security is always enforced.
set -euo pipefail

APP_USER="${APP_DB_USER:-docschat}"
APP_PASS="${APP_DB_PASSWORD:-docschat}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-EOSQL
  DO \$\$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_USER}') THEN
      CREATE ROLE ${APP_USER} LOGIN PASSWORD '${APP_PASS}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'docschat_app') THEN
      CREATE ROLE docschat_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
    END IF;
  END
  \$\$;
  GRANT docschat_app TO ${APP_USER};
  CREATE DATABASE docschat OWNER ${APP_USER};
  CREATE DATABASE docschat_test OWNER ${APP_USER};
EOSQL

for db in docschat docschat_test; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$db" <<-EOSQL
    CREATE EXTENSION IF NOT EXISTS vector;
EOSQL
done
