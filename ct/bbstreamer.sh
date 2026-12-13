#!/usr/bin/env bash
# Run on the Proxmox VE host. Only the new guest installs packages.
set -Eeuo pipefail
fail() { echo "BBStreamer: $*" >&2; exit 1; }
for tool in pct pveam pvesm pvesh curl; do
  command -v "$tool" >/dev/null || fail "Run on a Proxmox VE node with $tool installed."
done
[[ $EUID == 0 && $(uname -m) == x86_64 ]] || fail "Use a root shell on an amd64 Proxmox node."

guest() { pct exec "$id" -- "$@"; }
show_access() {
  echo "BBStreamer CT $id is ready. From your computer, run:"
  echo "ssh -N -L 8085:127.0.0.1:8085 -L 8081:127.0.0.1:8081 bbtunnel@$ip"
  echo "BambuBoard: http://127.0.0.1:8081/setup   Dashboard: http://127.0.0.1:8085"
  if [[ $lan == yes ]]; then echo "LAN dashboard: http://$ip:8085"; fi
}
if [[ $# -gt 0 ]]; then
  [[ $# == 2 && $1 == --resume && $2 =~ ^[1-9][0-9]{2,8}$ ]] || fail "Usage: --resume CT_ID"
  id=$2
  guest test -f /opt/bbstreamer/src/main.mjs || fail "Expected a running BBStreamer CT."
  ip=$(guest ip -4 -o address show dev eth0 scope global | awk 'NR==1 {split($4,a,"/"); print a[1]}')
  [[ -n $ip ]] || fail "CT $id has no IPv4 on eth0."
  lan=no
  if guest grep -qxs 'BBSTREAMER_LAN_INTERFACE=eth0' /etc/bbstreamer/settings; then lan=yes; fi
  finish=$(curl -fsSL --retry 3 https://raw.githubusercontent.com/InertiaImpact/BBStreamer/codex/proxmox/install/finish.sh)
  [[ -n $finish ]] || fail "Missing setup helper."
  guest bash -c "$finish"
  show_access
  exit 0
fi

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
swap=512
disk=20
hostname=bbstreamer
timezone=host
onboot=yes
lan=no
gpu=none
address=dhcp
gateway=none
dns=auto
domain=auto
vlan=none
mtu=auto
mac=auto
firewall=no
devices=()
for device in /dev/dri/renderD*; do
  [[ -c $device ]] && devices+=("$device")
done
bridges=()
for path in /sys/class/net/*/bridge; do
  [[ -d $path ]] && bridges+=("$(basename "$(dirname "$path")")")
done
if [[ ! -d /sys/class/net/$bridge && ${#bridges[@]} -gt 0 ]]; then bridge=${bridges[0]}; fi

ipv4() {
  local octet
  [[ $1 =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  local -a octets
  IFS=. read -ra octets <<< "$1"
  for octet in "${octets[@]}"; do
    [[ $octet =~ ^(0|[1-9][0-9]?[0-9]?)$ ]] && ((octet <= 255)) || return 1
  done
  ((octets[0] > 0 && octets[0] < 224 && octets[0] != 127))
}
ip_number() {
  local a b c d
  IFS=. read -r a b c d <<< "$1"
  echo $((a << 24 | b << 16 | c << 8 | d))
}
valid_static() {
  local address=$1
  [[ $address =~ /([1-9]|[12][0-9]|3[01])$ ]] && ipv4 "${address%/*}" || return 1
  local number hostmask
  number=$(ip_number "${address%/*}")
  hostmask=$(( (1 << (32 - ${address#*/})) - 1 ))
  ((hostmask == 1 || ((number & hostmask) != 0 && (number & hostmask) != hostmask)))
}
static_network() {
  local ip gw mask
  valid_static "$1/${address#*/}" || return 1
  ip=$(ip_number "${address%/*}")
  gw=$(ip_number "$1")
  mask=$(( (0xffffffff << (32 - ${address#*/})) & 0xffffffff ))
  ((ip != gw && (ip & mask) == (gw & mask)))
}
valid() {
  local input=$2 server
  case $1 in
    id) [[ $input =~ ^[1-9][0-9]{2,8}$ ]] && pvesh get /cluster/nextid --vmid "$input" >/dev/null ;;
    hostname) [[ $input =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$ ]] ;;
    storage) grep -Fxq -- "$input" <<< "$roots" ;;
    cache) grep -Fxq -- "$input" <<< "$templates" ;;
    bridge) [[ $input =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$ && -d /sys/class/net/$input ]] ;;
    address) [[ $input == dhcp ]] || valid_static "$input" ;;
    gateway) static_network "$input" ;;
    dns)
      [[ $input == auto ]] && return 0
      local -a servers
      read -ra servers <<< "$input"
      (( ${#servers[@]} >= 1 && ${#servers[@]} <= 3 )) || return 1
      for server in "${servers[@]}"; do ipv4 "$server" || return 1; done ;;
    domain) [[ $input =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ && $input != *..* ]] ;;
    vlan) [[ $input == none ]] || { [[ $input =~ ^[1-9][0-9]{0,3}$ ]] && ((input <= 4094)); } ;;
    mtu) [[ $input == auto ]] || { [[ $input =~ ^[1-9][0-9]{2,4}$ ]] && ((input >= 576 && input <= 65535)); } ;;
    mac) [[ $input == auto || ( $input =~ ^[[:xdigit:]][02468aAcCeE](:[[:xdigit:]]{2}){5}$ && $input != 00:00:00:00:00:00 ) ]] ;;
    cores|memory|disk) [[ $input =~ ^[1-9][0-9]{0,6}$ ]] ;;
    swap) [[ $input =~ ^(0|[1-9][0-9]{0,6})$ ]] ;;
    gpu) [[ $input == none || ( $input =~ ^/dev/dri/renderD[0-9]+$ && -c $input ) ]] ;;
    timezone) [[ $input == host || ( $input =~ ^[A-Za-z0-9_+/-]+$ && -f /usr/share/zoneinfo/$input ) ]] ;;
    lan|onboot|firewall) [[ $input == yes || $input == no ]] ;;
    *) return 1 ;;
  esac
}
ask() {
  local field=$1 prompt=$2 value
  while true; do
    read -rp "$prompt [${!field}]: " value </dev/tty
    value=${value:-${!field}}
    [[ $value != q ]] || exit 0
    case $field in
      lan|onboot|firewall)
        case ${value,,} in y|yes) value=yes ;; n|no) value=no ;; esac ;;
    esac
    if valid "$field" "$value"; then
      printf -v "$field" '%s' "$value"
      return
    fi
    echo "Invalid $field. Try again or enter q to cancel." >&2
  done
}
summary() {
  cat <<EOF

BBStreamer | Debian 13 | unprivileged LXC
  CT $id ($hostname)    Timezone: $timezone    Start on boot: $onboot
  CPU: $cores    RAM: $memory MiB    Swap: $swap MiB    Disk: $disk GiB
  Storage: $storage    Template cache: $cache    Render device: $gpu
  Bridge: $bridge    VLAN: $vlan    Firewall: $firewall    MTU: $mtu    MAC: $mac
  IPv4: $address    Gateway: $gateway    DNS: $dns    Search domain: $domain
  SSH tunnel: enabled    Private subnet dashboard: $lan

EOF
}
while true; do
  summary
  read -rp "Create [Y], customize [c], or cancel [n]? " answer </dev/tty
  case ${answer,,} in
    ''|y|yes)
      valid id "$id" || { echo "CT ID unavailable. Choose c to change it."; continue; }
      valid bridge "$bridge" || { echo "Unknown bridge. Choose c to change it."; continue; }
      break ;;
    c|customize)
      echo "Enter accepts the displayed value. Type q to cancel."
      ask id "Unused CT ID"
      ask hostname "Hostname"
      ask timezone "Timezone (host or e.g. America/Chicago)"
      ask onboot "Start on host boot (yes/no)"
      ask storage "Container storage ($(echo "$roots" | xargs))"
      ask cache "Template storage ($(echo "$templates" | xargs))"
      ask cores "CPU cores"
      ask memory "RAM in MiB"
      ask swap "Swap in MiB (0 disables)"
      ask disk "Disk in GiB"
      ask bridge "Bridge (${bridges[*]:-enter an existing bridge})"
      ask vlan "VLAN tag (1-4094 or none)"
      ask address "IPv4 (dhcp or static CIDR e.g. 192.168.1.50/24)"
      if [[ $address == dhcp ]]; then
        gateway=none
      else
        ask gateway "Gateway IPv4 in the same subnet"
      fi
      ask dns "DNS (auto or up to three IPv4 addresses separated by spaces)"
      ask domain "DNS search domain (auto or domain)"
      ask mac "MAC (auto or unicast e.g. 02:00:00:00:12:34)"
      ask mtu "MTU (auto or bytes)"
      ask firewall "Enable Proxmox interface firewall (yes/no)"
      ask gpu "Render device (${devices[*]:-none detected}, or none)"
      ask lan "Allow unauthenticated dashboard access from the private subnet (yes/no)"
      if [[ $lan == yes && $address != dhcp && ! $address =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]]; then
        echo "The dashboard requires a private subnet. Using SSH access only."
        lan=no
      fi ;;
    n|no|q) exit 0 ;;
    *) echo "Choose y, c, or n." ;;
  esac
done
net="name=eth0,bridge=$bridge,ip=$address,type=veth"
if [[ $address != dhcp ]]; then net+=",gw=$gateway"; fi
if [[ $vlan != none ]]; then net+=",tag=$vlan"; fi
if [[ $mtu != auto ]]; then net+=",mtu=$mtu"; fi
if [[ $mac != auto ]]; then net+=",hwaddr=$mac"; fi
if [[ $firewall == yes ]]; then net+=",firewall=1"; fi
options=(--timezone "$timezone")
if [[ $dns != auto ]]; then options+=(--nameserver "$dns"); fi
if [[ $domain != auto ]]; then options+=(--searchdomain "$domain"); fi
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
  --cores "$cores" --memory "$memory" --swap "$swap" --rootfs "$storage:$disk" \
  --net0 "$net" "${options[@]}" --onboot 0
trap 'echo "Setup interrupted. Inspect CT $id with pct enter $id. For failed health checks use --resume $id." >&2' ERR
if [[ $gpu != none ]]; then
  # Guest video group on Debian.
  pct set "$id" --dev0 "path=$gpu,gid=44,mode=0660"
fi
pct start "$id"
ip=
for attempt in {1..60}; do
  ip=$(guest ip -4 -o address show dev eth0 scope global 2>/dev/null | awk 'NR==1 {split($4,a,"/"); print a[1]}') || true
  if [[ -n $ip ]] && guest getent hosts deb.debian.org >/dev/null 2>&1; then break; fi
  sleep 2
done
[[ -n $ip ]] && guest getent hosts deb.debian.org >/dev/null || fail "CT $id needs working IPv4 and DNS. Inspect with pct enter $id."
if [[ $address != dhcp && $ip != "${address%/*}" ]]; then
  fail "CT $id reported $ip instead of $address. Inspect with pct enter $id."
fi
pct push "$id" "$archive" /root/bbstreamer.tar.gz
guest mkdir /root/bbstreamer-source
guest tar -xzf /root/bbstreamer.tar.gz --strip-components=1 -C /root/bbstreamer-source
guest bash /root/bbstreamer-source/install/bbstreamer-install.sh "$lan"
if [[ $onboot == yes ]]; then pct set "$id" --onboot 1; fi
show_access
