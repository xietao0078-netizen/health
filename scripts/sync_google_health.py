#!/usr/bin/env python3
"""
Fitbit Google Air -> Google Health API v4 本地同步脚本（零第三方依赖，仅用 Python 标准库）。

安全规范：
- OAuth 客户端密钥与 Token 默认保存在仓库外部 `~/.config/xt-health/google_health/`，绝不提交到公开 GitHub 仓库。
- 仅请求官方只读 Scope：activity_and_fitness.readonly、health_metrics_and_measurements.readonly、sleep.readonly。

常用命令：
  1. 首次或 7 天测试令牌过期后授权：
     python3 scripts/sync_google_health.py --auth
  2. 拉取最近 14 天手环数据并写入 data/health_data.json：
     python3 scripts/sync_google_health.py
  3. 拉取指定天数并校验发布到在线仪表盘：
     python3 scripts/sync_google_health.py --days 14 --publish
  4. 查看凭据与令牌状态：
     python3 scripts/sync_google_health.py --status
"""

from __future__ import annotations

import argparse
import datetime as dt
import http.server
import json
import os
import socketserver
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ROOT = Path(__file__).resolve().parent.parent
DATA_PATH = ROOT / "data" / "health_data.json"
PUBLISH_SCRIPT = ROOT / "scripts" / "publish.sh"
VALIDATE_SCRIPT = ROOT / "scripts" / "validate_health.py"

CONFIG_DIR = Path.home() / ".config" / "xt-health" / "google_health"
CLIENT_SECRET_PATH = CONFIG_DIR / "client_secret.json"
TOKEN_PATH = CONFIG_DIR / "token.json"

API_BASE = "https://health.googleapis.com/v4"
AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
LOOPBACK_HOST = "127.0.0.1"
LOOPBACK_PORT = 8765
LOOPBACK_REDIRECT_URI = f"http://{LOOPBACK_HOST}:{LOOPBACK_PORT}/callback"

SCOPES = [
    "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
    "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
    "https://www.googleapis.com/auth/googlehealth.sleep.readonly",
]

MAX_DAILY_ROLLUP_DAYS = 14


def ensure_config_dir() -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(CONFIG_DIR, 0o700)
    except OSError:
        pass


def load_client_config(secret_path: Path) -> Dict[str, Any]:
    if not secret_path.exists():
        raise FileNotFoundError(
            f"未找到 Google OAuth 客户端凭据文件：{secret_path}\n"
            f"请先在 Google Cloud Console 下载 OAuth 2.0 客户端 JSON，并保存到上述路径（或使用 --client-secret 指定路径）。"
        )
    raw = json.loads(secret_path.read_text(encoding="utf-8"))
    cfg = raw.get("installed") or raw.get("web") or raw
    client_id = cfg.get("client_id")
    client_secret = cfg.get("client_secret")
    if not client_id or not client_secret:
        raise ValueError(f"凭据文件缺少 client_id 或 client_secret：{secret_path}")
    return {
        "client_type": "installed" if "installed" in raw else ("web" if "web" in raw else "custom"),
        "client_id": client_id,
        "client_secret": client_secret,
        "auth_uri": cfg.get("auth_uri") or AUTH_ENDPOINT,
        "token_uri": cfg.get("token_uri") or TOKEN_ENDPOINT,
        "redirect_uris": cfg.get("redirect_uris") or [],
    }


def save_token(token_data: Dict[str, Any]) -> None:
    ensure_config_dir()
    TOKEN_PATH.write_text(json.dumps(token_data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(TOKEN_PATH, 0o600)
    except OSError:
        pass


def load_token() -> Optional[Dict[str, Any]]:
    if not TOKEN_PATH.exists():
        return None
    try:
        return json.loads(TOKEN_PATH.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None


def http_json(
    method: str,
    url: str,
    headers: Optional[Dict[str, str]] = None,
    body_dict: Optional[Dict[str, Any]] = None,
    form_dict: Optional[Dict[str, str]] = None,
    timeout: int = 30,
) -> Tuple[int, Any]:
    req_headers = {"Accept": "application/json"}
    if headers:
        req_headers.update(headers)

    data_bytes: Optional[bytes] = None
    if body_dict is not None:
        data_bytes = json.dumps(body_dict).encode("utf-8")
        req_headers["Content-Type"] = "application/json"
    elif form_dict is not None:
        data_bytes = urllib.parse.urlencode(form_dict).encode("utf-8")
        req_headers["Content-Type"] = "application/x-www-form-urlencoded"

    req = urllib.request.Request(url, data=data_bytes, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = {"raw": raw}
        return exc.code, parsed


def choose_redirect_uri(client_cfg: Dict[str, Any], force_manual: bool = False) -> Tuple[str, bool]:
    """返回 (redirect_uri, use_loopback_server)。"""
    if force_manual:
        uris = client_cfg.get("redirect_uris") or []
        return (uris[0] if uris else "https://www.google.com"), False

    if client_cfg["client_type"] == "installed":
        # Google OAuth Desktop App 原生支持任意 http://127.0.0.1:<port> 回调
        return LOOPBACK_REDIRECT_URI, True

    uris = client_cfg.get("redirect_uris") or []
    for u in uris:
        if u.startswith("http://127.0.0.1:") or u.startswith("http://localhost:"):
            return u, True
    if not uris:
        return LOOPBACK_REDIRECT_URI, True
    # Web 客户端仅配置了 https://www.google.com 等外链回调时，自动切到手动粘贴回调 URL 模式
    return uris[0], False


def build_auth_url(client_cfg: Dict[str, Any], redirect_uri: str, state_tag: str = "mobile") -> str:
    params = {
        "client_id": client_cfg["client_id"],
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "access_type": "offline",
        "prompt": "consent",
        "scope": " ".join(SCOPES),
        "state": f"xthealth_{state_tag}_{int(time.time())}",
    }
    return f"{client_cfg['auth_uri']}?{urllib.parse.urlencode(params)}"


def minutes_since_last_sync() -> Optional[float]:
    if not DATA_PATH.exists():
        return None
    try:
        data = json.loads(DATA_PATH.read_text(encoding="utf-8"))
        last_str = (data.get("wearable") or {}).get("lastSyncAt")
        if not last_str:
            return None
        last_dt = dt.datetime.strptime(last_str.strip(), "%Y-%m-%d %H:%M")
        return (dt.datetime.now() - last_dt).total_seconds() / 60.0
    except Exception:
        return None


def exchange_code_for_token(client_cfg: Dict[str, Any], auth_code: str, redirect_uri: str) -> Dict[str, Any]:
    status, resp = http_json(
        "POST",
        client_cfg["token_uri"],
        form_dict={
            "code": auth_code,
            "client_id": client_cfg["client_id"],
            "client_secret": client_cfg["client_secret"],
            "redirect_uri": redirect_uri,
            "grant_type": "authorization_code",
        },
    )
    if status != 200 or "access_token" not in resp:
        raise RuntimeError(f"换取 Access Token 失败（HTTP {status}）：{json.dumps(resp, ensure_ascii=False)}")

    now = int(time.time())
    token_data = {
        "access_token": resp["access_token"],
        "refresh_token": resp.get("refresh_token"),
        "token_type": resp.get("token_type", "Bearer"),
        "scope": resp.get("scope", " ".join(SCOPES)),
        "expires_at": now + int(resp.get("expires_in", 3600)),
        "refresh_token_expires_at": (
            now + int(resp["refresh_token_expires_in"]) if resp.get("refresh_token_expires_in") else None
        ),
        "updated_at": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "token_uri": client_cfg["token_uri"],
    }
    save_token(token_data)
    print(f"✅ 授权成功！令牌已安全保存至 {TOKEN_PATH}（权限 0600，不入 Git 仓库）。")
    return token_data


def exchange_callback_url(secret_path: Path, callback_url_or_code: str) -> Dict[str, Any]:
    client_cfg = load_client_config(secret_path)
    raw = callback_url_or_code.strip()
    redirect_uri = LOOPBACK_REDIRECT_URI
    if "code=" in raw:
        parsed = urllib.parse.urlparse(raw)
        qs = urllib.parse.parse_qs(parsed.query)
        auth_code = (qs.get("code") or [None])[0]
        if parsed.scheme and parsed.netloc:
            redirect_uri = f"{parsed.scheme}://{parsed.netloc}{parsed.path}"
    else:
        auth_code = raw
    if not auth_code:
        raise RuntimeError("未能从回调链接中解析出 code 参数。")
    return exchange_code_for_token(client_cfg, auth_code, redirect_uri)


def run_oauth_flow(secret_path: Path, force_manual: bool = False) -> Dict[str, Any]:
    client_cfg = load_client_config(secret_path)
    redirect_uri, use_loopback = choose_redirect_uri(client_cfg, force_manual=force_manual)

    auth_url = build_auth_url(client_cfg, redirect_uri, state_tag="local")

    auth_code: Optional[str] = None
    auth_error: Optional[str] = None

    if use_loopback:
        parsed_redir = urllib.parse.urlparse(redirect_uri)
        host = parsed_redir.hostname or LOOPBACK_HOST
        port = parsed_redir.port or LOOPBACK_PORT
        callback_path = parsed_redir.path or "/callback"
        done_evt = threading.Event()

        class OAuthHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                nonlocal auth_code, auth_error
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path != callback_path:
                    self.send_response(404)
                    self.end_headers()
                    return
                qs = urllib.parse.parse_qs(parsed.query)
                if "error" in qs:
                    auth_error = qs["error"][0]
                    html = "<h2>授权未完成</h2><p>请返回终端查看错误信息。</p>"
                elif "code" in qs:
                    auth_code = qs["code"][0]
                    html = "<h2>Google Health 授权成功！</h2><p>可以关闭此页面，返回终端继续同步。</p>"
                else:
                    auth_error = "missing_code"
                    html = "<h2>未收到授权码</h2><p>请返回终端重试。</p>"

                body = f"<!doctype html><meta charset='utf-8'><body style='font-family:sans-serif;padding:32px'>{html}</body>".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                done_evt.set()

            def log_message(self, format: str, *args: Any) -> None:
                return

        socketserver.TCPServer.allow_reuse_address = True
        with socketserver.TCPServer((host, port), OAuthHandler) as httpd:
            httpd.timeout = 1.0
            print("\n🔐 即将打开浏览器进行 Google Health OAuth 授权（仅申请只读权限）：")
            print(f"   如果浏览器未自动打开，请手动复制以下链接访问：\n   {auth_url}\n")
            webbrowser.open(auth_url)
            deadline = time.time() + 300
            while not done_evt.is_set() and time.time() < deadline:
                httpd.handle_request()

        if auth_error:
            raise RuntimeError(f"Google OAuth 授权失败：{auth_error}")
        if not auth_code:
            raise TimeoutError("等待浏览器授权回调超时（5 分钟）。请重新运行 --auth。")
    else:
        print("\n🔐 请在浏览器中打开以下链接并登录绑定了 Google Health App 的个人 Gmail 账号：")
        print(f"\n{auth_url}\n")
        webbrowser.open(auth_url)
        print(f"授权完成后，浏览器会跳转到 {redirect_uri}?code=... ")
        pasted = input("请直接粘贴跳转后的完整网址（或仅粘贴 code 参数值）：").strip()
        if "code=" in pasted:
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(pasted).query)
            auth_code = (qs.get("code") or [None])[0]
        else:
            auth_code = pasted
        if not auth_code:
            raise RuntimeError("未能解析出有效的授权 code。")

    return exchange_code_for_token(client_cfg, auth_code, redirect_uri)


def get_valid_access_token(secret_path: Path) -> str:
    token_data = load_token()
    if not token_data:
        raise RuntimeError(
            "尚未完成 Google Health OAuth 授权。\n"
            "请先运行：python3 scripts/sync_google_health.py --auth"
        )

    now = int(time.time())
    if token_data.get("access_token") and int(token_data.get("expires_at", 0)) > now + 120:
        return token_data["access_token"]

    refresh_token = token_data.get("refresh_token")
    if not refresh_token:
        raise RuntimeError(
            "本地令牌缺少 refresh_token，请重新运行：python3 scripts/sync_google_health.py --auth"
        )

    client_cfg = load_client_config(secret_path)
    status, resp = http_json(
        "POST",
        token_data.get("token_uri") or client_cfg["token_uri"],
        form_dict={
            "client_id": client_cfg["client_id"],
            "client_secret": client_cfg["client_secret"],
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        },
    )
    if status != 200 or "access_token" not in resp:
        err_code = resp.get("error") if isinstance(resp, dict) else ""
        if err_code == "invalid_grant":
            raise RuntimeError(
                "Refresh Token 已过期或被撤销（Google Cloud Testing 模式令牌每 7 天过期一次）。\n"
                "请重新运行：python3 scripts/sync_google_health.py --auth"
            )
        raise RuntimeError(f"刷新 Access Token 失败（HTTP {status}）：{json.dumps(resp, ensure_ascii=False)}")

    token_data["access_token"] = resp["access_token"]
    token_data["expires_at"] = now + int(resp.get("expires_in", 3600))
    if resp.get("refresh_token"):
        token_data["refresh_token"] = resp["refresh_token"]
    if resp.get("refresh_token_expires_in"):
        token_data["refresh_token_expires_at"] = now + int(resp["refresh_token_expires_in"])
    token_data["updated_at"] = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    save_token(token_data)
    return token_data["access_token"]


def civil_dt_obj(d: dt.date) -> Dict[str, Any]:
    return {
        "date": {"year": d.year, "month": d.month, "day": d.day},
        "time": {"hours": 0, "minutes": 0, "seconds": 0, "nanos": 0},
    }


def date_from_civil(obj: Optional[Dict[str, Any]]) -> Optional[str]:
    if not isinstance(obj, dict):
        return None
    d = obj.get("date") if "date" in obj else obj
    if not isinstance(d, dict):
        return None
    y, m, day = d.get("year"), d.get("month"), d.get("day")
    if y and m and day:
        return f"{int(y):04d}-{int(m):02d}-{int(day):02d}"
    return None


def parse_local_hhmm(iso_str: Optional[str], utc_offset_str: Optional[str]) -> Optional[str]:
    if not iso_str:
        return None
    try:
        clean = iso_str.replace("Z", "+00:00")
        parsed = dt.datetime.fromisoformat(clean)
        if utc_offset_str and utc_offset_str.endswith("s"):
            offset_sec = int(float(utc_offset_str[:-1]))
            tz = dt.timezone(dt.timedelta(seconds=offset_sec))
            parsed = parsed.astimezone(tz)
        else:
            parsed = parsed.astimezone()
        return parsed.strftime("%H:%M")
    except Exception:
        return None


def wake_date_from_sleep(sleep_obj: Dict[str, Any]) -> Optional[str]:
    interval = sleep_obj.get("interval") or {}
    end_iso = interval.get("endTime")
    end_off = interval.get("endUtcOffset")
    if not end_iso:
        return None
    try:
        parsed = dt.datetime.fromisoformat(end_iso.replace("Z", "+00:00"))
        if end_off and end_off.endswith("s"):
            offset_sec = int(float(end_off[:-1]))
            parsed = parsed.astimezone(dt.timezone(dt.timedelta(seconds=offset_sec)))
        else:
            parsed = parsed.astimezone()
        return parsed.strftime("%Y-%m-%d")
    except Exception:
        return None


def safe_int(val: Any) -> Optional[int]:
    if val is None or val == "":
        return None
    try:
        return int(round(float(val)))
    except (ValueError, TypeError):
        return None


def safe_float(val: Any, digits: int = 1) -> Optional[float]:
    if val is None or val == "":
        return None
    try:
        return round(float(val), digits)
    except (ValueError, TypeError):
        return None


class GoogleHealthClient:
    def __init__(self, access_token: str, source_family: str) -> None:
        self.access_token = access_token
        self.source_family = source_family
        self.warnings: List[str] = []

    def _headers(self) -> Dict[str, str]:
        return {"Authorization": f"Bearer {self.access_token}"}

    def daily_rollup(self, data_type: str, start_date: dt.date, end_date_excl: dt.date) -> List[Dict[str, Any]]:
        """自动按 14 天切片调用 users.dataTypes.dataPoints.dailyRollUp。"""
        all_points: List[Dict[str, Any]] = []
        chunk_start = start_date
        while chunk_start < end_date_excl:
            chunk_end = min(chunk_start + dt.timedelta(days=MAX_DAILY_ROLLUP_DAYS), end_date_excl)
            page_token: Optional[str] = None
            while True:
                body: Dict[str, Any] = {
                    "range": {
                        "start": civil_dt_obj(chunk_start),
                        "end": civil_dt_obj(chunk_end),
                    },
                    "windowSizeDays": 1,
                    "dataSourceFamily": self.source_family,
                }
                if page_token:
                    body["pageToken"] = page_token
                url = f"{API_BASE}/users/me/dataTypes/{data_type}/dataPoints:dailyRollUp"
                status, resp = http_json("POST", url, headers=self._headers(), body_dict=body)
                if status != 200:
                    msg = resp.get("error", {}).get("message", str(resp)) if isinstance(resp, dict) else str(resp)
                    self.warnings.append(f"dailyRollUp({data_type}) HTTP {status}: {msg}")
                    return all_points
                all_points.extend(resp.get("rollupDataPoints") or [])
                page_token = resp.get("nextPageToken")
                if not page_token:
                    break
            chunk_start = chunk_end
        return all_points

    def reconcile(self, data_type: str, filter_expr: str) -> List[Dict[str, Any]]:
        """调用 users.dataTypes.dataPoints.reconcile（自动翻页）。"""
        all_points: List[Dict[str, Any]] = []
        page_token: Optional[str] = None
        while True:
            params: Dict[str, str] = {
                "dataSourceFamily": self.source_family,
                "filter": filter_expr,
            }
            if page_token:
                params["pageToken"] = page_token
            url = f"{API_BASE}/users/me/dataTypes/{data_type}/dataPoints:reconcile?{urllib.parse.urlencode(params)}"
            status, resp = http_json("GET", url, headers=self._headers())
            if status != 200:
                msg = resp.get("error", {}).get("message", str(resp)) if isinstance(resp, dict) else str(resp)
                self.warnings.append(f"reconcile({data_type}) HTTP {status}: {msg}")
                return all_points
            all_points.extend(resp.get("dataPoints") or [])
            page_token = resp.get("nextPageToken")
            if not page_token:
                break
        return all_points


def fetch_wearable_days(
    client: GoogleHealthClient,
    start_date: dt.date,
    end_date_incl: dt.date,
) -> Tuple[Dict[str, Dict[str, Any]], Optional[str]]:
    end_excl = end_date_incl + dt.timedelta(days=1)
    start_str = start_date.strftime("%Y-%m-%d")
    end_excl_str = end_excl.strftime("%Y-%m-%d")
    days: Dict[str, Dict[str, Any]] = {}
    detected_device: Optional[str] = None

    def ensure_day(date_str: str) -> Dict[str, Any]:
        if date_str not in days:
            days[date_str] = {"date": date_str}
        return days[date_str]

    def inspect_device(dp: Dict[str, Any]) -> None:
        nonlocal detected_device
        if detected_device:
            return
        ds = dp.get("dataSource") or {}
        dev = ds.get("device") or {}
        name = dev.get("displayName") or dev.get("model")
        if name:
            detected_device = str(name)

    # 1. Steps
    for pt in client.daily_rollup("steps", start_date, end_excl):
        d = date_from_civil(pt.get("civilStartTime"))
        val = safe_int((pt.get("steps") or {}).get("countSum"))
        if d and val is not None:
            ensure_day(d)["steps"] = val

    # 2. Distance (mm -> km)
    for pt in client.daily_rollup("distance", start_date, end_excl):
        d = date_from_civil(pt.get("civilStartTime"))
        mm = safe_int((pt.get("distance") or {}).get("millimetersSum"))
        if d and mm is not None:
            ensure_day(d)["distanceKm"] = round(mm / 1_000_000.0, 2)

    # 3. Total Calories
    for pt in client.daily_rollup("total-calories", start_date, end_excl):
        d = date_from_civil(pt.get("civilStartTime"))
        kcal = safe_int((pt.get("totalCalories") or {}).get("kcalSum"))
        if d and kcal is not None:
            ensure_day(d)["totalCalories"] = kcal

    # 4. Active Energy Burned
    for pt in client.daily_rollup("active-energy-burned", start_date, end_excl):
        d = date_from_civil(pt.get("civilStartTime"))
        kcal = safe_int((pt.get("activeEnergyBurned") or {}).get("kcalSum"))
        if d and kcal is not None:
            ensure_day(d)["activeCalories"] = kcal

    # 5. Active Zone Minutes
    for pt in client.daily_rollup("active-zone-minutes", start_date, end_excl):
        d = date_from_civil(pt.get("civilStartTime"))
        azm = pt.get("activeZoneMinutes") or {}
        if d and azm:
            fb = safe_int(azm.get("sumInFatBurnHeartZone")) or 0
            cardio = safe_int(azm.get("sumInCardioHeartZone")) or 0
            peak = safe_int(azm.get("sumInPeakHeartZone")) or 0
            rec = ensure_day(d)
            rec["activeZoneMinutes"] = fb + cardio + peak
            rec["activeZoneBreakdown"] = {"fatBurn": fb, "cardio": cardio, "peak": peak}

    # 6. All-day Heart Rate Rollup (avg / min / max)
    for pt in client.daily_rollup("heart-rate", start_date, end_excl):
        d = date_from_civil(pt.get("civilStartTime"))
        hr = pt.get("heartRate") or {}
        if d and hr:
            rec = ensure_day(d)
            avg_hr = safe_int(hr.get("beatsPerMinuteAvg"))
            min_hr = safe_int(hr.get("beatsPerMinuteMin"))
            max_hr = safe_int(hr.get("beatsPerMinuteMax"))
            if avg_hr is not None:
                rec["heartRateAvg"] = avg_hr
            if min_hr is not None:
                rec["heartRateMin"] = min_hr
            if max_hr is not None:
                rec["heartRateMax"] = max_hr

    # 7. Daily Resting Heart Rate
    rhr_filter = f'daily_resting_heart_rate.date >= "{start_str}" AND daily_resting_heart_rate.date < "{end_excl_str}"'
    for dp in client.reconcile("daily-resting-heart-rate", rhr_filter):
        inspect_device(dp)
        rhr = dp.get("dailyRestingHeartRate") or {}
        d = date_from_civil(rhr.get("date"))
        bpm = safe_int(rhr.get("beatsPerMinute"))
        if d and bpm is not None:
            ensure_day(d)["restingHeartRate"] = bpm

    # 8. Daily HRV
    hrv_filter = f'daily_heart_rate_variability.date >= "{start_str}" AND daily_heart_rate_variability.date < "{end_excl_str}"'
    for dp in client.reconcile("daily-heart-rate-variability", hrv_filter):
        inspect_device(dp)
        hrv = dp.get("dailyHeartRateVariability") or {}
        d = date_from_civil(hrv.get("date"))
        rmssd = safe_float(hrv.get("averageHeartRateVariabilityMilliseconds"), 1)
        deep_rmssd = safe_float(hrv.get("deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds"), 1)
        if d and (rmssd is not None or deep_rmssd is not None):
            rec = ensure_day(d)
            if rmssd is not None:
                rec["hrvMs"] = rmssd
            if deep_rmssd is not None:
                rec["hrvDeepMs"] = deep_rmssd

    # 9. Daily SpO2
    spo2_filter = f'daily_oxygen_saturation.date >= "{start_str}" AND daily_oxygen_saturation.date < "{end_excl_str}"'
    for dp in client.reconcile("daily-oxygen-saturation", spo2_filter):
        inspect_device(dp)
        spo2 = dp.get("dailyOxygenSaturation") or {}
        d = date_from_civil(spo2.get("date"))
        pct = safe_float(spo2.get("averagePercentage"), 1)
        if d and pct is not None:
            ensure_day(d)["spo2Pct"] = pct

    # 10. Daily Respiratory Rate
    rr_filter = f'daily_respiratory_rate.date >= "{start_str}" AND daily_respiratory_rate.date < "{end_excl_str}"'
    for dp in client.reconcile("daily-respiratory-rate", rr_filter):
        inspect_device(dp)
        rr = dp.get("dailyRespiratoryRate") or {}
        d = date_from_civil(rr.get("date"))
        br = safe_float(rr.get("breathsPerMinute"), 1)
        if d and br is not None:
            ensure_day(d)["respiratoryRate"] = br

    # 11. Sleep (grouped by wake-up civil date; keep main or longest session)
    sleep_filter = f'sleep.interval.civil_end_time >= "{start_str}" AND sleep.interval.civil_end_time < "{end_excl_str}"'
    sleep_by_date: Dict[str, Tuple[bool, int, Dict[str, Any]]] = {}
    for dp in client.reconcile("sleep", sleep_filter):
        inspect_device(dp)
        sl = dp.get("sleep") or {}
        d = wake_date_from_sleep(sl)
        if not d:
            continue
        summary = sl.get("summary") or {}
        meta = sl.get("metadata") or {}
        interval = sl.get("interval") or {}
        asleep_min = safe_int(summary.get("minutesAsleep")) or 0
        in_bed_min = safe_int(summary.get("minutesInSleepPeriod")) or asleep_min
        awake_min = safe_int(summary.get("minutesAwake")) or max(0, in_bed_min - asleep_min)
        if asleep_min <= 0 and in_bed_min <= 0:
            continue

        stages_map: Dict[str, int] = {}
        for st in summary.get("stagesSummary") or []:
            stype = str(st.get("type") or "").upper()
            smin = safe_int(st.get("minutes")) or 0
            stages_map[stype] = stages_map.get(stype, 0) + smin

        sleep_payload: Dict[str, Any] = {
            "startTime": parse_local_hhmm(interval.get("startTime"), interval.get("startUtcOffset")),
            "endTime": parse_local_hhmm(interval.get("endTime"), interval.get("endUtcOffset")),
            "asleepMin": asleep_min,
            "inBedMin": in_bed_min,
            "awakeMin": awake_min,
            "efficiencyPct": round((asleep_min / in_bed_min) * 100) if in_bed_min > 0 else None,
            "deepMin": stages_map.get("DEEP"),
            "lightMin": stages_map.get("LIGHT"),
            "remMin": stages_map.get("REM"),
        }
        is_main = bool(meta.get("main"))
        prev = sleep_by_date.get(d)
        if prev is None or (is_main and not prev[0]) or (is_main == prev[0] and asleep_min > prev[1]):
            sleep_by_date[d] = (is_main, asleep_min, sleep_payload)

    for d, (_, _, sleep_payload) in sleep_by_date.items():
        ensure_day(d)["sleep"] = sleep_payload

    # 12. Exercise Sessions
    ex_filter = f'exercise.interval.civil_start_time >= "{start_str}" AND exercise.interval.civil_start_time < "{end_excl_str}"'
    for dp in client.reconcile("exercise", ex_filter):
        inspect_device(dp)
        ex = dp.get("exercise") or {}
        interval = ex.get("interval") or {}
        start_iso = interval.get("startTime")
        end_iso = interval.get("endTime")
        if not start_iso:
            continue
        d = wake_date_from_sleep({"interval": {"endTime": start_iso, "endUtcOffset": interval.get("startUtcOffset")}})
        if not d:
            continue
        dur_min = None
        if start_iso and end_iso:
            try:
                t1 = dt.datetime.fromisoformat(start_iso.replace("Z", "+00:00"))
                t2 = dt.datetime.fromisoformat(end_iso.replace("Z", "+00:00"))
                dur_min = max(1, int(round((t2 - t1).total_seconds() / 60.0)))
            except Exception:
                pass
        metrics = ex.get("metricsSummary") or {}
        ex_item = {
            "name": ex.get("displayName") or ex.get("exerciseType") or "运动记录",
            "startTime": parse_local_hhmm(start_iso, interval.get("startUtcOffset")),
            "durationMin": dur_min,
            "calories": safe_int(metrics.get("caloriesKcal")),
            "distanceKm": round(float(metrics["distanceMillimeters"]) / 1_000_000.0, 2)
            if metrics.get("distanceMillimeters") is not None
            else None,
            "avgHr": safe_int(metrics.get("averageHeartRateBeatsPerMinute")),
        }
        rec = ensure_day(d)
        rec.setdefault("exercises", []).append(ex_item)

    return days, detected_device


def merge_into_health_data(
    fetched_days: Dict[str, Dict[str, Any]],
    detected_device: Optional[str],
    dry_run: bool = False,
) -> Tuple[int, int]:
    data = json.loads(DATA_PATH.read_text(encoding="utf-8"))
    wearable = data.get("wearable")
    if not isinstance(wearable, dict):
        wearable = {}

    existing_map: Dict[str, Dict[str, Any]] = {}
    for entry in wearable.get("dailyLogs") or []:
        if isinstance(entry, dict) and entry.get("date"):
            existing_map[entry["date"]] = entry

    updated_count = 0
    for date_str, new_rec in fetched_days.items():
        # 仅保留真正包含指标数据的日期
        if len(new_rec) <= 1:
            continue
        merged = dict(existing_map.get(date_str, {}))
        merged.update(new_rec)
        existing_map[date_str] = merged
        updated_count += 1

    sorted_logs = sorted(existing_map.values(), key=lambda x: x["date"], reverse=True)
    now_str = dt.datetime.now().strftime("%Y-%m-%d %H:%M")

    wearable["provider"] = "google_health"
    wearable["deviceName"] = detected_device or wearable.get("deviceName") or "Fitbit Google Air"
    wearable["connected"] = True
    wearable["lastSyncAt"] = now_str
    wearable["note"] = "已通过 Google Health API v4 接入 Fitbit Google Air，自动汇总步数、活动消耗、心率、HRV 与睡眠分期。"
    wearable["dailyLogs"] = sorted_logs
    data["wearable"] = wearable

    if isinstance(data.get("meta"), dict):
        data["meta"]["lastUpdated"] = now_str

    if dry_run:
        print(json.dumps({"wearable_preview": wearable}, ensure_ascii=False, indent=2)[:4000])
        return updated_count, len(sorted_logs)

    DATA_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return updated_count, len(sorted_logs)


def print_status(secret_path: Path) -> int:
    print(f"凭据目录：{CONFIG_DIR}")
    print(f"Client Secret：{secret_path} -> {'✅ 存在' if secret_path.exists() else '❌ 未配置'}")
    tok = load_token()
    if not tok:
        print(f"OAuth Token  ：{TOKEN_PATH} -> ❌ 尚未授权")
        return 0
    now = int(time.time())
    exp_in = int(tok.get("expires_at", 0)) - now
    rt_exp = tok.get("refresh_token_expires_at")
    rt_msg = "未知"
    if rt_exp:
        rem_days = (int(rt_exp) - now) / 86400.0
        rt_msg = f"约 {rem_days:.1f} 天后过期" if rem_days > 0 else "已过期（需重新 --auth）"
    print(f"OAuth Token  ：{TOKEN_PATH} -> ✅ 已授权（更新于 {tok.get('updated_at')}）")
    print(f"Access Token ：{'有效（剩余 ' + str(max(0, exp_in // 60)) + ' 分钟）' if exp_in > 0 else '已过期（下次同步将自动刷新）'}")
    print(f"Refresh Token：{'已保存' if tok.get('refresh_token') else '缺失'}（{rt_msg}）")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="同步 Fitbit Google Air（Google Health API v4）数据到健康仪表盘")
    parser.add_argument("--auth", action="store_true", help="启动浏览器 OAuth 2.0 授权流程")
    parser.add_argument("--manual-auth", action="store_true", help="强制使用手动粘贴回调 URL/Code 模式授权")
    parser.add_argument("--exchange-url", type=str, default=None, help="直接用手机/浏览器跳转后的完整回调 URL 换取令牌并同步")
    parser.add_argument("--print-auth-url", action="store_true", help="打印一条可直接用于手机/浏览器续签的 OAuth 授权链接")
    parser.add_argument("--status", action="store_true", help="检查本地凭据与令牌状态")
    parser.add_argument("--days", type=int, default=14, help="拉取最近 N 天数据（默认 14 天）")
    parser.add_argument("--min-interval-min", type=int, default=0, help="防抖节流：距上次同步不足 N 分钟则自动跳过（默认 0 不跳过）")
    parser.add_argument("--soft-fail", action="store_true", help="温和降级模式：同步或续签失败时输出提示并返回 0，不阻塞记餐/发布流程")
    parser.add_argument(
        "--source-family",
        default="users/me/dataSourceFamilies/all-sources",
        help="Google Health dataSourceFamily（默认 all-sources，可选 google-wearables / google-sources）",
    )
    parser.add_argument("--client-secret", type=Path, default=CLIENT_SECRET_PATH, help="自定义 client_secret.json 路径")
    parser.add_argument("--dry-run", action="store_true", help="仅拉取并预览数据，不写回 health_data.json")
    parser.add_argument("--publish", action="store_true", help="同步完成后自动执行 scripts/publish.sh 校验并发布")
    args = parser.parse_args()

    if args.status:
        return print_status(args.client_secret)

    if args.print_auth_url:
        try:
            cfg = load_client_config(args.client_secret)
            print(build_auth_url(cfg, LOOPBACK_REDIRECT_URI, state_tag="mobile"))
            return 0
        except Exception as exc:
            print(f"❌ 无法生成授权链接：{exc}", file=sys.stderr)
            return 1

    if args.min_interval_min > 0 and not (args.auth or args.manual_auth or args.exchange_url):
        elapsed = minutes_since_last_sync()
        if elapsed is not None and 0 <= elapsed < args.min_interval_min:
            print(
                f"⏭️ 距离上次手环同步仅 {elapsed:.1f} 分钟（节流阈值 {args.min_interval_min} 分钟），跳过重复拉取。"
            )
            return 0

    try:
        if args.exchange_url:
            exchange_callback_url(args.client_secret, args.exchange_url)
            if args.dry_run:
                return 0
            print("🔄 授权完成，立即执行数据同步...")
        elif args.auth or args.manual_auth:
            run_oauth_flow(args.client_secret, force_manual=args.manual_auth)
            if args.dry_run:
                return 0
            print("🔄 授权完成，立即执行首次数据同步...")

        access_token = get_valid_access_token(args.client_secret)
        today = dt.date.today()
        span = max(1, min(args.days, 90))
        start_date = today - dt.timedelta(days=span - 1)
        print(f"📡 正在从 Google Health API v4 拉取 {start_date} 至 {today}（共 {span} 天）数据...")

        client = GoogleHealthClient(access_token=access_token, source_family=args.source_family)
        fetched_days, detected_device = fetch_wearable_days(client, start_date, today)

        if client.warnings:
            print("⚠️ 部分指标接口返回提示（已自动降级跳过，不影响其余指标）：")
            for w in client.warnings:
                print(f"  - {w}")

        updated_count, total_days = merge_into_health_data(fetched_days, detected_device, dry_run=args.dry_run)
        if args.dry_run:
            print(f"✅ Dry-run 完成：本次拉取到 {updated_count} 天有效记录（未修改本地文件）。")
            return 0

        print(f"✅ 同步完成：本次更新 {updated_count} 天，累计留存 {total_days} 天穿戴记录（设备：{detected_device or 'Fitbit Google Air'}）。")

        # 运行本地强校验
        val_res = subprocess.run([sys.executable, str(VALIDATE_SCRIPT)], check=False)
        if val_res.returncode != 0:
            print("❌ 强校验未通过，请检查上述错误。", file=sys.stderr)
            return val_res.returncode

        if args.publish:
            msg = f"sync: update Fitbit Google Air wearable data ({today.strftime('%Y-%m-%d')})"
            pub_res = subprocess.run([str(PUBLISH_SCRIPT), msg], check=False)
            return pub_res.returncode

        return 0
    except Exception as exc:
        err_msg = str(exc)
        if args.soft_fail:
            print(f"⚠️ 手环顺手同步未完成（已温和跳过，不影响饮食记录与发布）：{err_msg}")
            if "过期" in err_msg or "授权" in err_msg or "refresh_token" in err_msg:
                try:
                    cfg = load_client_config(args.client_secret)
                    print(f"🔗 手机 15 秒续签链接：{build_auth_url(cfg, LOOPBACK_REDIRECT_URI, state_tag='renew')}")
                except Exception:
                    pass
            return 0
        print(f"❌ 同步失败：{err_msg}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
