#!/usr/bin/env bash
set -euo pipefail
umask 077

vps_ip=72.60.187.67
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
available=/etc/nginx/sites-available
enabled=/etc/nginx/sites-enabled
proof=
staged=
added_site=

fail() { printf '%s\n' "$*" >&2; exit 1; }
cleanup() {
    if [[ -n "$proof" ]]; then rm -f -- "$proof"; fi
    if [[ -n "$staged" ]]; then rm -f -- "$staged"; fi
}
trap cleanup EXIT

if [[ $# -eq 0 || $1 == --help || $1 == -h ]]; then
    printf '%s\n' 'Usage: sudo bash deploy/bootstrap-storefront.sh <storefront-host> [--check | --http-only | --apply [certbot-email]]'
    exit 0
fi
host=${1,,}
mode=${2:---check}
email=${3:-}
[[ "$mode" == --check || "$mode" == --http-only || "$mode" == --apply ]] || fail 'Use --check, --http-only, or --apply.'
[[ $# -le 3 && ( -z "$email" || "$mode" == --apply ) ]] || fail 'Supply the optional Certbot email only with --apply.'
[[ -z "$email" || "$email" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || fail 'Enter a valid Certbot email.'
[[ "$host" =~ ^[a-z0-9.-]+$ && "$host" == *.* && "$host" != .* && "$host" != *. && ${#host} -le 220 ]] ||
    fail 'Use the approved storefront hostname without a scheme, path, or trailing dot.'
IFS=. read -r -a labels <<< "$host"
for label in "${labels[@]}"; do
    [[ "$label" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || fail 'Use a valid storefront DNS hostname.'
done
[[ "${labels[-1]}" =~ [a-z] ]] || fail 'Use the approved storefront hostname rather than an IP address.'
[[ "$host" != bethanyhouse.co.ke && "$host" != www.bethanyhouse.co.ke &&
   "$host" != hub.bethanyhouse.co.ke && "$host" != cafehub.bethanyhouse.co.ke ]] ||
    fail 'Choose a separate customer hostname.'

prefix="cafe-storefront-$host"
acme="/var/www/$prefix-acme"
lineage="/etc/letsencrypt/live/$host"
[[ $EUID -eq 0 ]] || fail 'Run this script with sudo inside the authenticated Café VPS shell.'
for tool in docker nginx certbot systemctl ip dig openssl curl python3 flock; do
    command -v "$tool" >/dev/null || fail "Install or enable $tool before continuing."
done
[[ -d "$available" && ! -L "$available" && -d "$enabled" && ! -L "$enabled" ]] ||
    fail 'The host must use the Nginx sites-available and sites-enabled layout.'
ip -4 -o addr show | awk -v ip="$vps_ip" '{split($4,a,"/"); if(a[1]==ip) matched=1} END{exit !matched}' ||
    fail "This shell does not have the confirmed Café VPS address $vps_ip."
systemctl is-active --quiet nginx && nginx -t >/dev/null 2>&1 || fail 'Host Nginx must be active and pass its configuration test.'

local_docker() {
    env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
        docker --host=unix:///var/run/docker.sock "$@"
}
app=$(local_docker ps -q --filter label=com.docker.compose.project=cafe-management --filter label=com.docker.compose.service=app)
[[ "$app" =~ ^[0-9a-f]{12,64}$ && $(local_docker port "$app" 3000/tcp) == 127.0.0.1:3017 ]] ||
    fail 'Start the approved Cafe Management app with its dedicated loopback binding first.'
[[ $(local_docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' "$app") == "$root" ]] ||
    fail 'The running Cafe Management app belongs to a different checkout.'
curl -q --noproxy '*' --fail --silent --max-time 5 http://127.0.0.1:3017/healthz >/dev/null ||
    fail 'The Cafe Management app health check failed.'

check_dns() {
    local a aaaa
    a=$(dig +time=3 +tries=1 +noall +comments +answer "$host" A) || return 1
    aaaa=$(dig +time=3 +tries=1 +noall +comments +answer "$host" AAAA) || return 1
    [[ "$a" == *'status: NOERROR,'* && "$aaaa" == *'status: NOERROR,'* ]] || return 1
    [[ $(awk '$4 == "A" {print $5}' <<< "$a" | sort -u) == "$vps_ip" ]] || return 1
    [[ -z $(awk '$4 == "AAAA" {print $5}' <<< "$aaaa") ]]
}
if [[ "$mode" != --http-only ]]; then
    check_dns || fail "The storefront must resolve to $vps_ip with no unverified AAAA record. Use --http-only for ACME staging."
fi

render() {
    sed "s/__CAFE_STOREFRONT_HOST__/$host/g" "$root/deploy/nginx/storefront-$1.conf.in"
}

check_site() {
    local target="$available/$prefix-$1.conf" link="$enabled/$prefix-$1.conf"
    [[ -f "$root/deploy/nginx/storefront-$1.conf.in" ]] || fail 'Run from the trusted Cafe Management checkout.'
    if [[ -e "$target" || -L "$target" ]]; then
        [[ -f "$target" && ! -L "$target" ]] && cmp -s "$target" <(render "$1") ||
            fail "Review the existing Nginx site before continuing: $target"
    fi
    if [[ -e "$link" || -L "$link" ]]; then
        [[ -L "$link" && $(readlink -f -- "$link") == "$target" && -f "$target" ]] ||
            fail "The existing Nginx link does not belong to the storefront: $link"
    fi
}

if [[ "$mode" != --check ]]; then
    exec 9<"$root"
    flock -n 9 || fail 'Another Café bootstrap is already running.'
fi
check_site http
check_site https
nginx -T 2>&1 | python3 -c '
import re, shlex, sys
host, prefix = sys.argv[1:]
text = sys.stdin.read()
if any("conflicting server name" in line and host in line for line in text.lower().splitlines()):
    sys.exit(1)
parts = re.split(r"(?m)^# configuration file (.+):\r?$", text)
allowed = {f"/etc/nginx/{directory}/{prefix}-{scheme}.conf" for directory in ("sites-available", "sites-enabled") for scheme in ("http", "https")}
for source, content in zip(parts[1::2], parts[2::2]):
    block = re.sub(r"(?m)#.*$", "", content)
    for match in re.finditer(r"\bserver_name\s+([^;]+);", block):
        if source not in allowed and any(name.lower().rstrip(".") == host for name in shlex.split(match.group(1))):
            sys.exit(1)
' "$host" "$prefix" >/dev/null 2>&1 || fail 'Another Nginx site already claims the storefront hostname or could not be verified.'

check_cert() {
    local found
    found=$(certbot certificates 2>/dev/null) || fail 'The Certbot certificate inventory could not be read.'
    awk -v host="$host" '
      /Certificate Name:/ {name=$NF}
      /Domains:/ {for(i=2;i<=NF;i++) if (($i==host && name!=host) || (name==host && ($i!=host || NF!=2))) conflict=1}
      END {exit conflict}' <<< "$found" || fail 'An unexpected certificate lineage already claims the storefront hostname.'
    if [[ -e "$lineage" || -L "$lineage" || -e "/etc/letsencrypt/renewal/$host.conf" || -L "/etc/letsencrypt/renewal/$host.conf" ]]; then
        [[ -f "$lineage/fullchain.pem" && -f "$lineage/privkey.pem" ]] || fail 'The storefront certificate lineage is incomplete.'
        [[ $(openssl x509 -in "$lineage/fullchain.pem" -noout -ext subjectAltName 2>/dev/null | tr ',' '\n' | sed -n 's/^[[:space:]]*DNS://p') == "$host" ]] ||
            fail 'The existing storefront certificate must cover only the exact hostname.'
        openssl x509 -in "$lineage/fullchain.pem" -noout -checkend 0 >/dev/null 2>&1 || fail 'Renew the expired storefront certificate first.'
    fi
}
check_cert

if [[ "$mode" == --check ]]; then
    printf 'Storefront preflight passed for %s.\n' "$host"
    exit 0
fi

rollback_added_site() {
    local target="$available/$prefix-$1.conf" link="$enabled/$prefix-$1.conf"
    if [[ "$added_site" == "$1" && -L "$link" && $(readlink -- "$link") == "$target" ]]; then
        unlink -- "$link"
        nginx -t >/dev/null 2>&1 && systemctl reload nginx >/dev/null 2>&1 || return 1
    fi
}

activate_site() {
    local target="$available/$prefix-$1.conf" link="$enabled/$prefix-$1.conf"
    added_site=
    check_site "$1"
    if [[ ! -e "$target" ]]; then
        staged=$(mktemp "$available/.cafe-storefront-stage.XXXXXX")
        render "$1" > "$staged"
        chmod 0644 "$staged"
        ln -T -- "$staged" "$target" || fail "The site file appeared during setup: $target"
        rm -f -- "$staged"
        staged=
    fi
    if [[ ! -L "$link" ]]; then
        ln -sT -- "$target" "$link" || fail "The site link appeared during setup: $link"
        added_site=$1
    fi
    if ! nginx -t >/dev/null 2>&1 || ! systemctl reload nginx >/dev/null 2>&1; then
        rollback_added_site "$1" || fail 'The site reload and rollback reload failed. Check host Nginx.'
        fail 'Host Nginx did not validate or reload. The newly enabled storefront link was rolled back.'
    fi
}

wait_for_response() {
    local expected=$1 response attempt
    shift
    for ((attempt = 1; attempt <= 6; attempt++)); do
        if response=$("$@") && [[ "$response" == "$expected" ]]; then return 0; fi
        if ((attempt < 6)); then sleep 1; fi
    done
    return 1
}

for directory in "$acme" "$acme/.well-known" "$acme/.well-known/acme-challenge"; do
    [[ ! -L "$directory" && ( ! -e "$directory" || -d "$directory" ) ]] || fail 'The storefront challenge webroot has an unexpected path.'
done
install -d -m 0755 "$acme/.well-known/acme-challenge"
activate_site http
proof=$(mktemp "$acme/.well-known/acme-challenge/cafe-storefront-probe.XXXXXX")
printf '%s' cafe-storefront-ok > "$proof"
chmod 0644 "$proof"
if ! wait_for_response cafe-storefront-ok curl -q --noproxy '*' --fail --silent --max-time 4 \
    --resolve "$host:80:$vps_ip" "http://$host/.well-known/acme-challenge/${proof##*/}"; then
    rollback_added_site http || fail 'The HTTP-01 proof and rollback reload failed. Check host Nginx.'
    fail 'The HTTP-01 challenge did not serve its proof on the public VPS listener.'
fi
rm -f -- "$proof"
proof=
if [[ "$mode" == --http-only ]]; then
    printf 'Storefront HTTP-01 is ready at %s. Run --apply after DNS and café launch details are confirmed.\n' "$host"
    exit 0
fi

check_dns || fail 'DNS changed during setup. The storefront HTTP-01 site is ready.'
check_cert
if [[ ! -f "$lineage/fullchain.pem" ]]; then
    certbot_args=(certonly --non-interactive --agree-tos --webroot --webroot-path "$acme" --cert-name "$host" -d "$host"
        --deploy-hook 'nginx -t && systemctl reload nginx')
    if [[ -n "$email" ]]; then certbot_args+=(--email "$email"); fi
    certbot "${certbot_args[@]}" >/dev/null 2>&1 ||
        fail 'Certbot did not issue the storefront certificate. Review its log or supply the operational email if required.'
    check_cert
fi
[[ -f "$lineage/fullchain.pem" && -f "$lineage/privkey.pem" ]] || fail 'The expected storefront certificate files are unavailable.'
activate_site https
https=(curl -q --noproxy '*' --silent --max-time 4 --resolve "$host:443:$vps_ip" -o /dev/null -w '%{http_code}')
if ! wait_for_response 200 "${https[@]}" "https://$host/" ||
    [[ $("${https[@]}" "https://$host/api/menu") != 200 || $("${https[@]}" "https://$host/hub") != 404 ||
       $("${https[@]}" "https://$host/api/staff/dashboard") != 404 || $("${https[@]}" "https://$host/healthz") != 404 ]]; then
    rollback_added_site https || fail 'The storefront HTTPS boundary check and rollback reload failed. Check host Nginx.'
    fail 'The storefront trusted-HTTPS boundary check failed. The newly enabled TLS link was rolled back.'
fi
printf 'Bake and Brew Caffee storefront is ready at https://%s/\n' "$host"
