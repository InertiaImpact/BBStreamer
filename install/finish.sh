#!/usr/bin/env bash
# Complete a fresh installation or resume after a failed health check.
set -Eeuo pipefail
app=/opt/bbstreamer
cd "$app"
[[ -x node/bin/node && -f src/main.mjs && -f /etc/bbstreamer/vault.key ]] || {
  echo "Missing BBStreamer installation or vault key." >&2
  exit 1
}
export PATH="$app/node/bin:$PATH"
systemctl start bbstreamer
check_url() {
  if ! curl -fs --max-time 4 --retry 15 --retry-delay 2 --retry-connrefused "$1" >/dev/null; then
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
log=/var/lib/bbstreamer/chromium-check.log
args=(--headless --no-first-run --disable-background-networking
      --dump-dom http://127.0.0.1:8081/setup)
if ! runuser -u bbstreamer -- timeout 35 chromium "${args[@]}" 2>"$log" | grep -i '<body' >/dev/null; then
  echo "Chromium startup failed. Last messages from $log:" >&2
  tail -15 "$log" >&2
  exit 1
fi
echo "Verified Chromium rendering."
if grep -qxs 'BBSTREAMER_LAN_INTERFACE=eth0' /etc/bbstreamer/settings; then
  ip=$(ip -4 -o address show dev eth0 scope global | awk 'NR==1 {split($4,a,"/"); print a[1]}')
  check_url "http://$ip:8085/api/state"
fi

# A dedicated forwarding account keeps the editor and OAuth callback on loopback.
if ! id bbtunnel &>/dev/null; then
  useradd --create-home --shell /usr/sbin/nologin bbtunnel
  password=$(openssl rand -hex 16)
  printf 'bbtunnel:%s\n' "$password" | chpasswd
  echo "Tunnel account bbtunnel password (save now): $password"
elif [[ $(getent passwd bbtunnel | cut -d: -f7) != /usr/sbin/nologin ]]; then
  echo "Unexpected existing bbtunnel account. Check the account before continuing." >&2
  exit 1
fi
if ! grep -qx 'Match User bbtunnel' /etc/ssh/sshd_config; then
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
fi
systemctl enable ssh
install -d -m 0755 /run/sshd
sshd -t
systemctl restart ssh
systemctl is-active --quiet ssh
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
