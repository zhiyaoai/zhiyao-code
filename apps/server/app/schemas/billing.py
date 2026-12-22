"""C 端计费相关的请求与响应模型。"""

from __future__ import annotations

from pydantic import BaseModel, Field


class OrderCreateRequest(BaseModel):
    """创建订单。"""

    plan_id: int = Field(ge=1)


class PlanHighlight(BaseModel):
    """套餐权益清单的一行。

    为什么单独建模而不是让运营随手写 `features` 的任意 JSON：
    前端要把它渲染成带图标 + 强调色的列表（参考 TRAE 的订阅卡），
    形状必须固定，否则前端只能 `Object.values()` 猜语义。

    - `text`：主文案，如「2,000 积分/月」
    - `emphasis`：是否用强调色（对应参考图里绿色的「2,000 积分/月」）
    """

    text: str
    emphasis: bool = False


class PlanFeatures(BaseModel):
    """`plans.features` 的规范化结构。

    历史数据里 `features` 只有 `{desc, support}` 两个自由字段，
    为了不破坏已上线的套餐，这里全部给默认值：
    旧数据读出来 `highlights` 为空数组，前端降级为只显示 desc。

    - `badge`：参考图里卡片右上角的角标，如「限时优惠」
    - `original_price_cents`：划线原价（分），0 表示不展示
    """

    desc: str = ""
    support: str = ""
    highlights: list[PlanHighlight] = Field(default_factory=list)
    badge: str = ""
    original_price_cents: int = 0
