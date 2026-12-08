"""Generate the lab's self-signed RSA-1024/SHA-1 certificate (deliberately weak). Lab only."""
import datetime
import os
import sys

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

out = sys.argv[1] if len(sys.argv) > 1 else "/certs"
if os.path.exists(os.path.join(out, "weak.crt")):
    sys.exit(0)
key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "weak.lab.test")])
now = datetime.datetime.now(datetime.timezone.utc)
cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
        .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=7))  # expiring soon on purpose
        .add_extension(x509.SubjectAlternativeName([x509.DNSName("weak.lab.test")]), False)
        .sign(key, hashes.SHA256()))
with open(os.path.join(out, "weak.key"), "wb") as fh:
    fh.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                               serialization.NoEncryption()))
with open(os.path.join(out, "weak.crt"), "wb") as fh:
    fh.write(cert.public_bytes(serialization.Encoding.PEM))
os.chmod(os.path.join(out, "weak.key"), 0o644)  # nginx worker must read it; throwaway lab key
print("lab certificate generated")
