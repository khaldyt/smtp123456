# Postbox

A minimal, receive-only SMTP email platform built with Node.js, Express, `smtp-server`, `mailparser`, and vanilla HTML/CSS/JS. All configuration, domain records, mailboxes, and raw `.eml` messages are stored directly on the local filesystem without any external database.

## Features

- **Receive-only SMTP server** (`server/smtp-server.js`) listening on TCP port `25` with opportunistic `STARTTLS`, recipient domain and mailbox validation, message size limits, duplicate detection, and atomic `.eml` storage.
- **Domain management** with DNS TXT ownership verification and MX routing checks before mail reception is enabled.
- **Mailbox management** that automatically creates `storage/mailboxes/<address>/messages/` directories on disk.
- **Minimal web interface** (`public/`) with two views: **Domains** and **Inbox**, protected by administrator authentication (HTTP Basic Auth and in-memory bearer session tokens).

## Project Structure

```
server/
  api.js              # Express REST API and static web server
  smtp-server.js      # Independent SMTP receiving server
  mail-receiver.js    # Recipient validation and atomic stream writer
  domain-manager.js   # Domain CRUD and DNS TXT/MX verification
  mailbox-manager.js  # Mailbox CRUD and directory creation
  message-manager.js  # Atomic .eml storage, MIME parsing, sanitization
public/
  index.html
  css/style.css
  js/app.js
storage/
  domains.json
  mailboxes.json
  mailboxes/
config/
  config.json
.env.example
README.md
```

## Configuration

Copy `.env.example` to `.env` and adjust as needed:

```bash
cp .env.example .env
```

Key environment variables:

- `PORT` — Web interface port (default `3000`).
- `ADMIN_USERNAME` — Administrator username (default `admin`).
- `ADMIN_PASSWORD` — Administrator password. If omitted on first launch, the web UI displays a one-time setup form to claim an admin password (stored as a salted `scrypt` hash in `storage/auth.json`). Setting `ADMIN_PASSWORD` in the environment always overrides the stored hash.
- `SMTP_PORT` — SMTP receiving port (default `25`).
- `MAIL_HOSTNAME` — Public MX hostname pointing to this server (for example, `mail.yourdomain.com`).
- `MAX_MESSAGE_SIZE` — Maximum message size in bytes (default `26214400`, 25 MB).
- `TLS_KEY_PATH` / `TLS_CERT_PATH` — Paths to TLS private key and certificate for `STARTTLS`.

## Local Development

```bash
npm install
npm start          # Starts the web server & API on http://localhost:3000
npm run smtp       # Starts the SMTP receiving server independently
```

To test the SMTP server locally without root privileges, pass a non-privileged port:

```bash
SMTP_PORT=2525 npm run smtp
```

Note that external internet mail servers always deliver to **TCP port 25**.

## Production Deployment (Linux VPS)

### 1. Install Node.js (v20 LTS or newer)

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v
```

### 2. Install Application Dependencies

```bash
git clone <your-repo-url> /opt/postbox
cd /opt/postbox
npm ci --omit=dev
cp .env.example .env
```

Edit `.env` to set `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `MAIL_HOSTNAME`, `SMTP_PORT=25`, and TLS paths.

### 3. Configure Public Hostname and Reverse DNS

Set your server hostname to match `MAIL_HOSTNAME`:

```bash
sudo hostnamectl set-hostname mail.yourdomain.com
```

In your VPS provider panel, create a **PTR (reverse DNS)** record pointing your server's public IP address back to `mail.yourdomain.com`.

### 4. Configure DNS Records

Create an `A` (and optional `AAAA`) record for your mail server hostname:

| Type | Host | Value |
|------|------|-------|
| `A` | `mail` | `<your-vps-public-ip>` |

For each domain you connect in the Postbox web interface, add the two records shown in the **DNS records** panel:

1. **TXT ownership record**: Host `_mailverify`, Value `<generated-token>` (required to enable reception).
2. **MX routing record**: Host `@`, Priority `10`, Value `mail.yourdomain.com`.

Once propagated, click **Verify** in the **Domains** page.

### 5. Configure TLS Certificates (STARTTLS)

Install Certbot and obtain a certificate for `MAIL_HOSTNAME`:

```bash
sudo apt-get install -y certbot
sudo certbot certonly --standalone -d mail.yourdomain.com
```

Set the certificate paths in `.env`:

```env
TLS_KEY_PATH=/etc/letsencrypt/live/mail.yourdomain.com/privkey.pem
TLS_CERT_PATH=/etc/letsencrypt/live/mail.yourdomain.com/fullchain.pem
```

Schedule automatic certificate renewal and reload the SMTP server afterward.

### 6. Open Firewall Ports

Ensure inbound **TCP port 25** is open on both your VPS firewall and cloud provider security group:

```bash
sudo ufw allow 25/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
```

Keep the web server (`PORT=3000`) behind a TLS reverse proxy (Caddy or Nginx) rather than exposing port `3000` publicly over plain HTTP.

### 7. Allow Node.js to Bind Port 25 Without Running as Root

```bash
sudo setcap 'cap_net_bind_service=+ep' "$(command -v node)"
```

### 8. Run Both Services Continuously

#### Option A: PM2

```bash
sudo npm install -g pm2
pm2 start server/api.js --name postbox-web
pm2 start server/smtp-server.js --name postbox-smtp
pm2 save
pm2 startup
```

#### Option B: systemd

Create `/etc/systemd/system/postbox-web.service`:

```ini
[Unit]
Description=Postbox Web Interface
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/postbox
EnvironmentFile=/opt/postbox/.env
ExecStart=/usr/bin/node server/api.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Create `/etc/systemd/system/postbox-smtp.service`:

```ini
[Unit]
Description=Postbox SMTP Receiver
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/postbox
EnvironmentFile=/opt/postbox/.env
ExecStart=/usr/bin/node server/smtp-server.js
Restart=always
RestartSec=3
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
```

Enable and start both services:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now postbox-web postbox-smtp
```

## Storage Format

```
storage/
  domains.json
  mailboxes.json
  mailboxes/
    support@example.com/
      index.json
      messages/
        <message-id>.eml
```

Back up `storage/` regularly to preserve your domains, mailboxes, and raw `.eml` files.

## Security Notes

- The platform is strictly **receive-only** with SMTP `AUTH` disabled and no outbound mail transport.
- All administrative API routes require HTTP Basic Authentication or a valid signed session token.
- Incoming HTML email is sanitized server-side and rendered inside an isolated `<iframe sandbox="">` with a strict Content Security Policy.
- All message and attachment paths are validated to remain confined inside `storage/mailboxes/`.
- Filesystem paths are never returned in API responses.
