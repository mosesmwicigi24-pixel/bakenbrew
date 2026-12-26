# Deploy the Bake and Brew Hub

`cafehub.bethanyhouse.co.ke` is the staff origin. Its root redirects to `/hub`. Nginx serves the Hub pages and their assets and forwards `/api/staff/` to the café app on loopback. The storefront, public ordering, payment return, and provider webhooks have no route on this host. The Hub hides its Café website links on this hostname.

The customer website uses a separately approved hostname and a dedicated Nginx site. [Deploy the storefront](STOREFRONT.md)

## Optional bootstrap command

Run this from the trusted Cafe Management checkout **inside the authenticated VPS shell** on the confirmed address `72.60.187.67`.

```sh
sudo bash deploy/bootstrap-cafehub.sh --apply
```

On a first Certbot registration, pass your chosen contact address after `--apply`. Run `--check` for a read-only preflight. Run `--http-only` to start the dedicated café stack and enable the local ACME challenge while the A record propagates, then rerun `--apply` to issue the certificate. Certificate issuance requires the exact A record and no unverified AAAA record.

The bootstrap creates the café `.env` with new credentials and mode `0600` when the file is missing. An existing `.env` must already use the private binding and Secure cookies below. It checks for conflicting ports, Docker project ownership, site paths, and certificate lineages. It checks HTTP-01 and HTTPS against the confirmed VPS address and gives Nginx time to activate each site after reload. It preserves the working HTTP challenge stage if certificate issuance or TLS setup fails. Use the manual steps below if your existing server layout differs.

## Check the VPS before installation

- In the authoritative `bethanyhouse.co.ke` DNS zone, add an A record named `cafehub` pointing to the confirmed Café VPS address. Use a 300-second TTL if the DNS editor permits it.
- Confirm the exact DNS record points to this VPS and that ports 80 and 443 can reach the existing host Nginx. Check any advertised AAAA record as well.
- Review the active Nginx site list and `sudo certbot certificates` for `cafehub.bethanyhouse.co.ke` before creating a site or certificate. Keep the existing default sites and other named virtual hosts in place. Both supplied files use the target name without `default_server`.
- Use `sudo ss -ltnp 'sport = :3017'` to confirm port 3017 is free or belongs to Cafe Management. If you choose another free loopback port, update `CAFE_PORT` and each upstream in [the TLS site](nginx/cafehub-https.conf).
- Run Compose from the separate Cafe Management checkout. Set `CAFE_BIND=127.0.0.1`, `CAFE_PORT=3017`, and `SECURE_COOKIES=1` in its `.env` alongside its own database, Redis, and staff credentials. Keep the `cafe-management` project name so it keeps its own network and volumes. Configure provider credentials separately when their endpoints are ready.

```sh
docker compose -p cafe-management up --build -d --wait
curl --fail http://127.0.0.1:3017/healthz
```

Nginx overwrites forwarded client address headers with its observed client address. Configure the optional `CAFE_TRUSTED_PROXY_IP` with the exact app-side address of a verified Nginx proxy so the app can rate-limit individual clients. Without this setting, the app keys rate limits by the directly connected peer. [Configure a trusted proxy](../README.md)

## Issue the Hub certificate

Install [the HTTP site](nginx/cafehub-http.conf) first. The commands use the Debian-style `sites-available` and `sites-enabled` layout. If the existing Nginx host uses a different include directory, use the active layout. Leave any occupied configuration path for review before replacing it.

```sh
sudo install -d -m 0755 /var/www/cafehub-acme/.well-known/acme-challenge
sudo install -m 0644 deploy/nginx/cafehub-http.conf /etc/nginx/sites-available/cafehub-http.conf
sudo ln -s /etc/nginx/sites-available/cafehub-http.conf /etc/nginx/sites-enabled/cafehub-http.conf
sudo nginx -t && sudo systemctl reload nginx
```

Check the HTTP challenge path before issuing the certificate. An absent challenge returns `404`. Ordinary HTTP traffic redirects to HTTPS while the certificate is being issued. If an existing valid certificate for this exact name already uses a different lineage, use its actual certificate paths in the TLS file.

```sh
sudo certbot certonly --webroot --webroot-path /var/www/cafehub-acme \
  --cert-name cafehub.bethanyhouse.co.ke -d cafehub.bethanyhouse.co.ke \
  --deploy-hook 'nginx -t && systemctl reload nginx'
```

After confirming the certificate and key paths exist, enable [the TLS site](nginx/cafehub-https.conf). Keep the HTTP site enabled for future HTTP-01 renewal.

```sh
sudo install -m 0644 deploy/nginx/cafehub-https.conf /etc/nginx/sites-available/cafehub-https.conf
sudo ln -s /etc/nginx/sites-available/cafehub-https.conf /etc/nginx/sites-enabled/cafehub-https.conf
sudo nginx -t && sudo systemctl reload nginx
sudo certbot renew --cert-name cafehub.bethanyhouse.co.ke --dry-run
```

## Verify the boundary

- Confirm HTTPS `/` returns `302` to `/hub`. Confirm `/hub`, `/hub/settings`, `/hub/staff`, `/hub/inbox`, `/hub/reports`, and `/hub.css` return `200`.
- Confirm an unsigned-in request to `/api/staff/dashboard` returns `401`. Sign in with a named staff account and confirm its session cookie has `Secure` and `HttpOnly` and the Hub can fetch its dashboard.
- Confirm `/site.js`, `/api/menu`, `/payment/return`, `/api/payments/paystack/webhook`, and `/api/social/meta/webhook` return `404` through this origin. The loopback health check remains available locally.
- For rollback, unlink only the newly enabled Café site links and validate Nginx with `sudo nginx -t` before reloading. Existing site files and café database and Redis volumes can stay in place.
