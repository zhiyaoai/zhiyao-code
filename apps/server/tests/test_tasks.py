"""任务同步与审批测试。

重点验证：
1. 同步任务（幂等覆盖）
2. 列表与详情
3. 审批决策（批准 / 驳回 / 要求修改）
4. 未应用决策拉取与标记应用
5. 隐私红线：拒绝超大 diff 片段
6. 跨租户不可见
"""

from __future__ import annotations

import pytest

from tests.conftest import make_tenant, make_user


async def _headers(client, slug: str, username: str, password: str = "password123") -> dict:
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": username, "password": password, "tenant_slug": slug},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}


def _task_payload(task_id: str = "task-001") -> dict:
    return {
        "task_id": task_id,
        "title": "重构鉴权中间件",
        "status": "pending_approval",
        "duration_ms": 12_000,
        "diff": [
            {
                "path": "src/auth/middleware.ts",
                "old_start": 10,
                "old_lines": 3,
                "new_start": 10,
                "new_lines": 4,
                "type": "modify",
                "old_content": "export function auth() {}",
                "new_content": "export function auth() {\n  return true\n}",
            }
        ],
        "test_result": {"passed": 12, "failed": 0, "summary": "全部通过"},
        "risk_assessment": "低风险，仅改动内部函数",
    }


@pytest.mark.asyncio
async def test_sync_task_creates_record(client, db) -> None:
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="dev", role="owner")
    headers = await _headers(client, "acme", "dev")

    resp = await client.post("/api/client/tasks/sync", json=_task_payload(), headers=headers)
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert data["task_id"] == "task-001"
    assert data["status"] == "pending_approval"
    assert data["diff_count"] == 1


@pytest.mark.asyncio
async def test_sync_task_is_idempotent(client, db) -> None:
    tenant = await make_tenant(db, slug="acme2")
    await make_user(db, tenant, username="dev", role="owner")
    headers = await _headers(client, "acme2", "dev")

    await client.post("/api/client/tasks/sync", json=_task_payload(), headers=headers)

    updated = _task_payload()
    updated["status"] = "completed"
    updated["title"] = "已完成的鉴权重构"
    resp = await client.post("/api/client/tasks/sync", json=updated, headers=headers)
    assert resp.status_code == 200

    listing = await client.get("/api/client/tasks", headers=headers)
    items = listing.json()["data"]["items"]
    assert len(items) == 1
    assert items[0]["status"] == "completed"
    assert items[0]["title"] == "已完成的鉴权重构"


@pytest.mark.asyncio
async def test_list_and_get_task(client, db) -> None:
    tenant = await make_tenant(db, slug="acme3")
    await make_user(db, tenant, username="dev", role="owner")
    headers = await _headers(client, "acme3", "dev")

    await client.post("/api/client/tasks/sync", json=_task_payload("t-a"), headers=headers)
    await client.post("/api/client/tasks/sync", json=_task_payload("t-b"), headers=headers)

    listing = await client.get("/api/client/tasks", headers=headers)
    assert listing.json()["data"]["total"] == 2

    detail = await client.get("/api/client/tasks/t-a", headers=headers)
    assert detail.status_code == 200
    body = detail.json()["data"]
    assert body["task_id"] == "t-a"
    assert len(body["diff"]) == 1
    assert body["diff"][0]["path"] == "src/auth/middleware.ts"


@pytest.mark.asyncio
async def test_filter_by_status(client, db) -> None:
    tenant = await make_tenant(db, slug="acme4")
    await make_user(db, tenant, username="dev", role="owner")
    headers = await _headers(client, "acme4", "dev")

    payload_a = _task_payload("t-pending")
    payload_b = _task_payload("t-done")
    payload_b["status"] = "completed"
    await client.post("/api/client/tasks/sync", json=payload_a, headers=headers)
    await client.post("/api/client/tasks/sync", json=payload_b, headers=headers)

    resp = await client.get("/api/client/tasks?status=completed", headers=headers)
    items = resp.json()["data"]["items"]
    assert len(items) == 1
    assert items[0]["task_id"] == "t-done"


@pytest.mark.asyncio
async def test_approve_task(client, db) -> None:
    tenant = await make_tenant(db, slug="acme5")
    await make_user(db, tenant, username="dev", role="owner")
    headers = await _headers(client, "acme5", "dev")

    await client.post("/api/client/tasks/sync", json=_task_payload(), headers=headers)

    resp = await client.post(
        "/api/client/tasks/task-001/decision",
        json={"decision": "approve", "comment": "看起来不错"},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["status"] == "approved"

    detail = await client.get("/api/client/tasks/task-001", headers=headers)
    body = detail.json()["data"]
    assert body["status"] == "approved"
    assert body["decision"]["decision"] == "approve"
    assert body["decision"]["comment"] == "看起来不错"


@pytest.mark.asyncio
async def test_reject_task(client, db) -> None:
    tenant = await make_tenant(db, slug="acme6")
    await make_user(db, tenant, username="dev", role="owner")
    headers = await _headers(client, "acme6", "dev")

    await client.post("/api/client/tasks/sync", json=_task_payload(), headers=headers)
    resp = await client.post(
        "/api/client/tasks/task-001/decision",
        json={"decision": "reject", "comment": "改动范围过大"},
        headers=headers,
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["status"] == "rejected"


@pytest.mark.asyncio
async def test_request_changes_keeps_pending(client, db) -> None:
    tenant = await make_tenant(db, slug="acme7")
    await make_user(db, tenant, username="dev", role="owner")
    headers = await _headers(client, "acme7", "dev")

    await client.post("/api/client/tasks/sync", json=_task_payload(), headers=headers)
    resp = await client.post(
        "/api/client/tasks/task-001/decision",
        json={"decision": "request_changes", "comment": "请补充测试"},
        headers=headers,
    )
    assert resp.status_code == 200
    # 保持待审批，等桌面端修改后重新同步
    assert resp.json()["data"]["status"] == "pending_approval"


@pytest.mark.asyncio
async def test_pending_decisions_and_apply(client, db) -> None:
    tenant = await make_tenant(db, slug="acme8")
    await make_user(db, tenant, username="dev", role="owner")
    headers = await _headers(client, "acme8", "dev")

    await client.post("/api/client/tasks/sync", json=_task_payload(), headers=headers)
    await client.post(
        "/api/client/tasks/task-001/decision",
        json={"decision": "approve"},
        headers=headers,
    )

    pending = await client.get("/api/client/tasks/decisions/pending", headers=headers)
    items = pending.json()["data"]["items"]
    assert len(items) == 1
    decision_id = items[0]["id"]

    applied = await client.post(
        f"/api/client/tasks/decisions/{decision_id}/apply", headers=headers
    )
    assert applied.status_code == 200
    assert applied.json()["data"]["applied"] is True

    # 应用后不再出现在待处理列表
    pending2 = await client.get("/api/client/tasks/decisions/pending", headers=headers)
    assert len(pending2.json()["data"]["items"]) == 0


@pytest.mark.asyncio
async def test_reject_oversized_hunk(client, db) -> None:
    """隐私红线：拒绝把完整文件当片段同步。"""
    tenant = await make_tenant(db, slug="acme9")
    await make_user(db, tenant, username="dev", role="owner")
    headers = await _headers(client, "acme9", "dev")

    payload = _task_payload()
    payload["diff"][0]["new_content"] = "x" * 20_001

    resp = await client.post("/api/client/tasks/sync", json=payload, headers=headers)
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_cross_tenant_isolation(client, db) -> None:
    tenant_a = await make_tenant(db, slug="tenant-a")
    await make_user(db, tenant_a, username="alice", role="owner")
    tenant_b = await make_tenant(db, slug="tenant-b")
    await make_user(db, tenant_b, username="bob", role="owner")

    headers_a = await _headers(client, "tenant-a", "alice")
    headers_b = await _headers(client, "tenant-b", "bob")

    await client.post("/api/client/tasks/sync", json=_task_payload("secret-task"), headers=headers_a)

    # B 租户看不到 A 的任务
    listing = await client.get("/api/client/tasks", headers=headers_b)
    assert listing.json()["data"]["total"] == 0

    detail = await client.get("/api/client/tasks/secret-task", headers=headers_b)
    assert detail.status_code == 404


@pytest.mark.asyncio
async def test_cross_user_isolation_in_same_tenant(client, db) -> None:
    """同租户内不同用户的任务互相不可见（为将来的 team 工作区兜底）。"""
    tenant = await make_tenant(db, slug="team-x")
    await make_user(db, tenant, username="alice")
    await make_user(db, tenant, username="bob")

    headers_a = await _headers(client, "team-x", "alice")
    headers_b = await _headers(client, "team-x", "bob")

    await client.post("/api/client/tasks/sync", json=_task_payload("alice-task"), headers=headers_a)

    # B 看不到 A 的任务
    listing = await client.get("/api/client/tasks", headers=headers_b)
    assert listing.json()["data"]["total"] == 0

    assert (await client.get("/api/client/tasks/alice-task", headers=headers_b)).status_code == 404

    # B 也不能审批 A 的任务
    decide = await client.post(
        "/api/client/tasks/alice-task/decision",
        json={"decision": "approve"},
        headers=headers_b,
    )
    assert decide.status_code == 404


@pytest.mark.asyncio
async def test_task_not_found(client, db) -> None:
    tenant = await make_tenant(db, slug="acme10")
    await make_user(db, tenant, username="dev", role="owner")
    headers = await _headers(client, "acme10", "dev")

    resp = await client.get("/api/client/tasks/not-exist", headers=headers)
    assert resp.status_code == 404
