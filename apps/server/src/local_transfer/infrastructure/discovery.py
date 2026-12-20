import asyncio
import logging

from ..modules.pairing import can_pair

PORT = 38443
PROBE = b"local-transfer-discover-v1"
REPLY = b"local-transfer-host-v1"


class Discovery(asyncio.DatagramProtocol):
    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, address):
        if data == PROBE:
            # The response is shorter than the probe and never contains credentials.
            self.transport.sendto(REPLY, address)


async def start(origin):
    if not can_pair(origin):
        return None
    try:
        transport, _ = await asyncio.get_running_loop().create_datagram_endpoint(
            Discovery, local_addr=("0.0.0.0", PORT), allow_broadcast=True)
        return transport
    except OSError:
        logging.getLogger(__name__).warning("LAN discovery is unavailable on UDP port %s", PORT)
        return None
