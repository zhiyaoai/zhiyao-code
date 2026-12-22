"""chat/stream 端点链路测试。

用 mock 替代真实上游 HTTP，验证：
- 鉴权与租户隔离
- 额度预检（C 端不透支）
- 工具过滤
- SSE 帧格式
- 流后扣费与消息保存
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import datetime, timezone
from typing import Any
from unittest.mock import patch

import pytest

from app.core.security import encrypt_secret
from app.models.model_config import ApiKey, ModelConfig
from app.models.tenant import TenantType
from app.services.adapters import AdapterEvent
from tests.conftest import make_tenant, make_user


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


async def _make_model(db, tenant, *, protocol: str = "openai", fc: bool = True) -> ModelConfig:
    model = ModelConfig(
        tenant_id=tenant.id,
        name=f"test-{protocol}",
        provider="test",
        protocol=protocol,
        model_name="test-model",
        base_url="https://api.example.com/v1",
        capabilities={"fc": fc},
        max_tokens=1000,
        temperature=70,
        context_window=8000,
        credit_multiplier=100,
        is_default=True,
        status="active",
        created_at=_now(),
        updated_at=_now(),
    )
    db.add(model)
    await db.flush()

    db.add(
        ApiKey(
            tenant_id=tenant.id,
            model_config_id=model.id,
            key_cipher=encrypt_secret("sk-test-key"),
            key_hint="key",
            status="active",
            created_at=_now(),
            updated_at=_now(),
        )
    )
    await db.commit()
    await db.refresh(model)
    return model


async def _login(client, slug: str, username: str, password: str) -> dict[str, str]:
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": username, "password": password, "tenant_slug": slug},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}


async def _fake_gateway(**_: Any) -> AsyncIterator[AdapterEvent]:
    """模拟网关：输出文本 + usage + done。"""
    yield AdapterEvent(type="text", delta="你好")
    yield AdapterEvent(type="text", delta="，世界")
    yield AdapterEvent(type="usage", usage={"input": 100, "output": 20, "cached": 0})
    yield AdapterEvent(type="done", finish_reason="stop")


def _parse_sse(raw: str) -> list[tuple[str, dict]]:
    """解析 SSE 文本为 (event, data) 列表。"""
    import json

    result: list[tuple[str, dict]] = []
    for block in raw.split("\n\n"):
        if not block.strip():
            continue
        event_name = ""
        data_str = ""
        for line in block.split("\n"):
            if line.startswith("event:"):
                event_name = line[6:].strip()
            elif line.startswith("data:"):
                data_str = line[5:].strip()
        if data_str:
            try:
                result.append((event_name, json.loads(data_str)))
            except json.JSONDecodeError:
                pass
    return result


@pytest.mark.asyncio
async def test_stream_requires_auth(client) -> None:
    resp = await client.post(
        "/api/client/chat/stream", json={"model_id": 1, "messages": [{"role": "user", "content": "hi"}]}
    )
    assert resp.status_code == 401


@pytest.mark.asyncio
async def test_stream_missing_model_id(client, db) -> None:
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")
    headers = await _login(client, "acme", "alice", "password123")

    resp = await client.post(
        "/api/client/chat/stream",
        headers=headers,
        json={"messages": [{"role": "user", "content": "hi"}]},
    )
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_stream_rejects_foreign_tenant_model(client, db) -> None:
    """不能使用其他租户的模型。"""
    tenant_a = await make_tenant(db, slug="tenant-a")
    tenant_b = await make_tenant(db, slug="tenant-b")
    await make_user(db, tenant_a, username="alice", password="password123")
    model_b = await _make_model(db, tenant_b)

    headers = await _login(client, "tenant-a", "alice", "password123")
    resp = await client.post(
        "/api/client/chat/stream",
        headers=headers,
        json={"model_id": model_b.id, "messages": [{"role": "user", "content": "hi"}]},
    )

    assert resp.status_code == 404


@pytest.mark.asyncio
async def test_stream_byok_success(client, db) -> None:
    """B 端（BYOK）流式对话成功，不计费。"""
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")
    model = await _make_model(db, tenant)
    headers = await _login(client, "acme", "alice", "password123")

    with patch("app.api.client.chat.stream_gateway", _fake_gateway):
        resp = await client.post(
            "/api/client/chat/stream",
            headers=headers,
            json={"model_id": model.id, "messages": [{"role": "user", "content": "你好"}]},
        )

    assert resp.status_code == 200
    events = _parse_sse(resp.text)
    types = [e[0] for e in events]

    assert "start" in types
    assert "text" in types
    assert "done" in types

    # 文本正确拼接
    text = "".join(d["delta"] for t, d in events if t == "text")
    assert text == "你好，世界"


@pytest.mark.asyncio
async def test_stream_platform_tenant_blocked_by_quota(client, db) -> None:
    """个人工作区用平台池模型且余额为 0 → 预检拒绝（402）。

    构造方法：模型与 Key 都挂在平台租户，用户自己的租户余额为 0，
    此时计费方式为 PLATFORM（扣额度），必然被拦。
    """
    platform = await make_tenant(db, slug="default")
    model = await _make_model(db, platform)

    tenant = await make_tenant(
        db,
        slug="cuser",
        type_=TenantType.PERSONAL,
    )
    await make_user(db, tenant, username="carol", password="password123")
    headers = await _login(client, "cuser", "carol", "password123")

    resp = await client.post(
        "/api/client/chat/stream",
        headers=headers,
        json={"model_id": model.id, "messages": [{"role": "user", "content": "你好"}]},
    )

    assert resp.status_code == 402
    assert resp.json()["data"]["error_code"] == "QUOTA_EXCEEDED"


@pytest.mark.asyncio
async def test_stream_platform_tenant_deducts_quota(client, db) -> None:
    """个人工作区走平台池计费，成功后扣该用户自己的积分。"""
    from app.services.quota import QuotaService

    platform = await make_tenant(db, slug="default")
    model = await _make_model(db, platform)

    tenant = await make_tenant(
        db,
        slug="cuser2",
        type_=TenantType.PERSONAL,
    )
    user = await make_user(db, tenant, username="carol", password="password123")

    # 积分发到用户账本（账本按用户记账）
    quota = QuotaService(db)
    await quota.grant(tenant, user_id=user.id, amount=100_000)
    await db.commit()

    headers = await _login(client, "cuser2", "carol", "password123")

    with patch("app.api.client.chat.stream_gateway", _fake_gateway):
        resp = await client.post(
            "/api/client/chat/stream",
            headers=headers,
            json={"model_id": model.id, "messages": [{"role": "user", "content": "你好"}]},
        )

    assert resp.status_code == 200

    # 余额应减少（120 token → ceil(0.12) = 1）
    remaining = await quota.get_balance(user.id)
    assert remaining == 100_000 - 1


@pytest.mark.asyncio
async def test_stream_byok_does_not_deduct_quota(client, db) -> None:
    """团队给平台模型挂自己的 Key 后走 BYOK：不扣额度，但用量仍记录。"""
    from sqlalchemy import select

    from app.models.billing import UsageLog
    from app.services.quota import QuotaService

    platform = await make_tenant(db, slug="default")
    model = await _make_model(db, platform)

    tenant = await make_tenant(db, slug="team-b")
    user = await make_user(db, tenant, username="dave", password="password123")

    # 团队给平台模型挂自己的 Key
    db.add(
        ApiKey(
            tenant_id=tenant.id,
            model_config_id=model.id,
            key_cipher=encrypt_secret("sk-team-own-key"),
            key_hint="own1",
            status="active",
            created_at=_now(),
            updated_at=_now(),
        )
    )
    await db.commit()

    quota = QuotaService(db)
    await quota.grant(tenant, user_id=user.id, amount=1000)
    await db.commit()

    headers = await _login(client, "team-b", "dave", "password123")

    with patch("app.api.client.chat.stream_gateway", _fake_gateway):
        resp = await client.post(
            "/api/client/chat/stream",
            headers=headers,
            json={"model_id": model.id, "messages": [{"role": "user", "content": "你好"}]},
        )

    assert resp.status_code == 200

    # 积分没被扣
    assert await quota.get_balance(user.id) == 1000

    # 但用量仍被记录（企业要看真实成本）
    logs = list(
        (await db.execute(select(UsageLog).where(UsageLog.tenant_id == tenant.id)))
        .scalars()
        .all()
    )
    assert len(logs) == 1
    assert logs[0].tokens_input == 100
    assert logs[0].tokens_output == 20


@pytest.mark.asyncio
async def test_stream_filters_tools_when_no_fc(client, db) -> None:
    """模型不支持 function calling 时清空工具。"""
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")
    model = await _make_model(db, tenant, fc=False)
    headers = await _login(client, "acme", "alice", "password123")

    captured: dict[str, Any] = {}

    async def _spy_gateway(**kwargs: Any) -> AsyncIterator[AdapterEvent]:
        captured.update(kwargs)
        yield AdapterEvent(type="text", delta="ok")
        yield AdapterEvent(type="done", finish_reason="stop")

    tools = [{"type": "function", "function": {"name": "read_file", "description": "d"}}]

    with patch("app.api.client.chat.stream_gateway", _spy_gateway):
        await client.post(
            "/api/client/chat/stream",
            headers=headers,
            json={
                "model_id": model.id,
                "messages": [{"role": "user", "content": "hi"}],
                "tools": tools,
            },
        )

    assert captured["tools"] is None


@pytest.mark.asyncio
async def test_stream_passes_tools_when_fc_enabled(client, db) -> None:
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")
    model = await _make_model(db, tenant, fc=True)
    headers = await _login(client, "acme", "alice", "password123")

    captured: dict[str, Any] = {}

    async def _spy_gateway(**kwargs: Any) -> AsyncIterator[AdapterEvent]:
        captured.update(kwargs)
        yield AdapterEvent(type="text", delta="ok")
        yield AdapterEvent(type="done", finish_reason="stop")

    tools = [{"type": "function", "function": {"name": "read_file", "description": "d"}}]

    with patch("app.api.client.chat.stream_gateway", _spy_gateway):
        await client.post(
            "/api/client/chat/stream",
            headers=headers,
            json={
                "model_id": model.id,
                "messages": [{"role": "user", "content": "hi"}],
                "tools": tools,
            },
        )

    assert captured["tools"] == tools


@pytest.mark.asyncio
async def test_stream_saves_conversation_and_messages(client, db) -> None:
    """保存模式下自动创建会话并累计轮次。

    消息内容不再落服务端（工具在桌面端执行，服务端只能拿到残缺链），
    因此这里只断言「会话锚点被创建 + 轮次 +1」。
    """
    from sqlalchemy import select

    from app.models.model_config import Conversation

    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")
    model = await _make_model(db, tenant)
    headers = await _login(client, "acme", "alice", "password123")

    with patch("app.api.client.chat.stream_gateway", _fake_gateway):
        resp = await client.post(
            "/api/client/chat/stream",
            headers=headers,
            json={
                "model_id": model.id,
                "messages": [{"role": "user", "content": "给登录页加验证"}],
                "save": True,
            },
        )

    assert resp.status_code == 200

    convs = list((await db.execute(select(Conversation))).scalars().all())
    assert len(convs) == 1
    assert convs[0].title == "给登录页加验证"
    # 一次 /stream = 一轮对话
    assert convs[0].message_count == 1


@pytest.mark.asyncio
async def test_multi_turn_increments_round_count(client, db) -> None:
    """多轮对话：轮次累加，不会因重复保存同一句 user 而虚高。

    每轮之间 sleep 0.6s：/chat/stream 限流为「1 秒 2 次」，
    连发会撞 429，那是中间件行为而非计数逻辑。
    """
    import asyncio

    from sqlalchemy import select

    from app.models.model_config import Conversation

    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")
    model = await _make_model(db, tenant)
    headers = await _login(client, "acme", "alice", "password123")

    with patch("app.api.client.chat.stream_gateway", _fake_gateway):
        first = await client.post(
            "/api/client/chat/stream",
            headers=headers,
            json={"model_id": model.id, "messages": [{"role": "user", "content": "第一问"}]},
        )
        conv_id = next(d["conversation_id"] for e, d in _parse_sse(first.text) if e == "start")

        for _ in range(2):
            await asyncio.sleep(0.6)
            resp = await client.post(
                "/api/client/chat/stream",
                headers=headers,
                json={
                    "model_id": model.id,
                    "conversation_id": conv_id,
                    "messages": [{"role": "user", "content": "同一个问题"}],
                },
            )
            assert resp.status_code == 200, f"请求被拒: {resp.status_code}"

    conv = (
        await db.execute(select(Conversation).where(Conversation.id == conv_id))
    ).scalars().first()
    assert conv is not None
    assert conv.message_count == 3


@pytest.mark.asyncio
async def test_stream_gateway_error_emits_error_event(client, db) -> None:
    """上游失败时输出 error 事件而非 500。"""
    from app.services.gateway import GatewayError

    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")
    model = await _make_model(db, tenant)
    headers = await _login(client, "acme", "alice", "password123")

    async def _failing_gateway(**_: Any) -> AsyncIterator[AdapterEvent]:
        yield AdapterEvent(type="text", delta="部分")
        raise GatewayError("上游返回 401: invalid key")

    with patch("app.api.client.chat.stream_gateway", _failing_gateway):
        resp = await client.post(
            "/api/client/chat/stream",
            headers=headers,
            json={"model_id": model.id, "messages": [{"role": "user", "content": "hi"}]},
        )

    assert resp.status_code == 200
    events = _parse_sse(resp.text)
    assert any(t == "error" for t, _ in events)


@pytest.mark.asyncio
async def test_list_conversations(client, db) -> None:
    """会话列表只返回元信息；消息详情接口已下线（内容改由本地保存）。"""
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")
    model = await _make_model(db, tenant)
    headers = await _login(client, "acme", "alice", "password123")

    with patch("app.api.client.chat.stream_gateway", _fake_gateway):
        await client.post(
            "/api/client/chat/stream",
            headers=headers,
            json={"model_id": model.id, "messages": [{"role": "user", "content": "测试会话"}]},
        )

    listed = await client.get("/api/client/chat/conversations", headers=headers)
    assert listed.status_code == 200
    items = listed.json()["data"]["items"]
    assert len(items) == 1
    assert items[0]["title"] == "测试会话"
    assert items[0]["message_count"] == 1

    # 详情接口已删除：消息内容不再由服务端提供
    detail = await client.get(
        f"/api/client/chat/conversations/{items[0]['id']}", headers=headers
    )
    assert detail.status_code in (404, 405)


@pytest.mark.asyncio
async def test_cannot_see_other_users_conversation(client, db) -> None:
    """不能看到同租户其他用户的会话（列表按 user_id 隔离）。"""
    tenant = await make_tenant(db, slug="acme")
    await make_user(db, tenant, username="alice", password="password123")
    await make_user(db, tenant, username="bob", password="password123")
    model = await _make_model(db, tenant)

    alice_headers = await _login(client, "acme", "alice", "password123")
    with patch("app.api.client.chat.stream_gateway", _fake_gateway):
        await client.post(
            "/api/client/chat/stream",
            headers=alice_headers,
            json={"model_id": model.id, "messages": [{"role": "user", "content": "alice 的会话"}]},
        )

    bob_headers = await _login(client, "acme", "bob", "password123")
    bob_list = await client.get("/api/client/chat/conversations", headers=bob_headers)

    assert bob_list.status_code == 200
    assert bob_list.json()["data"]["items"] == []
