"""收集资源目录请求的分段耗时，不记录资源标识或内容。"""

import logging
from contextlib import contextmanager
from contextvars import ContextVar
from time import perf_counter
from uuid import uuid4

logger = logging.getLogger(__name__)
_active = ContextVar("resource_browse_timing", default=None)
_public_stages = ("browse", "lock", "reconcile", "directory", "response")


class BrowseTiming:
    """一次目录请求的计时；子阶段包含在父阶段中，不应重复相加。"""

    def __enter__(self):
        self.request_id = str(uuid4())
        self.durations = {}
        self.counts = {}
        self.started = perf_counter()
        self.token = _active.set(self)
        return self

    def __exit__(self, *_):
        self.add_duration("browse", perf_counter() - self.started)
        _active.reset(self.token)

    def add_duration(self, name, seconds):
        self.durations[name] = self.durations.get(name, 0.0) + seconds

    def finish(self, response, status_code):
        """记录内部分段；响应只公开粗粒度计时与服务器生成的关联 ID。"""
        elapsed = {name: round(value * 1000, 2) for name, value in self.durations.items()}
        # 默认日志级别下保留慢请求和失败；开启 INFO 时可以对照正常样本。
        level = logging.WARNING if elapsed["browse"] >= 1000 or status_code >= 400 else logging.INFO
        logger.log(level, "resource_browse_timing request_id=%s status=%s durations_ms=%s counts=%s",
                   self.request_id, status_code, elapsed, self.counts)
        if response is not None:
            response.headers["X-Request-ID"] = self.request_id
            response.headers.append("Server-Timing", ", ".join(
                f"{name};dur={elapsed[name]:.2f}" for name in _public_stages if name in elapsed))


@contextmanager
def timing_stage(name):
    """累加当前目录请求中同名阶段的实际耗时。"""
    timing = _active.get()
    if timing is None:
        yield
        return
    started = perf_counter()
    try:
        yield
    finally:
        timing.add_duration(name, perf_counter() - started)


def timing_count(name, value):
    """累加不含标识的计数；其他入口不保存计数。"""
    timing = _active.get()
    if timing is not None:
        timing.counts[name] = timing.counts.get(name, 0) + value


def timed_objects(items):
    """仅统计从存储迭代器取数的时间，排除调用方处理。"""
    timing = _active.get()
    return items if timing is None else _measure_objects(items, timing)


def _measure_objects(items, timing):
    source = iter(items)
    elapsed = 0.0
    count = 0
    try:
        while True:
            started = perf_counter()
            try:
                item = next(source)
            except StopIteration:
                return
            finally:
                elapsed += perf_counter() - started
            count += 1
            yield item
    finally:
        timing.add_duration("oss_list", elapsed)
        timing.counts["oss_objects"] = timing.counts.get("oss_objects", 0) + count
