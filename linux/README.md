# BBStreamer headless controller

This branch starts the Linux controller in an existing Debian LXC. Provisioning the container, BambuBoard and GPU access is still manual. Use an isolated test printer or disable the Windows controller before enabling automation on the same printer.

Install Node.js 24, npm, FFmpeg and Chromium in the guest. Place the repository in `/opt/bbstreamer` and run `npm ci --omit=dev` there. For a fresh installation, run these commands as root in the guest.

```sh
cd /opt/bbstreamer
useradd --system --user-group --home-dir /var/lib/bbstreamer --shell /usr/sbin/nologin bbstreamer
install -d -m 0700 /etc/bbstreamer
(umask 077 && set -C && head -c 32 /dev/urandom > /etc/bbstreamer/vault.key)
install -m 0644 linux/bbstreamer.service /etc/systemd/system/
systemctl daemon-reload
systemctl start bbstreamer
```

Back up the key separately from the SQLite database in `/var/lib/bbstreamer`. Reuse the original key on upgrades. Linux uses a fresh vault, so enter printer and bot credentials and authorize YouTube again.

Forward the dashboard from your workstation. Replace `user@guest` with your SSH login. The second forward assumes BambuBoard listens on the guest's loopback port 8081.

```sh
ssh -N -L 8085:127.0.0.1:8085 -L 8081:127.0.0.1:8081 user@guest
```

Open [the dashboard](http://127.0.0.1:8085) through the tunnel for Google sign-in. Configure a published BambuBoard `/live` URL accessible from the guest. Check preview and encoding before enabling automatic streaming. To start the service on guest boot, run `systemctl enable bbstreamer`.
