#!/bin/bash
set -e

# Shared by the regular image, which starts as root, and the rootless image
# (IMAGE_VARIANT=rootless), which starts as 'node' (1000:1000).

# The regular image started as root drops to 'node' before it runs the app.
drops_to_node=false
if [ "$UID" == "0" ] && [ "$IMAGE_VARIANT" != "rootless" ]; then
    drops_to_node=true
fi

# The user the application will run as.
if [ "$drops_to_node" == "true" ]; then
    app_uid="$(id -u node)"
    app_gid="$(id -g node)"
    # Check the user switch separately so a failure (for example cap_drop: ALL)
    # is not mistaken for an unwritable data directory below.
    if ! switch_error="$(gosu node true 2>&1)"; then
        echo "ERROR: cannot switch from root to node ($app_uid:$app_gid)." >&2
        echo "$switch_error" >&2
        echo "The regular image needs SETUID and SETGID capabilities to drop privileges." >&2
        echo "If you use cap_drop: [ALL], use a *-rootless image tag, or set user: \"$app_uid:$app_gid\" and make /app/data writable by that user." >&2
        exit 1
    fi
else
    app_uid="$(id -u)"
    app_gid="$(id -g)"
fi

# Whether the application user can write to a path.
app_can_write() {
    if [ "$drops_to_node" == "true" ]; then
        gosu node test -w "$1"
    else
        [ -w "$1" ]
    fi
}

# Reports a data directory, or a file in it, that the application user cannot
# write, and exits.
fail_not_writable() {
    local target="$1"
    echo "ERROR: $target is not writable by user $app_uid:$app_gid." >&2
    if [ "$IMAGE_VARIANT" == "rootless" ]; then
        echo "The rootless image does not change file ownership. Fix the ownership of the mounted directory on the host:" >&2
        echo "  sudo chown -R $app_uid:$app_gid /path/to/your/data" >&2
        echo "On Kubernetes, set securityContext.fsGroup: $app_gid on the pod." >&2
        echo "Alternatively use the regular image tag, which fixes the ownership of /app/data at startup." >&2
    elif [ "$drops_to_node" == "true" ]; then
        echo "The container could not change its ownership (for example a read-only mount, or NFS with root_squash)." >&2
        echo "Fix the ownership on the host: sudo chown -R $app_uid:$app_gid /path/to/your/data" >&2
    else
        echo "Either remove 'user: \"$app_uid:$app_gid\"' from your compose file to let the container fix permissions automatically," >&2
        echo "or fix permissions on the host: sudo chown -R $app_uid:$app_gid /path/to/your/data" >&2
    fi
    exit 1
}

if [ -d "/app/data" ]; then
    # Fix permissions for the data directory
    # This is necessary because when Docker binds a volume that doesn't exist on host,
    # it creates it as root, which prevents the non-root 'node' user from writing to it.
    if [ "$drops_to_node" == "true" ]; then
        echo "Fixing permissions for /app/data..."
        # Only entries that do not already belong to node are changed, so a
        # correctly owned read-only mount produces no errors. Failures, such
        # as a root-owned config.yaml mounted read-only that the app only
        # reads, do not stop startup; whether the app can still write what it
        # must is checked below. -h changes symlinks, never their targets.
        if ! chown_errors="$(find /app/data \( \! -user node -o \! -group node \) \
                -exec chown -h node:node {} + 2>&1)"; then
            echo "WARNING: could not change the ownership of everything in /app/data:"
            echo "$chown_errors" | head -n 5 | sed 's/^/  /'
        fi
    elif [ "$UID" == "0" ]; then
        echo "WARNING: the rootless image is running as root. Files created now will be owned by root."
    fi

    if [ "$UID" != "0" ] || [ "$drops_to_node" == "true" ]; then
        if ! app_can_write "/app/data"; then
            fail_not_writable "/app/data"
        fi
        # A root-owned database in a writable directory would otherwise fail
        # later with a less helpful SQLite "readonly" error. Only files the
        # app must write are checked: volumes may hold root-owned entries such
        # as lost+found or backups, config.yaml may be mounted read-only, and
        # an unwritable audit.log only disables file audit logging.
        for db in state cache statistics; do
            for file in "/app/data/$db.db" "/app/data/$db.db-wal" "/app/data/$db.db-shm" "/app/data/$db.db-journal"; do
                if [ -e "$file" ] && ! app_can_write "$file"; then
                    fail_not_writable "$file"
                fi
            done
        done
        # config.yaml is only rewritten when CONFIG_ overrides are persisted.
        config_file="${CONFIG_FILE:-/app/data/config.yaml}"
        case "$(echo "${CONFIG_PERSIST_OVERRIDES:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in
            1|true|yes|on)
                if [ -e "$config_file" ] && ! app_can_write "$config_file"; then
                    fail_not_writable "$config_file"
                fi
                ;;
        esac
    fi

    # Keep SQLite WAL/SHM files intact. They can contain committed writes that
    # have not been checkpointed into the database yet, especially after a
    # container restart.
fi

# Switch to 'node' user and execute the command (if root; the rootless image
# does not include gosu)
if [ "$drops_to_node" == "true" ]; then
    exec gosu node "$@"
else
    exec "$@"
fi
