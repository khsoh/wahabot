#!/usr/bin/env bash

# This should be run by $BOTNAME user
SCRIPTPATH="$(
    cd -- "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 || exit
    pwd -P
)"

pushd "$SCRIPTPATH" >/dev/null || exit
if [[ ! $(git remote -v) ]]; then
    echo ERROR!! "$SCRIPTPATH" is not a cloned repository
    popd >/dev/null || exit
    return 1
fi

# Down both waha and waha-proxy containers
# This sends SIGTERM to both containers
docker compose down

sudo reboot

popd >/dev/null || exit
