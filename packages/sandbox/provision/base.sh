#!/usr/bin/env bash
# Provisions the factory's base sandbox snapshot on Render's default image. Its sha256 identifies the build,
# so any edit here, a pin bump included, builds a new snapshot.
set -euo pipefail

BUN_VERSION=1.4.5
CLAUDE_AGENT_ACP_VERSION=0.110.1
ACP_SDK_VERSION=2.9.1
NODE_MAJOR_MIN=22
RUNNER=runner
FACTORY_DIR=/opt/factory
WORKSPACE_DIR=/workspace

log() { printf 'base: %s\n' "$*" >&2; }
fail() {
	log "$*"
	exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }
# runuser keeps root's cwd, and node refuses to start where it can't read the nearest package.json.
as_runner() { (cd "$WORKSPACE_DIR" && runuser -u "$RUNNER" -- "$@"); }
npm_quiet() { npm --no-fund --no-audit --no-update-notifier --loglevel=error "$@"; }

install() {
	[ "$(id -u)" = 0 ] || fail "install must run as root"
	have node || fail "node is missing from the base image"
	if ! have git; then
		log "apt-get install git"
		export DEBIAN_FRONTEND=noninteractive
		# The egress allow-list admits HTTPS only.
		for src in /etc/apt/sources.list /etc/apt/sources.list.d/*; do
			if [ -f "$src" ]; then sed -i 's|http://deb\.debian\.org/|https://deb.debian.org/|g' "$src"; fi
		done
		apt-get update -qq >&2
		apt-get install -y -qq --no-install-recommends ca-certificates git >&2
		rm -rf /var/lib/apt/lists/*
	fi

	log "npm install -g bun@$BUN_VERSION @agentclientprotocol/claude-agent-acp@$CLAUDE_AGENT_ACP_VERSION"
	npm_quiet install --global "bun@$BUN_VERSION" "@agentclientprotocol/claude-agent-acp@$CLAUDE_AGENT_ACP_VERSION" >&2

	mkdir -p "$FACTORY_DIR"
	[ -f "$FACTORY_DIR/package.json" ] || printf '{ "private": true, "type": "module" }\n' >"$FACTORY_DIR/package.json"
	log "npm install @agentclientprotocol/sdk@$ACP_SDK_VERSION in $FACTORY_DIR"
	npm_quiet install --prefix "$FACTORY_DIR" --save-exact "@agentclientprotocol/sdk@$ACP_SDK_VERSION" >&2

	id -u "$RUNNER" >/dev/null 2>&1 || useradd --create-home --user-group --shell /bin/bash "$RUNNER"
	mkdir -p "$WORKSPACE_DIR"
	chown "$RUNNER:$RUNNER" "$WORKSPACE_DIR"
	chown -R root:root "$FACTORY_DIR"
	chmod -R a+rX,go-w "$FACTORY_DIR"
}

package_version() { node -p "require(process.argv[1]).version" "$1/package.json" 2>/dev/null; }

verify() {
	local missing="" tool
	for tool in node npm git bun claude-agent-acp runuser; do have "$tool" || missing="$missing $tool"; done
	[ -z "$missing" ] || fail "missing tools:$missing"

	local node_version bun_version git_version acp_version sdk_version runner_uid
	node_version=$(node -p 'process.versions.node')
	[ "${node_version%%.*}" -ge "$NODE_MAJOR_MIN" ] || fail "node $node_version is older than $NODE_MAJOR_MIN"
	bun_version=$(bun --version)
	[ "$bun_version" = "$BUN_VERSION" ] || fail "bun is $bun_version, want $BUN_VERSION"
	git_version=$(git --version | cut -d' ' -f3)
	acp_version=$(package_version "$(npm root --global)/@agentclientprotocol/claude-agent-acp") || fail "claude-agent-acp is not installed globally"
	[ "$acp_version" = "$CLAUDE_AGENT_ACP_VERSION" ] || fail "claude-agent-acp is $acp_version, want $CLAUDE_AGENT_ACP_VERSION"
	sdk_version=$(package_version "$FACTORY_DIR/node_modules/@agentclientprotocol/sdk") || fail "@agentclientprotocol/sdk is not installed in $FACTORY_DIR"
	[ "$sdk_version" = "$ACP_SDK_VERSION" ] || fail "@agentclientprotocol/sdk is $sdk_version, want $ACP_SDK_VERSION"

	runner_uid=$(id -u "$RUNNER" 2>/dev/null) || fail "user $RUNNER is missing"
	[ "$runner_uid" != 0 ] || fail "$RUNNER is root"
	[ -d "$WORKSPACE_DIR" ] || fail "$WORKSPACE_DIR is missing"
	as_runner test -w "$WORKSPACE_DIR" || fail "$WORKSPACE_DIR is not writable by $RUNNER"
	! as_runner test -w "$FACTORY_DIR" || fail "$FACTORY_DIR is writable by $RUNNER"
	as_runner bun --version >/dev/null || fail "$RUNNER cannot run bun"
	as_runner node -e "require('$FACTORY_DIR/node_modules/@agentclientprotocol/sdk/package.json')" ||
		fail "$RUNNER cannot read @agentclientprotocol/sdk"

	node -e 'const [node, bun, git, claudeAgentAcp, acpSdk, runnerUid] = process.argv.slice(1);
console.log(JSON.stringify({ node, bun, git, claudeAgentAcp, acpSdk, runnerUid: Number(runnerUid) }));' \
		"$node_version" "$bun_version" "$git_version" "$acp_version" "$sdk_version" "$runner_uid"
}

case "${1:-}" in
install) install ;;
verify) verify ;;
*) fail "usage: base.sh install|verify" ;;
esac
