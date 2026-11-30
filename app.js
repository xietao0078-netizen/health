(() => {
  const STORAGE_GOALS_KEY = "xt_health_goals_v1";
  const STORAGE_CHECKS_KEY = "xt_health_followups_v1";

  let healthData = null;
  let currentDate = null;
  let currentFilter = "all";
  let userGoals = null;
  let savedChecks = {};

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function round1(n) {
    return Math.round(n * 10) / 10;
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function loadSavedGoals(defaults) {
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

  function saveGoals() {
    try {
      localStorage.setItem(STORAGE_GOALS_KEY, JSON.stringify(userGoals));
    } catch {
      // ignore storage errors
    }
  }

  function loadSavedChecks() {
    try {
      const raw = localStorage.getItem(STORAGE_CHECKS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function saveChecks() {
    try {
      localStorage.setItem(STORAGE_CHECKS_KEY, JSON.stringify(savedChecks));
    } catch {
      // ignore storage errors
    }
  }

  /**
   * Scientific nutrition target calculator based on current metrics + user target weight & target body fat %
   */
  function calculateNutritionTargets() {
    const latest = healthData.bodyMetrics.latest;
    const heightM = healthData.profile.heightCm / 100;
    const curW = latest.weightKg.value;
    const measuredBf = latest.bodyFatPct.value;
    const measuredBmr = latest.bmrKcal.value;
    const measuredBmrW = latest.bmrKcal.measuredWeightKg || curW;

    // Adjust measured BMR slightly for current weight change (~10 kcal/kg per Mifflin-St Jeor slope)
    const estimatedBmr = Math.round(measuredBmr + (curW - measuredBmrW) * 10);
    const tdee = Math.round(estimatedBmr * userGoals.activityLevel);

    const tgtW = userGoals.targetWeightKg;
    const tgtBf = userGoals.targetBodyFatPct;
    const weightDelta = round1(tgtW - curW);

    // Estimate current fat mass using latest measured BF% (and also show baseline note)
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

    // Safe calorie floor: never below max(1500, 0.90 * estimatedBmr)
    const safeFloor = Math.max(1500, Math.round(estimatedBmr * 0.92));
    const targetCalories = Math.max(safeFloor, Math.round(tdee + dailyDelta));
    const actualDeficit = tdee - targetCalories;

    // Protein: protect 36.8kg skeletal muscle; slightly higher if lower target body fat % or cutting
    const proteinFactor =
      mode === "cut" || mode === "recomp"
        ? tgtBf <= 16
          ? 2.0
          : 1.8
        : 1.7;
    const proteinG = clamp(Math.round(tgtW * proteinFactor), 115, 175);

    // Fat: blood-lipid & fatty-liver friendly (~25-27% of calories, floor 45g, ceiling 68g)
    const fatRatio = mode === "cut" ? 0.26 : 0.27;
    const fatG = clamp(Math.round((targetCalories * fatRatio) / 9), 45, 68);

    // Carbs: remaining energy
    const remainingForCarbs = Math.max(240, targetCalories - proteinG * 4 - fatG * 9);
    const carbsG = Math.round(remainingForCarbs / 4);

    // Fiber: >=25g/day for LDL reduction & satiety
    const fiberG = Math.max(25, Math.round((targetCalories / 1000) * 14));

    // Weeks estimate based on ~7700 kcal per kg body fat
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
      proteinG,
      fatG,
      carbsG,
      fiberG,
      weightDelta,
      fatDeltaKg,
      leanDeltaKg,
      curFatKg,
      tgtFatKg,
      tgtLeanKg,
      tgtBmi,
      estWeeks,
    };
  }

  function getSelectedDayLog() {
    return healthData.dietLogs.find((d) => d.date === currentDate) || healthData.dietLogs[0];
  }

  function summarizeDayMeals(dayLog) {
    return dayLog.meals.reduce(
      (acc, meal) => {
        acc.calories += meal.calories || 0;
        acc.protein += meal.protein || 0;
        acc.fat += meal.fat || 0;
        acc.carbs += meal.carbs || 0;
        acc.fiber += meal.fiber || 0;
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

  function renderBodyMetrics() {
    const latest = healthData.bodyMetrics.latest;
    const heightCm = healthData.profile.heightCm;
    const heightM = heightCm / 100;
    const weight = latest.weightKg.value;
    const bmi = round1(weight / (heightM * heightM));
    const bmiStatus = getBmiBadge(bmi);
    const weightDiff = round1(weight - latest.weightKg.baselineValue);

    $("#weight-delta-badge").textContent =
      weightDiff <= 0
        ? `较 ${latest.weightKg.baselineDate} 减重 ${Math.abs(weightDiff).toFixed(1)} kg`
        : `较 ${latest.weightKg.baselineDate} 增加 ${weightDiff.toFixed(1)} kg`;

    const cards = [
      {
        label: "身高",
        value: `${heightCm}`,
        unit: "cm",
        badge: { text: `${healthData.profile.age}岁 · 男`, cls: "muted" },
        note: "正常成年身高基线",
        updatedAt: healthData.profile.heightUpdatedAt,
        source: "体检测量",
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
        badge: { text: "偏高", cls: "warn" },
        note: latest.bodyFatPct.note,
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
        badge: { text: "接近临界", cls: "warn" },
        note: `臀围 ${latest.hipCm.value}cm · 腰臀比 0.83`,
        updatedAt: latest.waistCm.updatedAt,
        source: latest.waistCm.source,
      },
      {
        label: "基础代谢 BMR",
        value: `${latest.bmrKcal.value}`,
        unit: "kcal/天",
        badge: { text: "体成分实测", cls: "info" },
        note: "按当前 82kg 折算约 1738 kcal",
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
        ? `<br>提示：你的目标瘦体重较当前高约 ${targets.leanDeltaKg.toFixed(1)} kg，建议把蛋白质吃满并坚持每周 3 次抗阻训练。`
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
    $("#diet-date-meta").textContent = `${dayLog.date}（${dayLog.weekday}）· 已记录 ${dayLog.meals.length} 餐 · 更新于 ${dayLog.updatedAt}`;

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
        ? `今日剩余额度 <strong>${remainKcal} kcal</strong><br><span class="muted">占推荐值 ${100 - kcalPctRaw > 0 ? 100 - kcalPctRaw : 0}%，留给后续餐次</span>`
        : `已超出推荐目标 <strong style="color:var(--err)">${Math.abs(remainKcal)} kcal</strong><br><span class="muted">建议后续餐次清淡控量或增加步行消耗</span>`;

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
    const macroSum = pKcal + fKcal + cKcal || 1;
    const pRatio = round1((pKcal / macroSum) * 100);
    const fRatio = round1((fKcal / macroSum) * 100);
    const cRatio = round1(100 - pRatio - fRatio);

    $("#ratio-text").textContent = `蛋白 ${pRatio}% · 脂肪 ${fRatio}% · 碳水 ${cRatio}%`;
    $("#energy-ratio-bar").innerHTML = `
      <div class="stacked-seg" style="width:${pRatio}%; background:var(--p-color)" title="蛋白质 ${pRatio}%"></div>
      <div class="stacked-seg" style="width:${fRatio}%; background:var(--f-color)" title="脂肪 ${fRatio}%"></div>
      <div class="stacked-seg" style="width:${cRatio}%; background:var(--c-color)" title="碳水 ${cRatio}%"></div>
    `;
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
          ? `按你当前设定的目标（${userGoals.targetWeightKg}kg / ${userGoals.targetBodyFatPct}%体脂），今日还余约 ${remKcal} kcal；剩余蛋白 ${Math.max(0, remP).toFixed(0)}g、剩余脂肪 ${Math.max(0, remF).toFixed(0)}g、膳食纤维缺口 ${Math.max(0, remFib).toFixed(0)}g。`
          : `按你当前设定的目标，今日热量已超出 ${Math.abs(remKcal)} kcal；建议晚餐尽量精简，或饭后快走 35～45 分钟平衡消耗。`,
    };

    const allCards = [dynamicCard, ...(dayLog.curatedAdvice || [])];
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

  function renderMeals(dayLog) {
    $("#meals-count-label").textContent = `共 ${dayLog.meals.length} 餐已记录`;

    const hasDinner = dayLog.meals.some((m) => m.id === "dinner" || m.type.includes("晚餐"));
    const mealHtml = dayLog.meals
      .map((meal, idx) => {
        const ratingCls = meal.rating === "优秀" ? "ok" : meal.rating.includes("注意") ? "warn" : "muted";
        return `
          <article class="meal-card">
            <button class="meal-summary-btn" type="button" data-meal-toggle="${idx}" aria-expanded="true">
              <div class="meal-title-group">
                <div class="meal-kicker">
                  <span>${meal.type}</span>
                  <span>·</span>
                  <span>${meal.time}</span>
                  <span class="pill-tag ${ratingCls}">${meal.rating}</span>
                </div>
                <div class="meal-title">${meal.title}</div>
              </div>
              <div class="meal-macros-right">
                <div class="meal-mini-pills">
                  <span>蛋白 ${meal.protein.toFixed(1)}g</span>
                  <span>脂肪 ${meal.fat.toFixed(1)}g</span>
                  <span>碳水 ${meal.carbs.toFixed(1)}g</span>
                </div>
                <div class="meal-kcal">${meal.calories} kcal</div>
              </div>
            </button>
            <div class="meal-details" id="meal-details-${idx}">
              <p class="meal-comment">${meal.comment}</p>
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
                    ${meal.items
                      .map(
                        (it) => `
                        <tr>
                          <td>${it.name}</td>
                          <td class="muted">${it.portion}</td>
                          <td><strong>${it.calories}</strong></td>
                          <td>${it.protein.toFixed(1)}g</td>
                          <td>${it.fat.toFixed(1)}g</td>
                          <td>${it.carbs.toFixed(1)}g</td>
                          <td>${it.fiber.toFixed(1)}g</td>
                        </tr>
                      `
                      )
                      .join("")}
                  </tbody>
                </table>
              </div>
            </div>
          </article>
        `;
      })
      .join("");

    const dinnerPlaceholder = !hasDinner
      ? `<div class="meal-placeholder">
          <span><strong>晚餐 / 加餐</strong> · 尚未记录 — 拍照发给 AI 助手后自动更新推送上线</span>
          <span class="pill-tag muted">待记录</span>
        </div>`
      : "";

    $("#meals-list").innerHTML = mealHtml + dinnerPlaceholder;

    $$("[data-meal-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = btn.getAttribute("data-meal-toggle");
        const panel = $(`#meal-details-${idx}`);
        const isHidden = panel.classList.toggle("hidden");
        btn.setAttribute("aria-expanded", String(!isHidden));
      });
    });
  }

  function renderWeightTrendChart() {
    const history = healthData.bodyMetrics.weightHistory;
    const tgtW = userGoals.targetWeightKg;
    if (!history || history.length === 0) return;

    const first = history[0].weightKg;
    const last = history[history.length - 1].weightKg;
    const diff = round1(last - first);
    $("#trend-delta-pill").textContent = diff <= 0 ? `累计已减 ${Math.abs(diff).toFixed(1)} kg` : `累计变化 +${diff.toFixed(1)} kg`;

    const allVals = [...history.map((h) => h.weightKg), tgtW];
    const minVal = Math.floor(Math.min(...allVals) - 2);
    const maxVal = Math.ceil(Math.max(...allVals) + 2);
    const span = Math.max(4, maxVal - minVal);

    const W = 420;
    const H = 178;
    const padL = 42;
    const padR = 26;
    const padT = 20;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const yOf = (val) => padT + ((maxVal - val) / span) * plotH;
    const xOf = (idx) =>
      history.length === 1 ? padL + plotW / 2 : padL + (idx / (history.length - 1)) * plotW;

    const linePoints = history.map((h, i) => `${xOf(i).toFixed(1)},${yOf(h.weightKg).toFixed(1)}`).join(" ");
    const targetY = yOf(tgtW).toFixed(1);

    const gridSteps = 3;
    let gridSvg = "";
    for (let i = 0; i <= gridSteps; i++) {
      const val = maxVal - (span * i) / gridSteps;
      const y = yOf(val).toFixed(1);
      gridSvg += `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#ece6da" stroke-width="1" />
        <text x="${padL - 8}" y="${Number(y) + 4}" text-anchor="end" fill="#6e6a61" font-size="10.5">${val.toFixed(0)}</text>
      `;
    }

    const dotsSvg = history
      .map((h, i) => {
        const cx = xOf(i).toFixed(1);
        const cy = yOf(h.weightKg).toFixed(1);
        return `
          <circle cx="${cx}" cy="${cy}" r="5.5" fill="#ffffff" stroke="#26734d" stroke-width="3" />
          <text x="${cx}" y="${Number(cy) - 10}" text-anchor="middle" fill="#1e2320" font-size="11.5" font-weight="800">${h.weightKg.toFixed(1)}kg</text>
          <text x="${cx}" y="${H - 12}" text-anchor="middle" fill="#6e6a61" font-size="10.5">${h.date}</text>
        `;
      })
      .join("");

    $("#weight-trend-chart").innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="auto" role="img" aria-label="体重变化趋势图">
        ${gridSvg}
        <line x1="${padL}" y1="${targetY}" x2="${W - padR}" y2="${targetY}" stroke="#b85d3b" stroke-width="1.6" stroke-dasharray="5 4" />
        <text x="${W - padR}" y="${Number(targetY) - 5}" text-anchor="end" fill="#b85d3b" font-size="10.5" font-weight="700">目标 ${tgtW.toFixed(1)} kg</text>
        <polyline fill="none" stroke="#26734d" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" points="${linePoints}" />
        ${dotsSvg}
      </svg>
    `;
  }

  function renderMedicalPage() {
    const rep = healthData.medicalReport;
    $("#exam-meta-label").textContent = `${rep.institution} · 体检日期：${rep.examDate}`;
    $("#exam-summary-text").textContent = rep.summary;

    const p = healthData.profile;
    $("#exam-profile-chips").innerHTML = `
      <span class="meta-chip">年龄：${p.age}岁（男）</span>
      <span class="meta-chip">家族史：${p.familyHistory}</span>
      <span class="meta-chip">${p.lifestyle}</span>
    `;

    renderWeightTrendChart();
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
          <ul>
            ${rx.points.map((pt) => `<li>${pt}</li>`).join("")}
          </ul>
        </article>
      `
      )
      .join("");

    const ah = healthData.appleHealth;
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
        saveChecks();
        cb.closest(".check-row").classList.toggle("checked", cb.checked);
      });
    });
  }

  function renderAllDynamic() {
    const targets = calculateNutritionTargets();
    const dayLog = getSelectedDayLog();
    const totals = summarizeDayMeals(dayLog);

    renderGoalSummary(targets);
    renderAchievement(dayLog, totals, targets);
    renderDietAdvice(dayLog, totals, targets);
    renderMeals(dayLog);
    renderWeightTrendChart();
  }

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
      saveGoals();
      renderAllDynamic();
    };

    const updateBf = (val) => {
      const n = Number(val);
      if (!Number.isFinite(n)) return;
      userGoals.targetBodyFatPct = clamp(round1(n), 8, 32);
      syncGoalInputsUI();
      saveGoals();
      renderAllDynamic();
    };

    $("#goal-weight-range").addEventListener("input", (e) => updateWeight(e.target.value));
    $("#goal-weight-num").addEventListener("change", (e) => updateWeight(e.target.value));

    $("#goal-bf-range").addEventListener("input", (e) => updateBf(e.target.value));
    $("#goal-bf-num").addEventListener("change", (e) => updateBf(e.target.value));

    $("#activity-select").addEventListener("change", (e) => {
      userGoals.activityLevel = Number(e.target.value);
      saveGoals();
      renderAllDynamic();
    });

    $("#pace-select").addEventListener("change", (e) => {
      userGoals.paceDeficit = Number(e.target.value);
      saveGoals();
      renderAllDynamic();
    });

    $("#reset-goals-btn").addEventListener("click", () => {
      userGoals = { ...healthData.profile.defaultGoals };
      syncGoalInputsUI();
      saveGoals();
      renderAllDynamic();
    });
  }

  function switchPage(pageName, updateHash = true) {
    const targetPage = pageName === "health" ? "health" : "diet";
    $$(".page-view").forEach((el) => el.classList.toggle("active", el.id === `page-${targetPage}`));
    $$("[data-page]").forEach((btn) => btn.classList.toggle("active", btn.getAttribute("data-page") === targetPage));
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
      switchPage(hash === "health" ? "health" : "diet", false);
    });

    const initialHash = window.location.hash.replace("#", "");
    if (initialHash === "health") {
      switchPage("health", false);
    }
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

  function populateDateSelector() {
    const sel = $("#diet-date-select");
    sel.innerHTML = healthData.dietLogs
      .map((d) => `<option value="${d.date}">${d.date}（${d.weekday}）</option>`)
      .join("");
    currentDate = healthData.dietLogs[0].date;
    sel.value = currentDate;

    sel.addEventListener("change", (e) => {
      currentDate = e.target.value;
      renderAllDynamic();
    });
  }

  async function init() {
    bindNavigation();
    bindFilters();

    try {
      const res = await fetch(`./data/health_data.json?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      healthData = await res.json();
    } catch (err) {
      const banner = $("#load-error");
      banner.classList.remove("hidden");
      banner.innerHTML = `无法加载健康数据文件（<code>./data/health_data.json</code>）：${err.message}。如在本地直接双击打开，请使用本地服务（如 <code>python3 -m http.server</code>）或通过 GitHub Pages 访问。`;
      return;
    }

    $("#app-title").textContent = healthData.meta.title;
    $("#app-subtitle").textContent = healthData.meta.subtitle;
    $("#last-updated-chip").textContent = `数据更新：${healthData.meta.lastUpdated}`;

    savedChecks = loadSavedChecks();
    userGoals = loadSavedGoals(healthData.profile.defaultGoals);

    renderBodyMetrics();
    populateDateSelector();
    syncGoalInputsUI();
    bindGoalControls();
    renderMedicalPage();
    renderAllDynamic();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
