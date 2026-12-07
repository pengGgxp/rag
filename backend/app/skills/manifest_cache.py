"""工作区 Skill 清单解析结果的有界缓存。

清单发现按“账号 + 存储身份 + 对象键 + ETag + 解析器版本”缓存解析结果：
未变化的对象不再读取正文，只有 ETag 变化的一份需要重新 Range GET。

缓存以 Redis 为主，使同一站点的多个 Web Worker 共享热结果；Redis 不可用时
退回进程内有界 LRU，绝不因为缓存故障伪造空列表。工作线程只做对象存储
Range GET，缓存读写都在调用线程完成，因此不涉及数据库会话。
"""
from collections import OrderedDict
import json
import logging
import threading
import time

import redis

from app.infra.config import get_settings

# 解析逻辑变化时递增，旧缓存键自然失效。
PARSER_VERSION = 1
REDIS_CHUNK = 256
REDIS_TTL_SECONDS = 24 * 3600
SOCKET_TIMEOUT_SECONDS = 0.5
OUTAGE_BACKOFF_SECONDS = 60
LOCAL_LIMIT = 2048
MAX_CONNECTIONS = 8

logger = logging.getLogger(__name__)
_clients = {}
_clients_lock = threading.Lock()


def _client(url):
    """按 Redis URL 复用线程安全客户端，避免每次读写都新建连接池。"""
    with _clients_lock:
        client = _clients.get(url)
        if client is None:
            client = redis.Redis.from_url(url, socket_timeout=SOCKET_TIMEOUT_SECONDS,
                socket_connect_timeout=SOCKET_TIMEOUT_SECONDS, retry_on_timeout=False,
                decode_responses=True, max_connections=MAX_CONNECTIONS)
            _clients[url] = client
        return client


class ManifestCache:
    """清单解析结果的批量缓存；任何缓存异常都退化为直读。"""

    def __init__(self):
        self._local = OrderedDict()
        self._lock = threading.Lock()
        self._disabled_until = 0.0

    def reset(self):
        """清空进程缓存与熔断状态，供测试和配置切换后重新探测 Redis。"""
        with self._lock:
            self._local.clear()
            self._disabled_until = 0.0
        with _clients_lock:
            _clients.clear()

    def _client(self):
        if time.monotonic() < self._disabled_until:
            return None
        try:
            return _client(get_settings().redis_url)
        except Exception:
            self._disable("create")
            return None

    def _disable(self, stage):
        self._disabled_until = time.monotonic() + OUTAGE_BACKOFF_SECONDS
        logger.warning("skill_manifest_cache unavailable during %s; reading storage directly", stage)

    def _local_get(self, key):
        with self._lock:
            value = self._local.get(key)
            if value is not None:
                self._local.move_to_end(key)
            return value

    def _local_put(self, values):
        with self._lock:
            for key, value in values.items():
                self._local[key] = value
                self._local.move_to_end(key)
            while len(self._local) > LOCAL_LIMIT:
                self._local.popitem(last=False)

    def load(self, keys):
        """按缓存键批量读取解析结果，返回已命中的字典。

        Args:
            keys: 有序缓存键列表；调用方保证其中不含凭据。

        Returns:
            ``{cache_key: {"name", "description", "manifest_error"}}``；
            未命中或缓存不可用时缺项，由调用方直读对象存储补齐。
        """
        result = {}
        missing = []
        for key in keys:
            value = self._local_get(key)
            if value is None:
                missing.append(key)
            else:
                result[key] = dict(value)
        if not missing:
            return result
        client = self._client()
        if client is None:
            return result
        try:
            for start in range(0, len(missing), REDIS_CHUNK):
                chunk = missing[start:start + REDIS_CHUNK]
                for key, raw in zip(chunk, client.mget(chunk)):
                    value = _decode(raw)
                    if value is not None:
                        result[key] = value
        except Exception:
            self._disable("mget")
            return result
        if result:
            self._local_put(result)
        return result

    def save(self, values, ttl=REDIS_TTL_SECONDS):
        """批量写回解析结果；Redis 失败只影响后续命中，不影响当前响应。"""
        if not values:
            return
        self._local_put(values)
        client = self._client()
        if client is None:
            return
        try:
            pipeline = client.pipeline(transaction=False)
            for key, value in values.items():
                pipeline.setex(key, ttl, json.dumps(value, ensure_ascii=False))
            pipeline.execute()
        except Exception:
            self._disable("write")


def _decode(raw):
    """解析缓存值并校验结构；坏值按未命中处理，不向调用方抛错。"""
    if raw is None:
        return None
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(value, dict):
        return None
    if set(value) != {"name", "description", "manifest_error"}:
        return None
    if value["name"] is not None and not isinstance(value["name"], str):
        return None
    if not isinstance(value["description"], str):
        return None
    if value["manifest_error"] is not None and not isinstance(value["manifest_error"], str):
        return None
    return {"name": value.get("name"), "description": value.get("description") or "",
            "manifest_error": value.get("manifest_error")}


def key(*, account_id, namespace, object_key, etag, parser_version=PARSER_VERSION):
    """组装不含凭据的缓存键；ETag 变化即视为新条目。"""
    normalized = str(etag or "").strip('"')
    return (f"skill-manifest:{parser_version}:{account_id}:{namespace}:"
            f"{object_key}:{normalized}")


cache = ManifestCache()
