#!/usr/bin/env bash
set -euo pipefail
umask 077

host=cafehub.bethanyhouse.co.ke
vps_ip=72.60.187.67
port=3017
project=cafe-management
acme=/var/www/cafehub-acme
available=/etc/nginx/sites-available
enabled=/etc/nginx/sites-enabled
lineage="/etc/letsencrypt/live/$host"
mode=${1:---check}
email=${2:-}
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
env_file="$root/.env"
proof=
staged=

say() { printf '%s\n' "$*"; }
fail() { printf '%s\n' "$*" >&2; exit 1; }
cleanup() {
    if [[ -n "$proof" ]]; then rm -f -- "$proof"; fi
    if [[ -n "$staged" ]]; then rm -f -- "$staged"; fi
}
trap cleanup EXIT

if [[ "$mode" == --help || "$mode" == -h ]]; then
    say 'Usage: sudo bash deploy/bootstrap-cafehub.sh [--check | --http-only | --apply [certbot-email]]'
    exit 0
fi
[[ "$mode" == --check || "$mode" == --http-only || "$mode" == --apply ]] || fail 'Use --check, --http-only, or --apply.'
[[ $# -le 2 && ( -z "$email" || "$mode" == --apply ) ]] || fail 'Supply the optional Certbot email only with --apply.'
[[ -z "$email" || "$email" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || fail 'Enter a valid Certbot email.'
[[ $EUID -eq 0 ]] || fail 'Run this script with sudo in the authenticated Café VPS shell.'
for tool in docker nginx certbot systemctl ip ss dig openssl curl python3 flock stat; do
    command -v "$tool" >/dev/null || fail "Install or enable $tool before continuing."
done
[[ -f "$root/compose.yaml" && -f "$root/deploy/nginx/cafehub-http.conf" && -f "$root/deploy/nginx/cafehub-https.conf" ]] ||
    fail 'Run from the trusted Cafe Management checkout with its Compose and Nginx files.'
[[ -d "$available" && ! -L "$available" && -d "$enabled" && ! -L "$enabled" ]] ||
    fail 'This bootstrap requires the host Nginx sites-available and sites-enabled layout.'
ip -4 -o addr show | awk -v ip="$vps_ip" '{split($4,a,"/"); if(a[1]==ip) matched=1} END{exit !matched}' ||
    fail "This shell does not have the confirmed Café VPS address $vps_ip on a local interface."

local_docker() {
    env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
        docker --host=unix:///var/run/docker.sock "$@"
}
compose() (
    unset STAFF_PASSWORD SECURE_COOKIES COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_ENV_FILES
    for variable in ${!CAFE_@}; do unset "$variable"; done
    local_docker compose --project-directory "$root" --env-file "$env_file" -p "$project" -f "$root/compose.yaml" "$@"
)
local_docker info >/dev/null 2>&1 || fail 'The local VPS Docker daemon is unavailable.'
local_docker compose version >/dev/null 2>&1 || fail 'Docker Compose v2 is unavailable.'
certbot --version >/dev/null 2>&1 || fail 'Certbot is unavailable.'
systemctl is-active --quiet nginx && nginx -t >/dev/null 2>&1 || fail 'The existing host Nginx must be active and pass its configuration test.'

check_dns() {
    local a aaaa
    a=$(dig +time=3 +tries=1 +noall +comments +answer "$host" A) || return 1
    aaaa=$(dig +time=3 +tries=1 +noall +comments +answer "$host" AAAA) || return 1
    [[ "$a" == *'status: NOERROR,'* && "$aaaa" == *'status: NOERROR,'* ]] || return 1
    [[ $(awk -v name="$host." 'tolower($1)==name && $4=="A" {print $5}' <<< "$a" | sort -u) == "$vps_ip" ]] || return 1
    [[ -z $(awk '$4=="AAAA" {print $5}' <<< "$aaaa") ]]
}
if [[ "$mode" != --http-only ]]; then
    check_dns || fail "DNS must resolve $host directly to $vps_ip, with no unverified AAAA record. Use --http-only to stage locally."
fi

check_site_paths() {
    local file=$1 target="$available/$1" link="$enabled/$1"
    if [[ -e "$target" || -L "$target" ]]; then
        [[ -f "$target" && ! -L "$target" ]] && cmp -s "$root/deploy/nginx/$file" "$target" ||
            fail "The existing $target differs from the Cafe Management site file. Review it before continuing."
    fi
    if [[ -e "$link" || -L "$link" ]]; then
        [[ -L "$link" && $(readlink -f -- "$link") == "$target" && -f "$target" ]] ||
            fail "The existing $link does not point to the verified Cafe Management site."
    fi
}
check_site_paths cafehub-http.conf
check_site_paths cafehub-https.conf
nginx -T 2>&1 | python3 -c '
import re, shlex, sys
text = sys.stdin.read()
if any("conflicting server name" in line and "cafehub.bethanyhouse.co.ke" in line for line in text.lower().splitlines()):
    sys.exit(1)
parts = re.split(r"(?m)^# configuration file (.+):\r?$", text)
allowed = {f"/etc/nginx/{directory}/cafehub-{scheme}.conf" for directory in ("sites-available", "sites-enabled") for scheme in ("http", "https")}
for source, content in zip(parts[1::2], parts[2::2]):
    block = re.sub(r"(?m)#.*$", "", content)
    for match in re.finditer(r"\bserver_name\s+([^;]+);", block):
        for name in shlex.split(match.group(1)):
            if name.lower().rstrip(".") == "cafehub.bethanyhouse.co.ke" and source not in allowed:
                sys.exit(1)
' >/dev/null 2>&1 || fail 'An existing Nginx site already claims the Café hostname or could not be verified.'

known_app=
containers=$(local_docker ps -aq --filter "label=com.docker.compose.project=$project")
for container in $containers; do
    labels=$(local_docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}|{{ index .Config.Labels "com.docker.compose.service" }}' "$container")
    case "$labels" in
        "$root|app") [[ -z "$known_app" ]] || fail 'Multiple Cafe Management app containers claim this project.'; known_app=$container ;;
        "$root|db"|"$root|redis") ;;
        *) fail 'Another checkout or an unknown service owns the cafe-management Compose project.' ;;
    esac
done
published=$(local_docker ps --format '{{.ID}}|{{.Ports}}')
while IFS='|' read -r container published_ports; do
    if [[ "$published_ports" == *":$port->"* ]]; then
        [[ "$container" == "$known_app" && "$published_ports" == "127.0.0.1:$port->3000/tcp" ]] ||
            fail "An unrelated or non-loopback Docker binding owns port $port."
    fi
done <<< "$published"
listeners=$(ss -H -ltn "sport = :$port" | awk '{print $4}')
if [[ -n "$listeners" ]]; then
    [[ -n "$known_app" && "$listeners" == "127.0.0.1:$port" ]] || fail "An unknown listener owns host port $port."
    [[ $(local_docker port "$known_app" 3000/tcp 2>/dev/null) == "127.0.0.1:$port" ]] || fail "Port $port is not bound by the expected café app."
fi
volumes=$(local_docker volume ls -q)
for suffix in cafe-postgres-data cafe-redis-data; do
    volume="${project}_$suffix"
    if grep -Fxq "$volume" <<< "$volumes"; then
        owner=$(local_docker volume inspect --format '{{ index .Labels "com.docker.compose.project" }}|{{ index .Labels "com.docker.compose.volume" }}' "$volume")
        [[ "$owner" == "$project|$suffix" ]] || fail "An unrelated volume already uses $volume."
    fi
done
networks=$(local_docker network ls --format '{{.Name}}')
if grep -Fxq "${project}_default" <<< "$networks"; then
    owner=$(local_docker network inspect --format '{{ index .Labels "com.docker.compose.project" }}|{{ index .Labels "com.docker.compose.network" }}' "${project}_default")
    [[ "$owner" == "$project|default" ]] || fail 'An unrelated network already uses the café Compose network name.'
fi

check_env() {
    [[ -f "$env_file" && ! -L "$env_file" && $(stat -c '%a' -- "$env_file") == 600 ]] ||
        fail 'The existing Cafe Management .env must be a regular file with mode 0600.'
    compose config --format json 2>/dev/null | python3 -c '
import json, sys
services = json.load(sys.stdin)["services"]
app = services["app"]
ports = app.get("ports", [])
valid = (set(services) == {"app", "db", "redis"} and len(ports) == 1 and ports[0].get("host_ip") == "127.0.0.1"
    and str(ports[0].get("published")) == "3017" and str(ports[0].get("target")) == "3000"
    and ports[0].get("protocol", "tcp") == "tcp" and app["environment"].get("SECURE_COOKIES") == "1"
    and all(not service.get("network_mode") for service in services.values())
    and all(not services[name].get("ports") for name in ("db", "redis")))
sys.exit(0 if valid else 1)
' >/dev/null 2>&1 || fail 'The Café .env and Compose must use 127.0.0.1:3017, SECURE_COOKIES=1, and private database services.'
}
if [[ -e "$env_file" || -L "$env_file" ]]; then check_env; fi

check_cert() {
    local found
    found=$(certbot certificates 2>/dev/null) || fail 'Certbot certificate inventory could not be read.'
    awk -v host="$host" '
      /Certificate Name:/ {name=$NF}
      /Domains:/ {for(i=2;i<=NF;i++) if (($i==host && name!=host) || (name==host && ($i!=host || NF!=2))) conflict=1}
      END {exit conflict}' <<< "$found" || fail 'An unexpected Certbot lineage already contains the Café hostname.'
    if [[ -e "$lineage" || -L "$lineage" || -e "/etc/letsencrypt/renewal/$host.conf" || -L "/etc/letsencrypt/renewal/$host.conf" ]]; then
        [[ -f "$lineage/fullchain.pem" && -f "$lineage/privkey.pem" ]] || fail 'The dedicated Café certificate lineage is incomplete.'
        [[ $(openssl x509 -in "$lineage/fullchain.pem" -noout -ext subjectAltName 2>/dev/null | tr ',' '\n' | sed -n 's/^[[:space:]]*DNS://p') == "$host" ]] ||
            fail 'The existing certificate must cover only the exact Café hostname.'
        openssl x509 -in "$lineage/fullchain.pem" -noout -checkend 0 >/dev/null 2>&1 || fail 'Renew the expired dedicated Café certificate before using this bootstrap.'
    fi
}
check_cert

if [[ "$mode" == --check ]]; then
    say 'Read-only Café preflight passed. Existing services and files were left in place.'
    exit 0
fi
exec 9<"$root"
flock -n 9 || fail 'Another Café bootstrap is already running.'

if [[ ! -e "$env_file" && ! -L "$env_file" ]]; then
    staged=$(mktemp "$root/.env.bootstrap.XXXXXX")
    pg_password=$(openssl rand -hex 32)
    redis_password=$(openssl rand -hex 32)
    staff_password=$(openssl rand -hex 32)
    printf '%s\n' 'CAFE_BIND=127.0.0.1' 'CAFE_PORT=3017' 'SECURE_COOKIES=1' \
        "CAFE_POSTGRES_PASSWORD=$pg_password" "CAFE_REDIS_PASSWORD=$redis_password" "STAFF_PASSWORD=$staff_password" > "$staged"
    ln -T -- "$staged" "$env_file" || fail 'The Café .env appeared during setup and was left in place.'
    rm -f -- "$staged"
    staged=
    unset pg_password redis_password staff_password
    say 'Created the private Cafe Management .env. Retrieve the bootstrap password securely on the VPS.'
fi
check_env
compose up --build -d --wait >/dev/null 2>&1 || fail 'The Cafe Management Compose stack could not start. Inspect only its local services.'
[[ $(compose port app 3000 2>/dev/null) == "127.0.0.1:$port" ]] || fail 'The café app did not publish the expected loopback port.'
curl --noproxy '*' --fail --silent --max-time 8 "http://127.0.0.1:$port/healthz" >/dev/null || fail 'The local café health check failed.'

activate_site() {
    local file=$1 target="$available/$1" link="$enabled/$1" added=0
    check_site_paths "$file"
    if [[ ! -e "$target" ]]; then
        staged=$(mktemp "$available/.cafehub-stage.XXXXXX")
        install -m 0644 -- "$root/deploy/nginx/$file" "$staged"
        ln -T -- "$staged" "$target" || fail "The $target site appeared during setup and was left in place."
        rm -f -- "$staged"
        staged=
    fi
    if [[ ! -L "$link" ]]; then
        ln -sT -- "$target" "$link" || fail "The $link site appeared during setup and was left in place."
        added=1
    fi
    if ! nginx -t >/dev/null 2>&1 || ! systemctl reload nginx >/dev/null 2>&1; then
        if [[ "$added" == 1 && -L "$link" && $(readlink -- "$link") == "$target" ]]; then
            unlink -- "$link"
            if nginx -t >/dev/null 2>&1; then systemctl reload nginx >/dev/null 2>&1 || true; fi
        fi
        fail 'Nginx validation or reload failed. Only the newly created link for this stage was rolled back.'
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
    [[ ! -L "$directory" && ( ! -e "$directory" || -d "$directory" ) ]] || fail 'The Café challenge webroot has an unexpected path.'
done
install -d -m 0755 "$acme/.well-known/acme-challenge"
activate_site cafehub-http.conf
proof=$(mktemp "$acme/.well-known/acme-challenge/cafehub-probe.XXXXXX")
printf '%s' cafehub-ok > "$proof"
chmod 0644 "$proof"
# Check the address that public traffic reaches. Other local addresses can use
# a different Nginx virtual host, and reload returns before new workers take over.
wait_for_response cafehub-ok curl -q --noproxy '*' --fail --silent --max-time 4 \
    --resolve "$host:80:$vps_ip" "http://$host/.well-known/acme-challenge/${proof##*/}" ||
    fail "The HTTP-01 challenge at $vps_ip did not return its proof after Nginx reload. Check the café site's listen address and webroot permissions."
rm -f -- "$proof"
proof=
if [[ "$mode" == --http-only ]]; then
    say 'The Café app and HTTP-01 site are ready locally. Run --apply after DNS resolves to the confirmed VPS.'
    exit 0
fi

check_dns || fail 'DNS changed during bootstrap. The HTTP-01 site is ready, and certificate issuance was skipped.'
check_cert
if [[ ! -f "$lineage/fullchain.pem" ]]; then
    certbot_args=(certonly --non-interactive --agree-tos --webroot --webroot-path "$acme" --cert-name "$host" -d "$host"
        --deploy-hook 'nginx -t && systemctl reload nginx')
    if [[ -n "$email" ]]; then certbot_args+=(--email "$email"); fi
    certbot "${certbot_args[@]}" >/dev/null 2>&1 || fail 'Certbot could not issue the Café certificate. If its first registration needs contact details, rerun --apply with your Certbot email.'
    check_cert
fi
[[ -f "$lineage/fullchain.pem" && -f "$lineage/privkey.pem" ]] || fail 'The expected Café TLS files are unavailable.'
activate_site cafehub-https.conf
https=(curl -q --noproxy '*' --silent --max-time 4 --resolve "$host:443:$vps_ip" -o /dev/null -w '%{http_code}')
wait_for_response 200 "${https[@]}" "https://$host/hub" ||
    fail "The Hub did not return 200 with trusted HTTPS at $vps_ip after Nginx reload."
[[ $("${https[@]}" "https://$host/api/staff/dashboard") == 401 &&
   $("${https[@]}" "https://$host/api/menu") == 404 ]] || fail 'The trusted-HTTPS Hub access checks failed.'
say "Bake and Brew Hub is ready at https://$host/hub"
