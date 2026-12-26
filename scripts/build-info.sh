# Sourced by the build and test scripts after they set $root. Exports the commit and build time
# that the app shows next to its version, for `docker build --build-arg` and Docker Compose.
# Set PS_COMMIT or PS_BUILD_TIME beforehand to override them.
if [[ -z "${PS_COMMIT:-}" ]] && git -C "$root" rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
  PS_COMMIT=$(git -C "$root" rev-parse --short=12 HEAD)
  # Changes to tracked files are built too, so the commit alone would not describe the build.
  git -C "$root" diff --quiet HEAD -- || PS_COMMIT+=-dirty
fi
export PS_COMMIT=${PS_COMMIT:-}
export PS_BUILD_TIME=${PS_BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}
export PS_DEFAULT_THEME=${PS_DEFAULT_THEME:-}
build_info_args=(--build-arg PS_COMMIT --build-arg PS_BUILD_TIME --build-arg PS_DEFAULT_THEME)
