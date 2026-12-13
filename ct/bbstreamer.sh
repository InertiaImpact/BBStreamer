#!/usr/bin/env bash
# Run on the Proxmox VE host. Only the new guest installs packages.
set -Eeuo pipefail
fail() { echo "BBStreamer: $*" >&2; exit 1; }
for tool in pct pveam pvesm pvesh curl; do
  command -v "$tool" >/dev/null || fail "Run on a Proxmox VE node with $tool installed."
done
[[ $EUID == 0 && $(uname -m) == x86_64 ]] || fail "Use a root shell on an amd64 Proxmox node."

storage_list() {
  pvesm status --content "$1" | awk '$3 == "active" {print $1}'
}
choose_storage() {
  local choices=$1 preferred=$2
  if grep -Fxq "$preferred" <<< "$choices"; then echo "$preferred"
  else head -n 1 <<< "$choices"; fi
}
roots=$(storage_list rootdir)
templates=$(storage_list vztmpl)
[[ -n $roots && -n $templates ]] || fail "No active container or template storage."
id=$(pvesh get /cluster/nextid)
storage=$(choose_storage "$roots" local-lvm)
cache=$(choose_storage "$templates" local)
bridge=vmbr0
cores=4
memory=4096
disk=20
hostname=bbstreamer
lan=no
gpu=none
devices=()
for device in /dev/dri/renderD*; do
  [[ -c $device ]] && devices+=("$device")
done
printf 'New unprivileged Debian 13 LXC %s | %s | %s | DHCP | %s cores | %s MiB | %s GiB\n' \
  "$id" "$storage" "$bridge" "$cores" "$memory" "$disk"
echo "Template cache: $cache. Dashboard via SSH tunnel. Software encoding by default."
echo "Available render devices: ${devices[*]:-none}"
read -rp "Use defaults [Y], customize [c], or cancel [n]? " answer </dev/tty
ask() {
  local value
  read -rp "$2 [${!1}]: " value </dev/tty
  if [[ -n $value ]]; then printf -v "$1" '%s' "$value"; fi
}
case ${answer,,} in
  ''|y|yes) ;;
  c|customize)
    ask id "Unused CT ID"
    ask hostname "Hostname"
    ask storage "Container storage ($(echo "$roots" | xargs))"
    ask cache "Template storage ($(echo "$templates" | xargs))"
    ask bridge "DHCP bridge"
    ask cores "CPU cores"
    ask memory "RAM in MiB"
    ask disk "Disk in GiB"
    ask gpu "Optional render device path"
    ask lan "Allow unauthenticated dashboard access from the private subnet (yes/no)"
    read -rp "Create CT $id using these settings? [y/N] " confirm </dev/tty
    [[ ${confirm,,} == y ]] || exit 0
    ;;
  *) exit 0 ;;
esac
[[ $id =~ ^[1-9][0-9]{2,8}$ && $hostname =~ ^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$ ]] || fail "Invalid CT ID or hostname."
[[ $bridge =~ ^[a-zA-Z0-9_.-]+$ && -d /sys/class/net/$bridge ]] || fail "Unknown bridge."
[[ $lan == yes || $lan == no ]] || fail "Choose yes or no for LAN access."
for value in "$cores" "$memory" "$disk"; do
  [[ $value =~ ^[1-9][0-9]{0,6}$ ]] || fail "Use positive integer resources."
done
grep -Fxq -- "$storage" <<< "$roots" || fail "Unknown container storage."
grep -Fxq -- "$cache" <<< "$templates" || fail "Unknown template storage."
if [[ $gpu != none ]]; then
  [[ $gpu =~ ^/dev/dri/renderD[0-9]+$ && -c $gpu ]] || fail "Invalid render device."
fi
pvesh get /cluster/nextid --vmid "$id" >/dev/null || fail "CT ID is in use."
archive=$(mktemp)
trap 'rm -f -- "$archive"' EXIT
curl -fsSL --retry 3 https://codeload.github.com/InertiaImpact/BBStreamer/tar.gz/refs/heads/codex/proxmox -o "$archive"
tar -tzf "$archive" | grep -E '/install/bbstreamer-install.sh$' >/dev/null || fail "Incomplete BBStreamer archive."
pveam update
template=$(pveam available --section system | awk '$2 ~ /^debian-13-standard_.*_amd64.tar/ {print $2}' | sort -V | tail -1)
[[ -n $template ]] || fail "Debian 13 amd64 template unavailable. Check pveam update."
volume="$cache:vztmpl/$template"
if ! pveam list "$cache" | awk '{print $1}' | grep -Fx "$volume" >/dev/null; then
  pveam download "$cache" "$template"
fi
pct create "$id" "$volume" --hostname "$hostname" --unprivileged 1 --features nesting=1 \
  --cores "$cores" --memory "$memory" --swap 512 --rootfs "$storage:$disk" \
  --net0 "name=eth0,bridge=$bridge,ip=dhcp,type=veth" --onboot 0
trap 'echo "Setup interrupted. CT $id retained for inspection. Use pct enter $id." >&2' ERR
if [[ $gpu != none ]]; then
  # Guest video group on Debian.
  pct set "$id" --dev0 "path=$gpu,gid=44,mode=0660"
fi
pct start "$id"
guest() { pct exec "$id" -- "$@"; }
ip=
for attempt in {1..60}; do
  ip=$(guest ip -4 -o address show dev eth0 scope global 2>/dev/null | awk 'NR==1 {split($4,a,"/"); print a[1]}') || true
  if [[ -n $ip ]] && guest getent hosts deb.debian.org >/dev/null 2>&1; then break; fi
  sleep 2
done
[[ -n $ip ]] && guest getent hosts deb.debian.org >/dev/null || fail "CT $id needs DHCP and DNS. Inspect with pct enter $id."
pct push "$id" "$archive" /root/bbstreamer.tar.gz
guest mkdir /root/bbstreamer-source
guest tar -xzf /root/bbstreamer.tar.gz --strip-components=1 -C /root/bbstreamer-source
guest bash /root/bbstreamer-source/install/bbstreamer-install.sh "$lan"
pct set "$id" --onboot 1
echo "BBStreamer CT $id is ready. From your computer, run:"
echo "ssh -N -L 8085:127.0.0.1:8085 -L 8081:127.0.0.1:8081 bbtunnel@$ip"
echo "BambuBoard: http://127.0.0.1:8081/setup   Dashboard: http://127.0.0.1:8085"
if [[ $lan == yes ]]; then echo "LAN dashboard: http://$ip:8085"; fi
