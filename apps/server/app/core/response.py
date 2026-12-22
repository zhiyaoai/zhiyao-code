"""统一响应格式与业务异常。

对应 docs/05-API规范.md §1.2。
"""

from __future__ import annotations

from typing import Any, Generic, TypeVar

from pydantic import BaseModel

T = TypeVar("T")


class ApiResponse(BaseModel, Generic[T]):
    """统一响应包装。"""

    code: int = 200
    message: str = "success"
    data: T | None = None


def ok(data: Any = None, message: str = "success") -> dict[str, Any]:
    """成功响应。"""
    return {"code": 200, "message": message, "data": data}


def fail(code: int, message: str, error_code: str | None = None, **extra: Any) -> dict[str, Any]:
    """失败响应。"""
    data: dict[str, Any] = {}
    if error_code:
        data["error_code"] = error_code
    data.update(extra)
    return {"code": code, "message": message, "data": data or None}


class AppError(Exception):
    """业务异常基类。"""

    code: int = 500
    error_code: str | None = None

    def __init__(self, message: str, *, error_code: str | None = None, **extra: Any) -> None:
        super().__init__(message)
        self.message = message
        self.error_code = error_code or self.error_code
        self.extra = extra


class BadRequestError(AppError):
    code = 400


class UnauthorizedError(AppError):
    code = 401


class ForbiddenError(AppError):
    code = 403


class NotFoundError(AppError):
    code = 404


class ConflictError(AppError):
    code = 409


class QuotaExceededError(AppError):
    """额度不足。C 端专用，绝不允许透支。"""

    code = 402
    error_code = "QUOTA_EXCEEDED"
