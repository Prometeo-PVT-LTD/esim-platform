#!/bin/bash
# Prepares a new tenant database server. The Postgres image runs this once, when the data
# volume is empty. To run it again, the volume must be deleted.
#
# It creates strata_provisioner, the login the platform worker uses to create one database
# and one user for each tenant. It is not a superuser. The password comes from a file.
psql -v ON_ERROR_STOP=1 --no-psqlrc --username "$POSTGRES_USER" --dbname postgres <<'SQL'
-- Keep the password below out of the server log, even if a statement fails.
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
SET log_min_duration_statement = -1;

\set password `cat /run/secrets/tenant_db_provisioner_password`
CREATE ROLE strata_provisioner LOGIN CREATEDB CREATEROLE PASSWORD :'password';

-- Lets it act as each tenant user it creates, which it needs to give that user a database.
ALTER ROLE strata_provisioner SET createrole_self_grant = 'set, inherit';
-- A failed CREATE ROLE would otherwise write the tenant's password verifier to the log.
ALTER ROLE strata_provisioner SET log_min_error_statement = 'panic';

-- By default every user may connect to these two. Tenant users must not.
REVOKE CONNECT, TEMPORARY ON DATABASE postgres, template1 FROM PUBLIC;
GRANT CONNECT ON DATABASE postgres TO strata_provisioner;
SQL
