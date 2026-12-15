# BBStreamer on Proxmox VE

Run this command once in the **Proxmox node’s root shell**. It downloads the project’s own installer from the development branch. Review the [host script](../ct/bbstreamer.sh) and [guest script](../install/bbstreamer-install.sh) before running.

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/InertiaImpact/BBStreamer/codex/proxmox/ct/bbstreamer.sh)"
```

Review the settings and press **Enter** to create the container, **c** to customize, or **n** to cancel. In customization, Enter keeps the displayed value and **q** cancels. The summary reappears before creation so you can revise any setting.

The host needs amd64, a current Debian 13 template catalog, template and container storage, and a bridge with working IPv4, DNS and internet access. The guest must be able to reach your printer.

| Setting | Choices |
| --- | --- |
| Container | Next free or custom CT ID, hostname, host or named timezone, start on boot |
| Resources | CPU cores, RAM, swap (including zero), disk size, container storage, template cache |
| Network | Bridge, VLAN tag, DHCP or static IPv4, gateway, MAC address, MTU, interface firewall |
| DNS | Automatic or up to three space-separated IPv4 servers, optional search domain |
| Streaming | Optional render device, SSH-only or private subnet dashboard |

For a fixed address, enter an unused IP with its prefix, for example `192.168.1.50/24`, followed by the gateway on that subnet, for example `192.168.1.1`. Reserve the IP outside your DHCP pool. The installer checks address syntax and subnet membership. It cannot confirm that another device has never claimed the address.

- Defaults create an unprivileged LXC named `bbstreamer` with the next free ID, 4 cores, 4096 MiB RAM, a 20 GiB disk, and DHCP on `vmbr0`. Nesting allows Chromium to use its sandbox.
- Customize to select storage, bridge, resources, a render device such as `/dev/dri/renderD128`, or LAN dashboard access. Device mapping requires Proxmox support for `dev0`. FFmpeg probes encoders and can fall back to software. NVIDIA driver setup is manual.
- The installer verifies the dashboard, BambuBoard, Chromium and an H.264 encoder before applying the selected boot policy. On failure, inspect the retained CT with `pct enter ID` and `journalctl -u bbstreamer`. Re-running the host command provisions a new CT.
- The default dashboard is loopback-only. The optional LAN dashboard allows anyone on the configured private IPv4 range to control the app without login. New installs use `10.0.0.0/8`; change `BBSTREAMER_LAN_ALLOWED_CIDRS` in `/etc/bbstreamer/settings` to fit your network. Use the SSH tunnel for credentials, Google sign-in, and BambuBoard setup.

## Resume after a failed health check

If the service was installed and the Chromium or HTTP checks failed, run this in the Proxmox host shell with your existing CT ID in place of 151.

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/InertiaImpact/BBStreamer/codex/proxmox/ct/bbstreamer.sh)" -- --resume 151
```

This rechecks the running guest and finishes tunnel setup. It preserves the vault, container resources and current boot policy. If you selected automatic startup during the interrupted install, enable it after recovery with `pct set 151 --onboot 1`.

## First connection

1. Save the generated tunnel password and SSH fingerprint printed by the installer. Use the printed SSH command on your workstation and keep it open. The tunnel account can only forward to the two local web ports. To reset its password from Proxmox, run `pct exec ID -- passwd bbtunnel`.
2. Use a workstation with ports 8081 and 8085 free. If the Windows app is running there, quit it after the current print, or use another computer. Keep only one controller streaming a given printer.
3. Complete [BambuBoard setup](http://127.0.0.1:8081/setup) and publish a layout. The [dashboard](http://127.0.0.1:8085) uses `http://127.0.0.1:8081/live` for the H2C. Configure the printer, reconnect YouTube and Discord, and test a preview before enabling automation.
4. Back up `/var/lib/bbstreamer` and securely retain `/etc/bbstreamer/vault.key`. The Linux controller uses its own vault. Windows DPAPI credentials and existing scenes are not copied by this installer.

## BambuBoard backups

Open **Settings → BambuBoard backup and restore** in BBStreamer. **Overlay appearance** downloads the published scene and all saved scenes. **Appearance and printer settings** also includes BambuBoard's `config.json`, which can contain the printer access code. The full option is available through the loopback dashboard or SSH tunnel, not the LAN dashboard. Restore accepts either backup type, checks its contents before writing, and refuses to run while a broadcast is live. A full restore restarts the bundled BambuBoard instance so printer settings take effect. Keep backup files outside the container as well as a Proxmox backup for complete recovery. The controls do not export BBStreamer's YouTube and Discord credentials or print history.

## Update an existing container

After changes are merged or pushed to `codex/proxmox`, run this in the **Proxmox node's root shell** (replace `151` with your CT ID):

```bash
pct exec 151 -- bash -c 'set -o pipefail; curl -fsSL https://raw.githubusercontent.com/InertiaImpact/BBStreamer/codex/proxmox/install/update.sh | bash'
```

The helper resolves the branch to a commit, checks that no broadcast is live, stages dependencies, saves the previous application files, restarts BBStreamer, and checks the dashboard and BambuBoard. It restores the previous files if the update fails. The printed rollback directory remains in the guest. It updates BBStreamer code, UI, and bundled custom widgets while keeping `/var/lib/bbstreamer` and `/etc/bbstreamer` intact. It does not change the pinned upstream BambuBoard release, Node.js runtime, Chromium, FFmpeg, or the container OS. For those changes, use a dedicated upgrade procedure and take a Proxmox container backup first.

To reconnect an active broadcast during an update, use this command in the Proxmox node shell. It interrupts all active streams briefly. BBStreamer attempts to reuse each existing broadcast if YouTube still has it open.

```bash
pct exec 151 -- bash -c 'set -o pipefail; curl -fsSL https://raw.githubusercontent.com/InertiaImpact/BBStreamer/codex/proxmox/install/update.sh | bash -s -- --reconnect'
```

## Validation

CT 151 has passed installation, dashboard, Chromium, and encoder checks on Proxmox. Hardware passthrough and YouTube delivery from Proxmox still need end-to-end testing.
### Direct camera capture

Select 30 fps for the built-in H2C at http://127.0.0.1:8081/live to use direct RTSPS video with a transparent BambuBoard layer. The camera must cover the viewport from the top left with no rotation, cropping or blending. If capture fails, BBStreamer retries direct video on the existing broadcast while the print is active and YouTube keeps the broadcast open. An incompatible scene shows a layout error until corrected. Other frame rates still use browser capture. The dashboard reports the overlay rate separately from encoded video. FFmpeg receives the authenticated camera URL at runtime, so restrict access to process arguments and avoid sharing process listings.

The 30 fps direct stream reconnects the camera and encoder if output averages below 5 fps over 10 seconds or below 20 fps over 30 seconds. During active printing it also checks for roughly 20 seconds of unchanged camera pixels before compositing the graphics. A stationary scene can trigger this check. A second incident within two minutes restarts the full capture session, including Chromium. The dashboard reports the recent 10-second output rate and the activity log records recovery reasons. Reconnecting may briefly interrupt playback.

Run `linux/check-direct.mjs` with Node as the service user from a source checkout for a local 40-second encoding test. This opens an additional printer connection and uses CPU. It discards the output without starting a broadcast.

For large prints with an exterior wall preview, the managed 30 fps stream renders one visible Rotating Print Model separately at its published screen position. The unrotated, uncropped widget must fit inside the viewport and measure 32–512 pixels per side at output resolution. The dashboard shows the model render rate separately. Other layouts and ordinary browser previews use the browser widget. The model uses sliced exterior walls and filament colors, so it can omit internal features.
