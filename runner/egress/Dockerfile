# Tiny network-namespace holder that installs the runner's egress firewall.
# The runner container joins this namespace (network_mode: service:egress) and has no NET_ADMIN itself.
FROM alpine:3.20
RUN apk add --no-cache nftables=~1.0
COPY apply-egress.sh /usr/local/bin/apply-egress.sh
RUN chmod 0755 /usr/local/bin/apply-egress.sh
ENTRYPOINT ["/usr/local/bin/apply-egress.sh"]
