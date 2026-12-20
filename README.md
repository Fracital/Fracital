# Fracital

The NEW age of Fracital

## Features

- Music Player (with a full-tab player and synced lyrics: add an LRC, SRT or TXT file from the library's track menu, or let it fetch synced lyrics from LRCLIB or NetEase Cloud Music; the uploader and the track menu's **Find Info Online** also fill in missing album, genre, year and cover art from Apple Music or Deezer)
- Vertical Tabs
- Sleek Design
- Modern & Fast

## Quickstart with holyWisp (recommended)

Install the unified `holywisp` CLI (Linux, macOS, Windows). It checks for updates automatically before launching (`HOLYWISP_NO_AUTO_UPDATE=1` disables it):

```sh
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/Fracital/holyWisp/master/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/Fracital/holyWisp/master/install.ps1 | iex
```

Clone, install, build, and run under `holywisp`:

```sh
git clone https://github.com/Fracital/Fracital.git
cd Fracital
holywisp install
cp .env.example .env
holywisp run build
```

## Quickstart: host it on a Debian server (legacy npm)

You need a Debian 12 or 13 server with a public IP, and a domain whose DNS
`A` record points at that IP. Open ports 22, 80 and 443 in the server's
firewall. Run every command below on the server, over SSH.

### 1. Install Node.js from NodeSource

```sh
sudo apt update
sudo apt install -y curl git
curl -fsSL https://deb.nodesource.com/setup_26.x | sudo bash -
sudo apt install -y nodejs
node -v
```

`node -v` should print `v26` or newer. More versions are listed at
<https://nodesource.com/products/distributions>.

### 2. Clone, configure and build

```sh
git clone https://github.com/Fracital/Fracital.git
cd Fracital
npm ci
cp .env.example .env
```

Open `.env` (`nano .env`) and set these two keys. Leave the rest empty for now:

```sh
PORT=8080
WISP_GATE_KEY=   # paste the output of: openssl rand -hex 16
```

`WISP_GATE_KEY` moves the relay to a private path, `/pipe/<key>/`. Never run
a public site without it. Accounts, Last.fm and sign-in providers stay off
until you set their keys (see "Fracital Accounts" below).

```sh
npm run build
```

The build runs the full protection pipeline and takes a few minutes.

### 3. Run it with PM2

```sh
sudo npm install -g pm2
pm2 start "npx tsx backend.ts" --name fracital
pm2 save
pm2 startup
```

`pm2 startup` prints one `sudo env PATH=...` line. Copy it, run it, then run
`pm2 save` again. Fracital now listens on `http://127.0.0.1:8080` and comes
back after a reboot. `pm2 logs fracital` shows its output.

After a `git pull`, run `npm ci && npm run build && pm2 restart fracital`.

### 4. Put Caddy in front for HTTPS

Caddy gets a Let's Encrypt certificate for your domain by itself, renews it,
and passes WebSockets (the relay) through with no extra settings.

```sh
sudo apt install -y caddy
sudo nano /etc/caddy/Caddyfile
```

Replace the whole file with this, using your own domain:

```caddyfile
fracital.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

```sh
sudo systemctl reload caddy
```

Open `https://fracital.example.com`. The site opens on its study-guide cover;
press Ctrl+E to enter the app.

### Alternative: nginx and certbot

If you already run nginx, use this instead of Caddy. Save it as
`/etc/nginx/sites-available/fracital`:

```nginx
server {
	listen 80;
	server_name fracital.example.com;

	client_max_body_size 100m;

	location / {
		proxy_pass http://127.0.0.1:8080;
		proxy_http_version 1.1;
		proxy_set_header Upgrade $http_upgrade;
		proxy_set_header Connection "upgrade";
		proxy_set_header Host $host;
		proxy_set_header X-Real-IP $remote_addr;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_read_timeout 3600s;
	}
}
```

```sh
sudo apt install -y nginx certbot python3-certbot-nginx
sudo ln -s /etc/nginx/sites-available/fracital /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d fracital.example.com
```

certbot adds the HTTPS server block and renews the certificate on a timer.
The `Upgrade` and `Connection` headers are what let the relay's WebSockets
through; without them the proxy cannot load any site.

## Development

```sh
npm ci
npm run dev
```

`npm start` builds and then runs the production server (`tsx backend.ts`) in
the foreground.

### Fracital Accounts

Accounts (email/password or **Continue with Last.fm**) live on the Fracital server and are stored in Postgres. They sync your settings and, with Last.fm connected, power **Your Library** in the Digital Library: liked songs, recently played, top songs/artists/albums, recommendations, your personal play counts, ♥ likes that sync back to Last.fm, and scrobbling of everything you play. Accounts are managed at `about:account`.

Add to `.env` (see `.env.example` for every option):

```sh
DATABASE_URL=postgres://USER:PASSWORD@HOST:5432/fracital
BETTER_AUTH_SECRET=   # openssl rand -hex 32
BETTER_AUTH_URL=https://your-domain   # production only
LASTFM_API_KEY=your_key
LASTFM_API_SECRET=your_shared_secret
```

Tables are created automatically on first start. Without `DATABASE_URL`, accounts are disabled.

More ways to sign in, each turned on by its env keys in `.env.example`:

- **Google, Discord, GitHub, Microsoft**: set `<PROVIDER>_CLIENT_ID` and `<PROVIDER>_CLIENT_SECRET`. Register `<BETTER_AUTH_URL>/api/auth/callback/<provider>` as the redirect URI with each provider.
- **Passkeys**: always on, but tied to one domain (`PASSKEY_RP_ID`, which defaults to the `BETTER_AUTH_URL` hostname).
- **Terbium Accounts**: set `TERBIUM_AUTH_URL`.
- **Password reset and email verification**: need SMTP (`SMTP_HOST` and related keys).

OAuth and Last.fm sign-in finish on the `BETTER_AUTH_URL` host, so the buttons only appear there. Signed-in users can link or unlink providers and passkeys in `about:account`. Removing the last sign-in method on an account is blocked.

Scrobbles wait in a queue on the device until they're sent. That covers being offline, Last.fm being down, and revoked Last.fm access ("Reconnect" in `about:account`). Loved songs from any public Last.fm profile can be imported into the library without connecting it.

### Last.fm stats

Digital Library artist pages show song play counts and artist listener counts from Last.fm. Get a free API key and shared secret at https://www.last.fm/api/account/create. Without a key, song plays fall back to YouTube view counts and artists show Deezer fan counts.

## Credits

Made with ❤️ by the Fracital Team

&copy; Copyright 2026 Fracital Development

Licensed Under the [AGPL License](./LICENSE)
