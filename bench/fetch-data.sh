#!/bin/sh
# Downloads the two public datasets. They are not copied into this repository.
set -e
cd "$(dirname "$0")"
mkdir -p data
[ -d data/logchunks ] || git clone --depth 1 https://github.com/lacinoire/chunk-retrieval-replication data/logchunks
[ -d data/ci-triage-lab ] || git clone --depth 1 https://github.com/Yassine-Elkesraoui/ci-triage-lab data/ci-triage-lab
