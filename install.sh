#!/bin/sh
# dirness installer for a Raspberry Pi 4B (64-bit Raspberry Pi OS, Linux arm64).
#
#   curl -fsSL https://raw.githubusercontent.com/viandikafauzi/dirness/main/install.sh | sh
#
# Downloads the latest release binary, verifies its SHA-256 checksum, installs
# it at ~/.local/bin/dirness, and creates a runtime home at ~/.dirness if one is
# missing. Existing config, secrets, and data are never overwritten. The script
# never prompts, so stdin may be the script itself.
set -eu

REPO="viandikafauzi/dirness"
DEFAULT_INSTALL_DIR="$HOME/.local/bin"

VERSION=""
FROM_SOURCE=0
INSTALL_DIR="${DIRNESS_INSTALL_DIR:-$DEFAULT_INSTALL_DIR}"
DIRNESS_HOME="${DIRNESS_HOME:-$HOME/.dirness}"
SOURCE_REF="${DIRNESS_SOURCE_REF:-main}"

usage() {
  cat <<EOF
usage: install.sh [options]

Installs the dirness binary and creates \$DIRNESS_HOME (default ~/.dirness).

options:
  --version <tag>     install a specific release tag (for example v0.1.0)
  --from-source       clone $REPO and build with bun instead of downloading
  --install-dir <dir> binary directory (default $DEFAULT_INSTALL_DIR)
  -h, --help          show this help

environment:
  DIRNESS_HOME          runtime home (default ~/.dirness)
  DIRNESS_INSTALL_DIR   binary directory (default ~/.local/bin)
  DIRNESS_RELEASE_BASE  download base URL, for mirrors and tests
  DIRNESS_SOURCE_REF    git ref for --from-source (default main)
  DIRNESS_REPO_URL      git URL for --from-source (default GitHub)
EOF
}

die() {
  printf 'dirness install: %s\n' "$1" >&2
  exit 1
}

have() {
  command -v "$1" >/dev/null 2>&1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || die "--version needs a tag (for example v0.1.0)"
      VERSION="$2"
      shift 2
      ;;
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    --install-dir)
      [ $# -ge 2 ] || die "--install-dir needs a path"
      INSTALL_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option \"$1\" (try --help)"
      ;;
  esac
done

case "$VERSION" in
  ""|v*) ;;
  *) VERSION="v$VERSION" ;;
esac

umask 077

os=$(uname -s 2>/dev/null || true)
arch=$(uname -m 2>/dev/null || true)
[ "$os" = "Linux" ] || die "dirness runs on Linux only (found ${os:-unknown})"
case "$arch" in
  aarch64|arm64) ;;
  *) die "dirness publishes only the Linux arm64 binary for Raspberry Pi 4B (found ${arch:-unknown}); no x86 or other build is released" ;;
esac

tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/dirness-install.XXXXXX")
tmp_file="$INSTALL_DIR/.dirness.tmp.$$"
cleanup() {
  rm -f "$tmp_file"
  rm -rf "$tmp_dir"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

download() {
  # $1 = url, $2 = destination file; non-zero on failure
  if have curl; then
    curl -fsSL --retry 2 --connect-timeout 15 "$1" -o "$2"
  elif have wget; then
    wget -qO "$2" "$1"
  else
    die "need curl or wget to download dirness"
  fi
}

sha256_of() {
  if have sha256sum; then
    sha256sum "$1" | awk '{print $1}'
  elif have shasum; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die "need sha256sum or shasum to verify the download"
  fi
}

if [ "$FROM_SOURCE" = 1 ]; then
  have git || die "--from-source needs git"
  have bun || die "--from-source needs bun (https://bun.sh); omit --from-source to use the release binary"
  repo_url="${DIRNESS_REPO_URL:-https://github.com/$REPO.git}"
  ref="$VERSION"
  [ -n "$ref" ] || ref="$SOURCE_REF"
  printf 'Building dirness from source (%s)\n' "$ref"
  git clone --quiet --depth 1 --branch "$ref" "$repo_url" "$tmp_dir/src" || die "git clone failed for $ref"
  ( cd "$tmp_dir/src" && bun run build >/dev/null ) || die "bun run build failed"
  cp "$tmp_dir/src/dist/dirness" "$tmp_dir/binary"
  config_src="$tmp_dir/src/config.example.toml"
else
  if [ -n "$VERSION" ]; then
    release_base="${DIRNESS_RELEASE_BASE:-https://github.com/$REPO/releases/download/$VERSION}"
  else
    release_base="${DIRNESS_RELEASE_BASE:-https://github.com/$REPO/releases/latest/download}"
  fi
  printf 'Downloading dirness (%s)\n' "${VERSION:-latest}"
  download "$release_base/dirness-linux-arm64" "$tmp_dir/binary" ||
    die "download failed: $release_base/dirness-linux-arm64 (no release yet? push a v* tag to publish one, or run with --from-source)"
  download "$release_base/dirness-linux-arm64.sha256" "$tmp_dir/binary.sha256" ||
    die "download failed: $release_base/dirness-linux-arm64.sha256"
  expected=$(awk '{print $1}' "$tmp_dir/binary.sha256")
  [ -n "$expected" ] || die "checksum file is empty"
  actual=$(sha256_of "$tmp_dir/binary")
  [ "$actual" = "$expected" ] || die "checksum mismatch: expected $expected, got $actual"
  download "$release_base/config.example.toml" "$tmp_dir/config.example.toml" ||
    die "download failed: $release_base/config.example.toml"
  config_src="$tmp_dir/config.example.toml"
fi

[ -f "$config_src" ] || die "missing config.example.toml"

mkdir -p "$INSTALL_DIR" || die "cannot create $INSTALL_DIR"
cp "$tmp_dir/binary" "$tmp_file" || die "cannot write $tmp_file"
chmod 755 "$tmp_file" || die "cannot chmod $tmp_file"
if ! "$tmp_file" --version >/dev/null 2>&1; then
  die "the downloaded binary does not run on this machine (is this a 64-bit Raspberry Pi OS?)"
fi
mv -f "$tmp_file" "$INSTALL_DIR/dirness"

if [ ! -d "$DIRNESS_HOME" ]; then
  mkdir -p "$DIRNESS_HOME" || die "cannot create $DIRNESS_HOME"
  chmod 700 "$DIRNESS_HOME"
fi

created_config=0
if [ ! -e "$DIRNESS_HOME/config.toml" ]; then
  cp "$config_src" "$DIRNESS_HOME/config.toml" || die "cannot write $DIRNESS_HOME/config.toml"
  chmod 600 "$DIRNESS_HOME/config.toml"
  created_config=1
fi

created_secrets=0
if [ ! -e "$DIRNESS_HOME/secrets.toml" ]; then
  : > "$DIRNESS_HOME/secrets.toml" || die "cannot write $DIRNESS_HOME/secrets.toml"
  chmod 600 "$DIRNESS_HOME/secrets.toml"
  created_secrets=1
fi

version=$("$INSTALL_DIR/dirness" --version 2>/dev/null || true)
printf '\n%s installed at %s\n' "${version:-dirness}" "$INSTALL_DIR/dirness"
printf '\nRuntime home %s\n' "$DIRNESS_HOME"
if [ "$created_config" = 1 ]; then
  printf '  config.toml   created from config.example.toml\n'
else
  printf '  config.toml   kept\n'
fi
if [ "$created_secrets" = 1 ]; then
  printf '  secrets.toml  created (mode 0600)\n'
else
  printf '  secrets.toml  kept\n'
fi

case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) printf '\nAdd the binary directory to PATH:\n  export PATH="%s:$PATH"\n' "$INSTALL_DIR" ;;
esac

printf '\nDoctor check:\n'
if DIRNESS_HOME="$DIRNESS_HOME" "$INSTALL_DIR/dirness" doctor; then
  printf '\nDone. Start the always-on process with "dirness serve", or see docs/INSTALL.md.\n'
else
  cat <<EOF

Doctor passes once config and secrets are set. Next steps:
  1. Edit $DIRNESS_HOME/config.toml: set [agent] provider and model, and the matching [providers.<name>] table.
  2. Put the secret values named in config.toml into $DIRNESS_HOME/secrets.toml (mode 0600).
  3. Run: $INSTALL_DIR/dirness doctor --network
  4. Run: $INSTALL_DIR/dirness run --new "Reply with exactly: OK"
EOF
fi
