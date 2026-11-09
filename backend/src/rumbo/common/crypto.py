"""AES-GCM encryption of user secrets (API keys) with the RUMBO_SECRET_KEY master key.

Ciphertext format: ``v<version>:<urlsafe base64 of nonce || ciphertext+tag>``. The version
prefix lets a future key or scheme rotation coexist with stored values. Plaintexts and
tokens never appear in error messages.
"""

import base64
import binascii
import os
from functools import lru_cache

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CURRENT_VERSION = "v1"
_NONCE_BYTES = 12
_TAG_BYTES = 16
_BYTES_PREFIX = CURRENT_VERSION.encode()
_HKDF_INFO = b"rumbo-secret-cipher-v1"
_HINT_PREFIX_LEN = 7
_HINT_SUFFIX_LEN = 4
# Reveal at most ~25% of a key: 11 revealed chars need a key of at least 44.
_HINT_MIN_KEY_LEN = 44


class SecretDecryptionError(Exception):
    """The token is malformed, has an unknown version, was tampered with or the key is wrong."""


class SecretCipher:
    def __init__(self, master_key: str) -> None:
        if not master_key:
            raise ValueError("master key must not be empty")
        derived = HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=_HKDF_INFO).derive(
            master_key.encode()
        )
        self._aead = AESGCM(derived)

    def encrypt(self, plaintext: str) -> str:
        nonce = os.urandom(_NONCE_BYTES)
        blob = nonce + self._aead.encrypt(nonce, plaintext.encode(), None)
        return f"{CURRENT_VERSION}:{base64.urlsafe_b64encode(blob).decode()}"

    def decrypt(self, token: str) -> str:
        version, sep, body = token.partition(":")
        if not sep or version != CURRENT_VERSION:
            raise SecretDecryptionError("unsupported or malformed secret")
        try:
            blob = base64.urlsafe_b64decode(body.encode())
        except (binascii.Error, ValueError):
            raise SecretDecryptionError("unsupported or malformed secret") from None
        if len(blob) < _NONCE_BYTES + _TAG_BYTES:
            raise SecretDecryptionError("unsupported or malformed secret")
        try:
            plain = self._aead.decrypt(blob[:_NONCE_BYTES], blob[_NONCE_BYTES:], None)
            return plain.decode()
        except (InvalidTag, UnicodeDecodeError):
            raise SecretDecryptionError("secret could not be decrypted") from None

    def encrypt_bytes(self, data: bytes, context: bytes) -> bytes:
        """Encrypt binary data (files). `context` is authenticated but not stored: decrypting
        with a different context fails, which binds a blob to its owner and storage key.
        Format: ``v1`` || nonce || ciphertext+tag."""
        nonce = os.urandom(_NONCE_BYTES)
        return _BYTES_PREFIX + nonce + self._aead.encrypt(nonce, data, context)

    def decrypt_bytes(self, blob: bytes, context: bytes) -> bytes:
        if (
            not blob.startswith(_BYTES_PREFIX)
            or len(blob) < len(_BYTES_PREFIX) + _NONCE_BYTES + _TAG_BYTES
        ):
            raise SecretDecryptionError("unsupported or malformed secret")
        body = blob[len(_BYTES_PREFIX) :]
        try:
            return self._aead.decrypt(body[:_NONCE_BYTES], body[_NONCE_BYTES:], context)
        except InvalidTag:
            raise SecretDecryptionError("secret could not be decrypted") from None


def key_hint(key: str) -> str:
    """Safe-to-show hint like ``sk-ant-…a1b2``; reveals at most ~25% of the key.

    Keys shorter than 44 characters return only ``…``.
    """
    if len(key) < _HINT_MIN_KEY_LEN:
        return "…"
    return f"{key[:_HINT_PREFIX_LEN]}…{key[-_HINT_SUFFIX_LEN:]}"


@lru_cache
def get_cipher() -> SecretCipher:
    from rumbo.config import get_settings

    return SecretCipher(get_settings().secret_key.get_secret_value())
