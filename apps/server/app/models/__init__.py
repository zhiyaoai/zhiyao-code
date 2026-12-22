"""模型聚合导出。

导入本模块即可让所有模型注册到 Base.metadata，供建表使用。
"""

from app.models.billing import (
    AuditLog,
    CreditPackage,
    InviteRelation,
    Order,
    Plan,
    QuotaLedger,
    RedemptionCode,
    RedemptionCodeUse,
    Subscription,
    UsageLog,
)
from app.models.model_config import ApiKey, Conversation, ModelConfig
from app.models.memory import UserMemory
from app.models.settings import (
    PaymentConfig,
    SmsCode,
    SmsConfig,
    SsoConfig,
    SystemSetting,
)
from app.models.skill import Skill, SkillFile
from app.models.task import Task, TaskDecision
from app.models.tenant import (
    BigIntPK,
    DeviceCode,
    DeviceCodeStatus,
    Tenant,
    TenantStatus,
    TenantType,
    User,
    UserRole,
    UserSession,
)

__all__ = [
    # tenant
    "BigIntPK",
    "Tenant",
    "TenantType",
    "TenantStatus",
    "User",
    "UserRole",
    "UserSession",
    "DeviceCode",
    "DeviceCodeStatus",
    "UserMemory",
    # model_config
    "ModelConfig",
    "ApiKey",
    "Conversation",
    # billing
    "UsageLog",
    "QuotaLedger",
    "Plan",
    "Subscription",
    "Order",
    "CreditPackage",
    "InviteRelation",
    "RedemptionCode",
    "RedemptionCodeUse",
    "AuditLog",
    # settings
    "SystemSetting",
    "PaymentConfig",
    "SmsConfig",
    "SsoConfig",
    "SmsCode",
    # task
    "Task",
    "TaskDecision",
    # skill
    "Skill",
    "SkillFile",
]
