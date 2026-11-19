import base64
import hashlib
import hmac
import os
import re
from pathlib import Path

from .errors import ConnectorError


def internal_token():
    try:
        encoded = os.environ.get("DATA_CONNECTION_ENCRYPTION_KEY")
        if not encoded:
            key_path = Path(os.environ.get("DATA_CONNECTION_KEY_PATH", Path(__file__).resolve().parents[3] / ".runtime" / "data-connection-key"))
            encoded = key_path.read_text(encoding="utf-8").strip()
        key = base64.b64decode(encoded, validate=True)
        if len(key) != 32:
            raise ValueError()
        return hmac.new(key, b"dsh-data-connections-service-v1", hashlib.sha256).hexdigest()
    except Exception:
        raise ConnectorError("SECRET_KEY_UNAVAILABLE", "无法读取连接服务认证密钥。", 503) from None


def authorize(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value) or not hmac.compare_digest(value, internal_token()):
        raise ConnectorError("UNAUTHORIZED", "连接服务仅接受网站服务端请求。", 401)
