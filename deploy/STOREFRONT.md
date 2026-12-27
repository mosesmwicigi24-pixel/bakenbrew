# Deploy the Bake and Brew Caffee storefront

The customer website uses its own approved hostname, Nginx site, and certificate. It connects to the running Cafe Management app on `127.0.0.1:3017` and uses its existing menu, ordering, and Hazel workflows. Staff pages, staff APIs, and the loopback health endpoint return `404` on the customer origin. [Staff Hub deployment](README.md)

## Prepare the customer hostname

- Obtain the café owner's approval of the hostname, menu, prices, stock, allergens, opening hours, address, tax treatment, and pickup rules before opening the site for orders.
- In **Menu & stock**, show approved items on the customer website and hide any sample or counter-only items. In **Café settings**, enter the real pickup address, hours, and any public contact number.
- At the approved hostname, create an A record to the confirmed Café VPS at `72.60.187.67` and leave AAAA unset for this IPv4 rollout. Confirm public port 80 reaches host Nginx for HTTP-01 and port 443 can serve the new certificate.
- Use the trusted Cafe Management checkout in the authenticated VPS shell. The approved Café app must already be healthy, bound to loopback, and using its own PostgreSQL and Redis services. This bootstrap adds the customer edge to that running stack.

## Stage and activate the site

Use the approved hostname in place of the example below. `--check` verifies DNS, the running app, and the Nginx and certificate boundaries. `--http-only` can stage the HTTP-01 path before DNS is ready. `--apply` issues or reuses the exact-host certificate and enables the customer route.

```sh
storefront=shop.example
sudo bash deploy/bootstrap-storefront.sh "$storefront" --check
sudo bash deploy/bootstrap-storefront.sh "$storefront" --apply
```

Supply an operational contact address after `--apply` if Certbot needs one for first-time registration. The bootstrap installs per-host Nginx files and reloads only after `nginx -t` passes. It checks the exact public IPv4 listener after reload and rolls back a newly enabled TLS link if the customer route or staff boundary fails. The HTTP-01 site stays enabled for renewal.

Nginx replaces forwarded address headers with its observed client address. Cafe Management can use the optional exact `CAFE_TRUSTED_PROXY_IP` setting in the deployment environment when the app has a confirmed trusted proxy peer. [Deployment configuration](../README.md)

## Verify storefront and provider routes

- HTTPS `/`, `/api/menu`, and `/payment/return` should return `200`. `/hub`, `/hub.js`, `/api/staff/dashboard`, and `/healthz` should return `404`.
- Use a controlled pickup order to exercise menu prices, stock, checkout, tracking, Hazel, and the same order in the staff queue. Use the separate Hub hostname to sign in and resolve staff actions.
- Configure Paystack sandbox only after verifying the café's test account. Use `https://<storefront-host>/payment/return` for the return URL and `https://<storefront-host>/api/payments/paystack/webhook` for test notifications.
- Use `/api/social/meta/webhook` for signed Meta private-text callbacks and `/api/social/tiktok/inbound` for the café's authenticated TikTok relay. Configure the relevant café account, valid IDs, callback permissions, and secrets separately. The storefront bootstrap installs the edge routes. Provider activation and live payment approval follow their own verification steps. [Provider configuration](../README.md)

## Roll back the customer edge

Unlink only the customer hostname's enabled site files after confirming they point to their dedicated `sites-available` files. Keep the shared café app, its data, and the separate staff vhost in service.

```sh
for scheme in http https; do
    file="cafe-storefront-$storefront-$scheme.conf"
    link="/etc/nginx/sites-enabled/$file"
    target="/etc/nginx/sites-available/$file"
    if sudo test -L "$link" && [ "$(sudo readlink -- "$link")" = "$target" ]; then
        sudo unlink -- "$link"
    fi
done
sudo nginx -t && sudo systemctl reload nginx
```

The dedicated certificate and site files can remain for a later rollout. Leave the HTTP site enabled when you want to withdraw only the customer TLS route while keeping HTTP-01 renewal available.
