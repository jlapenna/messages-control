#!/usr/bin/env bash
# The service image contract, run by the generated image.yml after it builds
# the image: tools/check-image.sh <image tag> <expected commit>.
set -euo pipefail
image="$1"
expected="$2"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Persistent container configuration.
"$here/check-container-config.sh" "$image"

# The image reports the commit it was built from.
actual="$(docker run --rm --entrypoint node "$image" --input-type=module \
  -e 'import { sourceRevision } from "./src/version.js"; console.log(sourceRevision("/app"));')"
if [[ "$actual" != "$expected" ]]; then
  echo "::error::image reports ${actual}, expected ${expected}"
  exit 1
fi

# Playwright finds its bundled Chromium.
docker run --rm --entrypoint node "$image" --input-type=module \
  -e 'import { accessSync, constants } from "node:fs"; import { chromium } from "playwright"; accessSync(chromium.executablePath(), constants.X_OK);'
