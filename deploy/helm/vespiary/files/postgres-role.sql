-- Run once by the image's entrypoint on a new database (postgres.sh), as the administrator. psql reads the password
-- from its file, so it is in no argument, and a statement that fails is not logged with it.
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
\set password `cat /var/lib/postgresql/vespiary/password`
CREATE ROLE vespiary LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'password';
CREATE DATABASE vespiary OWNER vespiary ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE vespiary FROM PUBLIC;
\connect vespiary
ALTER SCHEMA public OWNER TO vespiary;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
-- Last: without this, postgres.sh says the setup was cut off.
\! rm -f /var/lib/postgresql/vespiary/setting-up
