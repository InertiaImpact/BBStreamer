#!/usr/bin/env bash
# Run inside an existing BBStreamer Debian container as root.
set -Eeuo pipefail

fail() { echo "BBStreamer update: $*" >&2; exit 1; }
reconnect=no
case "$#" in
  0) ;;
  1) [[ $1 == --reconnect ]] || fail 'Expected --reconnect or no arguments.'
     reconnect=yes ;;
  *) fail 'Expected --reconnect or no arguments.' ;;
esac
app=/opt/bbstreamer
node=$app/node/bin/node
npm=$app/node/bin/npm
[[ $EUID == 0 && -x $node && -x $npm && -f $app/src/main.mjs && -f /etc/systemd/system/bbstreamer.service ]] ||
  fail 'Run this as root inside an installed BBStreamer container.'
for tool in curl tar systemctl; do command -v "$tool" >/dev/null || fail "Missing $tool."; done

check_idle() {
  local state active
  state=$(curl -fsS --max-time 5 http://127.0.0.1:8085/api/state) || fail 'The controller is unavailable.'
  active=$(printf '%s' "$state" | "$node" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>console.log(JSON.parse(s).streamCount))')
  [[ $active =~ ^[0-9]+$ ]] || fail 'Could not read the active stream count.'
  if ((active > 0)); then
    [[ $reconnect == yes ]] || fail 'A broadcast is live. Update after it finishes or explicitly request --reconnect.'
    echo "Restart will briefly interrupt $active stream(s). BBStreamer will attempt to resume them."
  fi
}
check_idle

metadata=$(curl -fsSL --retry 3 https://api.github.com/repos/InertiaImpact/BBStreamer/commits/codex%2Fproxmox) ||
  fail 'Could not read the latest development revision.'
revision=$(printf '%s' "$metadata" | "$node" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>console.log(JSON.parse(s).sha))')
[[ $revision =~ ^[a-f0-9]{40}$ ]] || fail 'GitHub did not return a valid revision.'
if [[ -f $app/revision && $(cat "$app/revision") == "$revision" ]]; then
  echo "BBStreamer is already at $revision."
  exit 0
fi

stage=$(mktemp -d /opt/bbstreamer-stage.XXXXXXXX)
backup=$(mktemp -d /opt/bbstreamer-rollback.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
items=(src public widgets windows package.json package-lock.json node_modules)
stopped=no
on_error() {
  local status=$?
  trap - ERR
  set +e
  if [[ $stopped == yes ]]; then
    echo 'Update failed; restoring the previous controller.' >&2
    for item in "${items[@]}"; do
      rm -rf -- "$app/$item"
      cp -a -- "$backup/$item" "$app/$item"
    done
    if [[ -f $backup/revision ]]; then cp -a "$backup/revision" "$app/revision"; else rm -f "$app/revision"; fi
    cp -a "$backup/bbstreamer.service" /etc/systemd/system/bbstreamer.service
    systemctl daemon-reload || true
    systemctl start bbstreamer || true
  fi
  echo "Previous files: $backup" >&2
  exit "$status"
}
trap on_error ERR

curl -fsSL --retry 3 "https://codeload.github.com/InertiaImpact/BBStreamer/tar.gz/$revision" -o "$stage/source.tar.gz"
tar -xzf "$stage/source.tar.gz" --strip-components=1 -C "$stage"
for item in src public widgets windows package.json package-lock.json linux/bbstreamer.service; do
  if [[ $item == linux/bbstreamer.service ]]; then [[ -f $stage/$item ]] || fail "Missing required $item."; continue; fi
  [[ -e $stage/$item && -e $app/$item ]] || fail "Missing required $item."
done
PATH="$app/node/bin:$PATH" "$npm" ci --prefix "$stage" --omit=dev --ignore-scripts --no-audit --no-fund
"$node" --check "$stage/src/main.mjs"
"$node" --check "$stage/public/app.js"
for item in "${items[@]}"; do cp -a -- "$app/$item" "$backup/$item"; done
[[ ! -f $app/revision ]] || cp -a "$app/revision" "$backup/revision"
cp -a /etc/systemd/system/bbstreamer.service "$backup/bbstreamer.service"

check_idle
systemctl stop bbstreamer
stopped=yes
for item in "${items[@]}"; do
  rm -rf -- "$app/$item"
  cp -a -- "$stage/$item" "$app/$item"
done
install -m 0644 "$stage/linux/bbstreamer.service" /etc/systemd/system/bbstreamer.service
systemctl daemon-reload
printf '%s\n' "$revision" > "$app/revision"
systemctl start bbstreamer
curl -fsS --retry 12 --retry-connrefused --retry-delay 1 --max-time 3 \
  http://127.0.0.1:8085/api/state >/dev/null
curl -fsS --retry 12 --retry-connrefused --retry-delay 1 --max-time 3 \
  http://127.0.0.1:8081/api/status >/dev/null
stopped=no
echo "BBStreamer updated to $revision. Previous controller files: $backup"
