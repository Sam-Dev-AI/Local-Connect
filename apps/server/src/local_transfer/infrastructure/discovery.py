import asyncio
import hashlib
import hmac
import logging
import time
from collections import deque

from ..modules.pairing import can_pair

PORT = 38443
MAGIC = b"LT2:"
NONCE_LEN = 16
TAG_LEN = 16
PACKET_LEN = len(MAGIC) + NONCE_LEN
RATE_LIMIT_MAX = 10
RATE_LIMIT_WINDOW_S = 1.0


class Discovery(asyncio.DatagramProtocol):
    def __init__(self, discovery_secret: bytes):
        if not discovery_secret or len(discovery_secret) < 16:
            raise ValueError("Discovery secret must be at least 16 bytes")
        self.secret = discovery_secret
        self.rate_buckets: dict[str, deque[float]] = {}

    def connection_made(self, transport):
        self.transport = transport

    def _allow_reply(self, ip: str) -> bool:
        now = time.monotonic()
        bucket = self.rate_buckets.get(ip)
        if bucket is None:
            if len(self.rate_buckets) > 256:
                cutoff = now - RATE_LIMIT_WINDOW_S
                self.rate_buckets = {
                    k: v for k, v in self.rate_buckets.items() if v and v[-1] >= cutoff
                }
            bucket = deque()
            self.rate_buckets[ip] = bucket
        cutoff = now - RATE_LIMIT_WINDOW_S
        while bucket and bucket[0] < cutoff:
            bucket.popleft()
        if len(bucket) >= RATE_LIMIT_MAX:
            return False
        bucket.append(now)
        return True

    def datagram_received(self, data, address):
        # Strictly accept only LT2:<16-byte random nonce>; ignore legacy plaintext or malformed probes.
        if len(data) != PACKET_LEN or not data.startswith(MAGIC):
            return
        if not address or not self._allow_reply(str(address[0])):
            return
        nonce = data[len(MAGIC):]
        tag = hmac.new(self.secret, nonce, hashlib.sha256).digest()[:TAG_LEN]
        self.transport.sendto(MAGIC + tag, address)


async def start(origin, discovery_secret: bytes):
    if not can_pair(origin):
        return None
    try:
        transport, _ = await asyncio.get_running_loop().create_datagram_endpoint(
            lambda: Discovery(discovery_secret), local_addr=("0.0.0.0", PORT), allow_broadcast=True
        )
        return transport
    except OSError:
        logging.getLogger(__name__).warning("LAN discovery is unavailable on UDP port %s", PORT)
        return None
