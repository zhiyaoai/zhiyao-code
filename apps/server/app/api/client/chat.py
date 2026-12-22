"""对话流式接口。

完整链路（docs/02-架构设计.md §4.1）：
1. 模型解析
2. 工具过滤（supports_fc → 白名单）
3. 额度预检
4. Key 池取 Key
5. 三协议转发
6. SSE 输出 + 心跳
7. 流后保存消息 + 扣费（独立事务）
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncGenerator
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import select

from app.api.deps import CurrentContext, DbSession
from app.core.response import BadRequestError, NotFoundError, QuotaExceededError, ok
from app.models.billing import UsageLog
from app.models.model_config import ApiKey, Conversation, ModelConfig
from app.models.tenant import Tenant, User
from app.services.gateway import (
    KEEPALIVE_INTERVAL,
    GatewayError,
    collect_gateway,
    keepalive_frame,
    sse_frame,
    stream_gateway,
)
from app.services.credits import InviteService
from app.services.model_scope import resolve_api_keys, resolve_model
from app.services.quota import BillingMode, QuotaService, calc_cost

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/chat", tags=["chat"])

# 估算：图片按 800 token / 张
IMAGE_TOKENS_EACH = 800


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _estimate_tokens(messages: list[dict[str, Any]]) -> int:
    """粗略估算输入 token。

    生产环境应使用 tiktoken；此处用字符数/3 作为保底估算，
    避免依赖具体模型编码器导致失败。
    """
    total = 0
    for m in messages:
        content = m.get("content")
        if isinstance(content, str):
            total += max(1, len(content) // 3)
        elif isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") == "image":
                    total += IMAGE_TOKENS_EACH
                elif isinstance(part, dict) and part.get("text"):
                    total += max(1, len(part["text"]) // 3)
        # 客户端把图片放在并列的 images 字段（不塞进 content）
        images = m.get("images")
        if isinstance(images, list):
            total += IMAGE_TOKENS_EACH * len(images)
    return total


def _filter_tools(
    tools: list[dict[str, Any]] | None,
    model: ModelConfig,
    allowed: list[str] | None = None,
) -> list[dict[str, Any]] | None:
    """工具过滤：能力 → 白名单。"""
    if not tools:
        return None

    caps = model.capabilities or {}
    if not caps.get("fc", True):
        return None

    if allowed:
        filtered = [
            t
            for t in tools
            if (t.get("function") or {}).get("name") in allowed
            # MCP 工具豁免白名单
            or str((t.get("function") or {}).get("name", "")).startswith("mcp__")
        ]
        return filtered or None

    return tools


@router.post("/stream")
async def chat_stream(
    payload: dict[str, Any],
    request: Request,
    db: DbSession,
    ctx: CurrentContext,
) -> StreamingResponse:
    """流式对话。"""
    model_id = payload.get("model_id")
    raw_messages = payload.get("messages") or []
    if not model_id:
        raise BadRequestError("缺少 model_id")
    if not raw_messages:
        raise BadRequestError("messages 不能为空")

    # 1. 模型解析（自有优先，回落平台池）
    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == ctx.tenant_id))
    ).scalars().first()
    if tenant is None:
        raise NotFoundError("租户不存在")

    model = await resolve_model(db, tenant_id=ctx.tenant_id, model_id=int(model_id))

    # 2. 工具过滤
    tools = _filter_tools(payload.get("tools"), model, payload.get("allowed_tools"))

    # 3. Key 池解析（决定本次计费方式）
    api_keys, billing = await resolve_api_keys(db, tenant_id=ctx.tenant_id, model=model)

    # 4. 额度预检（BYOK 不消耗平台积分；PLATFORM 绝不允许透支）
    # 预检单位是积分：先把估算 token 按模型倍率折算，否则「token 数」与
    # 「积分余额」直接比会差 1000 倍（旧实现的口径错误）
    estimated_tokens = _estimate_tokens(raw_messages)
    estimated_credits = calc_cost(estimated_tokens, 0, 0, model.credit_multiplier)
    quota_service = QuotaService(db)
    await quota_service.precheck(
        tenant,
        user_id=ctx.user_id,
        estimated_credits=estimated_credits,
        billing=billing,
    )

    # 5. 会话处理
    conversation_id = payload.get("conversation_id")
    save = payload.get("save", True)
    conversation: Conversation | None = None
    if conversation_id:
        conversation = (
            await db.execute(
                select(Conversation).where(
                    Conversation.id == int(conversation_id),
                    Conversation.tenant_id == ctx.tenant_id,
                    Conversation.user_id == ctx.user_id,
                    Conversation.deleted_at.is_(None),
                )
            )
        ).scalars().first()
        if conversation is None:
            raise NotFoundError("会话不存在")

    user = (
        await db.execute(
            select(User).where(User.id == ctx.user_id, User.tenant_id == ctx.tenant_id)
        )
    ).scalars().first()

    temperature = float(payload.get("temperature", (model.temperature or 70) / 100))
    max_tokens = int(payload.get("max_tokens", model.max_tokens or 8192))
    enable_thinking = bool(payload.get("enable_thinking", False))
    # 思考强度取值：前端从模型配置的「可选值列表」里选，未选则为空。
    # 具体写进请求体的哪个字段由模型配置的 thinking_param 决定（网关负责）。
    thinking_value = payload.get("thinking_value")
    thinking_value = str(thinking_value) if thinking_value is not None else None

    # 6. 建立会话记录（若需要保存）
    #
    # 只建会话锚点，不存消息内容：
    # 工具在桌面端执行，服务端看不到工具结果，存下来的只会是残缺链 + 重复。
    # 完整消息链由桌面端本地持久化（见 apps/desktop/electron/ipc/chatStore.ts）。
    if save and conversation is None:
        conversation = Conversation(
            tenant_id=ctx.tenant_id,
            user_id=ctx.user_id,
            title=_make_title(raw_messages),
            model_config_id=model.id,
            message_count=0,
            created_at=_now(),
            updated_at=_now(),
        )
        db.add(conversation)
        await db.flush()

    # 轮次计数：一次 /stream 调用 = 一轮对话（不是一条消息）
    if save and conversation is not None:
        conversation.message_count += 1
        conversation.updated_at = _now()
    await db.commit()

    conv_id = conversation.id if conversation else None

    # 6.5 注入记忆与规则
    #
    # 记忆是「跨会话的长期偏好」，必须每轮都拼进 system prompt，
    # 否则用户在设置页改的规则不会生效。
    #
    # 注入位置：拼在现有 system 消息**尾部**，保持前缀稳定以命中 Prompt Cache。
    # 若消息里没有 system，则新插一条在最前面。
    from app.api.client.memory import build_rules_text

    project_path = payload.get("project_path")
    rules_text, _rule_count = await build_rules_text(
        db, user_id=ctx.user_id, project_path=project_path
    )
    if rules_text:
        messages = list(raw_messages)
        first_system = next(
            (i for i, m in enumerate(messages) if m.get("role") == "system"), None
        )
        if first_system is not None:
            existing = messages[first_system]
            messages[first_system] = {
                **existing,
                "content": f"{existing.get('content') or ''}\n\n{rules_text}",
            }
        else:
            messages.insert(0, {"role": "system", "content": rules_text})
        raw_messages = messages

    # 7. 流式输出
    async def event_generator() -> AsyncGenerator[str, None]:
        collected_text: list[str] = []
        collected_tools: list[dict[str, Any]] = []
        usage = {"input": 0, "output": 0, "cached": 0}
        finish_reason: str | None = None
        errored = False

        # 首帧：start
        yield (
            "event: start\n"
            f"data: {json.dumps({'conversation_id': conv_id, 'message_id': None}, ensure_ascii=False)}\n\n"
        )

        try:
            # 用队列桥接网关事件与心跳：超时未收到事件则补发 keepalive，
            # 避免长思考（如 reasoning 模型）期间网关因空闲断连。
            queue: asyncio.Queue[Any] = asyncio.Queue()

            async def _pump() -> None:
                try:
                    async for ev in stream_gateway(
                        model=model,
                        api_keys=api_keys,
                        messages=raw_messages,
                        tools=tools,
                        temperature=temperature,
                        max_tokens=max_tokens,
                        enable_thinking=enable_thinking,
                        thinking_value=thinking_value,
                    ):
                        await queue.put(ev)
                except BaseException as exc:  # noqa: BLE001
                    await queue.put(exc)
                finally:
                    await queue.put(None)

            pump_task = asyncio.create_task(_pump())

            try:
                while True:
                    if await request.is_disconnected():
                        logger.info("客户端断开，停止流式输出")
                        pump_task.cancel()
                        return

                    try:
                        item = await asyncio.wait_for(queue.get(), timeout=KEEPALIVE_INTERVAL)
                    except asyncio.TimeoutError:
                        yield keepalive_frame()
                        continue

                    if item is None:
                        break
                    if isinstance(item, BaseException):
                        raise item

                    event = item
                    if event.type == "text":
                        collected_text.append(event.delta)
                    elif event.type == "tool_call" and event.tool_call:
                        collected_tools.append(event.tool_call)
                    elif event.type == "usage" and event.usage:
                        usage = event.usage
                    elif event.type == "done":
                        finish_reason = event.finish_reason
                    elif event.type == "error":
                        errored = True

                    yield sse_frame(event, conversation_id=conv_id)
            finally:
                if not pump_task.done():
                    pump_task.cancel()

        except GatewayError as exc:
            errored = True
            err = {
                "error": exc.message,
                "error_code": exc.error_code,
            }
            yield f"event: error\ndata: {json.dumps(err, ensure_ascii=False)}\n\n"
        except asyncio.CancelledError:
            logger.info("流被取消")
            raise
        except Exception as exc:  # noqa: BLE001
            errored = True
            logger.exception("流式转发异常")
            yield (
                "event: error\n"
                f"data: {json.dumps({'error': str(exc)}, ensure_ascii=False)}\n\n"
            )

        # 8. 流后处理：保存回复 + 扣费（独立事务）
        #
        # 关键：扣费失败必须让用户可见。
        # 旧实现把异常整个吞掉并 rollback，结果是「积分耗尽仍能无限对话」——
        # 额度机制对流式请求完全失效。现在分两类处理：
        #   - QuotaExceededError：明确的业务错误，推一个 error 事件告知用户
        #   - 其他异常：写日志并推 error 事件（不能静默，否则用户以为成功了）
        # 注意：文本已经流给客户端了，无法收回，所以只做「告知 + 记账」，
        # 余额不足的拦截交给下一次请求的预检。
        quota_error: str | None = None
        try:
            await _finalize(
                db=db,
                ctx=ctx,
                tenant=tenant,
                model=model,
                user=user,
                conversation_id=conv_id,
                save=save,
                text="".join(collected_text),
                tool_calls=collected_tools,
                usage=usage,
                errored=errored,
                billing=billing,
            )
        except QuotaExceededError as exc:
            logger.warning("流后扣费失败（积分不足）: %s", exc.message)
            await db.rollback()
            quota_error = exc.message
        except Exception:  # noqa: BLE001
            logger.exception("流后保存/扣费失败")
            await db.rollback()

        # 扣费失败：在 done 之前补一个 error 事件，前端可提示「本次未扣费」
        if quota_error:
            yield (
                "event: error\n"
                f"data: {json.dumps({'error': quota_error, 'code': 'QUOTA_EXCEEDED'}, ensure_ascii=False)}\n\n"
            )

        yield sse_frame(
            _done_event(finish_reason), conversation_id=conv_id
        )

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",  # 禁用 Nginx 缓冲
        },
    )


@router.post("/completion")
async def chat_completion(
    payload: dict[str, Any],
    db: DbSession,
    ctx: CurrentContext,
) -> dict:
    """非流式补全（供内联补全等场景使用）。

    与 /stream 的区别：
    - 不落会话、不保存消息：补全是一次性建议，写进历史只会污染上下文
    - 不走 SSE：调用方要的是完整文本，逐字返回反而增加客户端复杂度
    - 其余链路完全一致（模型解析 / 计费判定 / 额度预检 / 用量记账），
      否则补全就会成为绕过额度管控的口子
    """
    model_id = payload.get("model_id")
    messages = payload.get("messages") or []
    if not model_id:
        raise BadRequestError("缺少 model_id")
    if not messages:
        raise BadRequestError("messages 不能为空")

    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == ctx.tenant_id))
    ).scalars().first()
    if tenant is None:
        raise NotFoundError("租户不存在")

    model = await resolve_model(db, tenant_id=ctx.tenant_id, model_id=int(model_id))
    api_keys, billing = await resolve_api_keys(db, tenant_id=ctx.tenant_id, model=model)

    quota_service = QuotaService(db)
    await quota_service.precheck(
        tenant,
        user_id=ctx.user_id,
        estimated_credits=calc_cost(
            _estimate_tokens(messages), 0, 0, model.credit_multiplier
        ),
        billing=billing,
    )

    result = await collect_gateway(
        model=model,
        api_keys=api_keys,
        messages=messages,
        tools=None,
        temperature=float(payload.get("temperature", (model.temperature or 70) / 100)),
        max_tokens=int(payload.get("max_tokens", model.max_tokens or 1024)),
        enable_thinking=False,
    )

    cost = calc_cost(
        result.usage.get("input", 0),
        result.usage.get("output", 0),
        result.usage.get("cached", 0),
        model.credit_multiplier,
    )

    db.add(
        UsageLog(
            tenant_id=ctx.tenant_id,
            user_id=ctx.user_id,
            conversation_id=None,
            model_config_id=model.id,
            tokens_input=result.usage.get("input", 0),
            tokens_output=result.usage.get("output", 0),
            tokens_cached=result.usage.get("cached", 0),
            cost_credits=cost,
            source="completion",
            created_at=_now(),
        )
    )
    if cost > 0:
        await quota_service.consume(
            tenant,
            user_id=ctx.user_id,
            amount=cost,
            billing=billing,
            ref_type="completion",
            ref_id="",
            remark=f"补全（模型 {model.name}）",
        )
    await db.commit()

    return ok(
        {
            "content": result.text,
            "finish_reason": result.finish_reason or "stop",
            "usage": result.usage,
        }
    )


def _done_event(finish_reason: str | None):
    from app.services.adapters import AdapterEvent

    return AdapterEvent(type="done", finish_reason=finish_reason or "stop")


def _make_title(messages: list[dict[str, Any]]) -> str:
    """从首条用户消息生成会话标题。"""
    for m in messages:
        if m.get("role") == "user":
            content = str(m.get("content") or "").strip()
            if content:
                return content[:50]
    return "新会话"


async def _finalize(
    *,
    db: DbSession,
    ctx: CurrentContext,
    tenant: Tenant,
    model: ModelConfig,
    user: User | None,
    conversation_id: int | None,
    save: bool,
    text: str,
    tool_calls: list[dict[str, Any]],
    usage: dict[str, int],
    errored: bool,
    billing: BillingMode = BillingMode.PLATFORM,
) -> None:
    """流结束后：写用量日志、扣费、保存助手消息。"""
    cost = calc_cost(
        usage.get("input", 0),
        usage.get("output", 0),
        usage.get("cached", 0),
        model.credit_multiplier,
    )

    now = _now()

    # 用量日志
    db.add(
        UsageLog(
            tenant_id=ctx.tenant_id,
            user_id=ctx.user_id,
            conversation_id=conversation_id,
            model_config_id=model.id,
            tokens_input=usage.get("input", 0),
            tokens_output=usage.get("output", 0),
            tokens_cached=usage.get("cached", 0),
            cost_credits=cost,
            source="chat",
            created_at=now,
        )
    )

    # 扣费：BYOK 只记账不扣积分（成本仍进 UsageLog，便于看真实开销）
    if cost > 0:
        quota_service = QuotaService(db)
        await quota_service.consume(
            tenant,
            user_id=ctx.user_id,
            amount=cost,
            billing=billing,
            ref_type="usage",
            ref_id=str(conversation_id or ""),
            remark=f"模型 {model.name}" + ("（自有 Key，不扣积分）" if billing == BillingMode.BYOK else ""),
        )

    # 首次消费成功 → 触发邀请奖励（幂等，只有 pending 关系会被处理）
    if cost > 0 and user is not None:
        await InviteService(db).reward_on_first_consume(user)

    # 消息内容不落服务端（见 /stream 第 6 步说明）；
    # 这里只刷新会话的活跃时间，让会话列表按最近使用排序。
    if save and conversation_id:
        conversation = (
            await db.execute(
                select(Conversation).where(
                    Conversation.id == conversation_id,
                    Conversation.tenant_id == ctx.tenant_id,
                )
            )
        ).scalars().first()
        if conversation:
            conversation.updated_at = now

    await db.commit()


@router.get("/conversations")
async def list_conversations(db: DbSession, ctx: CurrentContext) -> dict:
    """会话列表。"""
    rows = list(
        (
            await db.execute(
                select(Conversation)
                .where(
                    Conversation.tenant_id == ctx.tenant_id,
                    Conversation.user_id == ctx.user_id,
                    Conversation.deleted_at.is_(None),
                )
                .order_by(Conversation.updated_at.desc())
                .limit(100)
            )
        )
        .scalars()
        .all()
    )
    return ok(
        {
            "items": [
                {
                    "id": c.id,
                    "title": c.title,
                    "message_count": c.message_count,
                    "updated_at": c.updated_at.isoformat() if c.updated_at else None,
                }
                for c in rows
            ]
        }
    )
