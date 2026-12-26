(() => {
  const STORAGE_GOALS_KEY = "xt_health_goals_v1";
  const STORAGE_CHECKS_KEY = "xt_health_followups_v1";
  const STORAGE_WATER_PRESETS_KEY = "xt_health_water_presets_v1";
  const STORAGE_PENDING_WATER_KEY = "xt_health_pending_water_v1";
  const STORAGE_GH_TOKEN_KEY = "xt_health_github_pat_v1";
  const STORAGE_LAST_SYNC_KEY = "xt_health_last_cloud_sync_v1";
  const STORAGE_GEMINI_KEY = "xt_health_gemini_key_v1";
  const STORAGE_GEMINI_MODEL_KEY = "xt_health_gemini_model_v1";
  const STORAGE_LOCAL_DATA_KEY = "xt_health_local_data_v1";

  const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const DEFAULT_WATER_PRESETS = [
    { id: "wp_200", ml: 200, label: "小杯" },
    { id: "wp_250", ml: 250, label: "标准杯" },
    { id: "wp_500", ml: 500, label: "一瓶水" },
    { id: "wp_m200", ml: -200, label: "" },
  ];

  let healthData = null;
  let currentDate = null;
  let currentFilter = "all";
  let trendChartMode = "all";
  let wearableTrendMetric = "steps";
  let selectedWearableDate = null;
  let userGoals = null;
  let savedChecks = {};
  let waterPresets = DEFAULT_WATER_PRESETS.map((p) => ({ ...p }));
  let waterCustomSign = 1;
  let expandedMealIds = new Set();
  let calendarYear = new Date().getFullYear();
  let calendarMonth = new Date().getMonth();
  let cloudSyncTimer = null;
  let waterPresetsSyncTimer = null;
  let isSyncing = false;
  let isRefreshing = false;
  let lastFetchAt = 0;
  let toastTimer = null;

  // Photo AI modal state
  let selectedPhotos = []; // [{ id, dataUrl, base64, mimeType }]
  let editorItems = [];

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function round1(n) {
    return Math.round((Number(n) || 0) * 10) / 10;
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function getTodayDateStr() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function getNowTimeStr() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatNowTimestamp() {
    return `${getTodayDateStr()} ${getNowTimeStr()}`;
  }

  function getWeekdayZh(dateStr) {
    const [y, m, d] = dateStr.split("-").map(Number);
    if (!y || !m || !d) return "";
    return WEEKDAYS[new Date(y, m - 1, d).getDay()];
  }

  function guessMealTypeByTime() {
    const h = new Date().getHours();
    if (h < 10) return "早餐";
    if (h < 15) return "午餐";
    if (h < 21) return "晚餐";
    return "加餐";
  }

  function calculateRealAge(birthDateStr) {
    if (!birthDateStr) return null;
    const parts = birthDateStr.split("-").map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
    const [y, m, d] = parts;
    const now = new Date();
    let age = now.getFullYear() - y;
    const monthDiff = now.getMonth() + 1 - m;
    if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < d)) {
      age -= 1;
    }
    return age;
  }

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  function base64ToUtf8(b64) {
    const clean = b64.replace(/\s/g, "");
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function getStorage(key, fallback = "") {
    try {
      return localStorage.getItem(key) || fallback;
    } catch {
      return fallback;
    }
  }

  function setStorage(key, val) {
    try {
      if (val === null || val === undefined || val === "") localStorage.removeItem(key);
      else localStorage.setItem(key, String(val));
    } catch {
      // ignore
    }
  }

  function getGitHubToken() {
    return getStorage(STORAGE_GH_TOKEN_KEY).trim();
  }

  function getGeminiKey() {
    return getStorage(STORAGE_GEMINI_KEY).trim();
  }

  function getGeminiModel() {
    const saved = getStorage(STORAGE_GEMINI_MODEL_KEY, "gemini-4-hydrogen").trim();
    if (!saved || /^gemini-(1\.5|2\.0|2\.5)-/i.test(saved)) return "gemini-4-hydrogen";
    return saved;
  }

  function showToast(msg, type = "info") {
    const el = $("#sync-toast");
    if (!el) return;
    el.textContent = msg;
    el.className = `sync-toast ${type}`;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
  }

  function getRepoConfig() {
    const meta = (healthData && healthData.meta) || {};
    return {
      repo: meta.githubRepo || "xietao0078-netizen/health",
      branch: meta.githubBranch || "main",
      path: meta.dataFilePath || "data/health_data.json",
    };
  }

  function saveLocalDataBackup() {
    try {
      if (healthData) localStorage.setItem(STORAGE_LOCAL_DATA_KEY, JSON.stringify(healthData));
    } catch {
      // ignore
    }
  }

  function updateCloudUI(state = "idle", detail = "") {
    const ghToken = getGitHubToken();
    const geminiKey = getGeminiKey();
    const goalChip = $("#goal-save-state");
    const checkChip = $("#checklist-save-state");
    const settingsBadge = $("#settings-cloud-badge");
    const lastSyncEl = $("#settings-last-sync-val");
    const clearGhBtn = $("#clear-token-btn");
    const clearGeminiBtn = $("#clear-gemini-btn");

    [goalChip, checkChip].forEach((c) => c && c.classList.remove("synced", "syncing"));
    if (settingsBadge) settingsBadge.className = "pill-tag";

    if (!ghToken) {
      if (goalChip) goalChip.textContent = "仅本机保存";
      if (checkChip) checkChip.textContent = "仅本机保存";
      if (settingsBadge) {
        settingsBadge.textContent = geminiKey ? "AI 已就绪 · 未连云端" : "仅本机保存";
        settingsBadge.classList.add("muted");
      }
      if (clearGhBtn) clearGhBtn.classList.add("hidden");
    } else if (state === "syncing") {
      [goalChip, checkChip].forEach((c) => {
        if (c) {
          c.textContent = "正在同步云端…";
          c.classList.add("syncing");
        }
      });
      if (settingsBadge) {
        settingsBadge.textContent = "云端同步中…";
        settingsBadge.classList.add("info");
      }
      if (clearGhBtn) clearGhBtn.classList.remove("hidden");
    } else if (state === "error") {
      [goalChip, checkChip].forEach((c) => c && (c.textContent = "本机已存 · 云端失败"));
      if (settingsBadge) {
        settingsBadge.textContent = "云端同步失败";
        settingsBadge.classList.add("err");
      }
      if (clearGhBtn) clearGhBtn.classList.remove("hidden");
    } else {
      const chipText = state === "synced" ? "已同步到 GitHub 云端 ✓" : "云端自动同步已开启";
      [goalChip, checkChip].forEach((c) => {
        if (c) {
          c.textContent = chipText;
          c.classList.add("synced");
        }
      });
      if (settingsBadge) {
        settingsBadge.textContent = state === "synced" ? "已同步云端 ✓" : geminiKey ? "云端 & AI 已连接" : "云端已连接";
        settingsBadge.classList.add("ok");
      }
      if (clearGhBtn) clearGhBtn.classList.remove("hidden");
    }

    if (clearGeminiBtn) clearGeminiBtn.classList.toggle("hidden", !geminiKey);

    const lastSync = getStorage(STORAGE_LAST_SYNC_KEY, "尚未同步");
    if (lastSyncEl) lastSyncEl.textContent = lastSync;

    const modalStatus = $("#cloud-modal-status");
    if (modalStatus) {
      const { repo, branch, path } = getRepoConfig();
      modalStatus.innerHTML = ghToken
        ? `<strong>状态：</strong>已连接 GitHub 云端（<code>${repo}@${branch}</code>）<br><strong>数据文件：</strong><code>${path}</code> · 最近同步：${lastSync}${detail ? `<br><span style="color:var(--err)">${detail}</span>` : ""}`
        : `<strong>状态：</strong>未连接云端（当前修改仅保存在本机浏览器）<br><strong>目标仓库：</strong><code>${repo}@${branch}</code>`;
    }

    const geminiStatus = $("#gemini-modal-status");
    if (geminiStatus) {
      geminiStatus.innerHTML = geminiKey
        ? `<strong>状态：</strong>已配置 Gemini API Key（当前模型：<code>${getGeminiModel()}</code>）`
        : `<strong>状态：</strong>尚未配置 Gemini API Key（拍照识图需先填入免费的 Google AI Studio Key）`;
    }

    const aiHint = $("#ai-key-status-hint");
    if (aiHint) {
      aiHint.innerHTML = geminiKey
        ? `模型：<code>${getGeminiModel()}</code>`
        : `未配置 Gemini Key，<a href="#settings" id="quick-open-settings-link" style="color:var(--primary);font-weight:700;">去系统设置配置 →</a>`;
      const quickLink = $("#quick-open-settings-link");
      if (quickLink) {
        quickLink.addEventListener("click", (e) => {
          e.preventDefault();
          $("#meal-modal").classList.add("hidden");
          switchPage("settings");
          const geminiBox = $("#settings-gemini-details");
          if (geminiBox) geminiBox.open = true;
        });
      }
    }
  }

  async function fetchFromGitHubAPI(token) {
    const { repo, branch, path } = getRepoConfig();
    const url = `https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}&t=${Date.now()}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
      },
      cache: "no-store",
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`GitHub API ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ""}`);
    }
    const payload = await res.json();
    const parsed = JSON.parse(base64ToUtf8(payload.content));
    return { data: parsed, sha: payload.sha };
  }

  /**
   * Conflict-safe cloud write: fetches latest remote JSON + sha, applies only patchFn(remoteData), then PUTs back
   */
  async function pushPatchToGitHub(patchFn, reason = "update health data") {
    if (healthData) {
      healthData.meta = healthData.meta || {};
      healthData.meta.lastUpdated = formatNowTimestamp();
      if ($("#last-updated-chip")) $("#last-updated-chip").textContent = healthData.meta.lastUpdated;
    }
    saveLocalDataBackup();
    const token = getGitHubToken();
    if (!token || !healthData) {
      showToast("已保存到本机（配置 GitHub Token 可同步云端）", "info");
      return false;
    }
    if (isSyncing) {
      setTimeout(() => pushPatchToGitHub(patchFn, reason), 900);
      return false;
    }

    isSyncing = true;
    updateCloudUI("syncing");
    try {
      const { data: remoteData, sha } = await fetchFromGitHubAPI(token);
      patchFn(remoteData);

      const nowStr = formatNowTimestamp();
      remoteData.meta = remoteData.meta || {};
      remoteData.meta.lastUpdated = nowStr;

      const { repo, branch, path } = getRepoConfig();
      const putRes = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: `sync(web): ${reason} (${nowStr})`,
          content: utf8ToBase64(JSON.stringify(remoteData, null, 2) + "\n"),
          sha,
          branch,
        }),
      });

      if (!putRes.ok) {
        const errBody = await putRes.text().catch(() => "");
        throw new Error(`写入失败 HTTP ${putRes.status} ${errBody.slice(0, 120)}`);
      }

      healthData = remoteData;
      saveLocalDataBackup();
      if ($("#last-updated-chip")) $("#last-updated-chip").textContent = nowStr;
      setStorage(STORAGE_LAST_SYNC_KEY, nowStr);
      updateCloudUI("synced");
      showToast("已同步到 GitHub 云端 ✓", "ok");
      return true;
    } catch (err) {
      updateCloudUI("error", err.message);
      showToast(`云端同步失败：${err.message}`, "err");
      return false;
    } finally {
      isSyncing = false;
    }
  }

  function applyGoalsAndChecksPatch(targetData) {
    targetData.profile = targetData.profile || {};
    targetData.profile.defaultGoals = {
      targetWeightKg: userGoals.targetWeightKg,
      targetBodyFatPct: userGoals.targetBodyFatPct,
      activityLevel: userGoals.activityLevel,
      paceDeficit: userGoals.paceDeficit,
    };
    targetData.profile.waterPresets = normalizeWaterPresets(waterPresets);
    if (targetData.medicalReport && Array.isArray(targetData.medicalReport.followUpChecklist)) {
      targetData.medicalReport.followUpChecklist = targetData.medicalReport.followUpChecklist.map((item) => ({
        ...item,
        done: savedChecks[item.id] !== undefined ? Boolean(savedChecks[item.id]) : Boolean(item.done),
      }));
    }
  }

  function upsertWaterPresetsIntoData(targetData, presets) {
    targetData.profile = targetData.profile || {};
    targetData.profile.waterPresets = normalizeWaterPresets(presets);
  }

  function scheduleWaterPresetsCloudSync(reason, delayMs = 600) {
    if (!getGitHubToken()) return;
    updateCloudUI("syncing");
    clearTimeout(waterPresetsSyncTimer);
    waterPresetsSyncTimer = setTimeout(() => {
      const snapshot = normalizeWaterPresets(waterPresets);
      pushPatchToGitHub((remote) => upsertWaterPresetsIntoData(remote, snapshot), reason);
    }, delayMs);
  }

  function scheduleGoalsCloudSync(reason, delayMs = 1100) {
    if (!getGitHubToken()) return;
    updateCloudUI("syncing");
    clearTimeout(cloudSyncTimer);
    cloudSyncTimer = setTimeout(() => {
      pushPatchToGitHub(applyGoalsAndChecksPatch, reason);
    }, delayMs);
  }

  // ==================== MUTATION HELPERS (MEALS & WEIGHT) ====================
  function upsertMealIntoData(targetData, dateStr, mealObj) {
    targetData.dietLogs = targetData.dietLogs || [];
    let day = targetData.dietLogs.find((d) => d.date === dateStr);
    if (!day) {
      day = {
        date: dateStr,
        weekday: getWeekdayZh(dateStr),
        updatedAt: formatNowTimestamp(),
        meals: [],
        curatedAdvice: [],
      };
      targetData.dietLogs.push(day);
      targetData.dietLogs.sort((a, b) => b.date.localeCompare(a.date));
    }
    day.meals.push(mealObj);
    day.meals.sort((a, b) => (a.time || "").localeCompare(b.time || ""));
    day.updatedAt = formatNowTimestamp();
  }

  function deleteMealFromData(targetData, dateStr, mealId) {
    if (!targetData.dietLogs) return;
    const day = targetData.dietLogs.find((d) => d.date === dateStr);
    if (!day) return;
    day.meals = day.meals.filter((m) => m.id !== mealId);
    day.updatedAt = formatNowTimestamp();
  }

  function upsertWaterIntoData(targetData, dateStr, waterMl) {
    targetData.dietLogs = targetData.dietLogs || [];
    let day = targetData.dietLogs.find((d) => d.date === dateStr);
    if (!day) {
      day = {
        date: dateStr,
        weekday: getWeekdayZh(dateStr),
        updatedAt: formatNowTimestamp(),
        waterMl: 0,
        meals: [],
        curatedAdvice: [],
      };
      targetData.dietLogs.push(day);
      targetData.dietLogs.sort((a, b) => b.date.localeCompare(a.date));
    }
    day.waterMl = Math.max(0, Math.round(Number(waterMl) || 0));
    day.updatedAt = formatNowTimestamp();
  }

  function upsertWeightIntoData(targetData, entry) {
    const heightM = (targetData.profile.heightCm || 176) / 100;
    const bmi = round1(entry.weightKg / (heightM * heightM));
    targetData.bodyMetrics = targetData.bodyMetrics || { latest: {}, weightHistory: [] };
    const hist = targetData.bodyMetrics.weightHistory || [];
    const existingIdx = hist.findIndex((h) => h.date === entry.date);
    const histItem = {
      date: entry.date,
      weightKg: entry.weightKg,
      bodyFatPct: entry.bodyFatPct,
      bmi,
      note: entry.note || "网页端记录",
    };
    if (existingIdx >= 0) hist[existingIdx] = histItem;
    else hist.push(histItem);
    hist.sort((a, b) => a.date.localeCompare(b.date));
    targetData.bodyMetrics.weightHistory = hist;

    const latestRecord = hist[hist.length - 1];
    targetData.bodyMetrics.latest.weightKg = {
      ...(targetData.bodyMetrics.latest.weightKg || {}),
      value: latestRecord.weightKg,
      unit: "kg",
      updatedAt: latestRecord.date,
      source: "网页端记录",
    };

    if (entry.bodyFatPct !== null && Number.isFinite(entry.bodyFatPct)) {
      targetData.bodyMetrics.latest.bodyFatPct = {
        ...(targetData.bodyMetrics.latest.bodyFatPct || {}),
        value: entry.bodyFatPct,
        unit: "%",
        updatedAt: entry.date,
        source: "自测更新",
        note: entry.note || "体脂秤自测更新",
      };
    }

    if (entry.waistCm !== null && Number.isFinite(entry.waistCm)) {
      targetData.bodyMetrics.latest.waistCm = {
        ...(targetData.bodyMetrics.latest.waistCm || {}),
        value: entry.waistCm,
        unit: "cm",
        updatedAt: entry.date,
        source: "自测更新",
      };
    }
  }

  // ==================== GOALS & CHECKLIST STORAGE ====================
  function loadSavedGoals(defaults, preferRemote = false) {
    if (preferRemote) return { ...defaults };
    try {
      const raw = localStorage.getItem(STORAGE_GOALS_KEY);
      if (!raw) return { ...defaults };
      const parsed = JSON.parse(raw);
      return {
        targetWeightKg: clamp(Number(parsed.targetWeightKg) || defaults.targetWeightKg, 50, 110),
        targetBodyFatPct: clamp(Number(parsed.targetBodyFatPct) || defaults.targetBodyFatPct, 8, 32),
        activityLevel: Number(parsed.activityLevel) || defaults.activityLevel,
        paceDeficit: Number(parsed.paceDeficit) || defaults.paceDeficit,
      };
    } catch {
      return { ...defaults };
    }
  }

  function saveGoalsLocal() {
    setStorage(STORAGE_GOALS_KEY, JSON.stringify(userGoals));
  }

  function loadSavedChecks(remoteList, preferRemote = false) {
    const remoteMap = {};
    (remoteList || []).forEach((it) => {
      remoteMap[it.id] = Boolean(it.done);
    });
    if (preferRemote) return remoteMap;
    try {
      const raw = localStorage.getItem(STORAGE_CHECKS_KEY);
      return raw ? { ...remoteMap, ...JSON.parse(raw) } : remoteMap;
    } catch {
      return remoteMap;
    }
  }

  function saveChecksLocal() {
    setStorage(STORAGE_CHECKS_KEY, JSON.stringify(savedChecks));
  }

  function normalizeWaterPresets(list) {
    if (!Array.isArray(list)) return DEFAULT_WATER_PRESETS.map((p) => ({ ...p }));
    const seen = new Set();
    const out = [];
    list.forEach((item, idx) => {
      if (!item || typeof item !== "object") return;
      const rawMl = Math.round(Number(item.ml) || 0);
      if (!rawMl) return;
      const ml = rawMl > 0 ? clamp(rawMl, 1, 3000) : -clamp(Math.abs(rawMl), 1, 3000);
      const label = typeof item.label === "string" ? item.label.trim().slice(0, 16) : "";
      const dedupeKey = `${ml}::${label}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      out.push({
        id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `wp_${ml}_${idx}`,
        ml,
        label,
      });
    });
    return out;
  }

  function formatWaterPresetText(preset) {
    const sign = preset.ml > 0 ? "+" : "";
    const base = `${sign}${preset.ml} ml`;
    return preset.label ? `${base}（${preset.label}）` : base;
  }

  function loadSavedWaterPresets(remotePresets, preferRemote = false) {
    if (preferRemote && Array.isArray(remotePresets)) {
      return normalizeWaterPresets(remotePresets);
    }
    try {
      const raw = localStorage.getItem(STORAGE_WATER_PRESETS_KEY);
      if (raw !== null) {
        return normalizeWaterPresets(JSON.parse(raw));
      }
    } catch {
      // ignore
    }
    if (Array.isArray(remotePresets)) {
      return normalizeWaterPresets(remotePresets);
    }
    return DEFAULT_WATER_PRESETS.map((p) => ({ ...p }));
  }

  function saveWaterPresetsLocal() {
    setStorage(STORAGE_WATER_PRESETS_KEY, JSON.stringify(waterPresets));
    if (healthData) {
      healthData.profile = healthData.profile || {};
      healthData.profile.waterPresets = normalizeWaterPresets(waterPresets);
      saveLocalDataBackup();
    }
  }

  function loadPendingWaterMap() {
    try {
      const raw = localStorage.getItem(STORAGE_PENDING_WATER_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function savePendingWaterMap(map) {
    setStorage(STORAGE_PENDING_WATER_KEY, JSON.stringify(map || {}));
  }

  function recordPendingWater(dateStr, waterMl, synced = false) {
    if (!dateStr) return;
    const map = loadPendingWaterMap();
    map[dateStr] = {
      waterMl: Math.max(0, Math.round(Number(waterMl) || 0)),
      savedAt: formatNowTimestamp(),
      synced: Boolean(synced),
    };
    savePendingWaterMap(map);
  }

  function mergeLocalUnsyncedWaterIntoData(targetData) {
    if (!targetData || !Array.isArray(targetData.dietLogs)) return [];
    const pendingMap = loadPendingWaterMap();
    const datesToRetry = [];
    let changed = false;

    // Also rescue recent unsynced waterMl from legacy local backup if target day still has 0
    try {
      const localRaw = localStorage.getItem(STORAGE_LOCAL_DATA_KEY);
      if (localRaw) {
        const localParsed = JSON.parse(localRaw);
        const todayStr = getTodayDateStr();
        (localParsed?.dietLogs || []).forEach((localDay) => {
          if (!localDay?.date) return;
          const localWater = Math.max(0, Math.round(Number(localDay.waterMl) || 0));
          if (localWater <= 0 || pendingMap[localDay.date]) return;
          const targetDay = targetData.dietLogs.find((d) => d.date === localDay.date);
          const targetWater = Math.max(0, Math.round(Number(targetDay?.waterMl) || 0));
          if (targetWater === 0 && (localDay.date === todayStr || (localDay.updatedAt && localDay.updatedAt >= (targetDay?.updatedAt || "")))) {
            pendingMap[localDay.date] = {
              waterMl: localWater,
              savedAt: localDay.updatedAt || formatNowTimestamp(),
              synced: false,
            };
            changed = true;
          }
        });
      }
    } catch {
      // ignore
    }

    Object.entries(pendingMap).forEach(([dateStr, entry]) => {
      if (!entry || entry.synced) return;
      const targetDay = targetData.dietLogs.find((d) => d.date === dateStr);
      const targetWater = Math.max(0, Math.round(Number(targetDay?.waterMl) || 0));
      const pendingWater = Math.max(0, Math.round(Number(entry.waterMl) || 0));

      if (targetWater === pendingWater) {
        entry.synced = true;
        changed = true;
        return;
      }

      if (targetWater === 0 || (entry.savedAt && (!targetDay?.updatedAt || entry.savedAt >= targetDay.updatedAt))) {
        upsertWaterIntoData(targetData, dateStr, pendingWater);
        if (getGitHubToken()) {
          datesToRetry.push({ dateStr, waterMl: pendingWater });
        }
      } else {
        // Server has a newer non-zero water record; keep server record and clear stale pending flag
        entry.synced = true;
        changed = true;
      }
    });

    if (changed) savePendingWaterMap(pendingMap);
    return datesToRetry;
  }

  // ==================== NUTRITION CALCULATOR ====================
  function calculateNutritionTargets() {
    const latest = healthData.bodyMetrics.latest;
    const heightM = healthData.profile.heightCm / 100;
    const curW = latest.weightKg.value;
    const measuredBf = latest.bodyFatPct.value;
    const measuredBmr = latest.bmrKcal.value;
    const measuredBmrW = latest.bmrKcal.measuredWeightKg || curW;

    const estimatedBmr = Math.round(measuredBmr + (curW - measuredBmrW) * 10);
    const tdee = Math.round(estimatedBmr * userGoals.activityLevel);

    const tgtW = userGoals.targetWeightKg;
    const tgtBf = userGoals.targetBodyFatPct;
    const weightDelta = round1(tgtW - curW);

    const curFatKg = round1(curW * (measuredBf / 100));
    const curLeanKg = round1(curW - curFatKg);
    const tgtFatKg = round1(tgtW * (tgtBf / 100));
    const tgtLeanKg = round1(tgtW - tgtFatKg);
    const fatDeltaKg = round1(tgtFatKg - curFatKg);
    const leanDeltaKg = round1(tgtLeanKg - curLeanKg);
    const tgtBmi = round1(tgtW / (heightM * heightM));

    let mode = "maintain";
    let modeLabel = "体重维持与代谢优化";
    let dailyDelta = 0;

    if (weightDelta <= -0.5) {
      mode = "cut";
      modeLabel = "减脂保肌模式";
      dailyDelta = -userGoals.paceDeficit;
    } else if (weightDelta >= 0.5) {
      mode = "bulk";
      modeLabel = "温和增肌模式";
      dailyDelta = 250;
    } else if (fatDeltaKg <= -1.0) {
      mode = "recomp";
      modeLabel = "同体重降体脂（体成分重组）";
      dailyDelta = -180;
    }

    const safeFloor = Math.max(1500, Math.round(estimatedBmr * 0.92));
    const targetCalories = Math.max(safeFloor, Math.round(tdee + dailyDelta));
    const actualDeficit = tdee - targetCalories;

    const proteinFactor = mode === "cut" || mode === "recomp" ? (tgtBf <= 16 ? 2.0 : 1.8) : 1.7;
    const proteinG = clamp(Math.round(tgtW * proteinFactor), 115, 175);

    const fatRatio = mode === "cut" ? 0.26 : 0.27;
    const fatG = clamp(Math.round((targetCalories * fatRatio) / 9), 45, 68);

    const remainingForCarbs = Math.max(240, targetCalories - proteinG * 4 - fatG * 9);
    const carbsG = Math.round(remainingForCarbs / 4);
    const fiberG = Math.max(25, Math.round((targetCalories / 1000) * 14));

    // Daily drinking water recommendation (ml): based on current weight + activity level (and urine specific gravity/hydration baseline)
    const activityWaterBonus =
      userGoals.activityLevel >= 1.6 ? 500 : userGoals.activityLevel >= 1.45 ? 350 : userGoals.activityLevel >= 1.35 ? 200 : 0;
    const waterTargetMl = clamp(Math.round((curW * 30 - 300 + activityWaterBonus) / 100) * 100, 1800, 3200);

    let estWeeks = 0;
    if (mode === "cut" && actualDeficit > 0) {
      estWeeks = Math.max(1, Math.round((Math.abs(weightDelta) * 7700) / (actualDeficit * 7)));
    } else if (mode === "bulk" && dailyDelta > 0) {
      estWeeks = Math.max(1, Math.round((Math.abs(weightDelta) * 5500) / (dailyDelta * 7)));
    }

    return {
      estimatedBmr,
      tdee,
      mode,
      modeLabel,
      targetCalories,
      actualDeficit,
      paceDeficit: userGoals.paceDeficit,
      proteinG,
      fatG,
      carbsG,
      fiberG,
      waterTargetMl,
      weightDelta,
      fatDeltaKg,
      leanDeltaKg,
      tgtFatKg,
      tgtBmi,
      estWeeks,
    };
  }

  function getSelectedDayLog() {
    return (
      healthData.dietLogs.find((d) => d.date === currentDate) ||
      healthData.dietLogs[0] || {
        date: getTodayDateStr(),
        weekday: getWeekdayZh(getTodayDateStr()),
        updatedAt: formatNowTimestamp(),
        meals: [],
        curatedAdvice: [],
      }
    );
  }

  function summarizeDayMeals(dayLog) {
    return (dayLog.meals || []).reduce(
      (acc, meal) => {
        acc.calories += Number(meal.calories) || 0;
        acc.protein += Number(meal.protein) || 0;
        acc.fat += Number(meal.fat) || 0;
        acc.carbs += Number(meal.carbs) || 0;
        acc.fiber += Number(meal.fiber) || 0;
        return acc;
      },
      { calories: 0, protein: 0, fat: 0, carbs: 0, fiber: 0 }
    );
  }

  function getBmiBadge(bmi) {
    if (bmi < 18.5) return { text: "偏瘦", cls: "info" };
    if (bmi < 24.0) return { text: "正常", cls: "ok" };
    if (bmi < 28.0) return { text: "超重", cls: "warn" };
    return { text: "肥胖", cls: "err" };
  }

  // ==================== RENDERING ====================
  function renderBodyMetrics() {
    const latest = healthData.bodyMetrics.latest;
    const heightCm = healthData.profile.heightCm;
    const heightM = heightCm / 100;
    const weight = latest.weightKg.value;
    const bmi = round1(weight / (heightM * heightM));
    const bmiStatus = getBmiBadge(bmi);
    const weightDiff = round1(weight - latest.weightKg.baselineValue);
    const realAge = calculateRealAge(healthData.profile.birthDate);
    const sexText = healthData.profile.sex === "female" ? "女" : "男";

    $("#weight-delta-badge").textContent =
      weightDiff <= 0
        ? `较 ${latest.weightKg.baselineDate} 减重 ${Math.abs(weightDiff).toFixed(1)} kg`
        : `较 ${latest.weightKg.baselineDate} 增加 ${weightDiff.toFixed(1)} kg`;

    const cards = [
      {
        label: "身高 / 年龄",
        value: `${heightCm}`,
        unit: "cm",
        badge: { text: `${realAge !== null ? realAge + "岁" : "--"} · ${sexText}`, cls: "muted" },
        note: `出生日期 ${healthData.profile.birthDate}（自动计算）`,
        updatedAt: healthData.profile.heightUpdatedAt,
        source: "身高实测 · 年龄实时",
      },
      {
        label: "当前体重",
        value: weight.toFixed(1),
        unit: "kg",
        badge: { text: `${weightDiff > 0 ? "+" : ""}${weightDiff.toFixed(1)} kg`, cls: weightDiff <= 0 ? "ok" : "warn" },
        note: `体检基线 ${latest.weightKg.baselineValue.toFixed(1)} kg`,
        updatedAt: latest.weightKg.updatedAt,
        source: latest.weightKg.source,
      },
      {
        label: "身体质量指数 BMI",
        value: bmi.toFixed(2),
        unit: "kg/m²",
        badge: bmiStatus,
        note: "正常参考 18.5–23.99",
        updatedAt: latest.weightKg.updatedAt,
        source: "按最新体重计算",
      },
      {
        label: "体脂率",
        value: latest.bodyFatPct.value.toFixed(1),
        unit: "%",
        badge: { text: latest.bodyFatPct.value <= 20 ? "理想" : "偏高", cls: latest.bodyFatPct.value <= 20 ? "ok" : "warn" },
        note: latest.bodyFatPct.note || "体成分参考值",
        updatedAt: latest.bodyFatPct.updatedAt,
        source: latest.bodyFatPct.source,
      },
      {
        label: "骨骼肌量",
        value: latest.skeletalMuscleKg.value.toFixed(1),
        unit: "kg",
        badge: { text: "基础良好", cls: "ok" },
        note: latest.skeletalMuscleKg.note,
        updatedAt: latest.skeletalMuscleKg.updatedAt,
        source: latest.skeletalMuscleKg.source,
      },
      {
        label: "腰围 / 内脏脂肪",
        value: `${latest.waistCm.value}`,
        unit: `cm · ${latest.visceralFatLevel.value}级`,
        badge: { text: latest.waistCm.value >= 88 ? "接近临界" : "良好", cls: latest.waistCm.value >= 88 ? "warn" : "ok" },
        note: `臀围 ${latest.hipCm.value}cm · 腰臀比 ${(latest.waistCm.value / latest.hipCm.value).toFixed(2)}`,
        updatedAt: latest.waistCm.updatedAt,
        source: latest.waistCm.source,
      },
      {
        label: "基础代谢 BMR",
        value: `${latest.bmrKcal.value}`,
        unit: "kcal/天",
        badge: { text: "体成分实测", cls: "info" },
        note: `按当前 ${weight.toFixed(1)}kg 折算约 ${Math.round(latest.bmrKcal.value + (weight - (latest.bmrKcal.measuredWeightKg || weight)) * 10)} kcal`,
        updatedAt: latest.bmrKcal.updatedAt,
        source: latest.bmrKcal.source,
      },
    ];

    $("#body-metrics-grid").innerHTML = cards
      .map(
        (c) => `
        <article class="metric-card">
          <div>
            <div class="metric-top">
              <span class="metric-label">${c.label}</span>
              <span class="pill-tag ${c.badge.cls}">${c.badge.text}</span>
            </div>
            <div class="metric-value-row">
              <span class="metric-value">${c.value}</span>
              <span class="metric-unit">${c.unit}</span>
            </div>
            <div class="metric-note">${c.note}</div>
          </div>
          <div class="metric-updated">
            <span>更新：${c.updatedAt}</span>
            <span>${c.source}</span>
          </div>
        </article>
      `
      )
      .join("");
  }

  function renderGoalSummary(targets) {
    const totalMacroKcal = targets.proteinG * 4 + targets.fatG * 9 + targets.carbsG * 4;
    const pPct = Math.round(((targets.proteinG * 4) / totalMacroKcal) * 100);
    const fPct = Math.round(((targets.fatG * 9) / totalMacroKcal) * 100);
    const cPct = 100 - pPct - fPct;

    const deltaText =
      targets.weightDelta < 0
        ? `需减重 <strong>${Math.abs(targets.weightDelta).toFixed(1)} kg</strong>（目标 BMI <strong>${targets.tgtBmi.toFixed(1)}</strong>）`
        : targets.weightDelta > 0
        ? `需增重 <strong>${targets.weightDelta.toFixed(1)} kg</strong>（目标 BMI <strong>${targets.tgtBmi.toFixed(1)}</strong>）`
        : `维持当前体重（目标 BMI <strong>${targets.tgtBmi.toFixed(1)}</strong>）`;

    const fatText =
      targets.fatDeltaKg < 0
        ? `对应需减少约 <strong>${Math.abs(targets.fatDeltaKg).toFixed(1)} kg</strong> 脂肪（目标脂肪量 ${targets.tgtFatKg.toFixed(1)} kg）`
        : `目标脂肪量约 <strong>${targets.tgtFatKg.toFixed(1)} kg</strong>`;

    const timeText =
      targets.estWeeks > 0
        ? `；按每日热量缺口约 <strong>${Math.abs(targets.actualDeficit)} kcal</strong> 推算，预计需 <strong>${targets.estWeeks} 周</strong>（约 ${(targets.estWeeks / 4.3).toFixed(1)} 个月）稳步达成。`
        : `；建议配合力量训练优化体脂比例。`;

    const leanHint =
      targets.leanDeltaKg > 1.0
        ? `<br>提示：目标瘦体重较当前高约 ${targets.leanDeltaKg.toFixed(1)} kg，建议吃足蛋白并坚持每周 3 次抗阻训练。`
        : "";

    $("#goal-calc-summary").innerHTML = `
      <div>
        <div class="goal-mode-row">
          <span class="pill-tag ok">${targets.modeLabel}</span>
          <span class="small-text muted">推算总消耗 TDEE ≈ <strong>${targets.tdee}</strong> kcal/天</span>
        </div>
        <div class="goal-kcal-hero" style="margin-top:8px;">
          <strong>${targets.targetCalories}</strong>
          <span>kcal / 天（推荐摄入）</span>
        </div>
      </div>

      <div class="goal-macros-mini">
        <div class="goal-macro-tile">
          <span class="lbl">蛋白质</span>
          <span class="val">${targets.proteinG}g</span>
          <span class="sub">供能 ${pPct}%</span>
        </div>
        <div class="goal-macro-tile">
          <span class="lbl">脂肪</span>
          <span class="val">${targets.fatG}g</span>
          <span class="sub">供能 ${fPct}%</span>
        </div>
        <div class="goal-macro-tile">
          <span class="lbl">碳水</span>
          <span class="val">${targets.carbsG}g</span>
          <span class="sub">供能 ${cPct}%</span>
        </div>
        <div class="goal-macro-tile">
          <span class="lbl">膳食纤维</span>
          <span class="val">≥${targets.fiberG}g</span>
          <span class="sub">降LDL友好</span>
        </div>
      </div>

      <div class="goal-projection">
        ${deltaText}，${fatText}${timeText}${leanHint}
      </div>
    `;
  }

  function renderAchievement(dayLog, totals, targets) {
    const kcalPctRaw = Math.round((totals.calories / targets.targetCalories) * 100);
    const kcalPctClamped = clamp(kcalPctRaw, 0, 100);
    const remainKcal = Math.round(targets.targetCalories - totals.calories);

    const radius = 66;
    const circumference = 2 * Math.PI * radius;
    const dashOffset = circumference * (1 - kcalPctClamped / 100);
    const ringColor = kcalPctRaw > 105 ? "#c23b3b" : kcalPctRaw >= 88 ? "#d97706" : "#26734d";

    $("#calorie-ring-wrap").innerHTML = `
      <svg viewBox="0 0 164 164" width="164" height="164" aria-label="热量达成率 ${kcalPctRaw}%">
        <circle cx="82" cy="82" r="${radius}" fill="none" stroke="#e5dfd3" stroke-width="13" />
        <circle cx="82" cy="82" r="${radius}" fill="none" stroke="${ringColor}" stroke-width="13"
          stroke-linecap="round"
          stroke-dasharray="${circumference.toFixed(1)}"
          stroke-dashoffset="${dashOffset.toFixed(1)}"
          transform="rotate(-90 82 82)" />
      </svg>
      <div class="ring-center">
        <div class="ring-kcal">${Math.round(totals.calories)}</div>
        <div class="ring-sub">/ ${targets.targetCalories} kcal</div>
        <div class="ring-pct" style="color:${ringColor}">已达成 ${kcalPctRaw}%</div>
      </div>
    `;

    $("#calorie-meta").innerHTML =
      remainKcal >= 0
        ? `今日剩余额度 <strong>${remainKcal} kcal</strong><br><span class="muted">占推荐值 ${Math.max(0, 100 - kcalPctRaw)}%，留给后续餐次</span>`
        : `已超出推荐目标 <strong style="color:var(--err)">${Math.abs(remainKcal)} kcal</strong><br><span class="muted">建议后续清淡控量或增加步行消耗</span>`;

    // Render compact measuring-cup water widget beside calorie ring
    const waterMl = Math.max(0, Math.round(Number(dayLog.waterMl) || 0));
    const waterTargetMl = targets.waterTargetMl || 2200;
    const waterRatio = clamp(waterMl / waterTargetMl, 0, 1);
    const waterPct = Math.round((waterMl / waterTargetMl) * 100);
    const isWaterDone = waterMl >= waterTargetMl;
    const waterY = (68 - waterRatio * 46).toFixed(1);
    const topStop = isWaterDone ? "#4dc48d" : "#6cc4f6";
    const botStop = isWaterDone ? "#26734d" : "#2b84c9";
    const surfColor = isWaterDone ? "#9be6c1" : "#a8dffc";

    const cupSvgEl = $("#water-cup-svg");
    if (cupSvgEl) {
      cupSvgEl.innerHTML = `
        <svg viewBox="0 0 60 76" width="52" height="66" aria-label="今日饮水 ${waterMl} / ${waterTargetMl} ml（${waterPct}%）">
          <defs>
            <clipPath id="beaker-clip-inner">
              <path d="M12 14 L50 14 L48 61 Q47.5 68 40 68 L22 68 Q14.5 68 14 61 Z" />
            </clipPath>
            <linearGradient id="water-grad-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="${topStop}" stop-opacity="0.88" />
              <stop offset="100%" stop-color="${botStop}" stop-opacity="0.96" />
            </linearGradient>
          </defs>
          <path d="M12 14 L50 14 L48 61 Q47.5 68 40 68 L22 68 Q14.5 68 14 61 Z" fill="#f7fbff" />
          <g clip-path="url(#beaker-clip-inner)">
            ${
              waterRatio > 0
                ? `<path d="M8 ${waterY} Q22 ${(Number(waterY) - 2).toFixed(1)} 31 ${waterY} T54 ${waterY} L54 72 L8 72 Z" fill="url(#water-grad-fill)" />
                   <ellipse cx="31" cy="${waterY}" rx="19" ry="1.8" fill="${surfColor}" fill-opacity="0.58" />`
                : ""
            }
          </g>
          <line x1="39" y1="22" x2="47" y2="22" stroke="#8f9aa3" stroke-width="1.35" stroke-linecap="round" />
          <line x1="41" y1="33.5" x2="47" y2="33.5" stroke="#adb6bd" stroke-width="1.2" stroke-linecap="round" />
          <line x1="38.5" y1="45" x2="47" y2="45" stroke="#8f9aa3" stroke-width="1.35" stroke-linecap="round" />
          <line x1="41" y1="56.5" x2="47" y2="56.5" stroke="#adb6bd" stroke-width="1.2" stroke-linecap="round" />
          <path d="M7 11 L12 15 L14 61 Q14.5 68 22 68 L40 68 Q47.5 68 48 61 L50 13 Q50 11 48 11 L11 11"
            fill="none" stroke="#5f6b73" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      `;
    }
    const cupValEl = $("#water-cup-val");
    if (cupValEl) {
      cupValEl.textContent = `${waterMl} ml`;
      cupValEl.classList.toggle("done", isWaterDone);
    }
    if ($("#water-cup-sub")) $("#water-cup-sub").textContent = `/ ${waterTargetMl} ml`;
    if ($("#water-cup-widget")) {
      $("#water-cup-widget").title = `今日饮水 ${waterMl} / ${waterTargetMl} ml（${waterPct}%），点击快速记录`;
    }

    const macroRows = [
      {
        name: "蛋白质",
        dot: "dot-p",
        color: "var(--p-color)",
        val: round1(totals.protein),
        target: targets.proteinG,
        unit: "g",
        hint: (rem) => (rem > 0 ? `还差 ${rem.toFixed(1)}g 达标` : `已达成目标（+${Math.abs(rem).toFixed(1)}g）`),
      },
      {
        name: "脂肪",
        dot: "dot-f",
        color: "var(--f-color)",
        val: round1(totals.fat),
        target: targets.fatG,
        unit: "g",
        warnHigh: true,
        hint: (rem) =>
          rem > 10
            ? `剩余额度 ${rem.toFixed(1)}g`
            : rem >= 0
            ? `仅剩 ${rem.toFixed(1)}g，后续务必少油`
            : `已超推荐上限 ${Math.abs(rem).toFixed(1)}g，后续清淡`,
      },
      {
        name: "碳水化合物",
        dot: "dot-c",
        color: "var(--c-color)",
        val: round1(totals.carbs),
        target: targets.carbsG,
        unit: "g",
        hint: (rem) => (rem >= 0 ? `剩余额度 ${rem.toFixed(1)}g（优先粗杂粮）` : `已超 ${Math.abs(rem).toFixed(1)}g`),
      },
      {
        name: "膳食纤维",
        dot: "dot-fib",
        color: "var(--fib-color)",
        val: round1(totals.fiber),
        target: targets.fiberG,
        unit: "g",
        hint: (rem) => (rem > 0 ? `缺口 ${rem.toFixed(1)}g，多补绿叶菜/燕麦` : `已达标，利于降 LDL`),
      },
    ];

    $("#macro-progress-list").innerHTML = macroRows
      .map((m) => {
        const pct = Math.round((m.val / m.target) * 100);
        const rem = round1(m.target - m.val);
        const barColor = m.warnHigh && pct > 100 ? "var(--err)" : m.warnHigh && pct >= 85 ? "var(--warn)" : m.color;
        return `
          <div class="macro-bar-item">
            <div class="bar-top">
              <span class="bar-name"><i class="dot ${m.dot}"></i>${m.name}</span>
              <span class="bar-nums"><strong>${m.val.toFixed(1)}</strong> / ${m.target} ${m.unit}（${pct}%）</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill" style="width:${clamp(pct, 0, 100)}%; background:${barColor};"></div>
            </div>
            <div class="bar-foot">
              <span>${m.hint(rem)}</span>
              <span>${pct >= 100 ? (m.warnHigh ? "接近/超上限" : "已达标") : `进度 ${pct}%`}</span>
            </div>
          </div>
        `;
      })
      .join("");

    const pKcal = totals.protein * 4;
    const fKcal = totals.fat * 9;
    const cKcal = totals.carbs * 4;
    const macroSum = pKcal + fKcal + cKcal;
    $("#energy-ratio-bar").innerHTML = renderMacroRatioSegments(pKcal, fKcal, cKcal, macroSum);
  }

  function renderMacroRatioSegments(pKcal, fKcal, cKcal, totalKcal) {
    if (!totalKcal || totalKcal <= 0) {
      return `<div class="stacked-seg" style="width:100%; background:#ded8cc; color:#6e6a61; text-shadow:none;">暂无记录</div>`;
    }
    const pPct = Math.round((pKcal / totalKcal) * 100);
    const fPct = Math.round((fKcal / totalKcal) * 100);
    const cPct = Math.max(0, 100 - pPct - fPct);
    const segs = [
      { label: "蛋白质", pct: pPct, color: "var(--p-color)" },
      { label: "脂肪", pct: fPct, color: "var(--f-color)" },
      { label: "碳水化合物", pct: cPct, color: "var(--c-color)" },
    ].filter((s) => s.pct > 0);

    return segs
      .map(
        (s) =>
          `<div class="stacked-seg" style="width:${s.pct}%; background:${s.color}" title="${s.label} ${s.pct}%">${s.pct >= 7 ? `${s.pct}%` : ""}</div>`
      )
      .join("");
  }

  function renderDietAdvice(dayLog, totals, targets) {
    const remKcal = Math.round(targets.targetCalories - totals.calories);
    const remP = round1(targets.proteinG - totals.protein);
    const remF = round1(targets.fatG - totals.fat);
    const remFib = round1(targets.fiberG - totals.fiber);

    const dynamicCard = {
      tag: "动态目标测算",
      tone: remKcal < 0 || remF < 0 ? "warn" : "ok",
      text:
        remKcal >= 0
          ? `按你当前设定的目标（${userGoals.targetWeightKg}kg / ${userGoals.targetBodyFatPct}%体脂），当日还余约 ${remKcal} kcal；剩余蛋白 ${Math.max(0, remP).toFixed(0)}g、剩余脂肪 ${Math.max(0, remF).toFixed(0)}g、膳食纤维缺口 ${Math.max(0, remFib).toFixed(0)}g。`
          : `按你当前设定的目标，当日热量已超出 ${Math.abs(remKcal)} kcal；建议后续清淡控量，或快走 35～45 分钟平衡消耗。`,
    };

    const autoExtra = [];
    if (!dayLog.curatedAdvice || dayLog.curatedAdvice.length === 0) {
      if (remF <= 12) {
        autoExtra.push({
          tag: "控油提示",
          tone: "warn",
          text: "当日脂肪额度已所剩不多，后续餐次优先清蒸、白灼、卤瘦肉等低脂做法，保护肝脏与血脂。",
        });
      }
      if (remFib >= 10) {
        autoExtra.push({
          tag: "补充膳食纤维",
          tone: "info",
          text: `膳食纤维还有约 ${remFib.toFixed(0)}g 缺口，建议搭配深色绿叶菜、菌菇或燕麦/豆类，帮助降低 LDL。`,
        });
      }
    }

    const wearableAdvice = buildWearableDietAdviceCard(dayLog, totals, targets);
    const allCards = [dynamicCard, ...(wearableAdvice ? [wearableAdvice] : []), ...(dayLog.curatedAdvice || []), ...autoExtra];
    $("#diet-advice-grid").innerHTML = allCards
      .map(
        (a) => `
        <div class="advice-item tone-${a.tone || "muted"}">
          <div class="advice-tag">${a.tag}</div>
          <p class="advice-text">${a.text}</p>
        </div>
      `
      )
      .join("");
  }

  function updateToggleAllMealsBtn(dayLog) {
    const btn = $("#toggle-all-meals-btn");
    if (!btn) return;
    const allOpen = dayLog.meals.length > 0 && dayLog.meals.every((m) => expandedMealIds.has(`${dayLog.date}:${m.id}`));
    btn.textContent = allOpen ? "全部收起" : "全部展开";
  }

  function renderMeals(dayLog) {
    $("#meals-count-label").textContent = `共 ${dayLog.meals.length} 餐已记录`;
    updateToggleAllMealsBtn(dayLog);

    const hasDinner = dayLog.meals.some((m) => m.id === "dinner" || (m.type && m.type.includes("晚餐")));
    const mealHtml = dayLog.meals
      .map((meal, idx) => {
        const mealKey = `${dayLog.date}:${meal.id}`;
        const isExpanded = expandedMealIds.has(mealKey);
        const ratingCls = meal.rating === "优秀" ? "ok" : meal.rating && meal.rating.includes("注意") ? "warn" : "muted";
        const mPKcal = (Number(meal.protein) || 0) * 4;
        const mFKcal = (Number(meal.fat) || 0) * 9;
        const mCKcal = (Number(meal.carbs) || 0) * 4;
        const mSum = mPKcal + mFKcal + mCKcal;
        const mPPct = mSum > 0 ? round1((mPKcal / mSum) * 100) : 0;
        const mFPct = mSum > 0 ? round1((mFKcal / mSum) * 100) : 0;
        const mCPct = mSum > 0 ? round1(Math.max(0, 100 - mPPct - mFPct)) : 0;
        return `
          <article class="meal-card">
            <button class="meal-summary-btn" type="button" data-meal-key="${mealKey}" data-meal-idx="${idx}" aria-expanded="${isExpanded}">
              <div class="meal-header-top">
                <div class="meal-kicker">
                  <span>${meal.type}</span>
                  <span>·</span>
                  <span>${meal.time}</span>
                  <span class="pill-tag ${ratingCls}">${meal.rating || "已记录"}</span>
                </div>
                <div class="meal-top-right">
                  <div class="meal-mini-pills">
                    <span>蛋白 ${Number(meal.protein).toFixed(1)}g</span>
                    <span>脂肪 ${Number(meal.fat).toFixed(1)}g</span>
                    <span>碳水 ${Number(meal.carbs).toFixed(1)}g</span>
                  </div>
                  <div class="meal-kcal">${Math.round(meal.calories)} kcal</div>
                  <span class="meal-chevron" aria-hidden="true">▾</span>
                </div>
              </div>
              <div class="meal-header-name-row">
                <div class="meal-title">${meal.title || (meal.items || []).map((i) => i.name).filter(Boolean).join(" + ") || meal.type || "未命名餐食"}</div>
                <div class="meal-ratio-bar" title="本餐供能比：蛋白 ${Math.round(mPPct)}% · 脂肪 ${Math.round(mFPct)}% · 碳水 ${Math.round(mCPct)}%" aria-label="本餐供能比：蛋白 ${Math.round(mPPct)}%、脂肪 ${Math.round(mFPct)}%、碳水 ${Math.round(mCPct)}%">
                  ${renderMacroRatioSegments(mPKcal, mFKcal, mCKcal, mSum)}
                </div>
              </div>
            </button>
            <div class="meal-details ${isExpanded ? "" : "hidden"}" id="meal-details-${idx}">
              ${meal.comment ? `<p class="meal-comment">${meal.comment}</p>` : ""}
              <div class="table-scroll">
                <table class="food-table">
                  <thead>
                    <tr>
                      <th>食材</th>
                      <th>份量</th>
                      <th>热量</th>
                      <th>蛋白</th>
                      <th>脂肪</th>
                      <th>碳水</th>
                      <th>纤维</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${(meal.items || [])
                      .map(
                        (it) => `
                        <tr>
                          <td>${it.name}</td>
                          <td class="muted">${it.portion || "-"}</td>
                          <td><strong>${Math.round(it.calories)}</strong></td>
                          <td>${Number(it.protein).toFixed(1)}g</td>
                          <td>${Number(it.fat).toFixed(1)}g</td>
                          <td>${Number(it.carbs).toFixed(1)}g</td>
                          <td>${Number(it.fiber || 0).toFixed(1)}g</td>
                        </tr>
                      `
                      )
                      .join("")}
                  </tbody>
                </table>
              </div>
              <div class="meal-details-footer">
                <button class="btn-danger-ghost btn-xs" type="button" data-delete-meal="${meal.id}">删除此餐记录</button>
              </div>
            </div>
          </article>
        `;
      })
      .join("");

    const dinnerPlaceholder = !hasDinner
      ? `<div class="meal-placeholder">
          <span><strong>晚餐 / 加餐</strong> · 尚未记录 — 点右上角「📷 拍照 / 记一餐」即可随手识别入库</span>
          <button class="btn-ghost btn-xs" type="button" id="placeholder-add-meal-btn">+ 立即记录</button>
        </div>`
      : "";

    $("#meals-list").innerHTML = mealHtml + dinnerPlaceholder;

    $$("[data-meal-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-meal-key");
        const idx = btn.getAttribute("data-meal-idx");
        const panel = $(`#meal-details-${idx}`);
        const nowExpanded = panel.classList.toggle("hidden") === false;
        btn.setAttribute("aria-expanded", String(nowExpanded));
        if (nowExpanded) expandedMealIds.add(key);
        else expandedMealIds.delete(key);
        updateToggleAllMealsBtn(dayLog);
      });
    });

    $$("[data-delete-meal]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const mealId = btn.getAttribute("data-delete-meal");
        if (!window.confirm("确定要删除这条餐食记录吗？")) return;
        const targetDate = dayLog.date;
        deleteMealFromData(healthData, targetDate, mealId);
        renderAllDynamic();
        await pushPatchToGitHub((remote) => deleteMealFromData(remote, targetDate, mealId), `delete meal ${mealId}`);
      });
    });

    const phBtn = $("#placeholder-add-meal-btn");
    if (phBtn) phBtn.addEventListener("click", () => openMealModal("ai"));
  }

  function renderWeightTrendChart() {
    const rawHistory = healthData.bodyMetrics.weightHistory;
    const tgtW = userGoals.targetWeightKg;
    const tgtBf = userGoals.targetBodyFatPct;
    const heightM = (healthData.profile.heightCm || 176) / 100;
    const tgtBmi = round1(tgtW / (heightM * heightM));
    if (!rawHistory || rawHistory.length === 0) return;

    const parseDateMs = (str) => {
      const m = String(str || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
      return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
    };

    const formatTickDate = (ms, fullYear) => {
      const dt = new Date(ms);
      const y = dt.getUTCFullYear();
      const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
      const da = String(dt.getUTCDate()).padStart(2, "0");
      return fullYear ? `${y}-${mo}-${da}` : `${mo}-${da}`;
    };

    const history = rawHistory
      .map((h, origIdx) => ({
        ...h,
        origIdx,
        ts: parseDateMs(h.date),
        bmiVal: h.bmi != null ? round1(h.bmi) : round1(h.weightKg / (heightM * heightM)),
        bfVal: h.bodyFatPct != null && Number.isFinite(Number(h.bodyFatPct)) ? round1(h.bodyFatPct) : null,
      }))
      .sort((a, b) => {
        if (Number.isFinite(a.ts) && Number.isFinite(b.ts) && a.ts !== b.ts) return a.ts - b.ts;
        return a.origIdx - b.origIdx;
      });

    const first = history[0];
    const last = history[history.length - 1];
    const wDiff = round1(last.weightKg - first.weightKg);
    const bmiDiff = round1(last.bmiVal - first.bmiVal);
    const bfPoints = history.map((h, i) => ({ idx: i, date: h.date, val: h.bfVal })).filter((p) => p.val !== null);

    // Update top delta badge based on active mode
    const deltaPill = $("#trend-delta-pill");
    if (trendChartMode === "bmi") {
      deltaPill.textContent = bmiDiff <= 0 ? `BMI 已降 ${Math.abs(bmiDiff).toFixed(1)}` : `BMI 变化 +${bmiDiff.toFixed(1)}`;
    } else if (trendChartMode === "bf") {
      if (bfPoints.length >= 2) {
        const bfDiff = round1(bfPoints[bfPoints.length - 1].val - bfPoints[0].val);
        deltaPill.textContent = bfDiff <= 0 ? `体脂已降 ${Math.abs(bfDiff).toFixed(1)}%` : `体脂变化 +${bfDiff.toFixed(1)}%`;
      } else if (bfPoints.length === 1) {
        deltaPill.textContent = `最新实测 ${bfPoints[0].val.toFixed(1)}%`;
      } else {
        deltaPill.textContent = "暂无体脂实测";
      }
    } else {
      deltaPill.textContent = wDiff <= 0 ? `体重已减 ${Math.abs(wDiff).toFixed(1)} kg` : `体重变化 +${wDiff.toFixed(1)} kg`;
    }

    const W = 540;
    const H = trendChartMode === "all" ? 236 : 206;
    const padL = 44;
    const padR = trendChartMode === "all" ? 46 : 34;
    const padT = 26;
    const padB = 36;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    // Linear time-proportional X scale (spacing strictly proportional to calendar day intervals)
    const validTs = history.every((h) => Number.isFinite(h.ts));
    const minTs = validTs ? history[0].ts : 0;
    const maxTs = validTs ? history[history.length - 1].ts : 0;
    const tsSpan = maxTs - minTs;
    const useTimeScale = validTs && history.length > 1 && tsSpan > 0;
    const xOf = (idx) => {
      if (history.length === 1) return padL + plotW / 2;
      if (!useTimeScale) return padL + (idx / (history.length - 1)) * plotW;
      return padL + ((history[idx].ts - minTs) / tsSpan) * plotW;
    };

    const legendEl = $("#trend-chart-legend");
    const noteEl = $("#trend-chart-note");

    // Build proportional calendar X-axis ticks + faint vertical time gridlines
    let xAxisSvg = "";
    if (!useTimeScale) {
      xAxisSvg = history
        .map((h, i) => `<text x="${xOf(i).toFixed(1)}" y="${H - 11}" text-anchor="middle" fill="#6e6a61" font-size="10.5">${h.date}</text>`)
        .join("");
    } else {
      const daysSpan = tsSpan / 86400000;
      const crossYear = new Date(minTs).getUTCFullYear() !== new Date(maxTs).getUTCFullYear();
      const tickCount = daysSpan <= 4 ? Math.max(2, Math.round(daysSpan) + 1) : 5;
      const axisY = H - padB;
      const tickParts = [];

      for (let k = 0; k < tickCount; k++) {
        const ratio = k / (tickCount - 1);
        const tickMs = minTs + tsSpan * ratio;
        const tx = padL + plotW * ratio;
        const isEdge = k === 0 || k === tickCount - 1;
        const label = isEdge ? (k === 0 ? first.date : last.date) : formatTickDate(tickMs, crossYear);
        const anchor = k === 0 ? "start" : k === tickCount - 1 ? "end" : "middle";
        const lx = k === 0 ? Math.max(4, tx - 6) : k === tickCount - 1 ? Math.min(W - 4, tx + 6) : tx;
        if (!isEdge) {
          tickParts.push(`<line x1="${tx.toFixed(1)}" y1="${padT}" x2="${tx.toFixed(1)}" y2="${axisY}" stroke="#f2ece0" stroke-width="1" stroke-dasharray="2 3" />`);
        }
        tickParts.push(`<line x1="${tx.toFixed(1)}" y1="${axisY}" x2="${tx.toFixed(1)}" y2="${axisY + 4}" stroke="#c9c0b0" stroke-width="1" />`);
        tickParts.push(`<text x="${lx.toFixed(1)}" y="${H - 11}" text-anchor="${anchor}" fill="#6e6a61" font-size="10.2">${label}</text>`);
      }

      // Subtle marker notches on the bottom axis aligned with each actual measurement date
      history.forEach((h, i) => {
        const tx = xOf(i);
        tickParts.push(`<line x1="${tx.toFixed(1)}" y1="${axisY - 3}" x2="${tx.toFixed(1)}" y2="${axisY + 2}" stroke="#8d867a" stroke-width="1.2" opacity="0.65" />`);
      });

      xAxisSvg = tickParts.join("");
    }

    // 2D collision-free label placer (prevents overlap when dates are clustered closely on proportional axis)
    const boxesOverlap = (a, b, pad = 2) => !(a.x2 + pad < b.x1 || a.x1 - pad > b.x2 || a.y2 + pad < b.y1 || a.y1 - pad > b.y2);
    const placeSmartLabels = (items, occupiedBoxes, dotCenters) => {
      const placed = [];
      const sorted = items.slice().sort((a, b) => b.priority - a.priority);
      const minX = padL + 2;
      const maxX = trendChartMode === "all" ? W - padR - 4 : W - 6;
      const minY = 11;
      const maxY = H - padB - 3;

      sorted.forEach((item) => {
        const estW = Math.max(24, item.text.length * item.fontSize * 0.62);
        const estH = item.fontSize + 2;
        const defaultAnchor = item.cx < padL + 22 ? "start" : item.cx > W - padR - 22 ? "end" : "middle";
        const dyPrimary = item.preferAbove ? -9 : 14;
        const dyAlt = item.preferAbove ? 15 : -10;
        const dyFar = item.preferAbove ? -21 : 25;

        const candidates = [
          { x: item.cx, y: item.cy + dyPrimary, anchor: defaultAnchor },
          { x: item.cx - 4, y: item.cy + dyPrimary, anchor: "end" },
          { x: item.cx + 4, y: item.cy + dyPrimary, anchor: "start" },
          { x: item.cx, y: item.cy + dyAlt, anchor: defaultAnchor },
          { x: item.cx - 4, y: item.cy + dyAlt, anchor: "end" },
          { x: item.cx + 4, y: item.cy + dyAlt, anchor: "start" },
          { x: item.cx, y: item.cy + dyFar, anchor: defaultAnchor },
        ];

        for (const c of candidates) {
          let x = c.x;
          let y = Math.min(maxY, Math.max(minY, c.y));
          let x1;
          let x2;
          if (c.anchor === "start") {
            x = Math.max(minX, Math.min(maxX - estW, x));
            x1 = x;
            x2 = x + estW;
          } else if (c.anchor === "end") {
            x = Math.min(maxX, Math.max(minX + estW, x));
            x1 = x - estW;
            x2 = x;
          } else {
            x = Math.max(minX + estW / 2, Math.min(maxX - estW / 2, x));
            x1 = x - estW / 2;
            x2 = x + estW / 2;
          }
          const box = { x1, x2, y1: y - estH + 2, y2: y + 2 };
          const hitsOccupied = occupiedBoxes.some((b) => boxesOverlap(box, b, 2));
          const hitsDot = dotCenters.some((d) => {
            if (Math.abs(d.x - item.cx) < 0.5 && Math.abs(d.y - item.cy) < 0.5) return false;
            return boxesOverlap(box, { x1: d.x - 6, x2: d.x + 6, y1: d.y - 6, y2: d.y + 6 }, 1);
          });
          if (!hitsOccupied && !hitsDot) {
            occupiedBoxes.push(box);
            placed.push({ ...item, x, y, anchor: c.anchor });
            break;
          }
        }
      });

      return placed
        .map(
          (p) =>
            `<text x="${p.x.toFixed(1)}" y="${p.y.toFixed(1)}" text-anchor="${p.anchor}" fill="${p.color}" font-size="${p.fontSize}" font-weight="${p.fontWeight}">${p.text}</text>`
        )
        .join("");
    };

    const bindTrendTooltips = (containerEl) => {
      const tip = containerEl.querySelector(".trend-tooltip");
      if (!tip) return;
      const showFor = (el) => {
        const idx = Number(el.getAttribute("data-point-idx"));
        const h = history[idx];
        if (!h) return;
        let gapStr = "";
        if (idx > 0 && Number.isFinite(h.ts) && Number.isFinite(history[idx - 1].ts)) {
          const days = Math.round((h.ts - history[idx - 1].ts) / 86400000);
          gapStr = ` · 距上次 ${days} 天`;
        }
        const bfPart = h.bfVal !== null ? ` · 体脂 ${h.bfVal.toFixed(1)}%` : "";
        tip.innerHTML = `<div class="tt-date">${h.date}${gapStr}</div><div>体重 ${h.weightKg.toFixed(1)} kg · BMI ${h.bmiVal.toFixed(1)}${bfPart}</div>`;
        const rect = containerEl.getBoundingClientRect();
        const dotRect = el.getBoundingClientRect();
        const leftPct = Math.max(18, Math.min(82, ((dotRect.left + dotRect.width / 2 - rect.left) / Math.max(1, rect.width)) * 100));
        const topPx = Math.max(46, dotRect.top - rect.top);
        tip.style.left = `${leftPct.toFixed(1)}%`;
        tip.style.top = `${topPx.toFixed(1)}px`;
        tip.classList.remove("hidden");
      };
      containerEl.querySelectorAll(".trend-hit").forEach((el) => {
        el.addEventListener("mouseenter", () => showFor(el));
        el.addEventListener("click", (ev) => {
          ev.stopPropagation();
          showFor(el);
        });
      });
      containerEl.addEventListener("mouseleave", () => tip.classList.add("hidden"));
    };

    const pointTooltipTitle = (h) => `${h.date}：体重 ${h.weightKg.toFixed(1)}kg / BMI ${h.bmiVal.toFixed(1)}${h.bfVal !== null ? ` / 体脂 ${h.bfVal.toFixed(1)}%` : ""}`;

    // ========== MODE: ALL (Dual-Axis: Left = Weight, Right = BMI & Body Fat %) ==========
    if (trendChartMode === "all") {
      legendEl.innerHTML = `
        <span><i class="trend-line-swatch" style="background:var(--p-color)"></i>体重（左轴 kg）</span>
        <span><i class="trend-line-swatch" style="background:var(--c-color)"></i>BMI（右轴）</span>
        <span><i class="trend-line-swatch" style="background:var(--f-color)"></i>体脂率（右轴 %）</span>
        <span><i class="trend-line-swatch dashed" style="border-color:var(--accent)"></i>目标体重 ${tgtW.toFixed(1)}kg</span>
      `;

      const wVals = [...history.map((h) => h.weightKg), tgtW];
      const wMin = Math.floor(Math.min(...wVals) - 3);
      const wMax = Math.ceil(Math.max(...wVals) + 2.5);
      const wSpan = Math.max(6, wMax - wMin);
      const yW = (val) => padT + ((wMax - val) / wSpan) * plotH;

      const rVals = [...history.map((h) => h.bmiVal), ...bfPoints.map((p) => p.val), tgtBmi, tgtBf];
      const rMin = Math.floor(Math.min(...rVals) - 2);
      const rMax = Math.ceil(Math.max(...rVals) + 4.5);
      const rSpan = Math.max(8, rMax - rMin);
      const yR = (val) => padT + ((rMax - val) / rSpan) * plotH;

      let gridSvg = "";
      for (let i = 0; i <= 3; i++) {
        const y = padT + (plotH * i) / 3;
        const lv = wMax - (wSpan * i) / 3;
        const rv = rMax - (rSpan * i) / 3;
        gridSvg += `
          <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#ece6da" stroke-width="1" />
          <text x="${padL - 7}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#26734d" font-size="10">${lv.toFixed(0)}</text>
          <text x="${W - padR + 7}" y="${(y + 4).toFixed(1)}" text-anchor="start" fill="#6e6a61" font-size="10">${rv.toFixed(0)}</text>
        `;
      }

      const wLine = history.map((h, i) => `${xOf(i).toFixed(1)},${yW(h.weightKg).toFixed(1)}`).join(" ");
      const bmiLine = history.map((h, i) => `${xOf(i).toFixed(1)},${yR(h.bmiVal).toFixed(1)}`).join(" ");
      const bfLine = bfPoints.map((p) => `${xOf(p.idx).toFixed(1)},${yR(p.val).toFixed(1)}`).join(" ");
      const tgtWY = yW(tgtW).toFixed(1);
      const tgtBfY = yR(tgtBf).toFixed(1);

      const allDotCenters = [
        ...history.map((h, i) => ({ x: xOf(i), y: yW(h.weightKg) })),
        ...history.map((h, i) => ({ x: xOf(i), y: yR(h.bmiVal) })),
        ...bfPoints.map((p) => ({ x: xOf(p.idx), y: yR(p.val) })),
      ];
      const occupiedBoxes = [];

      const wLabelsSvg = placeSmartLabels(
        history.map((h, i) => ({
          cx: xOf(i),
          cy: yW(h.weightKg),
          text: `${h.weightKg.toFixed(1)}kg`,
          color: "#26734d",
          fontSize: 10.8,
          fontWeight: 800,
          preferAbove: true,
          priority: i === history.length - 1 ? 100 : i === 0 ? 90 : 50 + i,
        })),
        occupiedBoxes,
        allDotCenters
      );

      const bmiLabelsSvg = placeSmartLabels(
        history.map((h, i) => ({
          cx: xOf(i),
          cy: yR(h.bmiVal),
          text: `BMI ${h.bmiVal.toFixed(1)}`,
          color: "#3b76b8",
          fontSize: 10,
          fontWeight: 700,
          preferAbove: false,
          priority: i === history.length - 1 ? 85 : i === 0 ? 75 : 30 + i,
        })),
        occupiedBoxes,
        allDotCenters
      );

      const bfLabelsSvg = placeSmartLabels(
        bfPoints.map((p, k) => ({
          cx: xOf(p.idx),
          cy: yR(p.val),
          text: `${p.val.toFixed(1)}%`,
          color: "#c97308",
          fontSize: 10.2,
          fontWeight: 800,
          preferAbove: false,
          priority: k === bfPoints.length - 1 ? 80 : 60 + k,
        })),
        occupiedBoxes,
        allDotCenters
      );

      const wDots = history
        .map((h, i) => {
          const cx = xOf(i).toFixed(1);
          const cy = yW(h.weightKg).toFixed(1);
          return `<circle cx="${cx}" cy="${cy}" r="4.8" fill="#ffffff" stroke="#26734d" stroke-width="2.6" />`;
        })
        .join("");

      const bmiDots = history
        .map((h, i) => {
          const cx = xOf(i).toFixed(1);
          const cy = yR(h.bmiVal).toFixed(1);
          return `<circle cx="${cx}" cy="${cy}" r="4" fill="#ffffff" stroke="#3b76b8" stroke-width="2.3" />`;
        })
        .join("");

      const bfDots = bfPoints
        .map((p) => {
          const cx = xOf(p.idx).toFixed(1);
          const cy = yR(p.val).toFixed(1);
          return `<circle cx="${cx}" cy="${cy}" r="4.3" fill="#ffffff" stroke="#d97706" stroke-width="2.5" />`;
        })
        .join("");

      const hitCircles = history
        .map((h, i) => {
          const cx = xOf(i).toFixed(1);
          const cy = yW(h.weightKg).toFixed(1);
          return `<circle class="trend-hit" data-point-idx="${i}" cx="${cx}" cy="${cy}" r="11" fill="transparent"><title>${pointTooltipTitle(h)}</title></circle>`;
        })
        .join("");

      const chartEl = $("#weight-trend-chart");
      chartEl.innerHTML = `
        <svg viewBox="0 0 ${W} ${H}" width="100%" height="auto" role="img" aria-label="体重、BMI与体脂率趋势图">
          ${gridSvg}
          ${xAxisSvg}
          <line x1="${padL}" y1="${tgtWY}" x2="${W - padR}" y2="${tgtWY}" stroke="#b85d3b" stroke-width="1.5" stroke-dasharray="5 4" />
          <text x="${W - padR - 2}" y="${(Number(tgtWY) - 5).toFixed(1)}" text-anchor="end" fill="#b85d3b" font-size="10" font-weight="700">目标体重 ${tgtW.toFixed(1)}kg</text>
          <line x1="${padL}" y1="${tgtBfY}" x2="${W - padR}" y2="${tgtBfY}" stroke="#d97706" stroke-opacity="0.55" stroke-width="1.2" stroke-dasharray="3 4" />
          <text x="${padL + 3}" y="${(Number(tgtBfY) - 4).toFixed(1)}" text-anchor="start" fill="#c97308" font-size="9.5" font-weight="700">目标体脂 ${tgtBf.toFixed(1)}%</text>
          <polyline fill="none" stroke="#3b76b8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="${bmiLine}" />
          ${bfPoints.length >= 2 ? `<polyline fill="none" stroke="#d97706" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" points="${bfLine}" />` : ""}
          <polyline fill="none" stroke="#26734d" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" points="${wLine}" />
          ${bmiDots}
          ${bfDots}
          ${wDots}
          ${wLabelsSvg}
          ${bmiLabelsSvg}
          ${bfLabelsSvg}
          ${hitCircles}
        </svg>
        <div class="trend-tooltip hidden"></div>
      `;
      bindTrendTooltips(chartEl);

      noteEl.textContent =
        bfPoints.length < 2
          ? "横轴按实际日期间隔等比例排布（悬停或点击圆点可查看精确日期与数值）；体脂率当前仅 1 次体检实测点，后续「+ 记录体重」填入体脂率即可连线"
          : "横轴按实际日期间隔等比例排布（悬停或点击圆点可查看精确日期与数值），可切换上方标签单独放大查看各项";
      return;
    }

    // ========== SINGLE-METRIC MODES: weight | bmi | bf ==========
    let series = [];
    let color = "#26734d";
    let unit = "kg";
    let tgtVal = tgtW;
    let tgtLabel = `目标 ${tgtW.toFixed(1)} kg`;
    let extraRef = null;

    if (trendChartMode === "weight") {
      series = history.map((h, i) => ({ idx: i, val: h.weightKg, label: `${h.weightKg.toFixed(1)}kg` }));
      color = "#26734d";
      unit = "kg";
      tgtVal = tgtW;
      tgtLabel = `目标体重 ${tgtW.toFixed(1)} kg`;
      legendEl.innerHTML = `<span><i class="trend-line-swatch" style="background:var(--p-color)"></i>体重 (kg)</span><span><i class="trend-line-swatch dashed" style="border-color:var(--accent)"></i>${tgtLabel}</span>`;
      noteEl.textContent = "横轴按实际日期间隔等比例排布（悬停或点击圆点可查看精确日期与距上次天数）";
    } else if (trendChartMode === "bmi") {
      series = history.map((h, i) => ({ idx: i, val: h.bmiVal, label: h.bmiVal.toFixed(1) }));
      color = "#3b76b8";
      unit = "";
      tgtVal = tgtBmi;
      tgtLabel = `目标 BMI ${tgtBmi.toFixed(1)}`;
      extraRef = { val: 24.0, color: "#26734d", label: "正常上限 24.0" };
      legendEl.innerHTML = `<span><i class="trend-line-swatch" style="background:var(--c-color)"></i>BMI (kg/m²)</span><span><i class="trend-line-swatch dashed" style="border-color:var(--p-color)"></i>正常上限 24.0</span><span><i class="trend-line-swatch dashed" style="border-color:var(--accent)"></i>${tgtLabel}</span>`;
      noteEl.textContent = "横轴按实际日期间隔等比例排布；中国成人健康 BMI 正常范围为 18.5 – 23.99 kg/m²";
    } else {
      series = bfPoints.map((p) => ({ idx: p.idx, val: p.val, label: `${p.val.toFixed(1)}%` }));
      color = "#d97706";
      unit = "%";
      tgtVal = tgtBf;
      tgtLabel = `目标体脂 ${tgtBf.toFixed(1)}%`;
      legendEl.innerHTML = `<span><i class="trend-line-swatch" style="background:var(--f-color)"></i>体脂率 (%)</span><span><i class="trend-line-swatch dashed" style="border-color:var(--accent)"></i>${tgtLabel}</span>`;
      noteEl.textContent =
        bfPoints.length < 2
          ? "横轴按实际日期间隔等比例排布；目前仅 1 次体脂实测，后续在「+ 记录体重」时填写体脂率即可自动连线"
          : "横轴按实际日期间隔等比例排布；成年男性理想健康体脂率区间通常为 15% – 20%";
    }

    const vals = [...series.map((s) => s.val), tgtVal, ...(extraRef ? [extraRef.val] : [])];
    const minVal = Math.floor(Math.min(...vals) - 2);
    const maxVal = Math.ceil(Math.max(...vals) + 2);
    const span = Math.max(4, maxVal - minVal);
    const yOf = (val) => padT + ((maxVal - val) / span) * plotH;

    let gridSvg = "";
    for (let i = 0; i <= 3; i++) {
      const val = maxVal - (span * i) / 3;
      const y = yOf(val).toFixed(1);
      gridSvg += `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#ece6da" stroke-width="1" />
        <text x="${padL - 8}" y="${Number(y) + 4}" text-anchor="end" fill="#6e6a61" font-size="10.5">${val.toFixed(0)}${unit === "%" ? "%" : ""}</text>
      `;
    }

    const linePoints = series.map((s) => `${xOf(s.idx).toFixed(1)},${yOf(s.val).toFixed(1)}`).join(" ");
    const targetY = yOf(tgtVal).toFixed(1);
    const extraRefSvg = extraRef
      ? `<line x1="${padL}" y1="${yOf(extraRef.val).toFixed(1)}" x2="${W - padR}" y2="${yOf(extraRef.val).toFixed(1)}" stroke="${extraRef.color}" stroke-width="1.3" stroke-dasharray="4 4" />
         <text x="${padL + 4}" y="${(yOf(extraRef.val) - 5).toFixed(1)}" text-anchor="start" fill="${extraRef.color}" font-size="10" font-weight="700">${extraRef.label}</text>`
      : "";

    const singleDotCenters = series.map((s) => ({ x: xOf(s.idx), y: yOf(s.val) }));
    const singleOccupied = [];
    const singleLabelsSvg = placeSmartLabels(
      series.map((s, k) => ({
        cx: xOf(s.idx),
        cy: yOf(s.val),
        text: s.label,
        color: "#1e2320",
        fontSize: 11.2,
        fontWeight: 800,
        preferAbove: true,
        priority: k === series.length - 1 ? 100 : k === 0 ? 90 : 50 + k,
      })),
      singleOccupied,
      singleDotCenters
    );

    const dotsSvg = series
      .map((s) => {
        const cx = xOf(s.idx).toFixed(1);
        const cy = yOf(s.val).toFixed(1);
        return `<circle cx="${cx}" cy="${cy}" r="5.2" fill="#ffffff" stroke="${color}" stroke-width="2.8" />`;
      })
      .join("");

    const singleHits = series
      .map((s) => {
        const cx = xOf(s.idx).toFixed(1);
        const cy = yOf(s.val).toFixed(1);
        const h = history[s.idx];
        return `<circle class="trend-hit" data-point-idx="${s.idx}" cx="${cx}" cy="${cy}" r="11" fill="transparent"><title>${pointTooltipTitle(h)}</title></circle>`;
      })
      .join("");

    const chartEl = $("#weight-trend-chart");
    chartEl.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="auto" role="img" aria-label="身体指标趋势图">
        ${gridSvg}
        ${xAxisSvg}
        ${extraRefSvg}
        <line x1="${padL}" y1="${targetY}" x2="${W - padR}" y2="${targetY}" stroke="#b85d3b" stroke-width="1.6" stroke-dasharray="5 4" />
        <text x="${W - padR}" y="${(Number(targetY) - 5).toFixed(1)}" text-anchor="end" fill="#b85d3b" font-size="10.5" font-weight="700">${tgtLabel}</text>
        ${series.length >= 2 ? `<polyline fill="none" stroke="${color}" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" points="${linePoints}" />` : ""}
        ${dotsSvg}
        ${singleLabelsSvg}
        ${singleHits}
      </svg>
      <div class="trend-tooltip hidden"></div>
    `;
    bindTrendTooltips(chartEl);
  }

  function bindTrendModeControls() {
    $$("#trend-mode-pills .filter-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        trendChartMode = btn.getAttribute("data-trend-mode") || "all";
        $$("#trend-mode-pills .filter-btn").forEach((b) => b.classList.toggle("active", b === btn));
        renderWeightTrendChart();
      });
    });
  }

  function renderMedicalPage() {
    const rep = healthData.medicalReport;
    const realAge = calculateRealAge(healthData.profile.birthDate);
    $("#exam-meta-label").textContent = `${rep.institution} · 体检日期：${rep.examDate}`;
    $("#exam-summary-text").textContent = rep.summary;

    const p = healthData.profile;
    $("#exam-profile-chips").innerHTML = `
      <span class="meta-chip">当前年龄：${realAge !== null ? realAge + "岁" : "--"}（出生 ${p.birthDate}）</span>
      <span class="meta-chip">家族史：${p.familyHistory}</span>
      <span class="meta-chip">${p.lifestyle}</span>
    `;

    renderAbnormalList();

    $("#normal-highlights-grid").innerHTML = rep.normalHighlights
      .map(
        (item) => `
        <div class="normal-tile">
          <div class="n-name">${item.name}</div>
          <div class="n-val">${item.value}</div>
          <div class="n-note">${item.note}</div>
        </div>
      `
      )
      .join("");

    renderFollowUpChecklist();

    $("#non-diet-rx-list").innerHTML = rep.nonDietRecommendations
      .map(
        (rx) => `
        <article class="rx-item">
          <div class="rx-head">
            <span class="rx-title">${rx.title}</span>
            <span class="pill-tag ok">${rx.badge}</span>
          </div>
          <ul>${rx.points.map((pt) => `<li>${pt}</li>`).join("")}</ul>
        </article>
      `
      )
      .join("");

    const w = healthData.wearable;
    const ah = healthData.appleHealth;
    if (w) {
      const wDays = Array.isArray(w.dailyLogs) ? w.dailyLogs.length : 0;
      $("#apple-health-card").innerHTML = `
        <div>
          <h2 style="margin-bottom:4px;">${w.deviceName || "Fitbit Google Air"} · Google Health API 同步通道</h2>
          <p class="section-desc" style="margin:0;">${w.note || "通过 Google Health API v4 同步穿戴设备的步数、消耗、心率、HRV 与睡眠数据。"}</p>
        </div>
        <span class="pill-tag ${w.connected ? "ok" : "muted"}">
          ${w.connected ? `已连接 · ${wDays} 天 · ${w.lastSyncAt || ""}` : "待完成首次 OAuth 授权同步"}
        </span>
      `;
    } else if (ah) {
      $("#apple-health-card").innerHTML = `
        <div>
          <h2 style="margin-bottom:4px;">Apple Health 自动同步通道</h2>
          <p class="section-desc" style="margin:0;">${ah.note}</p>
        </div>
        <span class="pill-tag ${ah.connected ? "ok" : "muted"}">
          ${ah.connected ? `已连接 · ${ah.lastSyncAt}` : "待接入 iPhone 自动导出"}
        </span>
      `;
    }
  }

  // ==================== WEARABLE DASHBOARD (FITBIT GOOGLE AIR) ====================
  function formatMinutesHm(min) {
    if (min == null || Number.isNaN(Number(min))) return "--";
    const total = Math.max(0, Math.round(Number(min)));
    const h = Math.floor(total / 60);
    const m = total % 60;
    return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
  }

  function getWearableLogs() {
    const logs = healthData?.wearable?.dailyLogs;
    if (!Array.isArray(logs)) return [];
    return logs.filter((d) => d && d.date);
  }

  function getWearableDayByDate(dateStr) {
    if (!dateStr) return null;
    return getWearableLogs().find((d) => d.date === dateStr) || null;
  }

  function getMorningWeightsSinceWearable(firstWearableDate) {
    const list = healthData?.bodyMetrics?.weightHistory;
    if (!Array.isArray(list)) return [];
    return list
      .filter((r) => {
        if (!r || !r.date || r.weightKg == null || Number.isNaN(Number(r.weightKg))) return false;
        if (firstWearableDate && String(r.date).localeCompare(firstWearableDate) < 0) return false;
        return true;
      })
      .map((r) => ({ ...r, weightKg: Number(r.weightKg) }))
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }

  function parseYmdUtcMs(dateStr) {
    const parts = String(dateStr || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return NaN;
    return Date.UTC(parts[0], parts[1] - 1, parts[2]);
  }

  function daysBetweenYmd(startStr, endStr) {
    const a = parseYmdUtcMs(startStr);
    const b = parseYmdUtcMs(endStr);
    if (Number.isNaN(a) || Number.isNaN(b)) return 0;
    return Math.round((b - a) / 86400000);
  }

  function analyzeWearableAccuracy(targets) {
    const wearableLogs = getWearableLogs();
    const validWearableLogs = wearableLogs.filter((d) => d.totalCalories != null && Number(d.totalCalories) >= 1400);
    const recentCompleteWearable = validWearableLogs.slice(0, 14);
    const recentAvgWearable =
      recentCompleteWearable.length > 0
        ? Math.round(
            recentCompleteWearable.reduce((s, d) => s + Number(d.totalCalories), 0) / recentCompleteWearable.length
          )
        : null;
    const firstValidWearableDate =
      validWearableLogs.length > 0
        ? validWearableLogs.map((d) => String(d.date)).sort((a, b) => a.localeCompare(b))[0]
        : null;

    const allMorningWeights = getMorningWeightsSinceWearable(firstValidWearableDate);

    if (allMorningWeights.length === 0) {
      return {
        status: "waiting",
        count: 0,
        spanDays: 0,
        matchedDays: 0,
        recentAvgWearable,
        recentWearableDays: recentCompleteWearable.length,
      };
    }

    const latestDate = allMorningWeights[allMorningWeights.length - 1].date;
    const windowWeights = allMorningWeights.filter((r) => daysBetweenYmd(r.date, latestDate) <= 30);
    const startDate = windowWeights[0].date;
    const endDate = windowWeights[windowWeights.length - 1].date;
    const spanDays = Math.max(0, daysBetweenYmd(startDate, endDate));
    const latestWeight = windowWeights[windowWeights.length - 1].weightKg;

    // 线性回归斜率（kg/天），滤除单日水分/盐分小幅波动
    let slopeKgPerDay = 0;
    if (windowWeights.length >= 2 && spanDays >= 1) {
      const xs = windowWeights.map((r) => daysBetweenYmd(startDate, r.date));
      const ys = windowWeights.map((r) => r.weightKg);
      const n = xs.length;
      const meanX = xs.reduce((a, b) => a + b, 0) / n;
      const meanY = ys.reduce((a, b) => a + b, 0) / n;
      let num = 0;
      let den = 0;
      for (let i = 0; i < n; i++) {
        const dx = xs[i] - meanX;
        num += dx * (ys[i] - meanY);
        den += dx * dx;
      }
      slopeKgPerDay = den > 0 ? num / den : 0;
    }
    const trendDeltaKg = Math.round(slopeKgPerDay * spanDays * 100) / 100;

    // 晨起空腹能量平衡窗口 [startDate, endDate)：
    // startDate 晨起称重后开始当日饮食与消耗，决定次日晨起体重，直至 endDate 晨起前一天
    const dietMap = {};
    (healthData?.dietLogs || []).forEach((day) => {
      if (!day || !day.date || !Array.isArray(day.meals) || day.meals.length === 0) return;
      const kcal = Math.round(summarizeDayMeals(day).calories);
      if (kcal > 0) dietMap[day.date] = kcal;
    });
    const wearableMap = {};
    validWearableLogs.forEach((w) => {
      wearableMap[w.date] = Math.round(Number(w.totalCalories));
    });

    let matchedDays = 0;
    let sumIntake = 0;
    let sumWearableBurn = 0;
    Object.keys(dietMap).forEach((d) => {
      if (daysBetweenYmd(startDate, d) >= 0 && daysBetweenYmd(d, endDate) > 0 && wearableMap[d] != null) {
        matchedDays += 1;
        sumIntake += dietMap[d];
        sumWearableBurn += wearableMap[d];
      }
    });

    const avgIntake = matchedDays > 0 ? Math.round(sumIntake / matchedDays) : null;
    const avgWearableBurn = matchedDays > 0 ? Math.round(sumWearableBurn / matchedDays) : recentAvgWearable;

    const hasPreliminary = spanDays >= 14 && matchedDays >= 10 && windowWeights.length >= 10 && avgIntake != null;
    const isComplete = spanDays >= 28 && matchedDays >= 20 && windowWeights.length >= 20 && avgIntake != null;

    if (!hasPreliminary) {
      return {
        status: "collecting",
        count: windowWeights.length,
        spanDays,
        matchedDays,
        startDate,
        endDate,
        latestWeight,
        trendDeltaKg,
        avgIntake,
        avgWearableBurn,
        recentAvgWearable,
        recentWearableDays: recentCompleteWearable.length,
      };
    }

    const trueDailyDeficit = -slopeKgPerDay * 7700;
    const trueTdee = Math.round(avgIntake + trueDailyDeficit);
    const biasKcal = avgWearableBurn != null ? avgWearableBurn - trueTdee : null;
    const biasPct =
      biasKcal != null && trueTdee > 800 ? Math.round((biasKcal / trueTdee) * 100) : null;
    const correctionFactor =
      avgWearableBurn != null && avgWearableBurn > 0 && trueTdee > 800
        ? Math.round((trueTdee / avgWearableBurn) * 100) / 100
        : null;
    const impliedRealFactor =
      targets?.estimatedBmr > 0 && trueTdee > 800
        ? Math.round((trueTdee / targets.estimatedBmr) * 100) / 100
        : null;

    return {
      status: isComplete ? "complete" : "preliminary",
      count: windowWeights.length,
      spanDays,
      matchedDays,
      startDate,
      endDate,
      latestWeight,
      trendDeltaKg,
      avgIntake,
      avgWearableBurn,
      trueTdee,
      biasKcal,
      biasPct,
      correctionFactor,
      impliedRealFactor,
      recentAvgWearable,
      recentWearableDays: recentCompleteWearable.length,
    };
  }

  function analyzeWearableDashboard(targets) {
    const logs = getWearableLogs();
    const recent14 = logs.slice(0, 14);
    const recent7 = logs.slice(0, 7);

    // 完整日判定：总消耗 >= 1400 kcal（自动排除首晚刚佩戴或上午尚未结束的残缺日）
    const completeDays = recent14.filter((d) => d.totalCalories != null && Number(d.totalCalories) >= 1400);
    const avgRealTdee =
      completeDays.length > 0
        ? Math.round(completeDays.reduce((s, d) => s + Number(d.totalCalories), 0) / completeDays.length)
        : null;
    const accuracy = analyzeWearableAccuracy(targets);

    // 1) 晨起空腹体重反推手环精准度校验（线性回归去噪 + 饮食摄入 vs 手环消耗）
    let tdeeInsight;
    if (accuracy.status === "waiting") {
      const refWearable =
        accuracy.recentAvgWearable != null
          ? `当前近 ${accuracy.recentWearableDays} 日手环均耗 ${accuracy.recentAvgWearable} kcal（理论 TDEE ${targets.tdee} kcal）。`
          : `当前理论 TDEE ${targets.tdee} kcal。`;
      tdeeInsight = {
        tag: "手环精准度校验 · 待启动",
        badge: "0/30 天",
        tone: "info",
        text: `已切换为「晨起空腹体重反推手环偏差」模式。明早起每天记录晨起空腹体重，满 14 天输出初步偏差，满 30 天生成最终精准度结论；${refWearable}`,
      };
    } else if (accuracy.status === "collecting") {
      const progressDay = Math.min(30, Math.max(1, accuracy.spanDays + 1));
      const trendStr =
        accuracy.spanDays >= 1
          ? `，趋势变化 ${accuracy.trendDeltaKg > 0 ? "+" : ""}${accuracy.trendDeltaKg} kg`
          : "";
      const burnStr =
        accuracy.avgWearableBurn != null ? `，同期手环日均 ${accuracy.avgWearableBurn} kcal` : "";
      tdeeInsight = {
        tag: "手环精准度校验中",
        badge: `${progressDay}/30 天`,
        tone: "info",
        text: `已采 ${accuracy.count} 天晨起空腹体重（最新 ${accuracy.latestWeight} kg${trendStr}${burnStr}）。持续记录满 14 天将首次反推真实 TDEE 与手环误差，满 30 天出具完整校准报告。`,
      };
    } else {
      const isFinal = accuracy.status === "complete";
      const trendSign = accuracy.trendDeltaKg > 0 ? "+" : "";
      const absPct = Math.abs(accuracy.biasPct ?? 0);
      const tone = absPct <= 8 ? "ok" : absPct > 15 ? "warn" : "info";
      const biasBadge =
        accuracy.biasPct == null
          ? `真实 ~${accuracy.trueTdee} kcal`
          : absPct <= 6
            ? `较准（${accuracy.biasPct >= 0 ? "+" : ""}${accuracy.biasPct}%）`
            : accuracy.biasKcal > 0
              ? `手环偏高 +${accuracy.biasPct}%`
              : `手环偏低 ${accuracy.biasPct}%`;
      const biasDesc =
        accuracy.biasPct == null
          ? `待更多体重数据收敛`
          : absPct <= 6
            ? `偏差仅 ${accuracy.biasKcal >= 0 ? "+" : ""}${accuracy.biasKcal} kcal/天（${accuracy.biasPct >= 0 ? "+" : ""}${accuracy.biasPct}%），手环很准`
            : accuracy.biasKcal > 0
              ? `手环偏高约 +${accuracy.biasKcal} kcal/天（+${accuracy.biasPct}%），实测换算系数约 ×${accuracy.correctionFactor}`
              : `手环偏低约 ${accuracy.biasKcal} kcal/天（${accuracy.biasPct}%），实测换算系数约 ×${accuracy.correctionFactor}`;
      tdeeInsight = {
        tag: isFinal ? "手环精准度结论（30 天实测）" : `手环偏差初判（第 ${accuracy.spanDays}/30 天）`,
        badge: biasBadge,
        tone,
        text: `近 ${accuracy.spanDays} 天晨起空腹体重趋势 ${trendSign}${accuracy.trendDeltaKg} kg（${accuracy.count} 次回归去噪），结合日均摄入 ${accuracy.avgIntake} kcal 反推真实消耗约 ${accuracy.trueTdee} kcal；同期手环均值 ${accuracy.avgWearableBurn} kcal（${biasDesc}）。${isFinal ? "" : "继续记录满 30 天结论更稳。"}`,
      };
    }

    // 2) 恢复状态 & 体重波动归因（睡眠 + HRV + 静息心率 vs 最近体重变化）
    const latestWithSleep = logs.find((d) => d.sleep?.asleepMin != null) || null;
    const latestWithRhr = logs.find((d) => d.restingHeartRate != null) || null;
    const latestWithHrv = logs.find((d) => d.hrvMs != null) || null;

    const rhrBaseList = recent7.filter((d) => d.restingHeartRate != null).map((d) => Number(d.restingHeartRate));
    const hrvBaseList = recent7.filter((d) => d.hrvMs != null).map((d) => Number(d.hrvMs));
    const rhrAvg7 = rhrBaseList.length >= 3 ? rhrBaseList.reduce((a, b) => a + b, 0) / rhrBaseList.length : null;
    const hrvAvg7 = hrvBaseList.length >= 3 ? hrvBaseList.reduce((a, b) => a + b, 0) / hrvBaseList.length : null;

    const wHist = healthData?.bodyMetrics?.weightHistory || [];
    const lastWeightDiff =
      wHist.length >= 2 ? round1(Number(wHist[wHist.length - 1].weightKg) - Number(wHist[wHist.length - 2].weightKg)) : null;

    let recoveryInsight;
    if (!latestWithSleep && !latestWithRhr && !latestWithHrv) {
      recoveryInsight = {
        tag: "首晚恢复基线待建立",
        badge: "今晚过夜出数",
        tone: "muted",
        text: "昨晚尚未佩戴过夜，今晚睡完第一晚即可生成睡眠分期、静息心率与 HRV；后续将自动结合体重变化帮你分辨「假性水肿 vs 真实减脂」。",
      };
    } else {
      const sleepMin = latestWithSleep?.sleep?.asleepMin ?? null;
      const sleepHrs = sleepMin != null ? round1(sleepMin / 60) : null;
      const rhr = latestWithRhr?.restingHeartRate ?? null;
      const hrv = latestWithHrv?.hrvMs ?? null;
      const shortSleep = sleepMin != null && sleepMin < 390;
      const highRhr = rhr != null && rhrAvg7 != null && rhr >= rhrAvg7 + 4;
      const lowHrv = hrv != null && hrvAvg7 != null && hrv <= hrvAvg7 * 0.85;
      const strained = shortSleep || highRhr || lowHrv;

      const summaryParts = [];
      if (sleepHrs != null) summaryParts.push(`睡眠 ${sleepHrs}h`);
      if (rhr != null) summaryParts.push(`静息心率 ${rhr} bpm`);
      if (hrv != null) summaryParts.push(`HRV ${round1(hrv)} ms`);

      if (strained) {
        const reasons = [];
        if (shortSleep) reasons.push(`睡眠偏短（${sleepHrs}h）`);
        if (highRhr) reasons.push(`静息心率较均值偏高`);
        if (lowHrv) reasons.push(`HRV 偏低`);
        const weightNote =
          lastWeightDiff != null && lastWeightDiff > 0
            ? `最近体重上浮 +${lastWeightDiff} kg 很可能受熬夜/水分潴留影响，不必焦虑。`
            : "皮质醇偏高易致次日体重假性上浮，今天优先早睡、温水排钠、避免高强度硬撑。";
        recoveryInsight = {
          tag: "恢复偏累 · 留意假性波动",
          badge: summaryParts[0] || "需补觉",
          tone: "warn",
          text: `近期${reasons.join("、")}。${weightNote}`,
        };
      } else {
        recoveryInsight = {
          tag: "恢复与代谢状态良好",
          badge: summaryParts[0] || "状态佳",
          tone: "ok",
          text: `${summaryParts.join(" · ")}，自主神经恢复稳定，减脂保肌与控糖护肝窗口理想，可按计划推进饮食与有氧。`,
        };
      }
    }

    // 3) 护肝降脂周有氧进度（WHO / 脂肪肝逆转推荐：每周 >= 150 分钟中等强度有氧）
    const azmWeek = recent7.reduce((s, d) => s + (Number(d.activeZoneMinutes) || 0), 0);
    const stepDays = recent7.filter((d) => d.steps != null);
    const avgSteps = stepDays.length ? Math.round(stepDays.reduce((s, d) => s + Number(d.steps), 0) / stepDays.length) : 0;
    const azmPct = Math.min(100, Math.round((azmWeek / 150) * 100));
    const azmRem = Math.max(0, 150 - azmWeek);

    let cardioInsight;
    if (azmWeek >= 150) {
      cardioInsight = {
        tag: "护肝降脂周有氧达标",
        badge: `${azmWeek} / 150 min`,
        tone: "ok",
        text: `近 ${recent7.length} 天累计活动区间 ${azmWeek} 分钟（达成 ${azmPct}%），日均 ${avgSteps.toLocaleString()} 步，对逆转脂肪肝与提升 HDL 非常有利！`,
      };
    } else {
      cardioInsight = {
        tag: "护肝降脂有氧进度",
        badge: `${azmWeek} / 150 min`,
        tone: azmWeek >= 75 ? "info" : "muted",
        text: `近 ${recent7.length} 天累计活动区间 ${azmWeek} 分钟（目标 150 分钟/周）、日均 ${avgSteps.toLocaleString()} 步；还差 ${azmRem} 分钟，安排 ${Math.max(1, Math.ceil(azmRem / 35))} 次 30–40 分钟快走即可达标。`,
      };
    }

    return {
      completeDaysCount: completeDays.length,
      avgRealTdee,
      accuracy,
      cards: [tdeeInsight, recoveryInsight, cardioInsight],
    };
  }

  function buildWearableDietAdviceCard(dayLog, totals, targets) {
    const wDay = getWearableDayByDate(dayLog?.date);
    if (!wDay) return null;

    const kcalBurned = wDay.totalCalories != null ? Math.round(Number(wDay.totalCalories)) : null;
    const activeKcal = wDay.activeCalories != null ? Math.round(Number(wDay.activeCalories)) : null;
    const sleepMin = wDay.sleep?.asleepMin ?? null;

    if (kcalBurned != null && kcalBurned >= 1400 && totals.calories > 0) {
      const realDeficit = Math.round(kcalBurned - totals.calories);
      const goalDeficit = Number(targets?.paceDeficit ?? targets?.actualDeficit ?? userGoals?.paceDeficit) || 550;
      if (realDeficit >= goalDeficit + 250) {
        const buffer = Math.min(250, Math.round((realDeficit - goalDeficit) * 0.5));
        return {
          tag: "手环联动建议 · 运动日补给",
          tone: "ok",
          text: `当日手环实测总消耗 ${kcalBurned} kcal，实测缺口达 ${realDeficit} kcal（超出目标缺口 ${goalDeficit} kcal）。为防掉肌或过度饥饿，可安心额外补约 ${buffer} kcal 优质蛋白或慢碳（如鸡蛋、无糖酸奶、少量杂粮）。`,
        };
      }
      if (realDeficit >= goalDeficit - 120) {
        return {
          tag: "手环联动建议 · 缺口精准",
          tone: "ok",
          text: `手环实测总消耗 ${kcalBurned} kcal vs 当日摄入 ${Math.round(totals.calories)} kcal，实测缺口 ${realDeficit} kcal，正落在理想减脂保肌区间${sleepMin != null && sleepMin < 390 ? "；昨晚睡眠偏短，今晚早点休息防夜宵饥饿" : ""}。`,
        };
      }
      if (realDeficit > 0) {
        return {
          tag: "手环联动建议 · 缺口偏温和",
          tone: "info",
          text: `手环实测消耗 ${kcalBurned} kcal，当前实测缺口 ${realDeficit} kcal（低于目标 ${goalDeficit} kcal）。饭后散步 20–30 分钟即可把今日缺口补到位，也有助餐后控糖护肠。`,
        };
      }
      return {
        tag: "手环联动建议 · 收口控量",
        tone: "warn",
        text: `今日摄入暂高于手环实测消耗 ${Math.abs(realDeficit)} kcal，后续以温白水收口，明天配合轻快走和清淡低脂饮食即可轻松拉平周均值。`,
      };
    }

    if (sleepMin != null && sleepMin < 390) {
      return {
        tag: "手环联动建议 · 缺觉防暴食",
        tone: "warn",
        text: `昨晚手环记录睡眠仅 ${formatMinutesHm(sleepMin)}，睡眠不足会让饥饿素上升、更想吃重油甜食。今天优先吃足蛋白质与温热清淡蔬菜，稳住饱腹感。`,
      };
    }

    if (kcalBurned != null) {
      return {
        tag: "手环联动提示",
        tone: "info",
        text: `手环今日已累计消耗 ${kcalBurned} kcal${activeKcal != null ? `（其中活动消耗 ${activeKcal} kcal）` : ""}，因尚未满全天（或刚佩戴），暂按仪表盘固定目标 ${targets.targetCalories} kcal 控餐，待全天结束后自动核算实测缺口。`,
      };
    }
    return null;
  }

  function renderWearableGoalHint(targets) {
    const el = $("#wearable-goal-hint");
    if (!el) return;
    const w = healthData?.wearable;
    if (!w || !w.connected) {
      el.classList.add("hidden");
      el.innerHTML = "";
      return;
    }
    const analysis = analyzeWearableDashboard(targets);
    const acc = analysis.accuracy;
    el.classList.remove("hidden");
    if (!acc || acc.status === "waiting") {
      el.innerHTML = `⌚ <strong>晨起体重反推手环校验：</strong>尚未录入接入穿戴后的晨起空腹体重；连续每日记录满 14 天后将输出手环偏差初判，满 30 天生成精准度结论（当前理论 TDEE <strong>${targets.tdee} kcal</strong> 保持保守安全垫）。`;
    } else if (acc.status === "collecting") {
      const progressDay = Math.min(30, Math.max(1, acc.spanDays + 1));
      el.innerHTML = `⌚ <strong>晨起体重反推手环校验（第 ${progressDay}/30 天）：</strong>已录 ${acc.count} 天晨起空腹体重（最新 ${acc.latestWeight} kg），满 14 天输出手环偏差与真实 TDEE 参考，目前保持活动系数 <strong>${userGoals.activityLevel}</strong> 即可。`;
    } else {
      const biasStr =
        acc.biasKcal != null && acc.biasPct != null
          ? `手环均值 <strong>${acc.avgWearableBurn} kcal</strong>（${acc.biasKcal >= 0 ? `偏高 +${acc.biasKcal} kcal / +${acc.biasPct}%` : `偏低 ${acc.biasKcal} kcal / ${acc.biasPct}%`}，换算系数约 <strong>×${acc.correctionFactor}</strong>）`
          : `手环均值 <strong>${acc.avgWearableBurn} kcal</strong>`;
      el.innerHTML = `⌚ <strong>晨起体重反推手环校验（近 ${acc.spanDays} 天）：</strong>真实 TDEE 约 <strong>${acc.trueTdee} kcal</strong>（等效系数约 <strong>${acc.impliedRealFactor ?? "--"}</strong>）vs ${biasStr}。`;
    }
  }

  function renderWearableDietBridge(dayLog, totals, targets) {
    const el = $("#wearable-diet-bridge");
    if (!el) return;
    const wDay = getWearableDayByDate(dayLog?.date);
    if (!wDay) {
      el.classList.add("hidden");
      el.innerHTML = "";
      return;
    }

    const chips = [];
    let verdict = null;
    if (wDay.steps != null) {
      chips.push(`<span class="wearable-bridge-chip">步数 <strong>${Number(wDay.steps).toLocaleString()}</strong></span>`);
    }
    if (wDay.totalCalories != null) {
      const kcalBurned = Math.round(Number(wDay.totalCalories));
      if (kcalBurned >= 1400) {
        const realDeficit = Math.round(kcalBurned - totals.calories);
        const defLabel = realDeficit >= 0 ? `缺口 ${realDeficit} kcal` : `盈余 ${Math.abs(realDeficit)} kcal`;
        chips.push(
          `<span class="wearable-bridge-chip">手环消耗 <strong>${kcalBurned} kcal</strong>（实测${defLabel}）</span>`
        );
        if (totals.calories > 0) {
          const goalDeficit = Number(targets?.paceDeficit ?? targets?.actualDeficit ?? userGoals?.paceDeficit) || 550;
          if (realDeficit >= goalDeficit + 250) {
            const buf = Math.min(250, Math.round((realDeficit - goalDeficit) * 0.5));
            verdict = {
              tone: "ok",
              text: `🔥 自动结论：今日活动消耗给力，实测缺口（${realDeficit} kcal）大于目标（${goalDeficit} kcal），可安心多补约 ${buf} kcal 优质蛋白/慢碳防掉肌。`,
            };
          } else if (realDeficit >= goalDeficit - 120) {
            verdict = {
              tone: "ok",
              text: `✅ 自动结论：实测热量缺口 ${realDeficit} kcal 与目标（${goalDeficit} kcal）非常吻合，稳步减脂保肌中。`,
            };
          } else if (realDeficit > 0) {
            verdict = {
              tone: "info",
              text: `💡 自动结论：当前实测缺口 ${realDeficit} kcal 略偏温和（目标 ${goalDeficit} kcal），饭后散步 20–30 分钟即可拉齐目标缺口。`,
            };
          } else {
            verdict = {
              tone: "warn",
              text: `⚠️ 自动结论：今日摄入暂高于实测消耗 ${Math.abs(realDeficit)} kcal，后续清淡收口、配合轻快走平衡即可。`,
            };
          }
        }
      } else {
        chips.push(
          `<span class="wearable-bridge-chip">手环累计消耗 <strong>${kcalBurned} kcal</strong>${wDay.activeCalories != null ? `（活动 ${wDay.activeCalories} kcal）` : ""}</span>`
        );
        verdict = {
          tone: "info",
          text: `⏳ 自动结论：今日手环尚未满全天，先按上方固定目标（${targets.targetCalories} kcal）控餐，全天结束后自动核算实测缺口。`,
        };
      }
    }
    if (wDay.sleep?.asleepMin != null) {
      chips.push(`<span class="wearable-bridge-chip">睡眠 <strong>${formatMinutesHm(wDay.sleep.asleepMin)}</strong></span>`);
    }
    if (wDay.restingHeartRate != null) {
      chips.push(`<span class="wearable-bridge-chip">静息心率 <strong>${wDay.restingHeartRate} bpm</strong></span>`);
    }

    if (!chips.length) {
      el.classList.add("hidden");
      el.innerHTML = "";
      return;
    }

    el.classList.remove("hidden");
    el.innerHTML = `
      <span class="wearable-bridge-title">⌚ ${healthData?.wearable?.deviceName || "Fitbit Google Air"} 当日实测</span>
      <div class="wearable-bridge-chips">${chips.join("")}</div>
      ${verdict ? `<div class="wearable-bridge-verdict tone-${verdict.tone}">${verdict.text}</div>` : ""}
    `;
  }

  function renderWearableTrendChart(logs) {
    const box = $("#wearable-trend-chart");
    const noteEl = $("#wearable-trend-note");
    if (!box) return;

    const recent = [...logs].slice(0, 14).reverse();
    const metricDefs = {
      steps: {
        label: "步数",
        unit: "步",
        color: "#26734d",
        refVal: 10000,
        refLabel: "目标 10,000",
        extract: (d) => (d.steps != null ? Number(d.steps) : null),
        fmt: (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v))),
      },
      sleep: {
        label: "睡眠时长",
        unit: "h",
        color: "#2864a8",
        refVal: 7.5,
        refLabel: "建议 7.5h",
        extract: (d) => (d.sleep?.asleepMin != null ? round1(d.sleep.asleepMin / 60) : null),
        fmt: (v) => `${v.toFixed(1)}h`,
      },
      rhr: {
        label: "静息心率",
        unit: "bpm",
        color: "#b85d3b",
        refVal: null,
        refLabel: "",
        extract: (d) => (d.restingHeartRate != null ? Number(d.restingHeartRate) : null),
        fmt: (v) => `${Math.round(v)}`,
      },
      hrv: {
        label: "HRV",
        unit: "ms",
        color: "#7c58a6",
        refVal: null,
        refLabel: "",
        extract: (d) => (d.hrvMs != null ? Number(d.hrvMs) : null),
        fmt: (v) => `${round1(v)}`,
      },
      calories: {
        label: "实测总消耗",
        unit: "kcal",
        color: "#d97706",
        refVal: null,
        refLabel: "",
        extract: (d) => (d.totalCalories != null ? Number(d.totalCalories) : null),
        fmt: (v) => `${Math.round(v)}`,
      },
    };

    const def = metricDefs[wearableTrendMetric] || metricDefs.steps;
    const pts = recent
      .map((d, idx) => ({ idx, date: d.date, val: def.extract(d) }))
      .filter((p) => p.val != null && !Number.isNaN(p.val));

    if (!pts.length) {
      box.innerHTML = `<div class="muted small-text" style="padding:26px 8px;text-align:center;">暂无「${def.label}」历史数据（手环连续佩戴并睡完第一晚后将自动生成趋势）</div>`;
      if (noteEl) noteEl.textContent = `最近 ${recent.length} 天中暂无 ${def.label} 记录`;
      return;
    }

    const vals = pts.map((p) => p.val);
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    if (noteEl) {
      noteEl.textContent = `近 ${pts.length} 天${def.label}均值：${def.fmt(avg)} ${def.unit === "h" ? "" : def.unit}`;
    }

    const W = 680;
    const H = 190;
    const padL = 44;
    const padR = 24;
    const padT = 22;
    const padB = 30;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;

    let minV = Math.min(...vals);
    let maxV = Math.max(...vals);
    if (def.refVal != null) {
      minV = Math.min(minV, def.refVal);
      maxV = Math.max(maxV, def.refVal);
    }
    if (wearableTrendMetric === "steps" || wearableTrendMetric === "calories") minV = Math.min(minV, 0);
    const span = maxV - minV || Math.max(1, maxV * 0.2);
    const yMin = Math.max(0, minV - span * 0.12);
    const yMax = maxV + span * 0.16;

    const xOf = (i) =>
      recent.length <= 1 ? padL + innerW / 2 : padL + (i / (recent.length - 1)) * innerW;
    const yOf = (v) => padT + innerH - ((v - yMin) / (yMax - yMin)) * innerH;

    const gridLevels = 3;
    let gridSvg = "";
    for (let g = 0; g <= gridLevels; g++) {
      const gv = yMin + ((yMax - yMin) * g) / gridLevels;
      const gy = yOf(gv).toFixed(1);
      gridSvg += `
        <line x1="${padL}" y1="${gy}" x2="${W - padR}" y2="${gy}" stroke="#ece6da" stroke-width="1" />
        <text x="${padL - 6}" y="${(Number(gy) + 3.5).toFixed(1)}" text-anchor="end" fill="#8b857b" font-size="10">${def.fmt(gv)}</text>
      `;
    }

    const refSvg =
      def.refVal != null
        ? (() => {
            const ry = yOf(def.refVal).toFixed(1);
            return `
              <line x1="${padL}" y1="${ry}" x2="${W - padR}" y2="${ry}" stroke="#b85d3b" stroke-width="1.3" stroke-dasharray="4 4" />
              <text x="${W - padR}" y="${(Number(ry) - 4).toFixed(1)}" text-anchor="end" fill="#b85d3b" font-size="10" font-weight="700">${def.refLabel}</text>
            `;
          })()
        : "";

    const xAxisSvg = recent
      .map((d, i) => {
        if (recent.length > 8 && i % 2 === 1 && i !== recent.length - 1) return "";
        return `<text x="${xOf(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="#8b857b" font-size="10">${d.date.slice(5)}</text>`;
      })
      .join("");

    const linePts = pts.map((p) => `${xOf(p.idx).toFixed(1)},${yOf(p.val).toFixed(1)}`).join(" ");
    const dotsSvg = pts
      .map((p) => {
        const cx = xOf(p.idx).toFixed(1);
        const cy = yOf(p.val).toFixed(1);
        return `
          <circle cx="${cx}" cy="${cy}" r="4.5" fill="#ffffff" stroke="${def.color}" stroke-width="2.5">
            <title>${p.date} · ${def.label}：${def.fmt(p.val)} ${def.unit === "h" ? "" : def.unit}</title>
          </circle>
          <text x="${cx}" y="${(Number(cy) - 8).toFixed(1)}" text-anchor="middle" fill="#1e2320" font-size="10" font-weight="700">${def.fmt(p.val)}</text>
        `;
      })
      .join("");

    box.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="auto" role="img" aria-label="手环${def.label}趋势图">
        ${gridSvg}
        ${refSvg}
        ${xAxisSvg}
        ${pts.length >= 2 ? `<polyline fill="none" stroke="${def.color}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" points="${linePts}" />` : ""}
        ${dotsSvg}
      </svg>
    `;
  }

  function renderWearableSection() {
    const section = $("#wearable-section");
    if (!section) return;
    const w = healthData?.wearable || {
      deviceName: "Fitbit Google Air",
      connected: false,
      lastSyncAt: null,
      dailyLogs: [],
    };
    const logs = getWearableLogs();

    const nameEl = $("#wearable-device-name");
    if (nameEl) nameEl.textContent = w.deviceName || "Fitbit Google Air";

    const pillEl = $("#wearable-sync-pill");
    if (pillEl) {
      pillEl.className = `pill-tag ${w.connected ? "ok" : "muted"}`;
      pillEl.textContent = w.connected
        ? `已同步 · ${w.lastSyncAt || "最新"}`
        : "待首次 OAuth 同步";
    }

    const emptyEl = $("#wearable-empty-state");
    const contentEl = $("#wearable-content");
    const dateWrap = $("#wearable-date-wrap");
    const dateSel = $("#wearable-date-select");

    if (!logs.length) {
      if (dateWrap) dateWrap.classList.add("hidden");
      if (contentEl) contentEl.classList.add("hidden");
      if (emptyEl) {
        emptyEl.classList.remove("hidden");
        emptyEl.innerHTML = w.connected
          ? `<strong>Google Health API 已连接</strong>，但当前尚未拉取到完整指标记录。刚佩戴手环时，步数会在活动后同步；<strong>静息心率、HRV 与睡眠分期</strong>需要完整佩戴睡完第一晚后才会生成。随时可在本机运行 <code>python3 scripts/sync_google_health.py --publish</code> 刷新。`
          : `<strong>Fitbit Google Air 接入脚本已就绪</strong>。完成 Google Cloud OAuth 凭据保存后，在本机终端运行 <code>python3 scripts/sync_google_health.py --auth --publish</code> 即可把步数、实测热量消耗、睡眠分期、静息心率与 HRV 同步到这里。`;
      }
      return;
    }

    if (emptyEl) emptyEl.classList.add("hidden");
    if (contentEl) contentEl.classList.remove("hidden");
    if (dateWrap && dateSel) {
      dateWrap.classList.remove("hidden");
      dateSel.innerHTML = logs
        .map((d) => `<option value="${d.date}">${d.date}（${getWeekdayZh(d.date)}）</option>`)
        .join("");
      if (!selectedWearableDate || !logs.some((d) => d.date === selectedWearableDate)) {
        selectedWearableDate = logs[0].date;
      }
      dateSel.value = selectedWearableDate;
      dateSel.onchange = (e) => {
        selectedWearableDate = e.target.value;
        renderWearableSection();
      };
    }

    const day = logs.find((d) => d.date === selectedWearableDate) || logs[0];
    const stepPct = day.steps != null ? clamp(Math.round((day.steps / 10000) * 100), 0, 100) : 0;

    // Sleep stage segments
    const sl = day.sleep || null;
    const totalStages = sl
      ? (sl.deepMin || 0) + (sl.remMin || 0) + (sl.lightMin || 0) + (sl.awakeMin || 0)
      : 0;
    const sleepBarHtml =
      sl && totalStages > 0
        ? `<div class="sleep-stage-bar" title="深睡 ${sl.deepMin || 0}m · REM ${sl.remMin || 0}m · 浅睡 ${sl.lightMin || 0}m · 清醒 ${sl.awakeMin || 0}m">
            <span class="sleep-seg-deep" style="width:${((sl.deepMin || 0) / totalStages) * 100}%"></span>
            <span class="sleep-seg-rem" style="width:${((sl.remMin || 0) / totalStages) * 100}%"></span>
            <span class="sleep-seg-light" style="width:${((sl.lightMin || 0) / totalStages) * 100}%"></span>
            <span class="sleep-seg-awake" style="width:${((sl.awakeMin || 0) / totalStages) * 100}%"></span>
          </div>`
        : "";

    const azm = day.activeZoneBreakdown;
    const azmSub =
      day.activeZoneMinutes != null
        ? `活动区间 ${day.activeZoneMinutes} min${azm ? `（燃脂 ${azm.fatBurn} · 有氧 ${azm.cardio} · 峰值 ${azm.peak}）` : ""}`
        : day.activeCalories != null
          ? `其中活动消耗 ${day.activeCalories} kcal`
          : "含基础代谢与日常活动";

    const hrRangeSub =
      day.heartRateAvg != null
        ? `全天均值 ${day.heartRateAvg} bpm${day.heartRateMin != null && day.heartRateMax != null ? ` · 区间 ${day.heartRateMin}–${day.heartRateMax}` : ""}`
        : "连续佩戴后自动汇总全天心率区间";

    const cards = [
      {
        title: "今日步数",
        badge: `${stepPct}%`,
        val: day.steps != null ? Number(day.steps).toLocaleString() : "--",
        unit: day.steps != null ? "步" : "",
        sub: day.distanceKm != null ? `行走距离 ${day.distanceKm} km · 目标 10,000 步` : "每日建议目标 10,000 步",
        extra: `<div class="wearable-bar-track"><div class="wearable-bar-fill" style="width:${stepPct}%"></div></div>`,
      },
      {
        title: "实测总消耗",
        badge: day.activeCalories != null ? `活动 ${day.activeCalories}` : "TDEE 实测",
        val: day.totalCalories != null ? Math.round(day.totalCalories).toLocaleString() : "--",
        unit: day.totalCalories != null ? "kcal" : "",
        sub: azmSub,
        extra: "",
      },
      {
        title: "睡眠时长",
        badge: sl?.efficiencyPct != null ? `效率 ${sl.efficiencyPct}%` : "睡眠分期",
        val: sl ? formatMinutesHm(sl.asleepMin) : "--",
        unit: "",
        sub: sl
          ? `${sl.startTime || "--"} → ${sl.endTime || "--"} · 深睡 ${sl.deepMin ?? "--"}m · REM ${sl.remMin ?? "--"}m`
          : "睡完当晚并同步后显示",
        extra: sleepBarHtml,
      },
      {
        title: "静息心率",
        badge: "RHR",
        val: day.restingHeartRate != null ? String(day.restingHeartRate) : "--",
        unit: day.restingHeartRate != null ? "bpm" : "",
        sub: hrRangeSub,
        extra: "",
      },
      {
        title: "心率变异性",
        badge: "HRV",
        val: day.hrvMs != null ? String(round1(day.hrvMs)) : "--",
        unit: day.hrvMs != null ? "ms" : "",
        sub: day.hrvDeepMs != null ? `深睡 RMSSD ${round1(day.hrvDeepMs)} ms · 评估恢复状态` : "夜间 RMSSD 恢复指标",
        extra: "",
      },
      {
        title: "夜间血氧 / 呼吸",
        badge: "SpO2",
        val: day.spo2Pct != null ? `${day.spo2Pct}%` : "--",
        unit: "",
        sub:
          day.respiratoryRate != null
            ? `夜间平均呼吸率 ${day.respiratoryRate} 次/分`
            : "佩戴过夜后自动测算夜间血氧与呼吸率",
        extra: "",
      },
    ];

    $("#wearable-kpi-grid").innerHTML = cards
      .map(
        (c) => `
        <div class="wearable-tile">
          <div class="wearable-tile-head">
            <span>${c.title}</span>
            <span class="pill-tag muted" style="font-size:0.7rem;padding:1px 7px;">${c.badge}</span>
          </div>
          <div class="wearable-tile-val">${c.val}<span class="wearable-tile-unit">${c.unit}</span></div>
          ${c.extra}
          <div class="wearable-tile-sub">${c.sub}</div>
        </div>
      `
      )
      .join("");

    const insightsBox = $("#wearable-insights-box");
    if (insightsBox) {
      const targets = calculateNutritionTargets();
      const analysis = analyzeWearableDashboard(targets);
      insightsBox.innerHTML = `
        <div class="wearable-insights-head">
          <h3 class="wearable-subhead">智能联读结论（手环 × 仪表盘自动分析）</h3>
          <span class="small-text muted">随同步数据与体重自动更新</span>
        </div>
        <div class="wearable-insights-grid">
          ${analysis.cards
            .map(
              (card) => `
              <article class="wearable-insight-card tone-${card.tone || "muted"}">
                <div class="wearable-insight-tag">
                  <span>${card.tag}</span>
                  <span class="pill-tag ${card.tone === "ok" ? "ok" : card.tone === "warn" ? "warn" : "muted"}" style="font-size:0.68rem;padding:1px 7px;">${card.badge}</span>
                </div>
                <p class="wearable-insight-text">${card.text}</p>
              </article>
            `
            )
            .join("")}
        </div>
      `;
    }

    renderWearableTrendChart(logs);
  }

  function bindWearableControls() {
    $$("#wearable-trend-pills .filter-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        wearableTrendMetric = btn.getAttribute("data-wearable-metric") || "steps";
        $$("#wearable-trend-pills .filter-btn").forEach((b) => b.classList.toggle("active", b === btn));
        renderWearableTrendChart(getWearableLogs());
      });
    });
  }

  function renderAbnormalList() {
    const items = healthData.medicalReport.abnormalItems.filter(
      (it) => currentFilter === "all" || it.priority === currentFilter
    );
    const priorityTagCls = { high: "err", medium: "warn", low: "muted" };

    $("#abnormal-list").innerHTML = items
      .map(
        (it) => `
        <article class="abnormal-card priority-${it.priority}">
          <div class="abnormal-top">
            <div>
              <div class="abnormal-title">${it.name}</div>
              <div class="abnormal-ref">${it.category} · 参考范围：${it.reference}</div>
            </div>
            <span class="pill-tag ${priorityTagCls[it.priority]}">${it.priorityLabel}</span>
          </div>
          <div class="abnormal-val">${it.value} <span class="pill-tag muted" style="margin-left:4px;">${it.status}</span></div>
          <p class="abnormal-detail">${it.detail}</p>
          <p class="abnormal-action"><strong>建议行动：</strong>${it.action}</p>
        </article>
      `
      )
      .join("");
  }

  function renderFollowUpChecklist() {
    const list = healthData.medicalReport.followUpChecklist;
    $("#followup-checklist").innerHTML = list
      .map((item) => {
        const isChecked = savedChecks[item.id] ?? item.done;
        return `
          <label class="check-row ${isChecked ? "checked" : ""}">
            <input type="checkbox" data-check-id="${item.id}" ${isChecked ? "checked" : ""} />
            <div>
              <div class="check-due">${item.due}</div>
              <div class="check-title">${item.title}</div>
            </div>
          </label>
        `;
      })
      .join("");

    $$("[data-check-id]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const id = cb.getAttribute("data-check-id");
        savedChecks[id] = cb.checked;
        saveChecksLocal();
        cb.closest(".check-row").classList.toggle("checked", cb.checked);
        scheduleGoalsCloudSync(`toggle checklist ${id}`, 600);
      });
    });
  }

  function populateDateSelector(preferDate = null) {
    const sel = $("#diet-date-select");
    const logs = healthData.dietLogs || [];
    sel.innerHTML = logs.map((d) => `<option value="${d.date}">${d.date}（${d.weekday || getWeekdayZh(d.date)}）</option>`).join("");
    if (preferDate && logs.some((d) => d.date === preferDate)) currentDate = preferDate;
    else if (!currentDate || !logs.some((d) => d.date === currentDate)) currentDate = logs[0] ? logs[0].date : getTodayDateStr();
    sel.value = currentDate;

    sel.onchange = (e) => {
      currentDate = e.target.value;
      syncCalendarMonthToDate(currentDate);
      renderAllDynamic();
    };
  }

  function syncCalendarMonthToDate(dateStr) {
    if (!dateStr) return;
    const [y, m] = dateStr.split("-").map(Number);
    if (y && m) {
      calendarYear = y;
      calendarMonth = m - 1;
    }
  }

  function formatDateYMD(dateObj) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())}`;
  }

  function renderCalorieCalendar(targets) {
    const goalDeficit = Math.max(0, Number(targets?.paceDeficit ?? targets?.actualDeficit ?? userGoals?.paceDeficit) || 550);
    const fallbackTdee = Math.round(Number(targets?.tdee) || 2145);
    const logs = healthData.dietLogs || [];
    const dayTotalsMap = {};

    // Update legend text dynamically with current daily deficit goal
    const legendOkEl = $("#cal-legend-ok");
    if (legendOkEl) {
      legendOkEl.textContent = goalDeficit > 0 ? `达标缺口（≤消耗-${goalDeficit}）` : "热量达标（≤总消耗）";
    }

    const today = new Date();
    const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const todayStr = formatDateYMD(todayMidnight);

    logs.forEach((day) => {
      if (!day.meals || day.meals.length === 0) return;
      const sumKcal = Math.round(summarizeDayMeals(day).calories);
      if (sumKcal > 0) {
        const isTodayDate = day.date === todayStr;
        const wDay = getWearableDayByDate(day.date);
        const rawWearableBurn = wDay && wDay.totalCalories != null ? Math.round(Number(wDay.totalCalories)) : null;
        let burnKcal;
        let burnSource;
        if (isTodayDate) {
          // Today is still in progress: use max(live wearable burn, fallback TDEE) to avoid false afternoon deficit dip
          if (rawWearableBurn != null && rawWearableBurn > fallbackTdee) {
            burnKcal = rawWearableBurn;
            burnSource = "wearable_today";
          } else {
            burnKcal = fallbackTdee;
            burnSource = "tdee_today";
          }
        } else {
          const hasValidWearableBurn = rawWearableBurn != null && rawWearableBurn >= 1400;
          burnKcal = hasValidWearableBurn ? rawWearableBurn : fallbackTdee;
          burnSource = hasValidWearableBurn ? "wearable" : "tdee";
        }
        dayTotalsMap[day.date] = {
          calories: sumKcal,
          burnKcal,
          burnSource,
          diff: sumKcal - burnKcal,
          mealsCount: day.meals.length,
        };
      }
    });

    // 1. Render 7d / 30d / 6m cumulative net calorie diff cards (counting logged days only)

    const windows = [
      { key: "7d", days: 7, label: "近 7 天总差异" },
      { key: "30d", days: 30, label: "近 30 天总差异" },
      { key: "6m", months: 6, label: "近 6 个月总差异" },
    ];
    $("#period-diff-grid").innerHTML = windows
      .map((win) => {
        const startDate = new Date(todayMidnight);
        if (win.months) {
          startDate.setMonth(startDate.getMonth() - win.months);
          startDate.setDate(startDate.getDate() + 1);
        } else {
          startDate.setDate(startDate.getDate() - (win.days - 1));
        }
        const startStr = formatDateYMD(startDate);

        let loggedCount = 0;
        let totalDiff = 0;
        let totalIntake = 0;
        let totalBurn = 0;
        Object.entries(dayTotalsMap).forEach(([dateStr, info]) => {
          if (dateStr >= startStr && dateStr <= todayStr) {
            loggedCount += 1;
            totalDiff += info.diff;
            totalIntake += info.calories;
            totalBurn += info.burnKcal;
          }
        });

        if (loggedCount === 0) {
          return `
            <div class="period-diff-tile">
              <div class="period-top"><span>${win.label}</span><span class="pill-tag muted">0 天</span></div>
              <div class="period-val">暂无记录</div>
              <div class="period-sub">记录饮食后自动累计摄入与总消耗之差</div>
            </div>
          `;
        }

        const avgDiff = Math.round(totalDiff / loggedCount);
        const avgIntake = Math.round(totalIntake / loggedCount);
        const avgBurn = Math.round(totalBurn / loggedCount);
        const targetTotalDiff = -goalDeficit * loggedCount;
        const isGoalMet = totalDiff <= targetTotalDiff;
        const isOverBurn = totalDiff > 0;
        const tone = isGoalMet ? "tone-ok" : isOverBurn ? "tone-over" : "tone-warn";
        const badgeCls = isGoalMet ? "ok" : isOverBurn ? "err" : "warn";
        const badgeText = isGoalMet ? "缺口达标" : isOverBurn ? "热量盈余" : "温和缺口";
        const sign = totalDiff > 0 ? "+" : "";
        const avgSign = avgDiff > 0 ? "+" : "";
        const fatEq = (Math.abs(totalDiff) / 7700).toFixed(2);
        const fatNote = Math.abs(totalDiff) >= 80 ? (totalDiff < 0 ? ` · 约减脂 ${fatEq}kg` : ` · 约增脂 ${fatEq}kg`) : "";

        return `
          <div class="period-diff-tile ${tone}">
            <div class="period-top">
              <span>${win.label}</span>
              <span class="pill-tag ${badgeCls}">${badgeText}</span>
            </div>
            <div class="period-val">${sign}${totalDiff} kcal</div>
            <div class="period-sub">已记 ${loggedCount} 天 · 日均摄入 ${avgIntake} / 消耗 ${avgBurn}（${avgSign}${avgDiff}）${fatNote}</div>
          </div>
        `;
      })
      .join("");

    // 2. Render monthly calendar grid (Monday-start)
    $("#cal-month-label").textContent = `${calendarYear} 年 ${calendarMonth + 1} 月`;

    const firstDay = new Date(calendarYear, calendarMonth, 1);
    const daysInMonth = new Date(calendarYear, calendarMonth + 1, 0).getDate();
    const leadingBlanks = (firstDay.getDay() + 6) % 7;

    let cellsHtml = "";
    for (let i = 0; i < leadingBlanks; i++) {
      cellsHtml += `<div class="cal-cell blank" aria-hidden="true"></div>`;
    }

    const pad = (n) => String(n).padStart(2, "0");
    for (let dayNum = 1; dayNum <= daysInMonth; dayNum++) {
      const dateStr = `${calendarYear}-${pad(calendarMonth + 1)}-${pad(dayNum)}`;
      const info = dayTotalsMap[dateStr];
      const isToday = dateStr === todayStr;
      const isSelected = dateStr === currentDate;

      let statusCls = "";
      let bodyHtml = `<span class="cal-empty-dash">—</span>`;
      if (info) {
        statusCls = info.diff <= -goalDeficit ? "status-ok" : info.diff <= 0 ? "status-warn" : "status-over";
        const diffSign = info.diff > 0 ? "+" : "";
        bodyHtml = `
          <span class="cal-kcal">${info.calories}</span>
          <span class="cal-diff">${diffSign}${info.diff}</span>
        `;
      }

      const classes = ["cal-cell", statusCls, isToday ? "is-today" : "", isSelected ? "is-selected" : ""].filter(Boolean).join(" ");
      const burnLabel = info
        ? info.burnSource === "wearable"
          ? "手环实测"
          : info.burnSource === "wearable_today"
            ? "手环实时·统计中"
            : info.burnSource === "tdee_today"
              ? "估算TDEE·今日统计中"
              : "估算TDEE"
        : "";
      const isWearableBurn = Boolean(
        info && (info.burnSource === "wearable" || info.burnSource === "wearable_today")
      );
      const wearableBadgeHtml = isWearableBurn
        ? `<svg class="cal-wearable-icon" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" focusable="false"><rect x="4" y="0.4" width="4" height="2" rx="0.7" fill="currentColor" opacity="0.72"/><rect x="2.6" y="2.2" width="6.8" height="7.6" rx="1.9" fill="none" stroke="currentColor" stroke-width="1.35"/><rect x="4" y="9.6" width="4" height="2" rx="0.7" fill="currentColor" opacity="0.72"/></svg>`
        : "";
      const titleText = info
        ? `${dateStr}：摄入 ${info.calories} kcal，总消耗 ${info.burnKcal} kcal（${burnLabel}），净差异 ${info.diff > 0 ? "+" + info.diff : info.diff} kcal`
        : `${dateStr}：暂无饮食记录`;

      cellsHtml += `
        <button class="${classes}" type="button" data-cal-date="${dateStr}" title="${titleText}">
          <span class="cal-day-num">${dayNum}${wearableBadgeHtml}</span>
          ${bodyHtml}
        </button>
      `;
    }

    $("#calorie-calendar-grid").innerHTML = cellsHtml;

    $$("[data-cal-date]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const clickedDate = btn.getAttribute("data-cal-date");
        if (dayTotalsMap[clickedDate]) {
          currentDate = clickedDate;
          $("#diet-date-select").value = clickedDate;
          renderAllDynamic();
          showToast(`已切换查看 ${clickedDate} 饮食记录`, "info");
        } else {
          showToast(`${clickedDate} 暂无饮食记录，可点「📷 拍照 / 记一餐」补录`, "info");
        }
      });
    });
  }

  function bindCalendarControls() {
    $("#cal-prev-btn").addEventListener("click", () => {
      calendarMonth -= 1;
      if (calendarMonth < 0) {
        calendarMonth = 11;
        calendarYear -= 1;
      }
      renderCalorieCalendar(calculateNutritionTargets());
    });

    $("#cal-next-btn").addEventListener("click", () => {
      calendarMonth += 1;
      if (calendarMonth > 11) {
        calendarMonth = 0;
        calendarYear += 1;
      }
      renderCalorieCalendar(calculateNutritionTargets());
    });

    $("#cal-today-btn").addEventListener("click", () => {
      const now = new Date();
      calendarYear = now.getFullYear();
      calendarMonth = now.getMonth();
      renderCalorieCalendar(calculateNutritionTargets());
    });
  }

  function renderAllDynamic() {
    const targets = calculateNutritionTargets();
    const dayLog = getSelectedDayLog();
    const totals = summarizeDayMeals(dayLog);

    renderGoalSummary(targets);
    renderWearableGoalHint(targets);
    renderAchievement(dayLog, totals, targets);
    renderWearableDietBridge(dayLog, totals, targets);
    renderDietAdvice(dayLog, totals, targets);
    renderMeals(dayLog);
    renderCalorieCalendar(targets);
    renderWeightTrendChart();
    renderWearableSection();
  }

  // ==================== PHOTO COMPRESSION & GEMINI VISION ====================
  function compressImageFile(file, maxSide = 1024, quality = 0.78) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("解析图片失败"));
        img.onload = () => {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (w > maxSide || h > maxSide) {
            if (w >= h) {
              h = Math.round((h * maxSide) / w);
              w = maxSide;
            } else {
              w = Math.round((w * maxSide) / h);
              h = maxSide;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          const dataUrl = canvas.toDataURL("image/jpeg", quality);
          const base64 = dataUrl.split(",")[1];
          resolve({
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            dataUrl,
            base64,
            mimeType: "image/jpeg",
          });
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function renderPhotoPreviews() {
    const strip = $("#photo-preview-strip");
    if (selectedPhotos.length === 0) {
      strip.classList.add("hidden");
      strip.innerHTML = "";
      return;
    }
    strip.classList.remove("hidden");
    strip.innerHTML = selectedPhotos
      .map(
        (p) => `
        <div class="photo-thumb">
          <img src="${p.dataUrl}" alt="餐食照片预览" />
          <button type="button" data-remove-photo="${p.id}" aria-label="移除照片">✕</button>
        </div>
      `
      )
      .join("");

    $$("[data-remove-photo]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-remove-photo");
        selectedPhotos = selectedPhotos.filter((p) => p.id !== id);
        renderPhotoPreviews();
      });
    });
  }

  async function handleAddPhotoFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f.type.startsWith("image/"));
    if (!files.length) return;
    const slotsLeft = 5 - selectedPhotos.length;
    if (slotsLeft <= 0) {
      showToast("单次最多上传 5 张照片", "err");
      return;
    }
    const toProcess = files.slice(0, slotsLeft);
    try {
      const compressed = await Promise.all(toProcess.map((f) => compressImageFile(f)));
      selectedPhotos = [...selectedPhotos, ...compressed];
      renderPhotoPreviews();
    } catch (err) {
      showToast(err.message, "err");
    }
  }

  async function callGeminiVisionForMeal(photos, userNote, mealType) {
    const apiKey = getGeminiKey();
    if (!apiKey) throw new Error("请先在右上角「云端与 AI 设置」中配置 Gemini API Key");
    const model = getGeminiModel();
    const targets = calculateNutritionTargets();
    const dayTotals = summarizeDayMeals(getSelectedDayLog());

    const promptText = `你是一位严谨、熟悉中国/川渝日常饮食的注册营养师。请仔细分析上传的食物照片（及用户补充说明），拆解每一项食材并估算热量与营养构成。

用户背景：35岁男性，当前体重 ${healthData.bodyMetrics.latest.weightKg.value}kg，目标体重 ${userGoals.targetWeightKg}kg，有中度脂肪肝、HDL偏低/LDL略高、幽门螺旋杆菌未根除。今日推荐总热量 ${targets.targetCalories} kcal，已摄入 ${Math.round(dayTotals.calories)} kcal（脂肪 ${dayTotals.fat.toFixed(1)}g）。
本餐次：${mealType}
用户补充说明：${userNote || "无"}

要求：
1. 尽量细化到每一项食材（含烹调用油估算、主食、肉蛋、蔬菜、配料），热量必须与三大营养素自洽（热量 ≈ 蛋白*4 + 脂肪*9 + 碳水*4）。
2. 仅输出一个合法 JSON 对象，不要 markdown 代码块，不要额外文字，格式严格如下：
{
  "title": "简短菜品总称（15字以内）",
  "rating": "优秀 或 良好 或 偏油注意 或 偏高注意",
  "comment": "50字以内结合脂肪肝/血脂/护胃的一句话点评",
  "items": [
    {
      "name": "食材名称",
      "portion": "估算重量或份量（如 约150g）",
      "calories": 180,
      "protein": 20.5,
      "fat": 4.2,
      "carbs": 15.0,
      "fiber": 2.1
    }
  ]
}`;

    const parts = [
      { text: promptText },
      ...photos.map((p) => ({
        inlineData: {
          mimeType: p.mimeType,
          data: p.base64,
        },
      })),
    ];

    const fallbackPool = [model, "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-4-hydrogen"];
    const candidates = [...new Set(fallbackPool.filter(Boolean))];
    const reqPayload = JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
      },
    });

    let res = null;
    let usedModel = model;
    let lastErr = null;

    for (let i = 0; i < candidates.length; i++) {
      const m = candidates[i];
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`;
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-goog-api-key": apiKey,
        },
        body: reqPayload,
      });

      if (res.ok) {
        usedModel = m;
        break;
      }

      const errBody = await res.text().catch(() => "");
      lastErr = `Gemini API ${res.status} (${m}): ${errBody.slice(0, 140)}`;
      // Retry automatically with next free-tier model on transient overload / rate limit
      if ((res.status === 503 || res.status === 429 || res.status === 500) && i < candidates.length - 1) {
        await new Promise((r) => setTimeout(r, 900));
        continue;
      }
      throw new Error(lastErr);
    }

    if (!res || !res.ok) {
      throw new Error(lastErr || "Gemini 暂时繁忙，请稍后重试");
    }

    if (usedModel !== model) {
      showToast(`主模型高峰拥挤，已自动切至 ${usedModel} 完成识别 ✓`, "info");
    }

    const json = await res.json();
    const rawText = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    const cleaned = rawText.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/i, "").trim();
    const parsed = JSON.parse(cleaned);
    if (!parsed || !Array.isArray(parsed.items) || parsed.items.length === 0) {
      throw new Error("AI 返回格式不完整，请重试或补充文字说明");
    }
    return parsed;
  }

  function renderEditorItems() {
    const listEl = $("#editor-items-list");
    listEl.innerHTML = editorItems
      .map(
        (it, idx) => `
        <div class="editor-item-row" data-item-idx="${idx}">
          <div class="editor-item-top">
            <input type="text" data-field="name" value="${(it.name || "").replace(/"/g, "&quot;")}" placeholder="食材名称" />
            <input type="text" data-field="portion" value="${(it.portion || "").replace(/"/g, "&quot;")}" placeholder="份量" />
            <button class="btn-danger-ghost btn-xs" type="button" data-del-editor-item="${idx}">删</button>
          </div>
          <div class="editor-item-nums">
            <div class="editor-num-cell"><label>热量</label><input type="number" step="1" data-field="calories" value="${Math.round(Number(it.calories) || 0)}" /></div>
            <div class="editor-num-cell"><label>蛋白g</label><input type="number" step="0.1" data-field="protein" value="${round1(it.protein)}" /></div>
            <div class="editor-num-cell"><label>脂肪g</label><input type="number" step="0.1" data-field="fat" value="${round1(it.fat)}" /></div>
            <div class="editor-num-cell"><label>碳水g</label><input type="number" step="0.1" data-field="carbs" value="${round1(it.carbs)}" /></div>
            <div class="editor-num-cell"><label>纤维g</label><input type="number" step="0.1" data-field="fiber" value="${round1(it.fiber)}" /></div>
          </div>
        </div>
      `
      )
      .join("");

    const updateTotalsPreview = () => {
      const sum = editorItems.reduce(
        (acc, it) => {
          acc.calories += Number(it.calories) || 0;
          acc.protein += Number(it.protein) || 0;
          acc.fat += Number(it.fat) || 0;
          acc.carbs += Number(it.carbs) || 0;
          return acc;
        },
        { calories: 0, protein: 0, fat: 0, carbs: 0 }
      );
      $("#ai-total-preview").textContent = `${Math.round(sum.calories)} kcal · P ${round1(sum.protein)}g / F ${round1(sum.fat)}g / C ${round1(sum.carbs)}g`;
    };

    listEl.querySelectorAll(".editor-item-row").forEach((row) => {
      const idx = Number(row.getAttribute("data-item-idx"));
      row.querySelectorAll("input").forEach((inp) => {
        inp.addEventListener("input", () => {
          const field = inp.getAttribute("data-field");
          editorItems[idx][field] = inp.type === "number" ? Number(inp.value) || 0 : inp.value;
          updateTotalsPreview();
        });
      });
    });

    listEl.querySelectorAll("[data-del-editor-item]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-del-editor-item"));
        editorItems.splice(idx, 1);
        renderEditorItems();
      });
    });

    updateTotalsPreview();
  }

  function openMealModal(defaultTab = "ai") {
    $("#meal-date-input").value = currentDate || getTodayDateStr();
    $("#meal-type-select").value = guessMealTypeByTime();
    $("#meal-time-input").value = getNowTimeStr();
    selectedPhotos = [];
    editorItems = [];
    renderPhotoPreviews();
    $("#ai-meal-note").value = "";
    $("#ai-result-editor").classList.add("hidden");
    switchMealModalTab(defaultTab);
    updateCloudUI(getGitHubToken() ? "connected" : "idle");
    $("#meal-modal").classList.remove("hidden");
  }

  function switchMealModalTab(tab) {
    $$("[data-meal-tab]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-meal-tab") === tab));
    $("#meal-tab-ai").classList.toggle("hidden", tab !== "ai");
    $("#meal-tab-manual").classList.toggle("hidden", tab !== "manual");
  }

  function bindMealModal() {
    $("#open-meal-modal-btn").addEventListener("click", () => openMealModal("ai"));
    $("#close-meal-modal").addEventListener("click", () => $("#meal-modal").classList.add("hidden"));
    $("#meal-modal").addEventListener("click", (e) => {
      if (e.target === $("#meal-modal")) $("#meal-modal").classList.add("hidden");
    });

    $$("[data-meal-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchMealModalTab(btn.getAttribute("data-meal-tab")));
    });

    $("#camera-input").addEventListener("change", (e) => {
      handleAddPhotoFiles(e.target.files);
      e.target.value = "";
    });

    $("#gallery-input").addEventListener("change", (e) => {
      handleAddPhotoFiles(e.target.files);
      e.target.value = "";
    });

    const runAnalyze = async () => {
      if (selectedPhotos.length === 0) {
        showToast("请先拍照或选择至少 1 张食物图片", "err");
        return;
      }
      const btn = $("#run-ai-analyze-btn");
      btn.disabled = true;
      btn.textContent = "⏳ Gemini 正在识别分析…";
      try {
        const result = await callGeminiVisionForMeal(
          selectedPhotos,
          $("#ai-meal-note").value.trim(),
          $("#meal-type-select").value
        );
        $("#edit-meal-title").value = result.title || "AI 识别餐食";
        const validRatings = ["优秀", "良好", "偏油注意", "偏高注意"];
        $("#edit-meal-rating").value = validRatings.includes(result.rating) ? result.rating : "良好";
        $("#edit-meal-comment").value = result.comment || "";
        editorItems = result.items.map((it) => ({
          name: it.name || "未命名食材",
          portion: it.portion || "1份",
          calories: Math.round(Number(it.calories) || 0),
          protein: round1(it.protein),
          fat: round1(it.fat),
          carbs: round1(it.carbs),
          fiber: round1(it.fiber),
        }));
        renderEditorItems();
        $("#ai-result-editor").classList.remove("hidden");
        showToast("识别完成！可微调数值后点确认入库", "ok");
      } catch (err) {
        showToast(`识别失败：${err.message}`, "err");
      } finally {
        btn.disabled = false;
        btn.textContent = "✨ 用 Gemini AI 识别热量与营养";
      }
    };

    $("#run-ai-analyze-btn").addEventListener("click", runAnalyze);
    $("#retry-ai-analyze-btn").addEventListener("click", runAnalyze);

    $("#add-editor-item-btn").addEventListener("click", () => {
      editorItems.push({ name: "新增食材", portion: "约50g", calories: 50, protein: 2, fat: 1, carbs: 8, fiber: 1 });
      renderEditorItems();
    });

    $("#save-ai-meal-btn").addEventListener("click", async () => {
      if (editorItems.length === 0) {
        showToast("请至少保留 1 项食材", "err");
        return;
      }
      const dateStr = $("#meal-date-input").value || getTodayDateStr();
      const totals = editorItems.reduce(
        (acc, it) => {
          acc.calories += Math.round(Number(it.calories) || 0);
          acc.protein = round1(acc.protein + (Number(it.protein) || 0));
          acc.fat = round1(acc.fat + (Number(it.fat) || 0));
          acc.carbs = round1(acc.carbs + (Number(it.carbs) || 0));
          acc.fiber = round1(acc.fiber + (Number(it.fiber) || 0));
          return acc;
        },
        { calories: 0, protein: 0, fat: 0, carbs: 0, fiber: 0 }
      );

      const mealObj = {
        id: `meal_${Date.now()}`,
        type: $("#meal-type-select").value,
        time: $("#meal-time-input").value || getNowTimeStr(),
        title: $("#edit-meal-title").value.trim() || "AI 识别餐食",
        ...totals,
        rating: $("#edit-meal-rating").value,
        comment: $("#edit-meal-comment").value.trim(),
        items: editorItems.map((it) => ({ ...it })),
      };

      upsertMealIntoData(healthData, dateStr, mealObj);
      populateDateSelector(dateStr);
      renderAllDynamic();
      $("#meal-modal").classList.add("hidden");
      await pushPatchToGitHub((remote) => upsertMealIntoData(remote, dateStr, mealObj), `add ${mealObj.type}: ${mealObj.title}`);
    });

    // Manual Presets & Save
    $$(".preset-chip[data-preset]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const p = JSON.parse(chip.getAttribute("data-preset"));
        $("#manual-title").value = p.title;
        $("#manual-portion").value = p.portion;
        $("#manual-kcal").value = p.calories;
        $("#manual-p").value = p.protein;
        $("#manual-f").value = p.fat;
        $("#manual-c").value = p.carbs;
        $("#manual-fib").value = p.fiber;
      });
    });

    $("#save-manual-meal-btn").addEventListener("click", async () => {
      const title = $("#manual-title").value.trim();
      const calories = Math.round(Number($("#manual-kcal").value) || 0);
      if (!title) {
        showToast("请输入食物名称", "err");
        return;
      }
      const dateStr = $("#meal-date-input").value || getTodayDateStr();
      const protein = round1($("#manual-p").value);
      const fat = round1($("#manual-f").value);
      const carbs = round1($("#manual-c").value);
      const fiber = round1($("#manual-fib").value);
      const portion = $("#manual-portion").value.trim() || "1份";

      const mealObj = {
        id: `meal_${Date.now()}`,
        type: $("#meal-type-select").value,
        time: $("#meal-time-input").value || getNowTimeStr(),
        title,
        calories,
        protein,
        fat,
        carbs,
        fiber,
        rating: calories <= 200 && fat <= 8 ? "优秀" : "良好",
        comment: $("#manual-comment").value.trim() || "手动快速记录",
        items: [{ name: title, portion, calories, protein, fat, carbs, fiber }],
      };

      upsertMealIntoData(healthData, dateStr, mealObj);
      populateDateSelector(dateStr);
      renderAllDynamic();
      $("#meal-modal").classList.add("hidden");
      $("#manual-title").value = "";
      $("#manual-comment").value = "";
      await pushPatchToGitHub((remote) => upsertMealIntoData(remote, dateStr, mealObj), `add manual ${mealObj.type}: ${title}`);
    });
  }

  // ==================== WEIGHT LOGGER MODAL ====================
  function bindWeightModal() {
    $("#open-weight-modal-btn").addEventListener("click", () => {
      $("#log-weight-date").value = getTodayDateStr();
      $("#log-weight-val").value = healthData.bodyMetrics.latest.weightKg.value.toFixed(1);
      $("#log-bf-val").value = "";
      $("#log-waist-val").value = "";
      $("#log-weight-note").value = "";
      $("#weight-modal").classList.remove("hidden");
    });

    $("#close-weight-modal").addEventListener("click", () => $("#weight-modal").classList.add("hidden"));
    $("#weight-modal").addEventListener("click", (e) => {
      if (e.target === $("#weight-modal")) $("#weight-modal").classList.add("hidden");
    });

    $("#save-weight-btn").addEventListener("click", async () => {
      const date = $("#log-weight-date").value || getTodayDateStr();
      const weightKg = round1($("#log-weight-val").value);
      if (!weightKg || weightKg < 35 || weightKg > 180) {
        showToast("请输入合理的体重数值（kg）", "err");
        return;
      }
      const bfRaw = $("#log-bf-val").value.trim();
      const waistRaw = $("#log-waist-val").value.trim();
      const entry = {
        date,
        weightKg,
        bodyFatPct: bfRaw ? round1(bfRaw) : null,
        waistCm: waistRaw ? round1(waistRaw) : null,
        note: $("#log-weight-note").value.trim(),
      };

      upsertWeightIntoData(healthData, entry);
      renderBodyMetrics();
      renderAllDynamic();
      $("#weight-modal").classList.add("hidden");
      await pushPatchToGitHub((remote) => upsertWeightIntoData(remote, entry), `log weight ${weightKg}kg (${date})`);
    });
  }

  function renderWaterPresetsUI() {
    const chipsContainer = $("#water-presets-chips");
    const customPanel = $("#water-custom-panel");
    const deleteListEl = $("#water-custom-delete-list");
    if (!chipsContainer) return;

    const isPanelOpen = customPanel ? !customPanel.classList.contains("hidden") : false;
    chipsContainer.innerHTML = "";

    waterPresets.forEach((preset) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "preset-chip";
      btn.setAttribute("data-water-add", String(preset.ml));
      btn.textContent = formatWaterPresetText(preset);
      btn.addEventListener("click", () => {
        const cur = Number($("#water-ml-input").value) || 0;
        $("#water-ml-input").value = clamp(cur + preset.ml, 0, 6000);
      });
      chipsContainer.appendChild(btn);
    });

    const customBtn = document.createElement("button");
    customBtn.type = "button";
    customBtn.id = "water-custom-toggle-btn";
    customBtn.className = `preset-chip preset-chip-custom${isPanelOpen ? " active" : ""}`;
    customBtn.setAttribute("aria-expanded", String(isPanelOpen));
    customBtn.textContent = isPanelOpen ? "⚙ 收起自定义" : "⚙ 自定义";
    customBtn.addEventListener("click", () => {
      setWaterCustomPanelOpen(customPanel.classList.contains("hidden"));
    });
    chipsContainer.appendChild(customBtn);

    if (deleteListEl) {
      deleteListEl.innerHTML = "";
      if (!waterPresets.length) {
        const empty = document.createElement("div");
        empty.className = "water-custom-empty";
        empty.textContent = "暂无快捷饮水量，可切换到「新建快捷饮水量」添加或恢复默认";
        deleteListEl.appendChild(empty);
      } else {
        waterPresets.forEach((preset) => {
          const row = document.createElement("div");
          row.className = "water-custom-delete-item";

          const labelSpan = document.createElement("span");
          labelSpan.className = "water-custom-delete-name";
          labelSpan.textContent = formatWaterPresetText(preset);

          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn-danger-ghost btn-xs";
          delBtn.textContent = "删除";
          delBtn.addEventListener("click", () => {
            waterPresets = waterPresets.filter((item) => item.id !== preset.id);
            saveWaterPresetsLocal();
            renderWaterPresetsUI();
            showToast(`已删除 ${formatWaterPresetText(preset)}`, "info");
            scheduleWaterPresetsCloudSync(`remove water preset ${preset.ml}ml`);
          });

          row.appendChild(labelSpan);
          row.appendChild(delBtn);
          deleteListEl.appendChild(row);
        });
      }
    }
  }

  function setWaterCustomPanelOpen(open) {
    const customPanel = $("#water-custom-panel");
    const toggleBtn = $("#water-custom-toggle-btn");
    if (!customPanel) return;
    customPanel.classList.toggle("hidden", !open);
    if (toggleBtn) {
      toggleBtn.classList.toggle("active", open);
      toggleBtn.setAttribute("aria-expanded", String(open));
      toggleBtn.textContent = open ? "⚙ 收起自定义" : "⚙ 自定义";
    }
  }

  function bindWaterModal() {
    const modal = $("#water-modal");
    const openBtn = $("#water-cup-widget");
    if (!modal || !openBtn) return;

    const mlInput = $("#water-custom-ml-input");
    const labelInput = $("#water-custom-label-input");
    const previewEl = $("#water-custom-preview");

    const switchCustomTab = (tab) => {
      $$("[data-water-custom-tab]").forEach((btn) => {
        const active = btn.getAttribute("data-water-custom-tab") === tab;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", String(active));
      });
      $("#water-custom-add-pane")?.classList.toggle("hidden", tab !== "add");
      $("#water-custom-delete-pane")?.classList.toggle("hidden", tab !== "delete");
    };

    const getPendingPresetDelta = () => {
      const raw = Number(mlInput?.value);
      if (!Number.isFinite(raw) || raw === 0) return 0;
      const absMl = clamp(Math.round(Math.abs(raw)), 1, 3000);
      return raw < 0 ? -absMl : waterCustomSign * absMl;
    };

    const updateCustomPreview = () => {
      if (!previewEl) return;
      const delta = getPendingPresetDelta();
      if (!delta) {
        previewEl.textContent = "预览：请输入饮水量";
        return;
      }
      const label = (labelInput?.value || "").trim().slice(0, 16);
      previewEl.textContent = `预览：${formatWaterPresetText({ ml: delta, label })}`;
    };

    const handleAddPreset = () => {
      const delta = getPendingPresetDelta();
      if (!delta) {
        showToast("请输入 1～3000 ml 的有效饮水量", "err");
        mlInput?.focus();
        return;
      }
      const label = (labelInput?.value || "").trim().slice(0, 16);
      const exists = waterPresets.some((p) => p.ml === delta && p.label === label);
      if (exists) {
        showToast("该快捷饮水量已存在", "err");
        return;
      }
      const newPreset = {
        id: `wp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        ml: delta,
        label,
      };
      waterPresets.push(newPreset);
      saveWaterPresetsLocal();
      renderWaterPresetsUI();
      if (mlInput) mlInput.value = "";
      if (labelInput) labelInput.value = "";
      updateCustomPreview();
      showToast(`已添加 ${formatWaterPresetText(newPreset)} ✓`, "ok");
      scheduleWaterPresetsCloudSync(`add water preset ${delta}ml`);
    };

    openBtn.addEventListener("click", () => {
      const dayLog = getSelectedDayLog();
      const targets = calculateNutritionTargets();
      $("#water-ml-input").value = Math.max(0, Math.round(Number(dayLog.waterMl) || 0));
      $("#water-modal-desc").textContent = `${dayLog.date} · 结合当前体重与活动量，推荐每日饮水 ${targets.waterTargetMl} ml`;
      const syncHint = $("#water-sync-hint");
      if (syncHint) {
        if (getGitHubToken()) {
          syncHint.textContent = "☁️ 已连接 GitHub 云端：点击保存后会等待云端写入完成";
          syncHint.style.color = "var(--primary)";
        } else {
          syncHint.textContent = "📱 当前未绑定 GitHub Token：仅保存本机（已开启防覆盖保护；在「系统设置」绑定可同步云端）";
          syncHint.style.color = "var(--muted)";
        }
      }
      setWaterCustomPanelOpen(false);
      switchCustomTab("add");
      renderWaterPresetsUI();
      modal.classList.remove("hidden");
    });

    $("#close-water-modal").addEventListener("click", () => modal.classList.add("hidden"));
    modal.addEventListener("click", (e) => {
      if (e.target === modal) modal.classList.add("hidden");
    });

    $$("[data-water-custom-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchCustomTab(btn.getAttribute("data-water-custom-tab")));
    });

    $$("[data-water-sign]").forEach((btn) => {
      btn.addEventListener("click", () => {
        waterCustomSign = Number(btn.getAttribute("data-water-sign")) < 0 ? -1 : 1;
        $$("[data-water-sign]").forEach((b) => b.classList.toggle("active", b === btn));
        updateCustomPreview();
      });
    });

    mlInput?.addEventListener("input", updateCustomPreview);
    labelInput?.addEventListener("input", updateCustomPreview);
    mlInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        handleAddPreset();
      }
    });
    labelInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        handleAddPreset();
      }
    });

    $("#water-custom-add-btn")?.addEventListener("click", handleAddPreset);

    $("#water-custom-reset-btn")?.addEventListener("click", () => {
      waterPresets = DEFAULT_WATER_PRESETS.map((p) => ({ ...p }));
      saveWaterPresetsLocal();
      renderWaterPresetsUI();
      showToast("已恢复默认快捷饮水量 ✓", "ok");
      scheduleWaterPresetsCloudSync("reset water presets");
    });

    $("#save-water-btn").addEventListener("click", async () => {
      const btn = $("#save-water-btn");
      const dateStr = currentDate || getTodayDateStr();
      const waterMl = clamp(Math.round(Number($("#water-ml-input").value) || 0), 0, 6000);
      recordPendingWater(dateStr, waterMl, false);
      upsertWaterIntoData(healthData, dateStr, waterMl);
      saveLocalDataBackup();
      populateDateSelector(dateStr);
      renderAllDynamic();

      const hasToken = Boolean(getGitHubToken());
      if (hasToken) {
        btn.disabled = true;
        btn.textContent = "⏳ 正在保存并同步云端…";
      }
      try {
        const ok = await pushPatchToGitHub((remote) => upsertWaterIntoData(remote, dateStr, waterMl), `log water ${waterMl}ml (${dateStr})`);
        if (ok) {
          recordPendingWater(dateStr, waterMl, true);
        }
      } finally {
        btn.disabled = false;
        btn.textContent = "保存饮水并同步云端";
        modal.classList.add("hidden");
      }
    });
  }

  // ==================== GOAL CONTROLS & SETTINGS MODAL ====================
  function syncGoalInputsUI() {
    $("#goal-weight-num").value = userGoals.targetWeightKg.toFixed(1);
    $("#goal-weight-range").value = clamp(userGoals.targetWeightKg, 55, 95);
    $("#goal-bf-num").value = userGoals.targetBodyFatPct.toFixed(1);
    $("#goal-bf-range").value = clamp(userGoals.targetBodyFatPct, 10, 28);
    $("#activity-select").value = String(userGoals.activityLevel);
    $("#pace-select").value = String(userGoals.paceDeficit);
  }

  function bindGoalControls() {
    const updateWeight = (val) => {
      const n = Number(val);
      if (!Number.isFinite(n)) return;
      userGoals.targetWeightKg = clamp(round1(n), 50, 110);
      syncGoalInputsUI();
      saveGoalsLocal();
      renderAllDynamic();
      scheduleGoalsCloudSync("update target weight", 1200);
    };

    const updateBf = (val) => {
      const n = Number(val);
      if (!Number.isFinite(n)) return;
      userGoals.targetBodyFatPct = clamp(round1(n), 8, 32);
      syncGoalInputsUI();
      saveGoalsLocal();
      renderAllDynamic();
      scheduleGoalsCloudSync("update target body fat", 1200);
    };

    $("#goal-weight-range").addEventListener("input", (e) => updateWeight(e.target.value));
    $("#goal-weight-num").addEventListener("change", (e) => updateWeight(e.target.value));
    $("#goal-bf-range").addEventListener("input", (e) => updateBf(e.target.value));
    $("#goal-bf-num").addEventListener("change", (e) => updateBf(e.target.value));

    $("#activity-select").addEventListener("change", (e) => {
      userGoals.activityLevel = Number(e.target.value);
      saveGoalsLocal();
      renderAllDynamic();
      scheduleGoalsCloudSync("update activity level", 800);
    });

    $("#pace-select").addEventListener("change", (e) => {
      userGoals.paceDeficit = Number(e.target.value);
      saveGoalsLocal();
      renderAllDynamic();
      scheduleGoalsCloudSync("update cut pace", 800);
    });

    $("#reset-goals-btn").addEventListener("click", () => {
      userGoals = { targetWeightKg: 70.0, targetBodyFatPct: 17.0, activityLevel: 1.25, paceDeficit: 550 };
      syncGoalInputsUI();
      saveGoalsLocal();
      renderAllDynamic();
      scheduleGoalsCloudSync("reset recommended goals", 600);
    });

    $("#toggle-all-meals-btn").addEventListener("click", () => {
      const dayLog = getSelectedDayLog();
      const allOpen = dayLog.meals.every((m) => expandedMealIds.has(`${dayLog.date}:${m.id}`));
      dayLog.meals.forEach((m) => {
        const key = `${dayLog.date}:${m.id}`;
        if (allOpen) expandedMealIds.delete(key);
        else expandedMealIds.add(key);
      });
      renderMeals(dayLog);
    });
  }

  function populateSettingsInputs() {
    const ghInp = $("#github-token-input");
    const gmInp = $("#gemini-key-input");
    if (ghInp) ghInp.value = getGitHubToken();
    if (gmInp) gmInp.value = getGeminiKey();
    const curModel = getGeminiModel();
    const knownModels = ["gemini-4-hydrogen", "gemini-3.5-flash-lite", "gemini-4-neon"];
    if (knownModels.includes(curModel)) {
      if ($("#gemini-model-select")) $("#gemini-model-select").value = curModel;
      if ($("#gemini-custom-model")) $("#gemini-custom-model").value = "";
    } else if ($("#gemini-custom-model")) {
      $("#gemini-custom-model").value = curModel;
    }
    updateCloudUI(getGitHubToken() ? "connected" : "idle");
  }

  function bindCloudSettings() {
    populateSettingsInputs();

    $("#save-token-btn").addEventListener("click", async () => {
      const val = $("#github-token-input").value.trim();
      if (!val) {
        showToast("请先粘贴 GitHub Token", "err");
        return;
      }
      updateCloudUI("syncing");
      try {
        const { data: remoteData } = await fetchFromGitHubAPI(val);
        setStorage(STORAGE_GH_TOKEN_KEY, val);
        applyLoadedData(remoteData, true);
        setStorage(STORAGE_LAST_SYNC_KEY, formatNowTimestamp());
        updateCloudUI("synced");
        showToast("GitHub 云端连接成功 ✓", "ok");
      } catch (err) {
        updateCloudUI("error", err.message);
        showToast(`Token 验证失败：${err.message}`, "err");
      }
    });

    $("#pull-cloud-btn").addEventListener("click", async () => {
      const token = getGitHubToken();
      if (!token) {
        showToast("请先输入并验证 GitHub Token", "err");
        return;
      }
      updateCloudUI("syncing");
      try {
        const { data: remoteData } = await fetchFromGitHubAPI(token);
        applyLoadedData(remoteData, true);
        setStorage(STORAGE_LAST_SYNC_KEY, formatNowTimestamp());
        updateCloudUI("synced");
        showToast("已拉取云端最新数据 ✓", "ok");
      } catch (err) {
        updateCloudUI("error", err.message);
        showToast(`拉取失败：${err.message}`, "err");
      }
    });

    $("#push-cloud-btn").addEventListener("click", async () => {
      if (!getGitHubToken()) {
        showToast("请先输入并验证 GitHub Token", "err");
        return;
      }
      await pushPatchToGitHub(applyGoalsAndChecksPatch, "manual sync from web");
    });

    $("#clear-token-btn").addEventListener("click", () => {
      setStorage(STORAGE_GH_TOKEN_KEY, null);
      $("#github-token-input").value = "";
      updateCloudUI("idle");
      showToast("已断开 GitHub 云端连接", "info");
    });

    $("#save-gemini-btn").addEventListener("click", async () => {
      const key = $("#gemini-key-input").value.trim();
      const model = $("#gemini-custom-model").value.trim() || $("#gemini-model-select").value;
      if (!key) {
        showToast("请先粘贴 Gemini API Key", "err");
        return;
      }
      const btn = $("#save-gemini-btn");
      btn.disabled = true;
      btn.textContent = "⏳ 正在测试连接…";
      try {
        const testRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-goog-api-key": key },
            body: JSON.stringify({ contents: [{ parts: [{ text: "回复 OK" }] }] }),
          }
        );
        if (!testRes.ok) {
          const txt = await testRes.text().catch(() => "");
          throw new Error(`HTTP ${testRes.status}: ${txt.slice(0, 120)}`);
        }
        setStorage(STORAGE_GEMINI_KEY, key);
        setStorage(STORAGE_GEMINI_MODEL_KEY, model);
        updateCloudUI(getGitHubToken() ? "connected" : "idle");
        showToast(`Gemini（${model}）连接成功 ✓`, "ok");
      } catch (err) {
        showToast(`Gemini 测试失败：${err.message}`, "err");
      } finally {
        btn.disabled = false;
        btn.textContent = "测试并保存 Gemini Key";
      }
    });

    $("#clear-gemini-btn").addEventListener("click", () => {
      setStorage(STORAGE_GEMINI_KEY, null);
      $("#gemini-key-input").value = "";
      updateCloudUI(getGitHubToken() ? "connected" : "idle");
      showToast("已清除本机 Gemini API Key", "info");
    });
  }

  // ==================== NAVIGATION & INIT ====================
  function switchPage(pageName, updateHash = true) {
    const valid = ["body", "diet", "health", "settings"];
    const targetPage = valid.includes(pageName) ? pageName : "body";
    $$(".page-view").forEach((el) => el.classList.toggle("active", el.id === `page-${targetPage}`));
    $$(".desktop-nav [data-page], .bottom-nav [data-page]").forEach((btn) =>
      btn.classList.toggle("active", btn.getAttribute("data-page") === targetPage)
    );
    if (targetPage === "settings") {
      populateSettingsInputs();
    }
    if (updateHash && window.location.hash !== `#${targetPage}`) {
      history.replaceState(null, "", `#${targetPage}`);
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function bindNavigation() {
    $$("[data-page]").forEach((btn) => {
      btn.addEventListener("click", () => switchPage(btn.getAttribute("data-page")));
    });

    window.addEventListener("hashchange", () => {
      const hash = window.location.hash.replace("#", "");
      switchPage(hash || "body", false);
    });

    const initialHash = window.location.hash.replace("#", "");
    if (initialHash) switchPage(initialHash, false);
  }

  function bindFilters() {
    $$("#priority-filters .filter-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        currentFilter = btn.getAttribute("data-filter");
        $$("#priority-filters .filter-btn").forEach((b) => b.classList.toggle("active", b === btn));
        renderAbnormalList();
      });
    });
  }

  function applyLoadedData(data, preferRemoteState = false, preferDate = null) {
    healthData = data;
    $("#app-title").textContent = healthData.meta.title;
    $("#app-subtitle").textContent = healthData.meta.subtitle;
    if ($("#last-updated-chip")) $("#last-updated-chip").textContent = healthData.meta.lastUpdated || "--";
    if ($("#data-version-chip")) $("#data-version-chip").textContent = healthData.meta.version || "--";

    userGoals = loadSavedGoals(healthData.profile.defaultGoals, preferRemoteState);
    savedChecks = loadSavedChecks(healthData.medicalReport.followUpChecklist, preferRemoteState);
    waterPresets = loadSavedWaterPresets(healthData.profile?.waterPresets, preferRemoteState);
    if (preferRemoteState) {
      saveGoalsLocal();
      saveChecksLocal();
      if (Array.isArray(healthData.profile?.waterPresets)) {
        saveWaterPresetsLocal();
      }
    }
    renderWaterPresetsUI();

    renderBodyMetrics();
    populateDateSelector(preferDate);
    syncCalendarMonthToDate(currentDate);
    syncGoalInputsUI();
    renderMedicalPage();
    renderAllDynamic();
  }

  async function loadDashboardData({ isManual = false } = {}) {
    if (isRefreshing) return;
    isRefreshing = true;

    const btn = $("#refresh-data-btn");
    const labelEl = btn ? btn.querySelector(".refresh-label") : null;
    if (btn) {
      btn.disabled = true;
      btn.classList.add("spinning");
      if (isManual && labelEl) labelEl.textContent = "刷新中";
    }

    const prevLastUpdated = healthData?.meta?.lastUpdated || null;
    const prevLatestDate = healthData?.dietLogs?.[0]?.date || null;
    const token = getGitHubToken();

    try {
      const res = await fetch(`./data/health_data.json?t=${Date.now()}&_=${Math.random().toString(36).slice(2)}`, {
        cache: "no-store",
        headers: { "Cache-Control": "no-cache" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const staticData = await res.json();
      if (!healthData) healthData = staticData;

      let nextData = staticData;
      let preferRemote = false;

      if (token) {
        updateCloudUI("syncing");
        try {
          const { data: remoteData } = await fetchFromGitHubAPI(token);
          nextData = remoteData;
          preferRemote = true;
          setStorage(STORAGE_LAST_SYNC_KEY, formatNowTimestamp());
          updateCloudUI(isManual ? "synced" : "connected");
        } catch (err) {
          if (isManual) throw err;
          updateCloudUI("error", "拉取云端失败，已回退展示静态版本");
        }
      } else {
        try {
          const localRaw = localStorage.getItem(STORAGE_LOCAL_DATA_KEY);
          if (localRaw) {
            const localParsed = JSON.parse(localRaw);
            if (localParsed?.meta?.lastUpdated && localParsed.meta.lastUpdated > staticData.meta.lastUpdated) {
              nextData = localParsed;
            }
          }
        } catch {
          // ignore
        }
        updateCloudUI("idle");
      }

      const pendingRetry = mergeLocalUnsyncedWaterIntoData(nextData);
      const nextLatestDate = nextData?.dietLogs?.[0]?.date || null;
      const preferDate = !currentDate || currentDate === prevLatestDate ? nextLatestDate : currentDate;
      applyLoadedData(nextData, preferRemote, preferDate);
      if (pendingRetry.length && token) {
        pendingRetry.forEach(({ dateStr, waterMl }) => {
          pushPatchToGitHub((remote) => upsertWaterIntoData(remote, dateStr, waterMl), `retry water ${waterMl}ml (${dateStr})`).then((ok) => {
            if (ok) recordPendingWater(dateStr, waterMl, true);
          });
        });
      }
      lastFetchAt = Date.now();
      $("#load-error").classList.add("hidden");

      if (isManual) {
        const nextTs = nextData?.meta?.lastUpdated || "--";
        if (prevLastUpdated && nextTs !== prevLastUpdated) {
          showToast(`已刷新至最新数据（${nextTs}）✓`, "ok");
        } else {
          showToast(`已是最新数据（更新于 ${nextTs}）✓`, "ok");
        }
      }
    } catch (err) {
      if (!healthData) {
        const banner = $("#load-error");
        banner.classList.remove("hidden");
        banner.innerHTML = `无法加载健康数据文件（<code>./data/health_data.json</code>）：${err.message}。`;
      } else if (isManual) {
        showToast(`刷新失败：${err.message}`, "err");
      }
    } finally {
      isRefreshing = false;
      if (btn) {
        btn.disabled = false;
        btn.classList.remove("spinning");
        if (labelEl) labelEl.textContent = "刷新";
      }
    }
  }

  function bindRefreshControls() {
    const btn = $("#refresh-data-btn");
    if (btn) {
      btn.addEventListener("click", () => loadDashboardData({ isManual: true }));
    }

    const autoRefreshOnResume = () => {
      if (document.visibilityState === "visible" && healthData && Date.now() - lastFetchAt > 15000) {
        loadDashboardData({ isManual: false });
      }
    };
    document.addEventListener("visibilitychange", autoRefreshOnResume);
    window.addEventListener("pageshow", (e) => {
      if (e.persisted) autoRefreshOnResume();
    });
  }

  async function init() {
    bindNavigation();
    bindFilters();
    bindTrendModeControls();
    bindWearableControls();
    bindGoalControls();
    bindCalendarControls();
    bindCloudSettings();
    bindMealModal();
    bindWeightModal();
    bindWaterModal();
    bindRefreshControls();

    await loadDashboardData({ isManual: false });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
