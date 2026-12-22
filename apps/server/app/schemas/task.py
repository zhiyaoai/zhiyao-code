"""任务同步与审批的请求模型。

对应 docs/05-API规范.md（任务同步）与 docs/03-数据模型.md §4.6。
"""

from __future__ import annotations

from pydantic import BaseModel, Field


class DiffHunk(BaseModel):
    """变更片段（只存片段，不存完整文件）。"""

    path: str = Field(max_length=500, description="项目相对路径")
    old_start: int = 0
    old_lines: int = 0
    new_start: int = 0
    new_lines: int = 0
    type: str = Field(default="modify", description="add / delete / modify")
    old_content: str = ""
    new_content: str = ""


class TestResultPayload(BaseModel):
    """测试结果。"""

    passed: int = 0
    failed: int = 0
    summary: str = ""


class TaskSyncRequest(BaseModel):
    """桌面端同步任务结果。"""

    task_id: str = Field(min_length=1, max_length=64)
    title: str = Field(default="", max_length=200)
    status: str = Field(
        default="completed",
        pattern="^(running|completed|failed|pending_approval|approved|rejected)$",
    )
    conversation_id: int | None = None
    duration_ms: int = 0
    model_config_id: int | None = None
    diff: list[DiffHunk] = Field(default_factory=list)
    test_result: TestResultPayload | None = None
    risk_assessment: str = ""


class TaskDecisionRequest(BaseModel):
    """审批决策。"""

    decision: str = Field(pattern="^(approve|reject|request_changes)$")
    comment: str = Field(default="", max_length=2000)
