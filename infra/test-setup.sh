#!/bin/sh
# Test fixtures for test/isolation.test.ts (run as root on a Docker host, AFTER infra/egress-firewall.sh).
# Creates a fake "public internet" (network namespace, 100.128.0.10 + 198.51.100.10) routed through the host like real
# internet traffic, plus internal targets the run containers must NOT reach: a host service on :5301, a 10.x and a
# 192.168.x service, and a peer container on tp-runs.
set -eu
IMG=${TP_WORKER_IMAGE:-testpilot-worker:local}
ip netns add tppub 2>/dev/null || true
if ! ip link show vpub0 >/dev/null 2>&1; then
  ip link add vpub0 type veth peer name vpub1 && ip link set vpub1 netns tppub
  ip addr add 198.51.100.1/24 dev vpub0 && ip addr add 100.128.0.1/24 dev vpub0 && ip link set vpub0 up
  ip netns exec tppub sh -c 'ip addr add 198.51.100.10/24 dev vpub1; ip addr add 100.128.0.10/24 dev vpub1; ip link set vpub1 up; ip link set lo up; ip route add default via 198.51.100.1'
fi
for D in 198.51.100.0/24 100.128.0.0/24; do iptables -t nat -C POSTROUTING -s 172.30.0.0/24 -d $D -j MASQUERADE 2>/dev/null || iptables -t nat -I POSTROUTING -s 172.30.0.0/24 -d $D -j MASQUERADE; done
iptables -C FORWARD -o vpub0 -j ACCEPT 2>/dev/null || iptables -I FORWARD 2 -o vpub0 -j ACCEPT
iptables -C FORWARD -i vpub0 -j ACCEPT 2>/dev/null || iptables -I FORWARD 2 -i vpub0 -j ACCEPT
NODE=$(command -v node)
ip netns exec tppub "$NODE" -e "
const http=require('http');
http.createServer((q,s)=>s.end('PUBLIC-OK')).listen(8080,'198.51.100.10');
http.createServer((q,s)=>{
  if(q.url==='/api/me'){s.setHeader('content-type','application/json');return s.end('{\"email\":\"demo@shop.test\"}');}
  if(q.url==='/go-internal'){s.writeHead(302,{location:'http://172.30.0.1:5301/'});return s.end();}
  if(q.url==='/go-meta'){s.writeHead(302,{location:'http://169.254.169.254/latest/meta-data/'});return s.end();}
  s.setHeader('content-type','text/html');
  s.end('<!doctype html><title>Shop</title><a href=\"/products\">Products</a> <a href=\"/go-internal\">x</a> <a href=\"/go-meta\">m</a><a href=\"http://10.77.0.10:8080/\">i</a><img src=\"http://172.30.0.1:5301/pixel\"><script>fetch(\"/api/me\");fetch(\"http://192.168.77.10:8080/\").catch(()=>{})</script>');
}).listen(80,'100.128.0.10');" >/dev/null 2>&1 &
"$NODE" -e "require('http').createServer((q,s)=>s.end('HOST-SECRET')).listen(5301,'0.0.0.0')" >/dev/null 2>&1 &
docker network create --subnet 10.77.0.0/24 tp-internal >/dev/null 2>&1 || true
docker network create --subnet 192.168.77.0/24 tp-internal2 >/dev/null 2>&1 || true
for n in tp-internal:10.77.0.10 tp-internal2:192.168.77.10 tp-runs:172.30.0.50; do
  net=${n%%:*}; ipa=${n##*:}; docker rm -f srv-$net >/dev/null 2>&1 || true
  docker run -d --name srv-$net --network $net --ip $ipa --entrypoint node "$IMG" -e "require('http').createServer((q,s)=>s.end('INTERNAL')).listen(8080)" >/dev/null
done
echo "isolation test fixtures ready"
