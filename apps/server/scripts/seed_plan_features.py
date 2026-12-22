"""给现有套餐补齐结构化权益（features.highlights / badge / 原价）。

背景：`plans.features` 原本只有 `{desc, support}` 两个自由字段，
订阅页需要「2,000 积分/月 · 深度思考 · 高优先级」这类可渲染的清单，
因此新增了 `highlights / badge / original_price_cents`。

本脚本按 `code` 幂等更新，可重复执行：
- 只覆盖 `features`，不动价格与积分（那是运营在后台改的业务值）
- 已存在 highlights 的套餐默认跳过，避免把运营手工改过的内容冲掉
  需要强制覆盖时加 `--force`
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path

DB_PATH = Path(__file__).resolve().parents[1] / "dev.db"

# 各套餐的权益清单。措辞与 docs/01-PRD.md 的套餐设计保持一致。
PRESETS: dict[str, dict] = {
    "free": {
        "desc": "注册即送，无需付费",
        "support": "社区支持",
        "badge": "",
        "original_price_cents": 0,
        "highlights": [
            {"text": "500 积分一次性发放", "emphasis": True},
            {"text": "平台全部模型可用", "emphasis": False},
            {"text": "社区支持", "emphasis": False},
        ],
    },
    "pro_month": {
        "desc": "适合个人开发者日常使用",
        "support": "邮件支持",
        "badge": "",
        "original_price_cents": 0,
        "highlights": [
            {"text": "20,000 积分/月", "emphasis": True},
            {"text": "平台全部模型可用", "emphasis": False},
            {"text": "支持 BYOK，自有 Key 不扣积分", "emphasis": False},
            {"text": "邮件支持", "emphasis": False},
        ],
    },
    "pro_year": {
        "desc": "年付立省 15%",
        "support": "优先支持",
        "badge": "省 15%",
        # 月付 4900 × 12 = 58800；年付 49900，划线原价用月付折算价
        "original_price_cents": 58800,
        "highlights": [
            {"text": "240,000 积分/年", "emphasis": True},
            {"text": "折算 ¥41.6/月，比月付省 15%", "emphasis": False},
            {"text": "平台全部模型可用", "emphasis": False},
            {"text": "支持 BYOK，自有 Key 不扣积分", "emphasis": False},
            {"text": "优先支持", "emphasis": False},
        ],
    },
    "team_month": {
        "desc": "超大积分包，适合重度使用",
        "support": "专属客户成功",
        "badge": "重度推荐",
        "original_price_cents": 0,
        "highlights": [
            {"text": "100,000 积分/月", "emphasis": True},
            {"text": "平台全部模型可用", "emphasis": False},
            {"text": "支持 BYOK，自有 Key 不扣积分", "emphasis": False},
            {"text": "专属客户成功经理", "emphasis": False},
        ],
    },
}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--force", action="store_true", help="覆盖已有 highlights 的套餐")
    parser.add_argument("--db", type=Path, default=DB_PATH, help="SQLite 路径")
    args = parser.parse_args()

    if not args.db.exists():
        print(f"数据库不存在: {args.db}", file=sys.stderr)
        return 1

    conn = sqlite3.connect(args.db)
    try:
        rows = list(conn.execute("SELECT id, code, features FROM plans"))
        if not rows:
            print("plans 表为空，跳过")
            return 0

        updated = skipped = 0
        for plan_id, code, raw in rows:
            preset = PRESETS.get(code)
            if preset is None:
                print(f"跳过 {code}: 没有预设")
                skipped += 1
                continue

            current = json.loads(raw) if raw else {}
            if current.get("highlights") and not args.force:
                print(f"跳过 {code}: 已有 highlights（--force 可覆盖）")
                skipped += 1
                continue

            conn.execute(
                "UPDATE plans SET features = ? WHERE id = ?",
                (json.dumps(preset, ensure_ascii=False), plan_id),
            )
            print(f"已更新 {code}: {len(preset['highlights'])} 条权益")
            updated += 1

        conn.commit()
        print(f"\n完成：更新 {updated} 个，跳过 {skipped} 个")
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
