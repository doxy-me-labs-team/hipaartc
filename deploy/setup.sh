#!/usr/bin/env bash
# One-shot setup on a fresh Ubuntu 22.04/24.04 VM. Run as root from the repo root.
set -euo pipefail
if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | sh; fi
if command -v ufw >/dev/null; then
  ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp
  ufw allow 3478/tcp; ufw allow 3478/udp; ufw allow 49152:65535/udp
  ufw --force enable
fi
if [ ! -f deploy/.env ]; then
  ip=$(curl -fsS https://api.ipify.org)
  read -rp "Domain pointing at $ip (e.g. api.example.com): " domain
  printf 'DOMAIN=%s\nPUBLIC_IP=%s\nTURN_SECRET=%s\n' "$domain" "$ip" "$(openssl rand -hex 32)" > deploy/.env
  chmod 600 deploy/.env
fi
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
. deploy/.env
echo "Waiting for HTTPS..."; for i in $(seq 1 30); do curl -fsS "https://$DOMAIN/healthz" && break; sleep 3; done
echo; echo "Live: https://$DOMAIN/llms.txt"
