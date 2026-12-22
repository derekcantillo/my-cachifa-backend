# Daily backup of the Cachifa database: pg_dump + gzip + rclone (`crypt` remote).
#
# pg_dump must be the same major version as the server or newer. PG_MAJOR defaults
# to 16 (the `postgres` service in docker-compose.prod.yml); Railway runs Postgres 18
# and passes PG_MAJOR=18 as a build argument (a service variable). Build context:
# this folder (compose `context: ./backup`, Railway Root Directory = backup).
ARG PG_MAJOR=16
FROM postgres:${PG_MAJOR}-alpine

# rclone comes from Alpine's repositories; tzdata is already in the base image
# (needed to schedule in America/Bogota).
RUN apk add --no-cache rclone

COPY backup.sh /usr/local/bin/cachifa-backup
RUN chmod 0755 /usr/local/bin/cachifa-backup

# Local dumps (the newest BACKUP_LOCAL_KEEP) and the status of the last attempt.
# No VOLUME (Railway rejects it): compose mounts its own volumes over these, and
# on Railway they are scratch space that lives as long as one cron run.
RUN mkdir -p /backups /status

ENV TZ=America/Bogota \
    RCLONE_CONFIG=/config/rclone/rclone.conf

# Not Postgres' entrypoint: this container never starts a server.
# No CMD: the mode comes from BACKUP_MODE (default `schedule`; `run` on Railway).
ENTRYPOINT ["/usr/local/bin/cachifa-backup"]
