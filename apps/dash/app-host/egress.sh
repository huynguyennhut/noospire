#!/bin/sh
# Installs an nftables OUTPUT policy in this network namespace (shared with the app; copy of runner/egress plus the reply rule):
#   * loopback allowed (Docker's embedded DNS at 127.0.0.11 lives there)
#   * cloud metadata / link-local always rejected
#   * EGRESS_LAB_CIDRS (lab only) allowed
#   * RFC1918, CGNAT, loopback, benchmark, documentation, multicast, reserved, ULA, NAT64, 6to4 rejected
#   * everything else (public internet: control plane + authorized public targets) allowed
# The runner additionally refuses these ranges in-process; this is the kernel-level backstop.
set -eu
LAB="${EGRESS_LAB_CIDRS:-}"
lab4=""; lab6=""
for c in $(echo "$LAB" | tr ',' ' '); do
  case "$c" in *:*) lab6="${lab6:+$lab6, }$c" ;; *) lab4="${lab4:+$lab4, }$c" ;; esac
done
RULES=/tmp/egress.nft
{
  # Only our own table: Docker's embedded-DNS NAT rules in this namespace must survive.
  echo "table inet noospire_egress"
  echo "delete table inet noospire_egress"
  echo "table inet noospire_egress {"
  echo "  chain output {"
  echo "    type filter hook output priority 0; policy accept;"
  echo "    oif \"lo\" accept"
  echo "    ct direction reply ct state established,related accept"   # answers on the published port only
  echo "    ip daddr { 169.254.0.0/16, 100.100.100.200, 192.0.0.192 } counter reject with icmpx admin-prohibited"
  echo "    ip6 daddr { fe80::/10, fd00:ec2::254 } counter reject with icmpx admin-prohibited"
  [ -n "$lab4" ] && echo "    ip daddr { $lab4 } accept"
  [ -n "$lab6" ] && echo "    ip6 daddr { $lab6 } accept"
  echo "    ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4 } counter reject with icmpx admin-prohibited"
  echo "    ip6 daddr { ::/128, ::1/128, ::ffff:0:0/96, 64:ff9b::/96, 64:ff9b:1::/48, 100::/64, 2001::/23, 2001:db8::/32, 2002::/16, fc00::/7, ff00::/8 } counter reject with icmpx admin-prohibited"
  echo "  }"
  echo "}"
} > "$RULES"
nft -f "$RULES"
nft list table inet noospire_egress
touch /tmp/egress.ready
echo "egress policy applied (lab CIDRs: ${LAB:-none})"
trap 'exit 0' TERM INT
while :; do sleep 3600 & wait $!; done
