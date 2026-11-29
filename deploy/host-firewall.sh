#!/bin/sh
# TestPilot server firewall (idempotent; root). Incoming: SSH, HTTP, HTTPS (and HTTP/3) only. Outgoing: unchanged.
# Test-run containers (bridge br-tp-runs) can never open a connection to this server, whatever else is listening.
# Its own chain, jumped to FIRST from INPUT, so later rules (ufw, Docker) can't open a hole in front of it.
set -eu
SSH_PORT=${SSH_PORT:-22}; BR=${TP_BRIDGE:-br-tp-runs}
case "$SSH_PORT" in ''|*[!0-9]*) echo "SSH_PORT must be a number" >&2; exit 1 ;; esac
# Don't lock the owner out: refuse if sshd listens, but not on SSH_PORT.
if command -v ss >/dev/null 2>&1; then
  P=$(ss -Hltnp 2>/dev/null | awk '/sshd/ {n=split($4,a,":"); print a[n]}' | sort -u | tr '\n' ' ')
  if [ -n "$P" ] && ! echo " $P" | grep -q " $SSH_PORT "; then echo "sshd listens on port(s) $P, not $SSH_PORT: set SSH_PORT in /etc/testpilot/firewall" >&2; exit 1; fi
fi
for IPT in iptables ip6tables; do
  command -v $IPT >/dev/null 2>&1 || continue
  $IPT -N TP-HOST 2>/dev/null || $IPT -F TP-HOST
  $IPT -A TP-HOST -i "$BR" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  $IPT -A TP-HOST -i "$BR" -j DROP
  $IPT -A TP-HOST -i lo -j RETURN
  $IPT -A TP-HOST -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  $IPT -A TP-HOST -m conntrack --ctstate INVALID -j DROP
  if [ $IPT = iptables ]; then $IPT -A TP-HOST -p icmp -j RETURN; else $IPT -A TP-HOST -p ipv6-icmp -j RETURN; $IPT -A TP-HOST -p udp --dport 546 -j RETURN; fi
  $IPT -A TP-HOST -p tcp --dport "$SSH_PORT" -j RETURN
  $IPT -A TP-HOST -p tcp -m multiport --dports 80,443 -j RETURN
  $IPT -A TP-HOST -p udp --dport 443 -j RETURN
  $IPT -A TP-HOST -j DROP
  while $IPT -D INPUT -j TP-HOST 2>/dev/null; do :; done
  $IPT -I INPUT 1 -j TP-HOST
done
echo "TestPilot host firewall active: incoming SSH ($SSH_PORT), 80, 443 only; test containers can't reach this server"
