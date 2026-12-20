# Running Liteflix in a Proxmox LXC

A plain Debian container running Node under systemd. No Docker layer.

## 1. Create the container

On the Proxmox host — unprivileged is fine, Liteflix needs no special capabilities:

```bash
pveam update && pveam download local debian-12-standard_12.7-1_amd64.tar.zst

pct create 120 local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst \
  --hostname liteflix \
  --cores 1 --memory 512 --swap 256 \
  --rootfs local-lvm:4 \
  --net0 name=eth0,bridge=vmbr0,ip=dhcp \
  --unprivileged 1 --features nesting=1 \
  --onboot 1

pct start 120 && pct enter 120
```

512 MB and one core is plenty: the server streams files and forwards requests,
it does no transcoding. Transcoding stays on the Jellyfin host.

## 2. Install Node and Liteflix

Inside the container:

```bash
apt update && apt install -y curl git ca-certificates
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs

adduser --system --group --home /opt/liteflix liteflix
git clone https://github.com/DPilat-Dev/Liteflix.git /opt/liteflix
cd /opt/liteflix

cp .env.example .env
# Set VITE_JELLYFIN_SERVER to an address browsers can reach — see the note
# about mixed content below.
nano .env

npm ci
npm run build
chown -R liteflix:liteflix /opt/liteflix
```

## 3. Run it under systemd

```bash
cp /opt/liteflix/liteflix.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now liteflix
systemctl status liteflix --no-pager
```

Liteflix is now on `http://<container-ip>:4173`.

The unit is hardened: `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`,
and write access limited to `/opt/liteflix` — which it needs because
`liteflix.runtime.json` (the Jellyseerr address) lives there.

## 4. Updating

From the Proxmox host:

```bash
pct exec <ctid> -- /opt/liteflix/scripts/update.sh
```

Or inside the container, as root:

```bash
/opt/liteflix/scripts/update.sh
```

It pulls, rebuilds, hands ownership back to the service account and restarts —
reporting which commits arrived, and dumping the log if the service fails to
come back.

Two things worth knowing if you ever do it by hand. A minimal Debian container
has **no `sudo`**, so `sudo -u liteflix …` will not work; you are already root.
And because the checkout is owned by `liteflix`, git refuses to operate on it as
root until you allow it once:

```bash
git config --global --add safe.directory /opt/liteflix
```

The installer does this for you. `.env` and `liteflix.runtime.json` are gitignored,
so an update never overwrites your configuration.

## 5. Mixed content — the one that will bite you

The browser talks to Jellyfin **directly**, not through Liteflix. So if you put
Liteflix behind HTTPS while `VITE_JELLYFIN_SERVER` still points at a plain
`http://` LAN address, browsers block every Jellyfin request as mixed content
and the app looks completely broken — with console errors that mention CORS
rather than saying "mixed content".

Pick one:

| Setup | Works? |
| --- | --- |
| `http://liteflix.lan:4173` → `http://192.168.x.x:8096` | Yes — all plain HTTP |
| `https://liteflix.example.com` → `https://jellyfin.example.com` | Yes — all HTTPS |
| `https://liteflix.example.com` → `http://192.168.x.x:8096` | **No** — blocked |

If you already publish Jellyfin over HTTPS, point `VITE_JELLYFIN_SERVER` at that
hostname and both sides match.

## 6. Optional: reverse proxy

Anything works, since Liteflix is a normal HTTP server. Example nginx:

```nginx
server {
    listen 443 ssl http2;
    server_name liteflix.example.com;

    location / {
        proxy_pass http://<container-ip>:4173;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Liteflix already forwards `/jellyseerr` itself, so no extra rule is needed for it.
