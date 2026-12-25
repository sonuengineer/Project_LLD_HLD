#!/bin/sh
# First start of the Mirvo Postgres only (docker-entrypoint-initdb.d): one role and database for Mirvo, one for
# 09-payments. Passwords come from the container environment (a1.env), never from this file.
set -eu
psql -v ON_ERROR_STOP=1 --username postgres <<SQL
CREATE ROLE mirvo LOGIN PASSWORD '${MIRVO_DB_PASSWORD}';
CREATE DATABASE mirvo OWNER mirvo;
CREATE ROLE pay LOGIN PASSWORD '${PAY_DB_PASSWORD}';
CREATE DATABASE payments OWNER pay;
SQL
