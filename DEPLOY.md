# Deploying Connect My Service POS

This guide assumes one Linux server (a VPS, e.g. Ubuntu 22.04/24.04) running MySQL, the API and the
web app, behind nginx with HTTPS. Two subdomains are used: `pos.example.com` (web app) and
`api.example.com` (API). Replace them with yours.

## 1. Install the basics

```
sudo apt update && sudo apt install -y nginx mysql-server certbot python3-certbot-nginx
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt install -y nodejs
sudo npm install -g pm2
```

## 2. Database

```
sudo mysql
CREATE DATABASE alfabethpos CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'alfabeth'@'localhost' IDENTIFIED BY '<a long random password>';
GRANT ALL PRIVILEGES ON alfabethpos.* TO 'alfabeth'@'localhost';
```

Moving existing data: on the old machine run `node scripts/backup-db.js`, copy the `.sql.gz` file over and
load it with `gunzip -c file.sql.gz | mysql -u alfabeth -p alfabethpos`.
A brand-new database: load `install/tables.sql`.

Then, from the `server` folder, bring the schema up to date (each script is safe to run again):

```
node install/migrate-shops.js
node install/migrate-phase2.js
node install/migrate-phase3.js
node install/migrate-phase4.js
node install/migrate-phase5.js
node install/migrate-phase6.js
node install/migrate-phase7.js
node install/migrate-phase8.js
node install/migrate-phase9.js
node install/migrate-phase10.js
node install/migrate-phase11.js
```

## 3. API

```
cd /var/www/alfabeth/server
npm ci --omit=dev
cp .env-sample .env   # then fill it in
```

Required in `.env` on a live server (the API refuses to start without them):

| Setting | Value |
|---|---|
| `NODE_ENV` | `production` |
| `APP_PORT` | `3001` |
| `DB_HOST`, `DB_USER`, `DB_PASS`, `DB_NAME` | the database above |
| `APP_URL` | `https://pos.example.com` |
| `CORS_ORIGIN` | `https://pos.example.com` |
| `APP_SECRET` | the **same** value as your current server, or saved PayMongo keys stop working. New install: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `TRUST_PROXY` | `1` (behind nginx) |

Also set `SMTP_*` and `MAIL_FROM` so emails are really sent (password resets need this), and
`PLATFORM_PAYMONGO_SECRET` / `PLATFORM_CONTACT_EMAIL` for plan payments.

Start it and make PM2 start it after reboots:

```
pm2 start ecosystem.config.js
pm2 save && pm2 startup
curl http://127.0.0.1:3001/health     # {"ok":true}
```

Make yourself platform admin: `node install/make-admin.js <your username>`.

## 4. Web app

Build it with the API address baked in (on the server or your PC):

```
cd store-pos
echo 'VITE_API_URL="https://api.example.com"' > .env.production.local
npm ci && npm run build
```

Copy `store-pos/dist` to `/var/www/alfabeth/store-pos/dist`.

## 5. nginx and HTTPS

```
sudo cp server/deploy/nginx.conf.example /etc/nginx/sites-available/alfabeth   # edit the domains
sudo ln -s /etc/nginx/sites-available/alfabeth /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d pos.example.com -d api.example.com
```

## 6. PayMongo webhooks (optional, makes payments confirm faster)

In each PayMongo dashboard (yours for plans, and shop owners' for their orders) add a webhook:
URL `https://api.example.com/webhooks/paymongo`, event `checkout_session.payment.paid`.
Without it, payments still confirm when the customer returns to the site, or within 5 minutes.

## 7. Daily backups

```
crontab -e
# every day at 02:30
30 2 * * * cd /var/www/alfabeth/server && /usr/bin/node scripts/backup-db.js >> backups/backup.log 2>&1
```

Backups older than `BACKUP_KEEP_DAYS` (default 14) are deleted. Copy them off the server too
(e.g. `rclone` to Google Drive or S3): a backup on the same disk doesn't survive losing the server.
Test a restore now and then into a scratch database.

Product photos are files, not database rows: they live in `server/uploads/products` (or `UPLOAD_DIR/products`
if you set `UPLOAD_DIR` in `.env`). Copy that folder off the server along with the database backups.

On Windows, use Task Scheduler with `node scripts\backup-db.js` and set `MYSQLDUMP_PATH` to
`C:\Program Files\MySQL\MySQL Server 8.0\bin\mysqldump.exe`.

## Updating

```
cd /var/www/alfabeth/server && git pull && npm ci --omit=dev
node scripts/backup-db.js          # always before a migration
node install/migrate-phase9.js     # or whichever new migration the release notes mention
pm2 reload alfabeth-api
```

Then rebuild and copy the web app (step 4).
