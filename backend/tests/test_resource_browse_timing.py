"""验证资源目录计时的响应契约与日志数据边界。"""

import logging
from uuid import UUID

import pytest

from app.files import browse_timing, shared
from test_auth import accounts, register
from test_resources import access_for, resource_store


def test_browse_reports_phase_durations_without_resource_identifiers(accounts, resource_store, caplog):
    (client, _, _), db = accounts
    register(client)
    actor = access_for(client, db)
    path = "private-fixture/report.txt"
    query = "private-fixture"
    key = shared.object_key(actor.user_id, path)
    resource_store[0][key] = b"fixture"

    with caplog.at_level(logging.INFO, logger=browse_timing.logger.name):
        result = client.get("/resources/browse", params={"q": query}, headers={"X-Request-ID": "external-id"})

    assert result.status_code == 200
    assert [item["path"] for item in result.json()["items"] if item["kind"] == "file"] == [path]
    request_id = result.headers["X-Request-ID"]
    assert str(UUID(request_id)) == request_id
    timings = {}
    for entry in result.headers["Server-Timing"].split(", "):
        name, value = entry.split(";dur=")
        timings[name] = float(value)
    assert {"browse", "lock", "reconcile", "directory"} <= timings.keys()
    assert all(0 <= value <= timings["browse"] for value in timings.values())
    assert "oss_objects" not in result.headers["Server-Timing"]
    records = [record.getMessage() for record in caplog.records if record.name == browse_timing.logger.name]
    assert len(records) == 1
    assert f"request_id={request_id}" in records[0]
    assert "status=200" in records[0]
    assert "oss_list" in records[0] and "oss_objects" in records[0]
    assert all(private not in records[0] for private in (path, query, key, str(actor.user_id), "external-id"))
    assert browse_timing.timed_objects(resource_store[0]) is resource_store[0]


def test_failed_browse_logs_status_without_path(accounts, resource_store, caplog):
    (client, _, _), _ = accounts
    register(client)
    absent = "nonexistent-private-folder"
    with caplog.at_level(logging.INFO, logger=browse_timing.logger.name):
        response = client.get("/resources/browse", params={"path": absent})
    assert response.status_code == 404
    records = [record.getMessage() for record in caplog.records if record.name == browse_timing.logger.name]
    assert len(records) == 1
    assert "status=404" in records[0]
    assert absent not in records[0]


def test_incomplete_oss_listing_still_reports_time(monkeypatch):
    ticks = iter((0.0, 1.0, 1.1, 2.0, 2.3, 3.0))
    monkeypatch.setattr(browse_timing, "perf_counter", lambda: next(ticks))

    def source():
        yield {"Key": "not logged"}
        raise RuntimeError("provider failure")

    with browse_timing.BrowseTiming() as timing:
        with pytest.raises(RuntimeError, match="provider failure"):
            list(browse_timing.timed_objects(source()))

    assert timing.durations["oss_list"] == pytest.approx(0.4)
    assert timing.durations["browse"] == 3.0
    assert timing.counts == {"oss_objects": 1}
