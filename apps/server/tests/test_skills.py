"""技能管理与技能市场接口测试。

重点验证：
1. 管理端 CRUD 正常，非平台管理员一律 403
2. 名称唯一 + 白名单校验（name 会作为客户端落盘目录名）
3. 列表不返回正文（避免响应膨胀），详情才带
4. 下架后客户端不可见、不可安装，但管理端仍可见
5. 安装上报累加计数
"""

from __future__ import annotations

import base64

import pytest

from app.models.tenant import UserRole
from tests.conftest import make_tenant, make_user


async def _login(client, slug: str, username: str, password: str) -> dict:
    resp = await client.post(
        "/api/client/auth/login",
        json={"username": username, "password": password, "tenant_slug": slug},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['data']['access_token']}"}


async def _setup_platform(db, slug: str = "default"):
    """平台租户 + 平台管理员。"""
    tenant = await make_tenant(db, slug=slug)
    user = await make_user(
        db, tenant, username="ops", password="password123", role=UserRole.OWNER
    )
    user.is_platform_admin = True
    await db.commit()
    return tenant, user


async def _setup_member(db, slug: str = "acme"):
    """普通工作区 + 普通成员（非平台管理员）。"""
    tenant = await make_tenant(db, slug=slug)
    user = await make_user(
        db, tenant, username="bob", password="password123", role=UserRole.MEMBER
    )
    await db.commit()
    return tenant, user


SKILL_PAYLOAD = {
    "name": "api-review",
    "title": "接口设计审查",
    "description": "审查 REST 接口设计是否合理，用户要求 review API 时使用",
    "content": "# 接口审查\n\n1. 检查命名\n2. 检查幂等\n",
    "version": "1.0.0",
    "category": "backend",
}


@pytest.mark.asyncio
async def test_create_and_list_skill(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    resp = await client.post("/api/admin/skills", headers=headers, json=SKILL_PAYLOAD)
    assert resp.status_code == 200, resp.text
    created = resp.json()["data"]
    assert created["name"] == "api-review"
    assert created["content"].startswith("# 接口审查")

    resp = await client.get("/api/admin/skills", headers=headers)
    assert resp.status_code == 200
    items = resp.json()["data"]["items"]
    assert len(items) == 1
    # 列表不带正文：几十条技能正文会把响应撑到几 MB
    assert "content" not in items[0]
    assert items[0]["title"] == "接口设计审查"


@pytest.mark.asyncio
async def test_duplicate_name_rejected(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    await client.post("/api/admin/skills", headers=headers, json=SKILL_PAYLOAD)
    resp = await client.post("/api/admin/skills", headers=headers, json=SKILL_PAYLOAD)
    assert resp.status_code == 409, resp.text


@pytest.mark.asyncio
async def test_invalid_name_rejected(client, db) -> None:
    """name 会作为客户端落盘目录名，必须拒绝路径分隔符与中文。"""
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    for bad in ("../escape", "有中文", "with space", "a/b"):
        resp = await client.post(
            "/api/admin/skills", headers=headers, json={**SKILL_PAYLOAD, "name": bad}
        )
        assert resp.status_code == 400, f"{bad} 应被拒绝：{resp.text}"


@pytest.mark.asyncio
async def test_update_and_publish(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    created = (
        await client.post("/api/admin/skills", headers=headers, json=SKILL_PAYLOAD)
    ).json()["data"]

    # 改内容 + 升版本
    resp = await client.patch(
        f"/api/admin/skills/{created['id']}",
        headers=headers,
        json={"content": "# 新版\n", "version": "1.1.0"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["version"] == "1.1.0"

    # 下架
    resp = await client.patch(
        f"/api/admin/skills/{created['id']}", headers=headers, json={"is_active": False}
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["is_active"] is False


@pytest.mark.asyncio
async def test_member_cannot_access_admin_skills(client, db) -> None:
    """普通成员访问管理端技能接口一律 403。"""
    await _setup_member(db)
    headers = await _login(client, "acme", "bob", "password123")

    resp = await client.get("/api/admin/skills", headers=headers)
    assert resp.status_code == 403, f"GET 应 403：{resp.text}"

    resp = await client.post("/api/admin/skills", headers=headers, json=SKILL_PAYLOAD)
    assert resp.status_code == 403, f"POST 应 403：{resp.text}"


@pytest.mark.asyncio
async def test_client_sees_only_active(client, db) -> None:
    await _setup_platform(db)
    admin_headers = await _login(client, "default", "ops", "password123")

    created = (
        await client.post("/api/admin/skills", headers=admin_headers, json=SKILL_PAYLOAD)
    ).json()["data"]

    # 普通用户（另一个工作区）看客户端市场
    await _setup_member(db)
    user_headers = await _login(client, "acme", "bob", "password123")

    resp = await client.get("/api/client/skills", headers=user_headers)
    assert resp.status_code == 200
    assert len(resp.json()["data"]["items"]) == 1

    # 详情带正文（安装需要）
    resp = await client.get("/api/client/skills/api-review", headers=user_headers)
    assert resp.status_code == 200
    assert resp.json()["data"]["content"].startswith("# 接口审查")

    # 下架后：列表为空、详情 404
    await client.patch(
        f"/api/admin/skills/{created['id']}", headers=admin_headers, json={"is_active": False}
    )
    resp = await client.get("/api/client/skills", headers=user_headers)
    assert resp.json()["data"]["items"] == []
    resp = await client.get("/api/client/skills/api-review", headers=user_headers)
    assert resp.status_code == 404

    # 但管理端仍能看到（运营要能重新上架）
    resp = await client.get("/api/admin/skills", headers=admin_headers)
    assert len(resp.json()["data"]["items"]) == 1


@pytest.mark.asyncio
async def test_report_installed_increments(client, db) -> None:
    await _setup_platform(db)
    admin_headers = await _login(client, "default", "ops", "password123")
    await client.post("/api/admin/skills", headers=admin_headers, json=SKILL_PAYLOAD)

    await _setup_member(db)
    user_headers = await _login(client, "acme", "bob", "password123")

    resp = await client.post("/api/client/skills/api-review/installed", headers=user_headers)
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["install_count"] == 1

    resp = await client.post("/api/client/skills/api-review/installed", headers=user_headers)
    assert resp.json()["data"]["install_count"] == 2


@pytest.mark.asyncio
async def test_delete_skill(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    created = (
        await client.post("/api/admin/skills", headers=headers, json=SKILL_PAYLOAD)
    ).json()["data"]

    resp = await client.delete(f"/api/admin/skills/{created['id']}", headers=headers)
    assert resp.status_code == 200

    resp = await client.get("/api/admin/skills", headers=headers)
    assert resp.json()["data"]["items"] == []


# ==================== 多文件（references/） ====================

MULTI_FILE_PAYLOAD = {
    **SKILL_PAYLOAD,
    "name": "multi-demo",
    "files": [
        {"path": "references/api.md", "content": "# API 参考\n\n端点说明。\n"},
        {"path": "references/errors.md", "content": "# 错误码\n\n| 码 | 含义 |\n"},
    ],
}


@pytest.mark.asyncio
async def test_create_with_files(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    resp = await client.post("/api/admin/skills", headers=headers, json=MULTI_FILE_PAYLOAD)
    assert resp.status_code == 200, resp.text
    created = resp.json()["data"]
    assert len(created["files"]) == 2
    paths = [f["path"] for f in created["files"]]
    assert paths == ["references/api.md", "references/errors.md"]

    # 详情回填要带 files（否则编辑时会丢掉附加文件）
    resp = await client.get(f"/api/admin/skills/{created['id']}", headers=headers)
    detail = resp.json()["data"]
    assert len(detail["files"]) == 2
    assert detail["files"][0]["content"].startswith("# API 参考")


@pytest.mark.asyncio
async def test_files_rejected_outside_allowed_dirs(client, db) -> None:
    """只收 references/ 与 scripts/；路径逃逸与顶层文件必须拒绝。

    scripts/ 现在是允许的（真实技能包普遍带脚本），但仍不允许
    hooks/、顶层文件、绝对路径与 `..`。
    """
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    bad_paths = [
        "hooks/post.md",
        "../escape.md",
        "references/../../x.md",
        "SKILL.md",
        "/abs/path.md",
        "C:/win.md",
        "other/file.md",
    ]
    for bad in bad_paths:
        resp = await client.post(
            "/api/admin/skills",
            headers=headers,
            json={
                **SKILL_PAYLOAD,
                "name": f"bad-{abs(hash(bad)) % 10000}",
                "files": [{"path": bad, "content": "# x"}],
            },
        )
        assert resp.status_code == 400, f"{bad} 应被拒绝：{resp.text}"


@pytest.mark.asyncio
async def test_files_accept_nested_and_scripts(client, db) -> None:
    """嵌套 references、scripts/、顶层辅助 md 都要能存进去。

    真实技能包：lark-im 有 references/card/components/（三层），
    lark-sheets 有 scripts/*.py，pdf 有顶层 REFERENCE.md / FORMS.md。
    """
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    payload = {
        **SKILL_PAYLOAD,
        "name": "nested-demo",
        "files": [
            {"path": "references/card/components/button.md", "content": "# 按钮\n"},
            {"path": "scripts/run.py", "content": "print('hi')\n"},
            {"path": "REFERENCE.md", "content": "# 参考\n"},
            {"path": "references/a.txt", "content": "非 md 也允许\n"},
        ],
    }
    resp = await client.post("/api/admin/skills", headers=headers, json=payload)
    assert resp.status_code == 200, resp.text
    paths = sorted(f["path"] for f in resp.json()["data"]["files"])
    assert paths == [
        "REFERENCE.md",
        "references/a.txt",
        "references/card/components/button.md",
        "scripts/run.py",
    ]


@pytest.mark.asyncio
async def test_files_reject_skill_md_and_top_non_md(client, db) -> None:
    """顶层只收 .md；SKILL.md 必须走 content 字段。"""
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    for bad in ("SKILL.md", "config.json", "run.py"):
        resp = await client.post(
            "/api/admin/skills",
            headers=headers,
            json={
                **SKILL_PAYLOAD,
                "name": f"bad-top-{abs(hash(bad)) % 10000}",
                "files": [{"path": bad, "content": "# x"}],
            },
        )
        assert resp.status_code == 400, f"{bad} 应被拒绝：{resp.text}"


@pytest.mark.asyncio
async def test_update_replaces_files(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    created = (
        await client.post("/api/admin/skills", headers=headers, json=MULTI_FILE_PAYLOAD)
    ).json()["data"]

    # 整体替换：只留一个文件
    resp = await client.patch(
        f"/api/admin/skills/{created['id']}",
        headers=headers,
        json={"files": [{"path": "references/api.md", "content": "# 新内容\n"}]},
    )
    assert resp.status_code == 200, resp.text
    files = resp.json()["data"]["files"]
    assert len(files) == 1
    assert files[0]["content"] == "# 新内容\n"

    # 不传 files 时不动附加文件（与「传空数组 = 删光」区分）
    resp = await client.patch(
        f"/api/admin/skills/{created['id']}", headers=headers, json={"version": "9.9.9"}
    )
    assert len(resp.json()["data"]["files"]) == 1

    # 传空数组 = 删光
    resp = await client.patch(
        f"/api/admin/skills/{created['id']}", headers=headers, json={"files": []}
    )
    assert resp.json()["data"]["files"] == []


@pytest.mark.asyncio
async def test_client_detail_includes_files(client, db) -> None:
    """安装要拿到全部文件，客户端详情必须带 files。"""
    await _setup_platform(db)
    admin_headers = await _login(client, "default", "ops", "password123")
    await client.post("/api/admin/skills", headers=admin_headers, json=MULTI_FILE_PAYLOAD)

    await _setup_member(db)
    user_headers = await _login(client, "acme", "bob", "password123")

    resp = await client.get("/api/client/skills/multi-demo", headers=user_headers)
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert len(data["files"]) == 2
    assert data["files"][0]["path"] == "references/api.md"

    # 列表仍然不带正文与文件（避免响应膨胀）
    resp = await client.get("/api/client/skills", headers=user_headers)
    item = resp.json()["data"]["items"][0]
    assert "files" not in item
    assert "content" not in item


# ==================== 图标 ====================

# 1x1 透明 PNG（最小合法 PNG，用于校验通过路径）
PNG_1PX = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk"
    "YPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
)


@pytest.mark.asyncio
async def test_upload_icon_returns_data_url(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    raw = base64.b64decode(PNG_1PX)
    resp = await client.post(
        "/api/admin/skills/icon",
        headers=headers,
        files={"file": ("icon.png", raw, "image/png")},
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert data["icon"].startswith("data:image/png;base64,")
    assert data["mime"] == "image/png"
    assert data["size"] == len(raw)


@pytest.mark.asyncio
async def test_upload_icon_rejects_svg(client, db) -> None:
    """SVG 可内嵌 <script>，必须拒绝，否则是存储型 XSS。"""
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    resp = await client.post(
        "/api/admin/skills/icon",
        headers=headers,
        files={"file": ("icon.svg", svg, "image/svg+xml")},
    )
    assert resp.status_code == 400, resp.text
    assert "SVG" in resp.json()["message"] or "不支持" in resp.json()["message"]


@pytest.mark.asyncio
async def test_upload_icon_rejects_fake_mime(client, db) -> None:
    """声明 image/png 但内容是 HTML：文件头校验必须挡住。"""
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    resp = await client.post(
        "/api/admin/skills/icon",
        headers=headers,
        files={"file": ("evil.png", b"<html><script>x</script></html>", "image/png")},
    )
    assert resp.status_code == 400, resp.text


@pytest.mark.asyncio
async def test_create_skill_with_icon(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    icon = f"data:image/png;base64,{PNG_1PX}"
    resp = await client.post(
        "/api/admin/skills", headers=headers, json={**SKILL_PAYLOAD, "icon": icon}
    )
    assert resp.status_code == 200, resp.text
    created = resp.json()["data"]
    assert created["icon"] == icon

    # 列表也要带 icon（卡片首屏要渲染）
    resp = await client.get("/api/admin/skills", headers=headers)
    assert resp.json()["data"]["items"][0]["icon"] == icon

    # 客户端市场同样下发
    await _setup_member(db)
    user_headers = await _login(client, "acme", "bob", "password123")
    resp = await client.get("/api/client/skills", headers=user_headers)
    assert resp.json()["data"]["items"][0]["icon"] == icon


@pytest.mark.asyncio
async def test_icon_must_be_data_url(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    for bad in ("http://evil.com/a.png", "icon.png", "data:text/html;base64,PHNjcmlwdD4="):
        resp = await client.post(
            "/api/admin/skills",
            headers=headers,
            json={**SKILL_PAYLOAD, "name": f"icon-{abs(hash(bad)) % 10000}", "icon": bad},
        )
        assert resp.status_code == 400, f"{bad} 应被拒绝：{resp.text}"


@pytest.mark.asyncio
async def test_update_can_clear_icon(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    icon = f"data:image/png;base64,{PNG_1PX}"
    created = (
        await client.post(
            "/api/admin/skills", headers=headers, json={**SKILL_PAYLOAD, "icon": icon}
        )
    ).json()["data"]

    # 传 null = 清除
    resp = await client.patch(
        f"/api/admin/skills/{created['id']}", headers=headers, json={"icon": None}
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["icon"] is None


# ==================== zip 导入 ====================

import io
import zipfile


def _make_zip(entries: dict[str, str]) -> bytes:
    """构造测试用 zip。"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for path, content in entries.items():
            zf.writestr(path, content)
    return buf.getvalue()


SKILL_MD = """---
name: zip-demo
description: 从 zip 导入的演示技能，用户提到压缩包时使用
version: 2.1.0
license: MIT
---

# 演示

步骤一。
"""


@pytest.mark.asyncio
async def test_import_flat_zip(client, db) -> None:
    """平铺结构：SKILL.md 在包根目录。"""
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    data = _make_zip(
        {
            "SKILL.md": SKILL_MD,
            "references/api.md": "# API\n",
            "scripts/run.py": "print(1)\n",
        }
    )
    resp = await client.post(
        "/api/admin/skills/import",
        headers=headers,
        files={"file": ("skill.zip", data, "application/zip")},
    )
    assert resp.status_code == 200, resp.text
    created = resp.json()["data"]
    assert created["name"] == "zip-demo"
    assert created["version"] == "2.1.0"
    assert created["created"] is True
    assert created["content"].startswith("# 演示")
    # frontmatter 不应出现在正文里
    assert "description:" not in created["content"]

    paths = sorted(f["path"] for f in created["files"])
    assert paths == ["references/api.md", "scripts/run.py"]


@pytest.mark.asyncio
async def test_import_zip_with_wrapper_dir(client, db) -> None:
    """带一层外层目录：`zip -r x.zip x/` 的产物。

    Claude 官方文档要求「all files must be in the same top-level directory」，
    这种形态必须能识别并剥掉外层目录。
    """
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    data = _make_zip(
        {
            "my-skill/SKILL.md": SKILL_MD,
            "my-skill/references/api.md": "# API\n",
        }
    )
    resp = await client.post(
        "/api/admin/skills/import",
        headers=headers,
        files={"file": ("skill.zip", data, "application/zip")},
    )
    assert resp.status_code == 200, resp.text
    created = resp.json()["data"]
    assert created["name"] == "zip-demo"
    assert [f["path"] for f in created["files"]] == ["references/api.md"]


@pytest.mark.asyncio
async def test_import_skillhub_frontmatter(client, db) -> None:
    """SkillHub 用 slug/displayName/summary，要能映射到我们的字段。"""
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    skill_md = """---
slug: hello-skillhub
displayName: Hello SkillHub
version: 1.0.0
summary: 我的第一个 Skill
license: MIT
---

# Hello
"""
    data = _make_zip({"hello-skillhub/SKILL.md": skill_md})
    resp = await client.post(
        "/api/admin/skills/import",
        headers=headers,
        files={"file": ("skill.zip", data, "application/zip")},
    )
    assert resp.status_code == 200, resp.text
    created = resp.json()["data"]
    assert created["name"] == "hello-skillhub"
    assert created["title"] == "Hello SkillHub"
    assert created["description"] == "我的第一个 Skill"


@pytest.mark.asyncio
async def test_import_skips_test_files_and_binary(client, db) -> None:
    """测试脚本与二进制文件应被跳过，并在结果里列出。"""
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    data = _make_zip(
        {
            "SKILL.md": SKILL_MD,
            "scripts/xml_lint.py": "print(1)\n",
            "scripts/xml_lint_test.py": "print('test')\n",
            "references/api.md": "# API\n",
        }
    )
    resp = await client.post(
        "/api/admin/skills/import",
        headers=headers,
        files={"file": ("skill.zip", data, "application/zip")},
    )
    assert resp.status_code == 200, resp.text
    created = resp.json()["data"]
    paths = [f["path"] for f in created["files"]]
    assert "scripts/xml_lint.py" in paths
    assert "scripts/xml_lint_test.py" not in paths
    assert any("xml_lint_test.py" in s for s in created["skipped"])


@pytest.mark.asyncio
async def test_import_rejects_zip_slip(client, db) -> None:
    """zip slip（../）必须被挡住。"""
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    data = _make_zip(
        {
            "SKILL.md": SKILL_MD,
            "../../etc/passwd": "root:x:0:0\n",
            "references/../../x.md": "# x\n",
        }
    )
    resp = await client.post(
        "/api/admin/skills/import",
        headers=headers,
        files={"file": ("skill.zip", data, "application/zip")},
    )
    assert resp.status_code == 200, resp.text
    created = resp.json()["data"]
    # 非法路径一个都不入库
    assert created["files"] == []
    assert len(created["skipped"]) == 2


@pytest.mark.asyncio
async def test_import_requires_skill_md(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    data = _make_zip({"references/api.md": "# API\n"})
    resp = await client.post(
        "/api/admin/skills/import",
        headers=headers,
        files={"file": ("skill.zip", data, "application/zip")},
    )
    assert resp.status_code == 400
    assert "SKILL.md" in resp.json()["message"]


@pytest.mark.asyncio
async def test_import_duplicate_requires_overwrite(client, db) -> None:
    """同名技能默认冲突，显式 overwrite 才覆盖。"""
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    data = _make_zip({"SKILL.md": SKILL_MD, "references/api.md": "# v1\n"})
    resp = await client.post(
        "/api/admin/skills/import",
        headers=headers,
        files={"file": ("skill.zip", data, "application/zip")},
    )
    assert resp.status_code == 200, resp.text

    # 再次导入同名：冲突
    resp = await client.post(
        "/api/admin/skills/import",
        headers=headers,
        files={"file": ("skill.zip", data, "application/zip")},
    )
    assert resp.status_code == 409, resp.text

    # 带 overwrite：覆盖成功，且返回 created=False
    data2 = _make_zip(
        {
            "SKILL.md": SKILL_MD.replace("2.1.0", "3.0.0"),
            "references/api.md": "# v2\n",
        }
    )
    resp = await client.post(
        "/api/admin/skills/import?overwrite=true",
        headers=headers,
        files={"file": ("skill.zip", data2, "application/zip")},
    )
    assert resp.status_code == 200, resp.text
    result = resp.json()["data"]
    assert result["created"] is False
    assert result["version"] == "3.0.0"
    assert result["files"][0]["content"] == "# v2\n"

    # 只有一条记录（覆盖而非新增）
    resp = await client.get("/api/admin/skills", headers=headers)
    assert len(resp.json()["data"]["items"]) == 1


@pytest.mark.asyncio
async def test_import_rejects_non_zip(client, db) -> None:
    await _setup_platform(db)
    headers = await _login(client, "default", "ops", "password123")

    resp = await client.post(
        "/api/admin/skills/import",
        headers=headers,
        files={"file": ("skill.txt", b"hello", "text/plain")},
    )
    assert resp.status_code == 400

    resp = await client.post(
        "/api/admin/skills/import",
        headers=headers,
        files={"file": ("skill.zip", b"not a zip", "application/zip")},
    )
    assert resp.status_code == 400
