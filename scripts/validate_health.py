#!/usr/bin/env python3
"""
XT 健康仪表盘数据强校验脚本（在 publish.sh 提交推送前自动执行）。
拦截以下问题：
1. data/health_data.json 语法损坏或顶层结构缺失；
2. 任意餐食缺少 id / type / time / title / rating / comment / items 或出现 undefined/null；
3. 任意餐食 items 的热量/蛋白/脂肪/碳水/纤维加和与该餐小计不符；
4. 日期、时间、waterMl、meta.lastUpdated 格式异常。
"""

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_PATH = ROOT / "data" / "health_data.json"

REQUIRED_MEAL_STR_FIELDS = ("id", "type", "time", "title", "rating", "comment")
MACRO_FIELDS = (
    ("calories", 1.0),
    ("protein", 0.2),
    ("fat", 0.2),
    ("carbs", 0.2),
    ("fiber", 0.2),
)
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DATETIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$")
TIME_RE = re.compile(r"^\d{2}:\d{2}$")
BAD_STRINGS = {"undefined", "null", "none", "nan"}


def is_valid_nonempty_str(val) -> bool:
    return isinstance(val, str) and bool(val.strip()) and val.strip().lower() not in BAD_STRINGS


def validate() -> list[str]:
    errors: list[str] = []

    if not DATA_PATH.exists():
        return [f"找不到数据文件：{DATA_PATH}"]

    try:
        data = json.loads(DATA_PATH.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return [f"health_data.json JSON 语法错误：{exc}"]

    # 1. meta 检查
    meta = data.get("meta")
    if not isinstance(meta, dict):
        errors.append("缺少顶层 meta 对象")
    else:
        last_updated = meta.get("lastUpdated", "")
        if not isinstance(last_updated, str) or not DATETIME_RE.match(last_updated):
            errors.append(f"meta.lastUpdated 格式错误（应为 YYYY-MM-DD HH:MM）：{last_updated!r}")

    # 2. dietLogs 检查
    diet_logs = data.get("dietLogs")
    if not isinstance(diet_logs, list) or not diet_logs:
        errors.append("dietLogs 缺失或为空列表")
        return errors

    seen_dates = set()
    total_meals = 0

    for day_idx, day in enumerate(diet_logs):
        if not isinstance(day, dict):
            errors.append(f"dietLogs[{day_idx}] 不是对象")
            continue

        date_str = day.get("date", "")
        tag = f"[{date_str or f'day#{day_idx}'}]"

        if not isinstance(date_str, str) or not DATE_RE.match(date_str):
            errors.append(f"{tag} date 格式错误：{date_str!r}")
        elif date_str in seen_dates:
            errors.append(f"{tag} 存在重复日期记录")
        else:
            seen_dates.add(date_str)

        if not is_valid_nonempty_str(day.get("weekday")):
            errors.append(f"{tag} 缺少有效的 weekday")

        water = day.get("waterMl")
        if not isinstance(water, (int, float)) or isinstance(water, bool) or water < 0:
            errors.append(f"{tag} waterMl 必须为非负数字：{water!r}")

        meals = day.get("meals")
        if not isinstance(meals, list):
            errors.append(f"{tag} meals 必须是列表")
            continue

        for meal_idx, meal in enumerate(meals):
            total_meals += 1
            mtag = f"{tag} meal[{meal_idx}]"
            if not isinstance(meal, dict):
                errors.append(f"{mtag} 不是对象")
                continue

            for field in REQUIRED_MEAL_STR_FIELDS:
                val = meal.get(field)
                if not is_valid_nonempty_str(val):
                    errors.append(f"{mtag} 缺少或非法字段 {field}={val!r}")

            m_time = meal.get("time", "")
            if isinstance(m_time, str) and m_time.strip() and not TIME_RE.match(m_time.strip()):
                # 允许少量历史区间写法如 12:30-13:00，但标准单点需含 HH:MM
                if not re.search(r"\d{2}:\d{2}", m_time):
                    errors.append(f"{mtag} time 格式异常：{m_time!r}")

            items = meal.get("items")
            if not isinstance(items, list) or not items:
                errors.append(f"{mtag} ({meal.get('title')}) items 缺失或为空")
                continue

            for item_idx, item in enumerate(items):
                itag = f"{mtag}.items[{item_idx}]"
                if not isinstance(item, dict):
                    errors.append(f"{itag} 不是对象")
                    continue
                if not is_valid_nonempty_str(item.get("name")):
                    errors.append(f"{itag} 缺少有效的 name")
                if not is_valid_nonempty_str(item.get("portion")):
                    errors.append(f"{itag} 缺少有效的 portion")
                for macro, _ in MACRO_FIELDS:
                    v = item.get(macro)
                    if not isinstance(v, (int, float)) or isinstance(v, bool) or v < 0:
                        errors.append(f"{itag} {macro} 必须为非负数字：{v!r}")

            # 宏量加和核对
            for macro, tol in MACRO_FIELDS:
                m_val = meal.get(macro)
                if not isinstance(m_val, (int, float)) or isinstance(m_val, bool) or m_val < 0:
                    errors.append(f"{mtag} {macro} 必须为非负数字：{m_val!r}")
                    continue
                item_sum = sum(
                    i.get(macro, 0) for i in items if isinstance(i, dict) and isinstance(i.get(macro), (int, float))
                )
                if abs(item_sum - m_val) > tol:
                    errors.append(
                        f"{mtag} ({meal.get('title')}) {macro} 小计不符：记录={m_val} vs items求和={round(item_sum, 2)}"
                    )

    # 3. wearable 可选模块校验（Fitbit Google Air / Google Health API）
    wearable = data.get("wearable")
    if wearable is not None:
        if not isinstance(wearable, dict):
            errors.append("wearable 必须是对象")
        else:
            w_logs = wearable.get("dailyLogs", [])
            if not isinstance(w_logs, list):
                errors.append("wearable.dailyLogs 必须是列表")
            else:
                w_seen = set()
                w_num_fields = (
                    "steps",
                    "distanceKm",
                    "totalCalories",
                    "activeCalories",
                    "activeZoneMinutes",
                    "restingHeartRate",
                    "heartRateAvg",
                    "heartRateMin",
                    "heartRateMax",
                    "hrvMs",
                    "hrvDeepMs",
                    "spo2Pct",
                    "respiratoryRate",
                )
                for w_idx, wday in enumerate(w_logs):
                    if not isinstance(wday, dict):
                        errors.append(f"wearable.dailyLogs[{w_idx}] 不是对象")
                        continue
                    wdate = wday.get("date", "")
                    wtag = f"[wearable:{wdate or f'#{w_idx}'}]"
                    if not isinstance(wdate, str) or not DATE_RE.match(wdate):
                        errors.append(f"{wtag} date 格式错误：{wdate!r}")
                    elif wdate in w_seen:
                        errors.append(f"{wtag} 存在重复日期记录")
                    else:
                        w_seen.add(wdate)
                    for nf in w_num_fields:
                        nv = wday.get(nf)
                        if nv is not None and (not isinstance(nv, (int, float)) or isinstance(nv, bool) or nv < 0):
                            errors.append(f"{wtag} {nf} 必须为非负数字：{nv!r}")
                    sl = wday.get("sleep")
                    if sl is not None and not isinstance(sl, dict):
                        errors.append(f"{wtag} sleep 必须是对象")

    # 4. bodyMetrics.bedtimeWeights 可选校验（睡前体重反推手环偏差用）
    bm = data.get("bodyMetrics")
    if isinstance(bm, dict) and bm.get("bedtimeWeights") is not None:
        bw = bm.get("bedtimeWeights")
        if not isinstance(bw, list):
            errors.append("bodyMetrics.bedtimeWeights 必须是列表")
        else:
            bw_seen = set()
            for b_idx, rec in enumerate(bw):
                if not isinstance(rec, dict):
                    errors.append(f"bedtimeWeights[{b_idx}] 不是对象")
                    continue
                bdate = rec.get("date", "")
                btag = f"[bedtimeWeight:{bdate or f'#{b_idx}'}]"
                if not isinstance(bdate, str) or not DATE_RE.match(bdate):
                    errors.append(f"{btag} date 格式错误：{bdate!r}")
                elif bdate in bw_seen:
                    errors.append(f"{btag} 存在重复日期睡前体重")
                else:
                    bw_seen.add(bdate)
                wval = rec.get("weightKg")
                if not isinstance(wval, (int, float)) or isinstance(wval, bool) or not (30 <= wval <= 200):
                    errors.append(f"{btag} weightKg 必须为合理体重数字（30-200）：{wval!r}")

    if not errors:
        w_cnt = len(wearable.get("dailyLogs", [])) if isinstance(wearable, dict) and isinstance(wearable.get("dailyLogs"), list) else 0
        bw_cnt = len(bm.get("bedtimeWeights", [])) if isinstance(bm, dict) and isinstance(bm.get("bedtimeWeights"), list) else 0
        print(f"✅ 数据强校验通过：共校验 {len(diet_logs)} 天饮食、{total_meals} 餐、{w_cnt} 天穿戴记录、{bw_cnt} 晚睡前体重，字段与宏量加和全部一致！")

    return errors


def main() -> int:
    errors = validate()
    if errors:
        print("❌ 健康数据校验失败，已阻止提交与推送：", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
