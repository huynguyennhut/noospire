"""SSRF/egress refusals. All DNS is stubbed; no network traffic."""
import ipaddress

import pytest

from conftest import stub_resolver
from noospire_runner.egress import EgressDenied, EgressPolicy

PUBLIC = "93.184.216.34"


def policy(table, hosts=("app.example.com",), lab=()):
    return EgressPolicy(hosts, lab_cidrs=lab, resolver=stub_resolver(table))


def test_public_target_pinned():
    p = policy({"app.example.com": [PUBLIC]})
    pin = p.pin("https://app.example.com/login")
    assert pin.ips == (PUBLIC,) and pin.port == 443


@pytest.mark.parametrize("ip", ["10.1.2.3", "172.16.5.5", "192.168.1.1", "127.0.0.1", "100.64.0.1",
                                "0.0.0.0", "198.18.0.1"])
def test_private_ipv4_refused(ip):
    with pytest.raises(EgressDenied) as e:
        policy({"app.example.com": [ip]}).pin("https://app.example.com/")
    assert e.value.code in ("private_address", "metadata_or_link_local")


@pytest.mark.parametrize("ip", ["::1", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:10.0.0.1",
                                "::ffff:169.254.169.254", "64:ff9b::a00:1", "2002:a00:1::1", "ff02::1"])
def test_private_ipv6_refused(ip):
    with pytest.raises(EgressDenied):
        policy({"app.example.com": [ip]}).pin("https://app.example.com/")


@pytest.mark.parametrize("ip", ["169.254.169.254", "100.100.100.200", "192.0.0.192", "169.254.10.10"])
def test_metadata_ip_refused(ip):
    with pytest.raises(EgressDenied) as e:
        policy({"app.example.com": [ip]}).pin("https://app.example.com/")
    assert e.value.code in ("metadata_or_link_local", "private_address")


def test_metadata_hostname_refused_even_if_allow_listed():
    with pytest.raises(EgressDenied) as e:
        EgressPolicy(["metadata.google.internal"], resolver=stub_resolver({}))
    assert e.value.code == "metadata_host"


def test_literal_metadata_ip_url_refused():
    with pytest.raises(EgressDenied):  # refused when the policy is built
        EgressPolicy(["169.254.169.254"], resolver=stub_resolver({}))
    p = EgressPolicy(["169.254.169.253"], resolver=stub_resolver({}))  # link-local literal
    with pytest.raises(EgressDenied):
        p.pin("http://169.254.169.253/latest/meta-data/")


def test_mixed_answer_with_one_private_address_refused():
    with pytest.raises(EgressDenied):
        policy({"app.example.com": [PUBLIC, "10.0.0.5"]}).pin("https://app.example.com/")


def test_out_of_scope_host_refused():
    p = policy({"app.example.com": [PUBLIC], "evil.example.net": [PUBLIC]})
    with pytest.raises(EgressDenied) as e:
        p.pin("https://evil.example.net/")
    assert e.value.code == "out_of_scope"


def test_parent_and_sibling_domains_not_implied():
    p = policy({"example.com": [PUBLIC], "x.app.example.com": [PUBLIC]})
    for url in ("https://example.com/", "https://x.app.example.com/"):
        with pytest.raises(EgressDenied):
            p.pin(url)


@pytest.mark.parametrize("hosts", [["*.example.com"], ["example.com/path"], []])
def test_bad_allow_hosts_refused(hosts):
    with pytest.raises(EgressDenied):
        EgressPolicy(hosts, resolver=stub_resolver({}))


@pytest.mark.parametrize("url", ["ftp://app.example.com/", "https://user:pw@app.example.com/",
                                 "file:///etc/passwd", "gopher://app.example.com/"])
def test_bad_urls_refused(url):
    with pytest.raises(EgressDenied):
        policy({"app.example.com": [PUBLIC]}).pin(url)


def test_redirect_to_out_of_scope_refused():
    p = policy({"app.example.com": [PUBLIC], "cdn.other.com": [PUBLIC]})
    p.pin("https://app.example.com/")
    with pytest.raises(EgressDenied) as e:
        p.check_redirect("https://app.example.com/a", "https://cdn.other.com/x")
    assert e.value.code == "out_of_scope"
    with pytest.raises(EgressDenied):
        p.check_redirect("https://app.example.com/a", "http://169.254.169.254/")


def test_redirect_relative_in_scope_ok():
    p = policy({"app.example.com": [PUBLIC]})
    assert p.check_redirect("https://app.example.com/a/b", "/login") == "https://app.example.com/login"


def test_dns_change_to_private_fails_closed():
    table = {"app.example.com": [PUBLIC]}
    p = policy(table)
    p.pin("https://app.example.com/")
    table["app.example.com"] = ["10.0.0.7"]  # rebinding
    with pytest.raises(EgressDenied) as e:
        p.revalidate()
    assert e.value.code == "dns_changed"


def test_dns_change_between_public_addresses_keeps_pin():
    table = {"app.example.com": [PUBLIC]}
    p = policy(table)
    p.pin("https://app.example.com/")
    table["app.example.com"] = ["93.184.216.35"]
    p.revalidate()
    assert p.pinned()[0].ips == (PUBLIC,)


def test_lab_mode_allows_only_listed_cidr_and_never_metadata():
    lab = (ipaddress.ip_network("172.31.250.0/24"),)
    p = policy({"lab.local": ["172.31.250.10"], "other.local": ["10.0.0.1"], "md.local": ["169.254.169.254"]},
               hosts=("lab.local", "other.local", "md.local"), lab=lab)
    assert p.pin("https://lab.local/").primary == "172.31.250.10"
    with pytest.raises(EgressDenied):
        p.pin("https://other.local/")
    with pytest.raises(EgressDenied):
        p.pin("https://md.local/")


def test_in_scope_filter_is_static():
    p = policy({"app.example.com": [PUBLIC]})
    assert p.in_scope("https://APP.example.com:443/x?y=1")
    assert not p.in_scope("https://example.org/")
    assert not p.in_scope("not a url")
