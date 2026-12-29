"""SSRF protection for user-supplied provider URLs (LLM base URLs, CalDAV servers, push endpoints).

The server calls a URL the user typed, so it must be https and must not point at
private/loopback/link-local/... addresses unless the host admin set
``RUMBO_AI_ALLOW_PRIVATE_URLS``. With that flag, plain http is also accepted, but only
when every resolved address is private/loopback (e.g. a local Ollama). Link-local and
cloud-metadata targets stay blocked for http and https even with the flag. Two layers:

* ``validate_base_url`` runs when a config is saved (fast feedback for the user).
* ``SafeAsyncTransport`` re-validates on **every** request and connects to the IP it
  just validated (the original hostname stays in ``Host`` and as TLS SNI/cert name),
  so a DNS answer that changes after saving (rebinding) or between check and connect
  cannot redirect the call. ``create_safe_client`` builds an httpx client on it that
  does not follow redirects; even if redirects are enabled, every hop is re-checked.

The transport also bounds every answer (decoded size and total time), so a hostile server
cannot fill the process memory or hold a call open. It unpacks gzip/deflate itself, in small
steps, and hands httpx the plain bytes.
"""

import asyncio
import ipaddress
import re
import socket
import zlib
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from typing import Any, cast
from urllib.parse import urlsplit

import httpx

from rumbo.config import get_settings

IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address
Resolver = Callable[[str, int], Awaitable[list[str]]]

# Limits on every answer. The URL is the user's, so the server behind it may send anything.
# Size is counted after decompression. 24 MiB sits above the CalDAV client's own 20 MiB cap,
# so that more specific error still comes first; callers may pass a tighter one.
MAX_RESPONSE_BYTES = 24 * 1024 * 1024
# A streamed (SSE) answer carries an envelope per token (a few hundred bytes), so a long
# chat answer of some 32k tokens is about 10 MB on the wire.
MAX_STREAM_BYTES = 16 * 1024 * 1024
# The client's timeout (30 s) is per read and doubles as the idle bound; these bound the
# whole call, so a server that drips one byte at a time cannot hold it open.
TOTAL_TIMEOUT_SECONDS = 300.0
STREAM_TOTAL_TIMEOUT_SECONDS = 900.0
# A non-streamed generation (a web search call) sends nothing until it is finished, so its
# per-read bound is longer than the 30 s idle bound; the total time still ends it.
ANSWER_READ_TIMEOUT_SECONDS = 120.0
# Limits inside a streamed answer, which the SDKs parse on the event loop. A real event is a few
# lines (``event:``, ``data:``, blank), but one line can be several 100 KB (a web search result
# block, the final "completed" event). The Anthropic SDK copies the whole event once per line,
# so few lines keep that cheap, and the size cap bounds what parsing one event's JSON costs.
MAX_EVENT_BYTES = 2 * 1024 * 1024
MAX_EVENT_LINES = 100
# A 32k-token answer is about 100k lines. google-genai keeps some lines across events.
MAX_STREAM_LINES = 250_000
_EVENT_ENDS = (b"\n\n", b"\r\r", b"\r\n\r\n")  # what the Anthropic SDK ends an event at
_SSE_FIELDS = (b"data: ", b"event:", b"id:", b"retry:", b":", b"\r", b"\n")
# A streamed answer is handed on in parts of at most this size, with a turn for other tasks in
# between: the SDKs parse a part without waiting, so a buffered answer would hold the loop.
_STREAM_STEP = 8 * 1024
# Most bytes one decompression step may produce, so a bomb is stopped at the size cap.
_UNPACK_STEP = 64 * 1024
_WBITS = {"gzip": zlib.MAX_WBITS | 16, "deflate": zlib.MAX_WBITS}

_NAT64 = ipaddress.ip_network("64:ff9b::/96")
_IPV4_COMPATIBLE = ipaddress.ip_network("::/96")  # deprecated
_SIIT = ipaddress.ip_network("::ffff:0:0:0/96")
_TEREDO = ipaddress.ip_network("2001::/32")
_ALWAYS_BLOCKED_V6 = (
    _IPV4_COMPATIBLE,
    _SIIT,
    ipaddress.ip_network("fec0::/10"),  # site-local (deprecated)
)
# Cloud metadata endpoints that sit inside otherwise-allowed private space (CGNAT, which
# the flag admits for Tailscale). Alibaba Cloud serves its metadata here.
_METADATA_V4 = frozenset({ipaddress.IPv4Address("100.100.100.200")})
_NUMERIC_PART = re.compile(r"^(0x[0-9a-f]*|[0-9]+)$", re.IGNORECASE)


class UnsafeUrlError(ValueError):
    """The URL is not allowed as a user-supplied provider URL (LLM, CalDAV, push)."""


def _parse_legacy_ipv4(host: str) -> ipaddress.IPv4Address | None:
    """Parse inet_aton-style IPv4 (decimal, octal, hex, 1-4 parts), else None."""
    parts = host.split(".")
    if not 1 <= len(parts) <= 4 or not all(_NUMERIC_PART.match(p) for p in parts):
        return None
    values: list[int] = []
    for part in parts:
        try:
            if part.lower().startswith("0x"):
                values.append(int(part[2:] or "0", 16))
            elif len(part) > 1 and part.startswith("0"):
                values.append(int(part, 8))
            else:
                values.append(int(part, 10))
        except ValueError:
            return None  # e.g. "09" is not valid octal
    *head, last = values
    if any(v > 255 for v in head) or last >= 256 ** (5 - len(parts)):
        return None
    number = last
    for i, v in enumerate(head):
        number |= v << (8 * (3 - i))
    return ipaddress.IPv4Address(number)


def _parse_ip(host: str) -> IPAddress | None:
    if ":" in host:
        try:
            return ipaddress.IPv6Address(host)
        except ValueError:
            return None
    return _parse_legacy_ipv4(host)


def _embedded_ipv4(ip: ipaddress.IPv6Address) -> ipaddress.IPv4Address | None:
    """The IPv4 address in a v6 literal: mapped, 6to4, NAT64, compatible, SIIT, Teredo."""
    if ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    if ip.sixtofour is not None:
        return ip.sixtofour
    if ip in _NAT64 or ip in _IPV4_COMPATIBLE or ip in _SIIT:
        return ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
    if ip in _TEREDO:
        # Teredo stores the client IPv4 obfuscated as the bitwise NOT of the last 32 bits.
        return ipaddress.IPv4Address(~int(ip) & 0xFFFFFFFF)
    return None


def _is_blocked(ip: IPAddress) -> bool:
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            return _is_blocked(ip.ipv4_mapped)
        if ip.sixtofour is not None:
            return _is_blocked(ip.sixtofour)
        if any(ip in net for net in _ALWAYS_BLOCKED_V6):
            return True
        if ip in _NAT64:
            return _is_blocked(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
    return ip.is_multicast or not ip.is_global


def _is_forbidden_target(ip: IPAddress) -> bool:
    """Targets that neither http nor https reach, even with the flag.

    Link-local (169.254/16, fe80::/10) and the explicit cloud metadata addresses, also
    when wrapped in IPv4-mapped, 6to4, NAT64, IPv4-compatible, SIIT or Teredo form.
    """
    if isinstance(ip, ipaddress.IPv6Address):
        embedded = _embedded_ipv4(ip)
        if embedded is not None:
            return _is_forbidden_target(embedded)
    return ip.is_link_local or ip in _METADATA_V4


async def _system_resolver(host: str, port: int) -> list[str]:
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


def _split_url(url: str, *, allow_private: bool) -> tuple[str, int, bool]:
    """Return (host, port, plain_http) for a well-formed URL, else raise UnsafeUrlError.

    https is always accepted. http only when ``allow_private`` is set; the caller must
    then also require that every resolved address is private (see ``resolve_safe_ip``).
    """
    try:
        parts = urlsplit(url.strip())
        host = parts.hostname
        scheme = parts.scheme
        port = parts.port or (80 if scheme == "http" else 443)
    except ValueError as exc:
        raise UnsafeUrlError("Invalid URL.") from exc
    if scheme == "http" and allow_private:
        pass
    elif scheme != "https":
        raise UnsafeUrlError(
            "The URL must use https (http is only allowed for private targets when enabled)."
        )
    if not host or parts.username or parts.password:
        raise UnsafeUrlError("The URL must have a host and no credentials.")
    if "%" in host or any(c.isspace() for c in host):
        raise UnsafeUrlError("Invalid host.")
    return host.rstrip("."), port, scheme == "http"


async def resolve_safe_ip(
    host: str,
    port: int,
    *,
    allow_private: bool,
    resolver: Resolver | None = None,
    require_private: bool = False,
) -> str:
    """Resolve ``host`` and return one IP to connect to; reject unsafe targets.

    Every resolved address must be allowed (an attacker-controlled name could mix
    public and private records). With ``require_private`` (plain http) every address
    must be private/loopback instead, so http never reaches a public host.
    """
    literal = _parse_ip(host)
    if literal is not None:
        addresses: list[IPAddress] = [literal]
    else:
        try:
            raw = await (resolver or _system_resolver)(host, port)
            addresses = [ipaddress.ip_address(a.split("%")[0]) for a in raw]
        except (OSError, ValueError) as exc:
            raise UnsafeUrlError("The host could not be resolved.") from exc
        if not addresses:
            raise UnsafeUrlError("The host could not be resolved.")
    if not allow_private and any(_is_blocked(a) for a in addresses):
        raise UnsafeUrlError("The URL points to a private or reserved address.")
    if allow_private and any(_is_forbidden_target(a) for a in addresses):
        # Even with the flag, link-local and cloud metadata are never reachable (http or https).
        raise UnsafeUrlError("The URL points to a link-local or cloud metadata address.")
    if require_private and not (allow_private and all(_is_blocked(a) for a in addresses)):
        raise UnsafeUrlError(
            "http is only allowed for private or loopback targets "
            "(not link-local or cloud metadata)."
        )
    return str(addresses[0])


def _allow_private_default(allow_private: bool | None) -> bool:
    return get_settings().ai_allow_private_urls if allow_private is None else allow_private


async def validate_base_url(
    url: str, *, allow_private: bool | None = None, resolver: Resolver | None = None
) -> str:
    """Validate a provider base URL; return it normalized (no trailing slash)."""
    allowed = _allow_private_default(allow_private)
    host, port, plain_http = _split_url(url, allow_private=allowed)
    await resolve_safe_ip(
        host, port, allow_private=allowed, resolver=resolver, require_private=plain_http
    )
    return url.strip().rstrip("/")


class ResponseLimitError(httpx.TransportError):
    """The answer is larger, or packed more often, than the transport accepts."""


def _is_streaming(request: httpx.Request) -> bool:
    """Whether the caller asked for a streamed (SSE) answer.

    Read from our own request, never from the answer, so the server cannot pick its limits.
    The SDKs write compact JSON, and quotes inside a user's text are escaped there.
    """
    if request.url.path.endswith(":streamGenerateContent"):  # Gemini
        return True
    try:
        return b'"stream":true' in request.content  # Anthropic, OpenAI-compatible
    except httpx.RequestNotRead:
        return False


class _Unpacker:
    """Incremental gzip/deflate decoding with bounded output per step."""

    def __init__(self, encoding: str) -> None:
        self._raw_fallback = encoding == "deflate"
        self._zlib = zlib.decompressobj(_WBITS[encoding])

    def feed(self, data: bytes) -> Iterator[bytes]:
        # Input after the end of the compressed stream is dropped, not collected.
        while not self._zlib.eof:
            try:
                out = self._zlib.decompress(data, _UNPACK_STEP)
            except zlib.error as exc:
                if not self._raw_fallback:
                    raise httpx.DecodingError("The answer is not validly compressed.") from exc
                self._raw_fallback = False  # some servers send deflate without a zlib header
                self._zlib = zlib.decompressobj(-zlib.MAX_WBITS)
                continue
            self._raw_fallback = False
            data = self._zlib.unconsumed_tail
            if out:
                yield out
            if not data and len(out) < _UNPACK_STEP:
                return


class _EventGuard:
    """Bounds the events of a streamed answer and hands on complete lines only.

    Whole lines, so the reader joins once per line however small the network reads are.
    """

    def __init__(self, gemini: bool) -> None:
        self._gemini = gemini
        self._partial = bytearray()  # the line still being received
        self._tail = b""  # last bytes of the current event
        self._bytes = self._lines = self._total_lines = self._loose_bytes = 0

    def feed(self, data: bytes) -> bytes:
        ended = b"\n" in data or b"\r" in data or self._partial.endswith(b"\r")
        self._partial += data
        cut = 0
        if ended:
            # A final "\r" waits: the next bytes may make it "\r\n".
            end = len(self._partial) - self._partial.endswith(b"\r")
            cut = 1 + max(self._partial.rfind(b"\n", 0, end), self._partial.rfind(b"\r", 0, end))
        complete = bytes(self._partial[:cut])
        del self._partial[:cut]
        for line in complete.splitlines(keepends=True):
            self._count(line)
        self._check_size(self._bytes + len(self._partial))
        return complete

    def rest(self) -> bytes:
        return bytes(self._partial)

    def _count(self, line: bytes) -> None:
        self._bytes += len(line)
        self._lines += 1
        self._total_lines += 1
        self._check_size(self._bytes)
        if self._lines > MAX_EVENT_LINES or self._total_lines > MAX_STREAM_LINES:
            raise ResponseLimitError("The streamed answer has too many lines.")
        # google-genai collects other lines until their braces balance, across blank lines.
        if self._gemini and not line.startswith(_SSE_FIELDS):
            self._loose_bytes += len(line)
            self._check_size(self._loose_bytes)
        self._tail = (self._tail + line[-4:])[-4:]
        if self._tail.endswith(_EVENT_ENDS):
            self._bytes = self._lines = 0
            self._tail = b""

    def _check_size(self, size: int) -> None:
        if size > MAX_EVENT_BYTES:
            raise ResponseLimitError("An event of the streamed answer is too large.")


class _BoundedStream(httpx.AsyncByteStream):
    """The inner answer, unpacked, cut off at ``max_bytes`` and at ``deadline``."""

    def __init__(
        self,
        inner: httpx.Response,
        encoding: str | None,
        max_bytes: int,
        deadline: float,
        events: _EventGuard | None,
    ) -> None:
        self._events = events
        self._inner = inner
        self._encoding = encoding
        self._max_bytes = max_bytes
        self._deadline = deadline

    async def __aiter__(self) -> AsyncIterator[bytes]:
        unpacker = _Unpacker(self._encoding) if self._encoding else None
        chunks = aiter(cast(httpx.AsyncByteStream, self._inner.stream))
        loop = asyncio.get_running_loop()
        received = decoded = 0
        while True:
            try:
                # Never spans a yield: a timeout block must not stay open in a generator.
                async with asyncio.timeout_at(self._deadline):
                    chunk = await anext(chunks)
            except StopAsyncIteration:
                break
            except TimeoutError:
                raise httpx.ReadTimeout("The answer took too long.") from None
            if loop.time() > self._deadline:  # data that never made us wait
                raise httpx.ReadTimeout("The answer took too long.")
            received += len(chunk)
            if received > self._max_bytes:
                raise ResponseLimitError("The answer is too large.")
            for part in unpacker.feed(chunk) if unpacker else (chunk,):
                decoded += len(part)
                if decoded > self._max_bytes:
                    raise ResponseLimitError("The answer is too large.")
                if not self._events:
                    yield part
                    continue
                for start in range(0, len(part), _STREAM_STEP):
                    if lines := self._events.feed(part[start : start + _STREAM_STEP]):
                        yield lines
                        await asyncio.sleep(0)  # others run, and a cancellation can act
                        # also counts the time the reader spent on the part
                        if loop.time() > self._deadline:
                            raise httpx.ReadTimeout("The answer took too long.")
        if self._events and (rest := self._events.rest()):
            yield rest

    async def aclose(self) -> None:
        await self._inner.aclose()


class SafeAsyncTransport(httpx.AsyncBaseTransport):
    """httpx transport that validates and pins the destination IP per request and bounds
    the size and duration of the answer."""

    def __init__(
        self,
        *,
        allow_private: bool | None = None,
        resolver: Resolver | None = None,
        inner: httpx.AsyncBaseTransport | None = None,
        max_response_bytes: int | None = None,
        total_timeout: float | None = None,
        answer_read_timeout: float | None = None,
    ) -> None:
        self._answer_read_timeout = answer_read_timeout
        self.max_response_bytes = max_response_bytes or MAX_RESPONSE_BYTES
        self._total_timeout = total_timeout or TOTAL_TIMEOUT_SECONDS
        self._allow_private = allow_private
        self._resolver = resolver
        self._inner = inner or httpx.AsyncHTTPTransport()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        streaming = _is_streaming(request)
        total = STREAM_TOTAL_TIMEOUT_SECONDS if streaming else self._total_timeout
        deadline = asyncio.get_running_loop().time() + total
        if not streaming and self._answer_read_timeout:
            timeouts = dict(request.extensions.get("timeout") or {})
            read = timeouts.get("read")
            if read is not None and read < self._answer_read_timeout:
                timeouts["read"] = min(self._answer_read_timeout, total)
                request.extensions = {**request.extensions, "timeout": timeouts}
        try:
            async with asyncio.timeout_at(deadline):  # connecting and response headers
                response = await self._send_pinned(request)
        except TimeoutError:
            raise httpx.ReadTimeout("The answer took too long.", request=request) from None

        # An error answer is read whole, not as events.
        events = None
        max_bytes = self.max_response_bytes
        if streaming and response.status_code < 400:
            max_bytes = MAX_STREAM_BYTES
            events = _EventGuard(request.url.path.endswith(":streamGenerateContent"))

        headers = response.headers.copy()
        names = headers.get("content-encoding", "").lower().split(",")
        packed = [name.strip() for name in names if name.strip() in _WBITS]
        if len(packed) > 1:
            await response.aclose()
            raise ResponseLimitError("The answer is compressed more than once.", request=request)
        # Removed so httpx does not decode again; other encodings stay as the bytes sent.
        headers.pop("content-encoding", None)
        if packed:
            headers.pop("content-length", None)
        return httpx.Response(
            response.status_code,
            headers=headers,
            stream=_BoundedStream(
                response, packed[0] if packed else None, max_bytes, deadline, events
            ),
            extensions=response.extensions,
        )

    async def _send_pinned(self, request: httpx.Request) -> httpx.Response:
        allowed = _allow_private_default(self._allow_private)
        host, port, plain_http = _split_url(str(request.url), allow_private=allowed)
        ip = await resolve_safe_ip(
            host,
            port,
            allow_private=allowed,
            resolver=self._resolver,
            require_private=plain_http,
        )
        extensions = {**request.extensions, "sni_hostname": host}
        pinned = httpx.Request(
            request.method,
            request.url.copy_with(host=ip),
            headers=request.headers,  # keeps the original Host header
            stream=request.stream,
            extensions=extensions,
        )
        return await self._inner.handle_async_request(pinned)

    async def aclose(self) -> None:
        await self._inner.aclose()


def create_safe_client(
    *,
    allow_private: bool | None = None,
    resolver: Resolver | None = None,
    inner: httpx.AsyncBaseTransport | None = None,
    max_response_bytes: int | None = None,
    total_timeout: float | None = None,
    answer_read_timeout: float | None = None,
    **kwargs: Any,
) -> httpx.AsyncClient:
    """httpx client for calling user-supplied provider URLs (no redirects, IP pinned,
    bounded answers; the two limits apply to non-streaming calls). A client that keeps the
    default 30 s timeout lets a non-streamed answer stay silent up to
    ``ANSWER_READ_TIMEOUT_SECONDS`` (``answer_read_timeout``), still inside the total time."""
    kwargs.setdefault("follow_redirects", False)
    if answer_read_timeout is None and "timeout" not in kwargs:
        answer_read_timeout = ANSWER_READ_TIMEOUT_SECONDS
    kwargs.setdefault("timeout", 30.0)
    transport = SafeAsyncTransport(
        allow_private=allow_private,
        resolver=resolver,
        inner=inner,
        max_response_bytes=max_response_bytes,
        total_timeout=total_timeout,
        answer_read_timeout=answer_read_timeout,
    )
    return httpx.AsyncClient(transport=transport, **kwargs)
