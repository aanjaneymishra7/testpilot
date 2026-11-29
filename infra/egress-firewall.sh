#!/bin/sh
# Network isolation for TestPilot run containers (idempotent; run on the Docker host as root).
# Run containers live on the "tp-runs" bridge and may reach ONLY the public internet:
#   - no private/loopback/link-local/CGNAT/multicast/reserved ranges (incl. cloud metadata 169.254.169.254)
#   - no access to the Docker host itself, no container-to-container traffic, no IPv6
set -eu
NET=${TP_NET:-tp-runs}
SUBNET=${TP_SUBNET:-172.30.0.0/24}
BR=${TP_BRIDGE:-br-tp-runs}

docker network inspect "$NET" >/dev/null 2>&1 || docker network create --driver bridge --subnet "$SUBNET" \
  -o com.docker.network.bridge.name="$BR" -o com.docker.network.bridge.enable_icc=false --ipv6=false "$NET" >/dev/null

iptables -N TP-EGRESS 2>/dev/null || iptables -F TP-EGRESS
iptables -A TP-EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
for R in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 \
         192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4 \
         168.63.129.16/32 ${TP_EXTRA_BLOCK:-}; do   # 168.63.129.16 = Azure WireServer (public range!); Alibaba 100.100.100.200 and Oracle 192.0.0.192 are covered above
  iptables -A TP-EGRESS -d "$R" -j REJECT --reject-with icmp-net-prohibited
done
iptables -A TP-EGRESS -j RETURN
# Hook into Docker's user chain (forwarded traffic) for our bridge only
iptables -C DOCKER-USER -i "$BR" -j TP-EGRESS 2>/dev/null || iptables -I DOCKER-USER 1 -i "$BR" -j TP-EGRESS
# Traffic from run containers to the HOST itself (any host IP) is INPUT, not FORWARD: drop it
iptables -C INPUT -i "$BR" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -i "$BR" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -C INPUT -i "$BR" -j DROP 2>/dev/null || iptables -I INPUT 2 -i "$BR" -j DROP   # 2 = right after the ESTABLISHED rule, ahead of any ACCEPT added later
echo "tp-runs egress firewall active on $BR ($SUBNET)"
