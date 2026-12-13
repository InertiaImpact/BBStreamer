#!/usr/bin/env bash
# Run by ct/bbstreamer.sh inside a new Debian LXC.
set -Eeuo pipefail
source /etc/os-release
[[ $EUID == 0 && $ID == debian && $VERSION_ID == 13 && $(uname -m) == x86_64 ]] || {
  echo "Expected a fresh Debian 13 amd64 guest." >&2
  exit 1
}
lan=${1:-no}
[[ $lan == yes || $lan == no ]] || exit 2
source_dir=$(cd "$(dirname "$0")/.." && pwd)
app=/opt/bbstreamer
runtime=/var/lib/bbstreamer/overlay-runtime
board=$runtime/bambuboard
if [[ -e $app || -e /etc/bbstreamer || -e /var/lib/bbstreamer ]] || id bbtunnel &>/dev/null; then
  echo "Existing installation or user found. This installer requires a fresh guest." >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=3 update
apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
  ca-certificates curl xz-utils ffmpeg chromium chromium-sandbox fonts-liberation openssh-server openssl
if compgen -G '/dev/dri/renderD*' >/dev/null; then
  apt-get install -y --no-install-recommends intel-media-va-driver mesa-va-drivers
fi

useradd --system --user-group --home-dir /var/lib/bbstreamer --shell /usr/sbin/nologin bbstreamer
usermod -aG video bbstreamer
install -d -m 0700 /etc/bbstreamer
(umask 077 && set -C && head -c 32 /dev/urandom > /etc/bbstreamer/vault.key)
if [[ $lan == yes ]]; then
  echo BBSTREAMER_LAN_INTERFACE=eth0 > /etc/bbstreamer/settings
fi
install -d -m 0700 -o bbstreamer -g bbstreamer /var/lib/bbstreamer "$runtime" "$runtime/h2c"
echo '{"port":8081}' > "$runtime/native-board.json"
install -d "$app/node" "$board"
cd "$app"
cp -r "$source_dir"/{package.json,package-lock.json,src,public,widgets} .
install -D -m 0644 "$source_dir/windows/loopback.cjs" windows/loopback.cjs

fetch_archive() {
  local url=$1 checksum=$2 destination=$3
  curl -fsSL --retry 3 "$url" -o /root/bbstreamer-download
  echo "$checksum  /root/bbstreamer-download" | sha256sum -c -
  tar -xf /root/bbstreamer-download --strip-components=1 -C "$destination"
  rm /root/bbstreamer-download
}
fetch_archive https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz \
  e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 "$app/node"
fetch_archive https://codeload.github.com/t0nyz0/BambuBoard/tar.gz/6de94c92c2d1ca14d5bd3210a303829c0b309ecd \
  97d6c3e30f1d03c47827ba6d92b36932ab9db7a0a57f63e666d12225a0f5c24a "$board"

export PATH="$app/node/bin:$PATH"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
(cd "$board" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
chown -R bbstreamer:bbstreamer "$board"
install -m 0644 "$source_dir/linux/bbstreamer.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now bbstreamer
check_url() {
  if ! curl -fsS --max-time 4 --retry 15 --retry-delay 2 --retry-connrefused "$1" >/dev/null; then
    echo "Check journalctl -u bbstreamer inside this guest." >&2
    return 1
  fi
}
check_url http://127.0.0.1:8085/api/state
check_url http://127.0.0.1:8081/api/status
check_url http://127.0.0.1:8081/widgets/semi-transparent.css
runuser -u bbstreamer -- "$app/node/bin/node" --input-type=module <<'JS'
import { Encoders } from './src/media.mjs';
import { streamProfile } from './src/config.mjs';
const config = { resolution: '720p', bitrate: 4000, captureFps: 12, encoder: 'auto' };
console.log('Verified FFmpeg encoder:', await new Encoders().choose(config, streamProfile(config)));
JS
if ! runuser -u bbstreamer -- timeout 35 chromium --headless --no-first-run +    --disable-background-networking --dump-dom http://127.0.0.1:8081/setup +    2>/var/lib/bbstreamer/chromium-check.log | grep -i '<body' >/dev/null; then
  echo "Chromium startup failed. Inspect /var/lib/bbstreamer/chromium-check.log in the guest." >&2
  exit 1
fi
if [[ $lan == yes ]]; then
  ip=$(ip -4 -o address show dev eth0 scope global | awk 'NR==1 {split($4,a,"/"); print a[1]}')
  check_url "http://$ip:8085/api/state"
fi

# A dedicated forwarding account keeps the editor and OAuth callback on loopback.
useradd --create-home --shell /usr/sbin/nologin bbtunnel
password=$(openssl rand -hex 16)
printf 'bbtunnel:%s\n' "$password" | chpasswd
cat >> /etc/ssh/sshd_config <<'EOF'

Match User bbtunnel
    PasswordAuthentication yes
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:8081 127.0.0.1:8085
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTTY no
    MaxSessions 0
EOF
systemctl enable --now ssh
sshd -t
systemctl reload ssh
echo "Tunnel account bbtunnel password (save now): $password"
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
