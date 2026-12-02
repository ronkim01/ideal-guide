/* ============================================================
   매매일지 — 앱 로직
   저장소: Supabase (내 계정 1개, RLS로 내 기록만 접근)
   ============================================================ */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "../config.js";

const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

// 화면 오른쪽 아래에 표시된다. 이 숫자가 안 바뀌면 브라우저가 옛 파일을 쓰고 있는 것.
const APP_VERSION = "2026.12.02a";

const TAGS = ["계획대로", "추세추종", "돌파", "역추세", "분할매수",
              "손절지연", "FOMO", "뇌동매매", "익절조급", "레버리지과다",
              "물타기", "추격진입", "시간손절 무시", "복수매매"];

/* 규칙을 어긴 매매로 보는 태그 — 통계에서 '규칙 위반 있음 vs 깨끗한 매매'로 나눈다 */
const RULE_BREAK_TAGS = ["손절지연", "FOMO", "뇌동매매", "익절조급", "레버리지과다",
                         "물타기", "추격진입", "시간손절 무시", "복수매매"];

/* ── 단타 체크 ──────────────────────────────
   불단왕 강의 전략 지표와 같은 근거 6개. 겹친 개수가 곧 '근거 점수'다. */
const TIMEFRAMES = ["1분", "5분", "15분", "1시간", "4시간"];
const EVIDENCE = ["기준선 터치", "매물대(POC)", "RSI", "다이버전스·트랩", "거래량·꼬리", "수렴"];
const EMOTIONS = ["차분함", "조급함", "FOMO", "복구심리", "자만", "지루함", "집중방해"];
const EXIT_TYPES = ["1차 익절", "2차 익절", "3차 익절", "본절", "손절", "시간 손절", "수동 청산"];
/* 시간봉별 '이 정도 안에 결과가 나와야 한다'는 기준 (분). 넘기면 시간 손절 감 */
const TF_HOLD_GUIDE = { "1분": 15, "5분": 60, "15분": 180, "1시간": 720, "4시간": 2880 };

/* 전략 — 한 매매에 여러 개 붙일 수 있다 (예: FVG + 유동성) */
const STRATEGIES = ["기준선 반등", "돌파 되밟기", "박스", "다이버전스",
                    "FVG", "오더블럭", "추세", "채널", "유동성",
                    "컵앤핸들", "다이아몬드헤드", "아담앤이브", "기타"];

const state = {
  trades: [],
  reports: [],
  reviewMonth: null,
  tab: "today",
  editingId: null,
  side: "long",
  tags: [],
  legs: [{ price: "", weight: "" }],   // 진입 구간. FVG처럼 나눠 들어가면 여러 개가 된다.
  strategies: [],
  timeframe: null,        // 단타 체크
  evidence: [],
  emotion: null,
  dailyLimit: localStorage.getItem("mj.dailyLimit") || "3",     // 하루 손실 한도 (계좌 %)
  monthlyLimit: localStorage.getItem("mj.monthlyLimit") || "10", // 월 손실 한도 (계좌 %)
  notes: [],
  notesShown: true,
  currency: localStorage.getItem("mj.currency") || "USDT",
  account: localStorage.getItem("mj.account") || "",
  maxLossPct: localStorage.getItem("mj.maxLossPct") || "1",
  leverage: localStorage.getItem("mj.leverage") || "1",
  filters: { period: "all", symbol: "all", side: "all", result: "all" },
  openDates: new Set(),   // 전체 탭에서 펼쳐둔 날짜
  datesOpened: false,     // 최근 날짜 자동 펼침을 한 번만 하기 위한 표시
};

/* ── 유틸 ─────────────────────────────────── */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const monthKey = (iso) => iso.slice(0, 7);
const shortDate = (iso) => iso.slice(5).replace("-", ".");

function money(v, opts = {}) {
  const { sign = false, unit = true } = opts;
  const n = Number(v) || 0;
  const krw = state.currency === "KRW";
  const abs = Math.abs(n).toLocaleString("ko-KR", {
    minimumFractionDigits: krw ? 0 : 2,
    maximumFractionDigits: krw ? 0 : 2,
  });
  const mark = n > 0 ? "+" : n < 0 ? "−" : "";
  const sym = unit ? (krw ? "₩" : "$") : "";
  return (sign ? mark : n < 0 ? "−" : "") + sym + abs;
}

const toneOf = (n) => (n > 0 ? "up" : n < 0 ? "down" : "flat");

const fmtPrice = (v) => Number(v).toLocaleString("ko-KR", { maximumFractionDigits: 8 });

/* 주문 수량은 자릿수를 실제 주문할 만큼만 — 큰 수는 짧게, 작은 코인은 촘촘하게 */
const fmtQty = (v) =>
  Number(v).toLocaleString("ko-KR", {
    maximumFractionDigits: v >= 100 ? 2 : v >= 1 ? 4 : 6,
  });

/* 빈 칸과 null을 숫자 0으로 읽지 않도록 (Number("") 도 Number(null) 도 0이 된다) */
const numOf = (v) =>
  v === null || v === undefined || String(v).trim() === "" ? NaN : Number(v);

/* 진입가·TP·SL로 계획 손익비(R) 계산.
   롱: 목표폭 = TP−진입, 손절폭 = 진입−SL / 숏은 반대. 방향이 어긋나면 알려준다. */
function checkPlan(entry, tp, sl, side) {
  if (![entry, tp, sl].every(Number.isFinite)) return { state: "empty" };
  const long = side === "long";
  const reward = long ? tp - entry : entry - tp;
  const risk = long ? entry - sl : sl - entry;
  if (!(risk > 0)) {
    return { state: "bad", msg: long
      ? "롱은 손절가(SL)가 진입가보다 낮아야 합니다"
      : "숏은 손절가(SL)가 진입가보다 높아야 합니다" };
  }
  if (!(reward > 0)) {
    return { state: "bad", msg: long
      ? "롱은 목표가(TP)가 진입가보다 높아야 합니다"
      : "숏은 목표가(TP)가 진입가보다 낮아야 합니다" };
  }
  return { state: "ok", reward, risk, r: reward / risk };
}

/* 기본 비중 — 마지막(가장 깊은) 구간에 절반, 나머지가 나머지 절반을 나눠 갖는다.
     1칸 → 100
     2칸 → 50 · 50
     3칸 → 25 · 25 · 50
     4칸 → 16.7 · 16.7 · 16.7 · 50
   칸을 지우면 남은 칸 수에 맞춰 자동으로 다시 나뉜다. */
function defaultWeights(n) {
  if (n <= 1) return [1];
  const rest = 0.5 / (n - 1);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? 0.5 : rest));
}

/* 구간별 비중을 실제 비율로 바꾼다.
   전부 비어 있으면 위의 기본 비중. 하나라도 적혀 있으면 적힌 값끼리의 비율로 나눈다
   (1 / 1 / 2 로 적으면 25% / 25% / 50%). */
function legWeights(legs) {
  const typed = legs.map((l) => numOf(l.weight));
  const anyTyped = typed.some((w) => Number.isFinite(w) && w > 0);
  if (!anyTyped) return defaultWeights(legs.length);

  const raw = typed.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const sum = raw.reduce((a, b) => a + b, 0);
  return sum > 0 ? raw.map((w) => w / sum) : defaultWeights(legs.length);
}

/* 구간들을 하나의 진입가로 합친다.
   비중으로 가중평균한 값이 곧 "이 포지션의 진입가"다 —
   총 위험 = 총수량 × |가중평균진입가 − SL| 이 정확히 성립하기 때문. */
function resolveLegs(legs) {
  const prices = legs.map((l) => numOf(l.price));
  if (!prices.length || !prices.every(Number.isFinite)) return null;
  const w = legWeights(legs);
  return {
    prices,
    weights: w,
    avg: prices.reduce((sum, p, i) => sum + p * w[i], 0),
  };
}

/* 비중 계산 — 손절 퍼센트로 "한 번에 얼마를 걸지"를 역산한다.
     손절%    = 손절폭 ÷ 진입가 × 100
     진입 비중 = 계좌 × 최대손실률% ÷ 손절%      (100이 서로 상쇄된다)
     수량     = 진입 비중 ÷ 진입가
   계좌·최대손실률이 없으면 손절%만 돌려준다. */
function sizePosition(plan, entry, account, maxLossPct, leverage) {
  const slPct = (plan.risk / entry) * 100;
  const out = { slPct };
  if (!(account > 0) || !(maxLossPct > 0)) return out;

  const lev = leverage > 0 ? leverage : 1;
  out.riskAmount = account * (maxLossPct / 100);   // 손절에 걸렸을 때 잃는 돈
  out.notional = (account * maxLossPct) / slPct;   // 포지션 전체 크기
  out.qty = out.notional / entry;                  // 주문 수량 (전체)
  out.rewardAmount = plan.reward * out.qty;        // TP에 닿았을 때 버는 돈
  out.lev = lev;
  out.margin = out.notional / lev;                 // 거래소에 실제로 넣는 돈
  out.needLev = out.notional / account;            // 계좌로 감당하려면 필요한 최소 배수
  return out;
}

/* 총 수량을 구간별로 나눈다 */
function splitQty(totalQty, weights) {
  return weights.map((w) => totalQty * w);
}

/* 저장된 기록의 전략 목록. 예전 기록엔 strategy 한 개만 있으니 그것을 감싼다. */
function strategiesOf(t) {
  if (Array.isArray(t.strategies) && t.strategies.length) return t.strategies;
  return t.strategy ? [t.strategy] : [];
}

/* 저장된 기록의 진입 구간. 예전 기록엔 legs가 없으니 진입가 한 개로 본다. */
function legsOf(t) {
  if (Array.isArray(t.legs) && t.legs.length) {
    return t.legs.map((l) => ({ price: String(l.price ?? ""), weight: String(l.weight ?? "") }));
  }
  return [{ price: String(t.entry_price ?? ""), weight: "" }];
}

/* 저장된 기록 한 건의 계획 손익비 (셋 중 하나라도 없으면 null) */
function planOf(t) {
  const v = checkPlan(numOf(t.entry_price), numOf(t.tp_price), numOf(t.sl_price), t.position);
  return v.state === "ok" ? v : null;
}
const RESULT_KO = { win: "승", draw: "무", lose: "패" };
const deriveResult = (pnl) => (pnl > 0 ? "win" : pnl < 0 ? "lose" : "draw");

/* ── 단타 지표 ─────────────────────────────── */
/* 보유 시간(분). 청산이 자정을 넘기면 다음 날로 본다. */
function holdOf(entryTime, exitTime) {
  if (!entryTime || !exitTime) return null;
  const [h1, m1] = String(entryTime).split(":").map(Number);
  const [h2, m2] = String(exitTime).split(":").map(Number);
  if (![h1, m1, h2, m2].every(Number.isFinite)) return null;
  let d = (h2 * 60 + m2) - (h1 * 60 + m1);
  if (d < 0) d += 1440;
  return d;
}
const holdMinutes = (t) => holdOf(t.entry_time, t.exit_time);
function fmtHold(m) {
  if (m === null || m === undefined) return "—";
  if (m < 60) return `${m}분`;
  return `${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ""}`;
}
/* 실현 R = 실현 손익 ÷ 이 매매에서 각오한 손실(계좌 × 최대 손실률).
   −1R이면 계획대로 손절, −2R이면 손절을 미뤄 두 배를 잃은 것. */
function realR(t) {
  const r = Number(t.risk_amount);
  return r > 0 ? Number(t.pnl) / r : null;
}
const fmtR = (r) => (r > 0 ? "+" : r < 0 ? "−" : "") + Math.abs(r).toFixed(2) + "R";
const evCount = (t) => (Array.isArray(t.evidence) ? t.evidence.length : null);
const evTone = (n) => (n >= 4 ? "is-good" : n >= 3 ? "" : "is-thin");
const SCALP_COLUMNS = ["timeframe", "evidence", "emotion", "entry_time", "exit_time", "exit_type", "risk_amount"];
const hasRuleBreak = (t) => (t.tags || []).some((g) => RULE_BREAK_TAGS.includes(g));

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function toast(text) {
  const el = $("#toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 2200);
}

/* ── 로그인 ───────────────────────────────── */
const authView = $("#authView");
const appView = $("#appView");

$("#authForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#authBtn"), msg = $("#authMsg");
  btn.disabled = true; btn.textContent = "로그인 중...";
  msg.textContent = ""; msg.className = "msg";

  const { error } = await supabase.auth.signInWithPassword({
    email: $("#authEmail").value.trim(),
    password: $("#authPw").value,
  });

  btn.disabled = false; btn.textContent = "로그인";
  if (error) {
    msg.className = "msg err";
    msg.textContent = error.message.includes("Invalid login")
      ? "이메일 또는 비밀번호가 맞지 않습니다."
      : "로그인 실패: " + error.message;
  }
});

$("#logoutBtn").addEventListener("click", async () => {
  await supabase.auth.signOut();
});

function showAuth() {
  authView.hidden = false;
  appView.hidden = true;
  state.trades = [];
}

async function showApp() {
  authView.hidden = true;
  appView.hidden = false;
  await Promise.all([loadTrades(), loadReports(), loadNotes()]);
  render();
}

/* ── 데이터 ───────────────────────────────── */
async function loadTrades() {
  $("#syncMsg").textContent = "불러오는 중...";
  const { data, error } = await supabase
    .from("trades")
    .select("*")
    .order("traded_at", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(3000);

  if (error) {
    $("#syncMsg").textContent =
      error.code === "PGRST205"
        ? "⚠️ trades 테이블이 없습니다. supabase-setup.sql을 실행하세요."
        : "불러오기 오류: " + error.message;
    return;
  }
  state.trades = data || [];
  $("#syncMsg").textContent = `총 ${state.trades.length}건 · 마지막 동기화 ${new Date().toLocaleTimeString("ko-KR")}`;
  refreshSymbolList();
  render();
}

async function loadReports() {
  const { data, error } = await supabase
    .from("journal_reports")
    .select("month, trade_count, stats, report, updated_at")
    .order("month", { ascending: false })
    .limit(60);
  // 테이블이 아직 없어도 앱 나머지는 정상 동작해야 한다
  state.reports = error ? [] : (data || []);
  if (!state.reviewMonth && state.reports.length) state.reviewMonth = state.reports[0].month;
  return error;
}

async function saveTrade(payload) {
  if (state.editingId) {
    return supabase.from("trades").update(payload).eq("id", state.editingId);
  }
  return supabase.from("trades").insert(payload);
}

async function deleteTrade(id) {
  const t = state.trades.find((x) => x.id === id);
  if (!confirm(`${t.traded_at} ${t.symbol} 기록을 삭제할까요?`)) return;
  const { error } = await supabase.from("trades").delete().eq("id", id);
  if (error) return toast("삭제 실패: " + error.message);
  toast("삭제했습니다");
  await loadTrades();
}

/* ── 입력 폼 ──────────────────────────────── */
const form = $("#tradeForm");

function renderTagPicks() {
  $("#tagPicks").innerHTML = TAGS.map((t) =>
    `<button type="button" class="chip${state.tags.includes(t) ? " is-on" : ""}" data-tag="${esc(t)}">${esc(t)}</button>`
  ).join("");
}

function renderStratPicks() {
  $("#stratPicks").innerHTML = STRATEGIES.map((t) =>
    `<button type="button" class="chip${state.strategies.includes(t) ? " is-on" : ""}"
      data-strat="${esc(t)}">${esc(t)}${MULTI_LEG_STRATEGIES.includes(t) ? " <em>3구간</em>" : ""}</button>`
  ).join("");
}

/* 전략을 고르면 구간 수를 맞춘다.
   FVG·오더블럭이 하나라도 들어 있으면 3칸, 아니면 1칸으로 접는다.
   접을 때는 비어 있는 구간만 접어 적어둔 가격을 지키지 않게 한다. */
$("#stratPicks").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-strat]");
  if (!btn) return;
  const name = btn.dataset.strat;
  state.strategies = state.strategies.includes(name)
    ? state.strategies.filter((x) => x !== name)
    : [...state.strategies, name];
  renderStratPicks();

  readLegs();
  if (state.strategies.some((x) => MULTI_LEG_STRATEGIES.includes(x))) {
    while (state.legs.length < DEFAULT_LEGS) state.legs.push({ price: "", weight: "" });
  } else {
    while (state.legs.length > 1 && !state.legs.at(-1).price.trim()) state.legs.pop();
  }
  renderLegs();
  renderRR();
});

$("#tagPicks").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-tag]");
  if (!btn) return;
  const tag = btn.dataset.tag;
  state.tags = state.tags.includes(tag) ? state.tags.filter((t) => t !== tag) : [...state.tags, tag];
  renderTagPicks();
});

/* ── 단타 체크 입력 ───────────────────────── */
function chipRow(list, isOn, attr) {
  return list.map((t) =>
    `<button type="button" class="chip${isOn(t) ? " is-on" : ""}" data-${attr}="${esc(t)}">${esc(t)}</button>`
  ).join("");
}

function renderScalpPicks() {
  $("#tfPicks").innerHTML = chipRow(TIMEFRAMES, (t) => state.timeframe === t, "tf");
  $("#evPicks").innerHTML = chipRow(EVIDENCE, (t) => state.evidence.includes(t), "ev");
  $("#emoPicks").innerHTML = chipRow(EMOTIONS, (t) => state.emotion === t, "emo");
  const n = state.evidence.length;
  const el = $("#evScore");
  el.className = "ev-score " + evTone(n);
  el.innerHTML = `<b>근거 ${n}/6</b> ${
    n === 0 ? "겹친 근거를 눌러 체크하세요"
    : n < 3 ? "근거가 부족해요 — 관망을 권해요"
    : n === 3 ? "최소 기준은 넘었어요"
    : "근거가 많이 겹친 좋은 자리예요"}`;
  renderHold();
}

$("#tfPicks").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tf]");
  if (!b) return;
  state.timeframe = state.timeframe === b.dataset.tf ? null : b.dataset.tf;
  renderScalpPicks();
});
$("#evPicks").addEventListener("click", (e) => {
  const b = e.target.closest("[data-ev]");
  if (!b) return;
  const k = b.dataset.ev;
  state.evidence = state.evidence.includes(k) ? state.evidence.filter((x) => x !== k) : [...state.evidence, k];
  renderScalpPicks();
});
$("#emoPicks").addEventListener("click", (e) => {
  const b = e.target.closest("[data-emo]");
  if (!b) return;
  state.emotion = state.emotion === b.dataset.emo ? null : b.dataset.emo;
  renderScalpPicks();
});

/* 보유 시간 — 시간봉 기준보다 오래 들고 있었으면 알려준다 */
function renderHold() {
  const el = $("#holdMsg");
  const m = holdOf($("#fEntryTime").value, $("#fExitTime").value);
  if (m === null) { el.textContent = "진입·청산 시각을 넣으면 보유 시간이 계산됩니다"; el.className = "plan-memo"; return; }
  const guide = state.timeframe ? TF_HOLD_GUIDE[state.timeframe] : null;
  const over = guide && m > guide;
  el.className = "plan-memo" + (over ? " is-warn" : "");
  el.textContent = `보유 ${fmtHold(m)}` + (over
    ? ` — ${state.timeframe}봉 기준(약 ${fmtHold(guide)})보다 오래 들고 있었어요. 단타가 스윙이 된 건 아닌지 보세요`
    : "");
}
["fEntryTime", "fExitTime"].forEach((id) => $("#" + id).addEventListener("input", renderHold));

const MAX_LEGS = 5;
const DEFAULT_LEGS = 3;
/* 한 자리를 나눠 들어가는 전략들 — 하나라도 고르면 구간이 3개로 펼쳐진다.
   나머지 전략만 고르면 구간 1개로 시작한다.
   어느 쪽이든 "+ 구간 추가"로 언제든 늘릴 수 있다. */
const MULTI_LEG_STRATEGIES = ["FVG", "오더블럭"];

/* 화면의 구간 입력칸을 state로 읽어온다 */
function readLegs() {
  const rows = $$("#legRows .leg-row");
  if (!rows.length) return state.legs;
  state.legs = rows.map((r) => ({
    price: $(".leg-price", r).value,
    weight: $(".leg-weight", r).value,
  }));
  return state.legs;
}

/* 구간 줄을 다시 그린다. 값이 바뀔 때가 아니라 구간을 더하고 뺄 때만 부른다
   (입력 중 다시 그리면 커서가 튄다) */
function renderLegs() {
  const multi = state.legs.length > 1;
  const defaults = defaultWeights(state.legs.length);
  $("#legRows").innerHTML = state.legs.map((leg, i) => `
    <div class="leg-row" data-i="${i}">
      <span class="leg-no">${i + 1}</span>
      <input class="leg-price" type="number" step="any" inputmode="decimal"
             placeholder="진입가" value="${esc(leg.price)}" aria-label="${i + 1}구간 진입가" />
      ${multi ? `<div class="leg-w">
        <input class="leg-weight" type="number" step="any" inputmode="decimal" min="0"
               placeholder="${(defaults[i] * 100).toFixed(defaults[i] * 100 % 1 ? 1 : 0)}"
               value="${esc(leg.weight)}" aria-label="${i + 1}구간 비중" />
        <span class="leg-pct" data-pct="${i}">—</span>
      </div>` : `<input class="leg-weight" type="hidden" value="" />`}
      ${multi ? `<button type="button" class="leg-del" data-del-leg="${i}" aria-label="${i + 1}구간 삭제">×</button>` : ""}
    </div>`).join("");
  $("#addLeg").hidden = state.legs.length >= MAX_LEGS;
  $(".legs").classList.toggle("is-multi", multi);
  if (multi) renderLegPcts(state.legs);
}

function readPlanInputs() {
  const r = resolveLegs(readLegs());
  if (!r) return { state: "empty" };
  const v = checkPlan(r.avg, numOf($("#fTp").value), numOf($("#fSl").value), state.side);
  if (v.state !== "ok") return v;

  // 각 구간도 손절가 반대편에 있어야 한다 (롱이면 전부 SL보다 위)
  const sl = numOf($("#fSl").value);
  const wrong = r.prices.findIndex((p) => (state.side === "long" ? p <= sl : p >= sl));
  if (wrong >= 0) {
    return { state: "bad", msg: `${wrong + 1}구간 진입가가 손절가 ${state.side === "long" ? "아래" : "위"}에 있습니다` };
  }
  return { ...v, legs: r };
}

$("#addLeg").addEventListener("click", () => {
  readLegs();
  if (state.legs.length >= MAX_LEGS) return;
  state.legs.push({ price: "", weight: "" });
  renderLegs();
  renderRR();
  $$("#legRows .leg-price").at(-1)?.focus();
});

$("#legRows").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-del-leg]");
  if (!btn) return;
  readLegs();
  state.legs.splice(Number(btn.dataset.delLeg), 1);
  if (!state.legs.length) state.legs = [{ price: "", weight: "" }];
  renderLegs();
  renderRR();
});

/* 입력하는 즉시 계획 손익비를 보여준다 — 기록 전에 스스로 판단할 수 있게 */
function renderRR() {
  clearTimeout(rrTimer);
  const el = $("#rrPreview");
  const v = readPlanInputs();

  if (v.state === "empty") {
    el.className = "rr";
    el.innerHTML = `<span class="rr-hint">진입가 · TP · SL을 넣으면 계획 손익비가 계산됩니다</span>`;
    renderLegPcts(readLegs());
    renderLegAvg(resolveLegs(state.legs));
    return;
  }
  if (v.state === "bad") {
    el.className = "rr is-bad";
    el.innerHTML = `<span class="rr-msg">⚠ ${esc(v.msg)}</span>`;
    renderLegPcts(readLegs());
    renderLegAvg(resolveLegs(state.legs));
    return;
  }
  const entry = v.legs.avg;
  const sz = sizePosition(v, entry, numOf($("#fAccount").value),
                          numOf($("#fMaxLoss").value), numOf($("#fLeverage").value));
  const sym = ($("#fSymbol").value || "").trim().toUpperCase();
  renderLegPcts(state.legs);
  renderLegAvg(v.legs);

  el.className = "rr " + (v.r >= 2 ? "is-good" : v.r >= 1 ? "" : "is-thin");
  el.innerHTML = `
    <div class="rr-grid">
      <div class="rr-cell">
        <span class="rr-key">계획 손익비</span>
        <span class="rr-num">${v.r.toFixed(2)}<em>R</em></span>
        <span class="rr-sub">목표 +${fmtPrice(v.reward)} · 손절 −${fmtPrice(v.risk)}</span>
      </div>
      <div class="rr-cell">
        <span class="rr-key">손절</span>
        <span class="rr-num">${sz.slPct.toFixed(2)}<em>%</em></span>
        <span class="rr-sub">진입가 대비</span>
      </div>
      <div class="rr-cell">
        <span class="rr-key">진입 비중</span>
        <span class="rr-num">${sz.notional === undefined ? "—" : money(sz.notional)}</span>
        <span class="rr-sub">${
          sz.notional === undefined
            ? "계좌 · 최대 손실률 입력"
            : `≈ ${fmtQty(sz.qty)}${sym ? " " + esc(sym) : "개"}`
        }</span>
      </div>
      <div class="rr-cell is-lead">
        <span class="rr-key">증거금</span>
        <span class="rr-num">${sz.margin === undefined ? "—" : money(sz.margin)}</span>
        <span class="rr-sub">${
          sz.margin === undefined ? "거래소에 넣을 돈" : `레버리지 ${fmtQty(sz.lev)}배 기준`
        }</span>
      </div>
    </div>` +
    (v.r < 1 ? `<div class="rr-note">손절폭이 목표폭보다 큽니다</div>` : "") +
    (sz.margin !== undefined && sz.margin > (numOf($("#fAccount").value) || 0)
      ? `<div class="rr-note">증거금이 계좌보다 큽니다 — 레버리지를 ${Math.ceil(sz.needLev)}배 이상으로 올리거나 손절폭을 넓히세요</div>`
      : "") +
    (sz.qty !== undefined && v.legs.prices.length > 1
      ? `<div class="rr-legs">구간별 수량 ${splitQty(sz.qty, v.legs.weights)
          .map((q, i) => `<b>${i + 1}</b> ${fmtQty(q)}`).join(" · ")}</div>`
      : "") +
    (sz.riskAmount !== undefined
      ? `<div class="rr-foot">
           <span>익절하면 <b class="up">${money(sz.rewardAmount, { sign: true })}</b></span>
           <span class="rr-foot-sep">·</span>
           <span>손절하면 <b class="down">−${money(sz.riskAmount)}</b></span>
         </div>`
      : "");
}

const PLAN_INPUTS = ["fTp", "fSl", "fAccount", "fMaxLoss", "fLeverage", "fSymbol"];

/* 계좌·최대 손실률은 이 브라우저에 기억해둔다 (다음 매매에 자동으로 채워짐) */
function rememberSizing() {
  clearTimeout(rememberSizing._t);
  rememberSizing._t = setTimeout(renderGate, 300);
  state.account = $("#fAccount").value;
  state.maxLossPct = $("#fMaxLoss").value;
  state.leverage = $("#fLeverage").value;
  try {
    localStorage.setItem("mj.account", state.account);
    localStorage.setItem("mj.maxLossPct", state.maxLossPct);
    localStorage.setItem("mj.leverage", state.leverage);
  } catch {}
}
["fAccount", "fMaxLoss", "fLeverage"].forEach((id) => {
  const el = $("#" + id);
  if (el) el.addEventListener("input", rememberSizing);
});

/* 타이핑 중에는 잠깐 기다렸다 계산한다.
   "66300"을 치는 동안 "6", "66"으로 계산돼 0.03R 같은 값과 빨간 경고가
   번쩍이면 오히려 혼란스럽다. 손을 멈추면 바로 나온다. */
let rrTimer;
/* 구간이 둘 이상일 때만 평균 진입가를 보여준다 */
/* 각 구간에 실제로 적용되는 비중(%)을 줄마다 써 넣는다.
   비중은 가격과 상관없이 정해지므로 가격이 비어 있어도 항상 보인다. */
function renderLegPcts(legs) {
  const w = legWeights(legs);
  $$("#legRows .leg-pct").forEach((el, i) => {
    el.textContent = w[i] === undefined ? "—" : (w[i] * 100).toFixed(1) + "%";
  });
}

function renderLegAvg(resolved) {
  const el = $("#legAvg");
  if (!el) return;
  if (!resolved || resolved.prices.length < 2) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML =
    `<span class="legs-avg-key">평균 진입가</span>
     <span class="legs-avg-val">${fmtPrice(resolved.avg)}</span>
     <span class="legs-avg-sub">비중대로 가중평균한 값입니다</span>`;
}

function renderRRSoon() {
  clearTimeout(rrTimer);
  rrTimer = setTimeout(renderRR, 260);
}

// 한 요소가 없어도 모듈 전체가 죽지 않도록 각각 확인해서 건다
PLAN_INPUTS.forEach((id) => {
  const el = $("#" + id);
  if (!el) return console.warn(`[매매일지] #${id} 입력칸을 찾지 못했습니다`);
  el.addEventListener("input", renderRRSoon);
  el.addEventListener("change", renderRR); // 칸을 벗어나면 즉시
});

// 폼 전체에도 한 번 더 걸어둔다 (위 배선이 실패해도 입력하는 즉시 계산되도록)
form.addEventListener("input", (e) => {
  const t = e.target;
  if (!t) return;
  // 구간 칸은 구간을 더할 때마다 새로 만들어지므로 폼 전체에서 받는다
  if (PLAN_INPUTS.includes(t.id) || t.classList.contains("leg-price") || t.classList.contains("leg-weight")) {
    renderRRSoon();
  }
});

$$(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.side = btn.dataset.pos;
    $$(".seg-btn").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("is-on", on);
      b.setAttribute("aria-checked", String(on));
    });
    renderRR(); // 롱↔숏을 바꾸면 손익비 방향이 뒤집힌다
  });
});

function resetForm() {
  state.editingId = null;
  state.tags = [];
  state.side = "long";
  form.reset();
  $("#fDate").value = localDate();
  $("#fResult").value = "auto";
  $$(".seg-btn").forEach((b) => {
    const on = b.dataset.pos === "long";
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-checked", String(on));
  });
  state.legs = [{ price: "", weight: "" }];
  state.strategies = [];
  state.timeframe = null;
  state.evidence = [];
  state.emotion = null;
  renderStratPicks();
  renderLegs();
  renderScalpPicks();
  $("#fAccount").value = state.account;   // form.reset()이 비우므로 기억한 값을 되살린다
  $("#fMaxLoss").value = state.maxLossPct;
  $("#fLeverage").value = state.leverage;
  $("#entryTitle").textContent = "✍️ 매매 기록";
  $("#saveBtn").textContent = "기록하기";
  $("#cancelEdit").hidden = true;
  renderTagPicks();
  renderRR();
}

/* 코인·포지션·계획 가격은 수정과 복사가 똑같이 채운다 */
function fillPlanFields(t) {
  state.side = t.position;
  state.legs = legsOf(t);
  state.strategies = strategiesOf(t);
  state.timeframe = t.timeframe || null;
  state.evidence = Array.isArray(t.evidence) ? [...t.evidence] : [];
  $("#fSymbol").value = t.symbol;
  renderStratPicks();
  $("#fTp").value = t.tp_price ?? "";
  $("#fSl").value = t.sl_price ?? "";
  renderLegs();
  $$(".seg-btn").forEach((b) => {
    const on = b.dataset.pos === t.position;
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-checked", String(on));
  });
}

function startEdit(id) {
  const t = state.trades.find((x) => x.id === id);
  if (!t) return;
  state.editingId = id;
  state.tags = [...(t.tags || [])];
  fillPlanFields(t);
  $("#fDate").value = t.traded_at;
  $("#fPnl").value = t.pnl;
  $("#fMemo").value = t.memo || "";
  $("#fResult").value = t.result === deriveResult(Number(t.pnl)) ? "auto" : t.result;
  state.emotion = t.emotion || null;
  $("#fEntryTime").value = t.entry_time ? String(t.entry_time).slice(0, 5) : "";
  $("#fExitTime").value = t.exit_time ? String(t.exit_time).slice(0, 5) : "";
  $("#fExitType").value = t.exit_type || "";
  renderScalpPicks();

  form.hidden = false;
  $("#entryTitle").textContent = "✏️ 기록 수정";
  $("#saveBtn").textContent = "수정 저장";
  $("#cancelEdit").hidden = false;
  renderTagPicks();
  renderRR();
  form.scrollIntoView({ behavior: "smooth", block: "start" });
}

/* 이전 기록을 새 기록으로 복사 — 같은 자리 재진입·분할 진입에 쓴다.
   코인과 계획 가격만 가져오고, 그 매매에만 해당하는 것(손익·복기·태그)은 비운다. */
function startCopy(id) {
  const t = state.trades.find((x) => x.id === id);
  if (!t) return;
  state.editingId = null;           // 새 기록이다. 원본은 그대로 남는다.
  state.tags = [];
  fillPlanFields(t);
  $("#fDate").value = localDate();  // 오늘 날짜로
  $("#fPnl").value = "";
  $("#fMemo").value = "";
  $("#fResult").value = "auto";
  state.emotion = null;
  $("#fEntryTime").value = "";
  $("#fExitTime").value = "";
  $("#fExitType").value = "";
  renderScalpPicks();

  form.hidden = false;
  $("#entryTitle").textContent = "📋 이전 기록 복사";
  $("#saveBtn").textContent = "기록하기";
  $("#cancelEdit").hidden = false;
  $("#formMsg").textContent = "";
  renderTagPicks();
  renderRR();
  form.scrollIntoView({ behavior: "smooth", block: "start" });
  setTimeout(() => $("#fPnl").focus(), 350);
  toast(`${t.symbol} 계획을 복사했습니다 — 손익을 채우세요`);
}

$("#cancelEdit").addEventListener("click", resetForm);

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const pnl = Number($("#fPnl").value);
  if (!Number.isFinite(pnl)) return toast("손익을 숫자로 입력하세요");

  // 계획(진입가·TP·SL)은 필수. 방향이 어긋나면 오타일 가능성이 커서 막는다.
  const plan = readPlanInputs();
  if (plan.state === "empty") {
    $("#legRows .leg-price")?.focus();
    return toast("진입가 · TP · SL을 모두 입력하세요");
  }
  if (plan.state === "bad") return toast(plan.msg);

  const pick = $("#fResult").value;
  const payload = {
    traded_at: $("#fDate").value || localDate(),
    symbol: $("#fSymbol").value.trim().toUpperCase(),
    position: state.side,
    pnl,
    result: pick === "auto" ? deriveResult(pnl) : pick,
    // 구간이 여럿이면 가중평균 진입가가 entry_price에 들어간다.
    // 기존 통계·차트·복기 리포트가 손대지 않아도 그대로 동작하게 하기 위함.
    entry_price: plan.legs.avg,
    tp_price: Number($("#fTp").value),
    sl_price: Number($("#fSl").value),
    // strategies가 본체. strategy에는 첫 번째 것을 넣어 예전 칸도 비지 않게 둔다.
    strategies: state.strategies,
    strategy: state.strategies[0] || null,
    legs: plan.legs.prices.map((price, i) => ({
      price,
      weight: Math.round(plan.legs.weights[i] * 1000) / 10,   // % 소수 한 자리
    })),
    memo: $("#fMemo").value.trim() || null,
    tags: state.tags,
    // 단타 체크
    timeframe: state.timeframe,
    evidence: state.evidence,
    emotion: state.emotion,
    entry_time: $("#fEntryTime").value || null,
    exit_time: $("#fExitTime").value || null,
    exit_type: $("#fExitType").value || null,
    // 이 매매에서 각오한 손실 = 계좌 × 최대 손실률. 실현 R의 분모가 된다.
    risk_amount: (() => {
      const a = numOf($("#fAccount").value), m = numOf($("#fMaxLoss").value);
      return a > 0 && m > 0 ? Math.round(a * m) / 100 : null;
    })(),
  };

  const btn = $("#saveBtn");
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = "저장 중...";

  let { error } = await saveTrade(payload);

  // 단타 체크 칸이 아직 DB에 없으면(마이그레이션 전) 그 칸만 빼고 다시 저장한다.
  // 기록 자체가 날아가면 안 되기 때문.
  let scalpSkipped = false;
  if (error && /schema cache|column/i.test(error.message)) {
    for (const k of SCALP_COLUMNS) delete payload[k];
    ({ error } = await saveTrade(payload));
    scalpSkipped = !error;
  }

  btn.disabled = false;
  btn.textContent = label;

  if (error) {
    $("#formMsg").className = "msg err";
    $("#formMsg").textContent = /schema cache|column/i.test(error.message)
      ? "저장 실패: 단타 체크 칸이 아직 없습니다. Supabase SQL Editor에서 journal/migrations/2026-12-02-scalping.sql 을 실행하세요. (" + error.message + ")"
      : "저장 실패: " + error.message;
    return;
  }
  $("#formMsg").className = scalpSkipped ? "msg err" : "msg";
  $("#formMsg").textContent = scalpSkipped
    ? "기록은 저장했지만 단타 체크(시간봉·근거·감정·시각)는 빠졌습니다. Supabase SQL Editor에서 journal/migrations/2026-12-02-scalping.sql 을 한 번 실행하세요."
    : "";
  toast(state.editingId ? "수정했습니다" : "기록했습니다");
  resetForm();
  await loadTrades();
});

function refreshSymbolList() {
  const syms = [...new Set(state.trades.map((t) => t.symbol))].sort();
  $("#symbolList").innerHTML = syms.map((s) => `<option value="${esc(s)}">`).join("");
}

/* ── 스티커 메모 ──────────────────────────────
   화면 위에 떠 있는 포스트잇. Supabase에 저장돼 폰·PC 어디서든 같은 메모를 본다.
   '고정(📌)'을 켜면 스크롤해도 화면에 붙어 있는다. */
const NOTE_COLORS = ["yellow", "pink", "blue", "green", "gray"];
const NOTE_SIZES = [13, 15, 18, 22];
const NOTE_W = 240, NOTE_H = 180;

async function loadNotes() {
  const { data, error } = await supabase
    .from("notes").select("*").order("created_at", { ascending: true }).limit(200);
  // 표가 아직 없어도 앱 나머지는 멀쩡해야 한다
  state.notes = error ? [] : (data || []);
  renderNotes();
  return error;
}

/* 화면이 좁아지면 메모가 밖으로 나가지 않도록 끌어당긴다 */
function clampNote(n) {
  const maxX = Math.max(8, window.innerWidth - (n.w || NOTE_W) - 8);
  return { x: Math.min(Math.max(8, n.x ?? 24), maxX), y: Math.max(8, n.y ?? 120) };
}

function renderNotes() {
  const layer = $("#noteLayer");
  layer.hidden = !state.notesShown;
  $("#toggleNotes").textContent = state.notesShown ? "메모 숨기기" : "메모 보기";
  $("#toggleNotes").setAttribute("aria-pressed", String(state.notesShown));
  if (!state.notesShown) return;

  noteObserver.disconnect();   // 이전 요소들에서 0×0 보고가 오지 않도록
  layer.innerHTML = state.notes.map((n) => {
    const { x, y } = clampNote(n);
    return `
    <div class="note note-${esc(n.color)}${n.pinned ? " is-pinned" : ""}" data-id="${n.id}"
         style="left:${x}px; top:${y}px; width:${n.w || NOTE_W}px; height:${n.h || NOTE_H}px">
      <div class="note-bar">
        <span class="note-grip" title="끌어서 옮기기">⠿</span>
        <button type="button" class="note-btn${n.bold ? " is-on" : ""}" data-act="bold" title="굵게"><b>B</b></button>
        <button type="button" class="note-btn" data-act="size" title="글씨 크기">가</button>
        <button type="button" class="note-btn" data-act="color" title="색">●</button>
        <button type="button" class="note-btn${n.pinned ? " is-on" : ""}" data-act="pin"
                title="${n.pinned ? "고정 해제" : "화면에 고정"}">📌</button>
        <button type="button" class="note-btn note-x" data-act="del" title="삭제">×</button>
      </div>
      <div class="note-swatches" hidden>${NOTE_COLORS.map((c) =>
        `<button type="button" class="note-sw note-${c}" data-color="${c}" aria-label="${c}"></button>`).join("")}</div>
      <textarea class="note-body" placeholder="메모..."
        style="font-size:${n.font_size || 15}px; font-weight:${n.bold ? 700 : 400}">${esc(n.body || "")}</textarea>
    </div>`;
  }).join("");

  $$("#noteLayer .note").forEach((el) => noteObserver.observe(el));
}

async function addNote() {
  // 넓은 화면이면 본문 오른쪽 여백에, 좁으면 화면 안쪽에 놓는다
  const wrapRight = ($(".wrap")?.getBoundingClientRect().right ?? 0) + 24;
  const x = wrapRight + NOTE_W + 16 < window.innerWidth ? wrapRight : 16;
  const y = 110 + state.notes.length * 26;

  const { error } = await supabase.from("notes").insert({ x: Math.round(x), y, w: NOTE_W, h: NOTE_H });
  if (error) {
    return toast(error.message.includes("schema cache") || error.code === "PGRST205"
      ? "메모 표가 아직 없습니다. supabase-setup.sql을 실행하세요"
      : "메모 추가 실패: " + error.message);
  }
  state.notesShown = true;
  saveNotesShown();
  await loadNotes();
  $$("#noteLayer .note-body").at(-1)?.focus();
}

/* 저장은 메모마다 따로 미뤄 둔다 (타이핑 중 매번 보내지 않도록) */
const noteTimers = new Map();
function saveNote(id, patch, immediate = false) {
  const n = state.notes.find((x) => x.id === id);
  if (n) Object.assign(n, patch);

  clearTimeout(noteTimers.get(id));
  const send = async () => {
    const { error } = await supabase.from("notes")
      .update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
    if (error) toast("메모 저장 실패: " + error.message);
  };
  if (immediate) send();
  else noteTimers.set(id, setTimeout(send, 700));
}

function saveNotesShown() {
  try { localStorage.setItem("mj.notesShown", state.notesShown ? "1" : "0"); } catch {}
}

$("#addNote").addEventListener("click", addNote);
$("#toggleNotes").addEventListener("click", () => {
  state.notesShown = !state.notesShown;
  saveNotesShown();
  renderNotes();
});

/* 버튼 동작 */
$("#noteLayer").addEventListener("click", async (e) => {
  const noteEl = e.target.closest(".note");
  if (!noteEl) return;
  const id = Number(noteEl.dataset.id);
  const n = state.notes.find((x) => x.id === id);
  if (!n) return;

  const sw = e.target.closest("[data-color]");
  if (sw) {
    saveNote(id, { color: sw.dataset.color }, true);
    renderNotes();
    return;
  }

  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!act) return;

  if (act === "bold") { saveNote(id, { bold: !n.bold }, true); renderNotes(); }
  if (act === "size") {
    const next = NOTE_SIZES[(NOTE_SIZES.indexOf(n.font_size) + 1) % NOTE_SIZES.length] ?? NOTE_SIZES[0];
    saveNote(id, { font_size: next }, true);
    renderNotes();
  }
  if (act === "color") {
    const box = $(".note-swatches", noteEl);
    box.hidden = !box.hidden;
  }
  if (act === "pin") { saveNote(id, { pinned: !n.pinned }, true); renderNotes(); }
  if (act === "del") {
    if (!confirm("이 메모를 지울까요?")) return;
    const { error } = await supabase.from("notes").delete().eq("id", id);
    if (error) return toast("삭제 실패: " + error.message);
    state.notes = state.notes.filter((x) => x.id !== id);
    renderNotes();
  }
});

/* 글자 입력 */
$("#noteLayer").addEventListener("input", (e) => {
  if (!e.target.classList.contains("note-body")) return;
  const id = Number(e.target.closest(".note").dataset.id);
  saveNote(id, { body: e.target.value });
});

/* 끌어서 옮기기 */
let drag = null;
$("#noteLayer").addEventListener("pointerdown", (e) => {
  const bar = e.target.closest(".note-bar");
  if (!bar || e.target.closest(".note-btn")) return;
  const el = bar.closest(".note");
  drag = { el, id: Number(el.dataset.id), dx: e.clientX - el.offsetLeft, dy: e.clientY - el.offsetTop };
  el.classList.add("is-drag");
  bar.setPointerCapture(e.pointerId);
});
$("#noteLayer").addEventListener("pointermove", (e) => {
  if (!drag) return;
  drag.el.style.left = Math.max(0, e.clientX - drag.dx) + "px";
  drag.el.style.top = Math.max(0, e.clientY - drag.dy) + "px";
});
$("#noteLayer").addEventListener("pointerup", () => {
  if (!drag) return;
  const { el, id } = drag;
  el.classList.remove("is-drag");
  saveNote(id, { x: Math.round(el.offsetLeft), y: Math.round(el.offsetTop) }, true);
  drag = null;
});

/* 모서리를 끌어 크기를 바꾸면 저장한다 */
const noteSizeTimer = new Map();
const noteObserver = new ResizeObserver((entries) => {
  for (const en of entries) {
    const el = en.target;
    // 다시 그리면서 떼어낸 요소는 0×0으로 보고된다. 그대로 저장하면 메모가 사라진다.
    if (!el.isConnected || !el.offsetWidth || !el.offsetHeight) continue;
    const id = Number(el.dataset.id);
    const n = state.notes.find((x) => x.id === id);
    if (!n || (n.w === el.offsetWidth && n.h === el.offsetHeight)) continue;
    clearTimeout(noteSizeTimer.get(id));
    noteSizeTimer.set(id, setTimeout(() => {
      saveNote(id, { w: Math.round(el.offsetWidth), h: Math.round(el.offsetHeight) }, true);
    }, 500));
  }
});

/* ── 통화 ─────────────────────────────────── */
$("#currency").addEventListener("change", (e) => {
  state.currency = e.target.value;
  try { localStorage.setItem("mj.currency", state.currency); } catch {}
  $("#unitHint").textContent = state.currency === "KRW" ? "(원)" : "(USDT)";
  $("#acctUnit").textContent = state.currency === "KRW" ? "(원)" : "(USDT)";
  render();
});

/* ── 탭 ───────────────────────────────────── */
$$(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    state.tab = tab.dataset.tab;
    $$(".tab").forEach((t) => {
      const on = t === tab;
      t.classList.toggle("is-on", on);
      t.setAttribute("aria-selected", String(on));
    });
    $$(".panel").forEach((p) => { p.hidden = p.dataset.panel !== state.tab; });
    // 통계·복기 탭은 읽는 화면이라 입력 폼을 숨겨 스크롤을 줄인다
    form.hidden = state.tab === "stats" || state.tab === "review";
    render();
  });
});

/* ── 집계 ─────────────────────────────────── */
function summarize(trades) {
  const wins = trades.filter((t) => t.result === "win");
  const loses = trades.filter((t) => t.result === "lose");
  const draws = trades.filter((t) => t.result === "draw");
  const total = trades.reduce((s, t) => s + Number(t.pnl), 0);
  const decided = wins.length + loses.length;
  const winRate = decided ? wins.length / decided : 0;
  const avgWin = wins.length ? wins.reduce((s, t) => s + Math.abs(Number(t.pnl)), 0) / wins.length : 0;
  const avgLoss = loses.length ? loses.reduce((s, t) => s + Math.abs(Number(t.pnl)), 0) / loses.length : 0;
  const payoff = avgLoss ? avgWin / avgLoss : null;
  const expectancy = decided ? winRate * avgWin - (1 - winRate) * avgLoss : 0;

  // 시간순 정렬 후 누적 곡선 · 연속패 · 최대낙폭
  const chrono = [...trades].sort((a, b) =>
    a.traded_at === b.traded_at
      ? String(a.created_at).localeCompare(String(b.created_at))
      : a.traded_at.localeCompare(b.traded_at));

  let cum = 0, peak = 0, mdd = 0, streak = 0, maxStreak = 0;
  const curve = chrono.map((t) => {
    cum += Number(t.pnl);
    peak = Math.max(peak, cum);
    mdd = Math.max(mdd, peak - cum);
    streak = t.result === "lose" ? streak + 1 : 0;
    maxStreak = Math.max(maxStreak, streak);
    return { ...t, cum };
  });

  const gains = trades.map((t) => Number(t.pnl)).filter((v) => v > 0);
  const drops = trades.map((t) => Number(t.pnl)).filter((v) => v < 0);
  const best = gains.length ? Math.max(...gains) : null;
  const worst = drops.length ? Math.min(...drops) : null;

  // 계획 손익비 — 진입가·TP·SL이 모두 있는 건만
  const plans = trades.map(planOf).filter(Boolean);
  const avgPlannedR = plans.length ? plans.reduce((a, p) => a + p.r, 0) / plans.length : null;

  return { trades, chrono, curve, total, wins: wins.length, loses: loses.length,
           draws: draws.length, winRate, avgWin, avgLoss, payoff, expectancy,
           mdd, maxStreak, best, worst, avgPlannedR, plannedCount: plans.length };
}

/* ── 조각 렌더러 ──────────────────────────── */
function heroTile(label, value, sub) {
  return `<div class="card hero">
    <div class="hero-label">${esc(label)}</div>
    <div class="hero-value ${toneOf(value)}">${money(value, { sign: true })}</div>
    <div class="hero-sub">${esc(sub)}</div>
  </div>`;
}

function tile(label, valueHtml, sub, extra = "") {
  return `<div class="tile">
    <div class="tile-label">${esc(label)}</div>
    <div class="tile-value">${valueHtml}</div>
    ${sub ? `<div class="tile-sub">${esc(sub)}</div>` : ""}
    ${extra}
  </div>`;
}

function winRateTile(s) {
  const pct = (s.winRate * 100).toFixed(1);
  const decided = s.wins + s.loses;
  const meter = decided
    ? `<div class="meter">
         <div class="meter-win" style="width:${(s.wins / decided) * 100}%"></div>
         <div class="meter-lose" style="width:${(s.loses / decided) * 100}%"></div>
       </div>`
    : "";
  return tile("승률", `${decided ? pct : "—"}<span style="font-size:.8rem">%</span>`,
    `${s.wins}승 ${s.draws}무 ${s.loses}패`, meter);
}

function tradeRows(trades, emptyText) {
  if (!trades.length) return `<p class="empty">${esc(emptyText)}</p>`;
  return `<ul class="rows">` + trades.map((t) => {
    const pnl = Number(t.pnl);
    const res = t.result;
    const color = res === "win" ? "var(--profit)" : res === "lose" ? "var(--loss)" : "var(--muted)";
    const plan = planOf(t);
    return `<li class="row">
      <div class="row-date">${esc(shortDate(t.traded_at))}</div>
      <div class="row-main">
        <div class="row-top">
          <span class="row-sym">${esc(t.symbol)}</span>
          <span class="row-pos">${t.position === "long" ? "롱" : "숏"}</span>
          <span class="row-res" style="color:${color}"><i style="background:${color}"></i>${RESULT_KO[res]}</span>
          ${strategiesOf(t).map((x) => `<span class="row-strat">${esc(x)}</span>`).join("")}
          ${plan ? `<span class="row-rr" title="${(t.legs || []).length > 1
              ? (t.legs || []).map((l, i) => `${i + 1}구간 ${fmtPrice(l.price)}`).join(" · ") + ` (평균 ${fmtPrice(t.entry_price)})`
              : `진입 ${fmtPrice(t.entry_price)}`} · TP ${fmtPrice(t.tp_price)} · SL ${fmtPrice(t.sl_price)}">계획 ${plan.r.toFixed(1)}R${
              (t.legs || []).length > 1 ? ` <em>${t.legs.length}구간</em>` : ""}</span>` : ""}
          ${t.timeframe ? `<span class="row-strat">${esc(t.timeframe)}봉</span>` : ""}
          ${evCount(t) ? `<span class="row-ev ${evTone(evCount(t))}" title="${esc(t.evidence.join(" · "))}">근거 ${evCount(t)}/6</span>` : ""}
          ${realR(t) !== null ? `<span class="row-rr" title="실현 손익 ÷ 각오한 손실">실현 ${fmtR(realR(t))}</span>` : ""}
        </div>
        ${(() => {
          const m = holdMinutes(t);
          const bits = [
            m !== null ? `⏱ ${fmtHold(m)}` : "",
            t.exit_type ? esc(t.exit_type) : "",
            t.emotion ? `감정 ${esc(t.emotion)}` : "",
          ].filter(Boolean);
          return bits.length ? `<div class="row-meta">${bits.join(" · ")}</div>` : "";
        })()}
        ${t.memo ? `<div class="row-memo">${esc(t.memo)}</div>` : ""}
        ${(t.tags || []).length ? `<div class="row-tags">${t.tags.map((g) => `<span class="row-tag">${esc(g)}</span>`).join("")}</div>` : ""}
      </div>
      <div class="row-right">
        <div class="row-pnl ${toneOf(pnl)}">${money(pnl, { sign: true })}</div>
        <div class="row-acts">
          <button class="icon-btn" data-edit="${t.id}" type="button">수정</button>
          <button class="icon-btn" data-copy="${t.id}" type="button"
                  title="이 매매의 코인·진입가·TP·SL을 새 기록으로 가져옵니다">복사</button>
          <button class="icon-btn" data-del="${t.id}" type="button">삭제</button>
        </div>
      </div>
    </li>`;
  }).join("") + `</ul>`;
}

const DOW_KO = ["일", "월", "화", "수", "목", "금", "토"];

/* 전체 탭 목록을 날짜로 묶는다. 날짜 줄만 봐도 그날 성적이 보이고,
   눌러서 그날 매매를 펼친다. */
function groupByDate(trades) {
  const map = new Map();
  for (const t of trades) {
    if (!map.has(t.traded_at)) map.set(t.traded_at, []);
    map.get(t.traded_at).push(t);
  }
  return [...map.entries()].map(([date, items]) => {
    const wins = items.filter((t) => t.result === "win").length;
    const loses = items.filter((t) => t.result === "lose").length;
    const draws = items.filter((t) => t.result === "draw").length;
    const decided = wins + loses;
    return {
      date, items,
      total: items.reduce((a, t) => a + Number(t.pnl), 0),
      wins, loses, draws,
      winRate: decided ? (wins / decided) * 100 : null,
    };
  });
}

function groupedListCard(title, trades, emptyText, cap = 0) {
  const shown = cap && trades.length > cap ? trades.slice(0, cap) : trades;
  const more = trades.length - shown.length;
  const groups = groupByDate(shown);

  // 처음 열 때만 가장 최근 날짜를 펼쳐둔다.
  // 한 번만 해야 한다 — 매번 하면 마지막 남은 날짜를 접는 순간 다시 펼쳐진다.
  if (!state.datesOpened && groups.length) {
    state.openDates.add(groups[0].date);
    state.datesOpened = true;
  }

  const body = !groups.length
    ? `<p class="empty">${esc(emptyText)}</p>`
    : groups.map((g) => {
        const open = state.openDates.has(g.date);
        const d = new Date(g.date + "T00:00:00");
        return `
        <div class="daygroup${open ? " is-open" : ""}">
          <button type="button" class="day-head" data-date="${esc(g.date)}" aria-expanded="${open}">
            <span class="day-caret">${open ? "▾" : "▸"}</span>
            <span class="day-date">${esc(g.date.slice(5).replace("-", "."))}
              <em>${DOW_KO[d.getDay()]}</em></span>
            <span class="day-meta">${g.items.length}건 · ${g.wins}승 ${g.draws}무 ${g.loses}패${
              g.winRate === null ? "" : ` · 승률 ${g.winRate.toFixed(0)}%`}</span>
            <span class="day-pnl ${toneOf(g.total)}">${money(g.total, { sign: true })}</span>
          </button>
          ${open ? tradeRows(g.items, "") : ""}
        </div>`;
      }).join("");

  return `<div class="card">
    <div class="list-head">
      <h2 class="list-title">${esc(title)}</h2>
      <span class="list-count">${groups.length}일 · ${trades.length}건</span>
    </div>
    ${body}
    ${more > 0 ? `<p class="empty">최근 ${cap}건만 표시했습니다 · ${more}건 더 있음 (필터로 좁혀보세요)</p>` : ""}
  </div>`;
}

function listCard(title, trades, emptyText, cap = 0) {
  const shown = cap && trades.length > cap ? trades.slice(0, cap) : trades;
  const more = trades.length - shown.length;
  return `<div class="card">
    <div class="list-head">
      <h2 class="list-title">${esc(title)}</h2>
      <span class="list-count">${trades.length}건</span>
    </div>
    ${tradeRows(shown, emptyText)}
    ${more > 0 ? `<p class="empty">최근 ${cap}건만 표시했습니다 · ${more}건 더 있음 (필터로 좁혀보세요)</p>` : ""}
  </div>`;
}

/* ── 차트: 누적 손익 곡선 ─────────────────── */
function equityCurveSVG(curve, width) {
  if (curve.length === 0) return `<p class="empty">표시할 기록이 없습니다.</p>`;

  const H = 210, padT = 16, padB = 26, padL = 6;
  // 끝점 금액 라벨이 카드 밖으로 넘치지 않도록 자릿수만큼 오른쪽 여백 확보
  const endLabel = money(curve[curve.length - 1].cum, { sign: true });
  const padR = Math.min(width * 0.42, 22 + endLabel.length * 7.4);
  const plotH = H - padT - padB;
  const plotW = Math.max(60, width - padL - padR);

  const vals = curve.map((p) => p.cum);
  let lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
  if (hi === lo) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.12;
  hi += pad; lo -= pad;

  const x = (i) => padL + (curve.length === 1 ? plotW : (i / (curve.length - 1)) * plotW);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * plotH;
  const zeroY = y(0);

  const pts = curve.map((p, i) => `${x(i).toFixed(1)},${y(p.cum).toFixed(1)}`);
  const line = `M${pts.join("L")}`;
  const area = `${line}L${x(curve.length - 1).toFixed(1)},${zeroY.toFixed(1)}L${x(0).toFixed(1)},${zeroY.toFixed(1)}Z`;

  const last = curve[curve.length - 1];
  const endTone = last.cum >= 0 ? "var(--profit)" : "var(--loss)";
  const uid = "eq" + Math.random().toString(36).slice(2, 7);

  const hover = curve.map((p, i) => {
    const w = curve.length === 1 ? plotW : plotW / (curve.length - 1);
    return `<rect x="${(x(i) - w / 2).toFixed(1)}" y="${padT}" width="${w.toFixed(1)}" height="${plotH}"
      fill="transparent" data-i="${i}" data-x="${x(i).toFixed(1)}" data-y="${y(p.cum).toFixed(1)}"></rect>`;
  }).join("");

  return `<svg width="${width}" height="${H}" role="img" aria-label="누적 손익 곡선">
    <defs>
      <clipPath id="${uid}-up"><rect x="0" y="0" width="${width}" height="${Math.max(0, zeroY)}"/></clipPath>
      <clipPath id="${uid}-dn"><rect x="0" y="${Math.max(0, zeroY)}" width="${width}" height="${H}"/></clipPath>
    </defs>
    <line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${padL + plotW}" y2="${zeroY.toFixed(1)}"
          stroke="var(--axis)" stroke-width="1"/>
    <path d="${area}" fill="var(--profit)" opacity="0.10" clip-path="url(#${uid}-up)"/>
    <path d="${area}" fill="var(--loss)"   opacity="0.10" clip-path="url(#${uid}-dn)"/>
    <path d="${line}" fill="none" stroke="var(--profit)" stroke-width="2" stroke-linejoin="round"
          stroke-linecap="round" clip-path="url(#${uid}-up)"/>
    <path d="${line}" fill="none" stroke="var(--loss)" stroke-width="2" stroke-linejoin="round"
          stroke-linecap="round" clip-path="url(#${uid}-dn)"/>
    <line class="xhair" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="var(--axis)"
          stroke-width="1" opacity="0"/>
    <circle cx="${x(curve.length - 1).toFixed(1)}" cy="${y(last.cum).toFixed(1)}" r="4.5"
            fill="${endTone}" stroke="var(--surface)" stroke-width="2"/>
    <text x="${(x(curve.length - 1) + 9).toFixed(1)}" y="${(y(last.cum) + 4).toFixed(1)}"
          font-size="12" font-weight="700" fill="var(--ink)">${endLabel}</text>
    <text x="${padL}" y="${H - 8}" font-size="11" fill="var(--muted)">${esc(shortDate(curve[0].traded_at))}</text>
    <text x="${(padL + plotW).toFixed(1)}" y="${H - 8}" font-size="11" fill="var(--muted)"
          text-anchor="end">${esc(shortDate(last.traded_at))}</text>
    <g class="hit">${hover}</g>
  </svg>`;
}

/* ── 차트: 일별 손익 막대 ─────────────────── */
function dailyBarsSVG(days, width) {
  const H = 190, padT = 14, padB = 24, padL = 6, padR = 6;
  const plotH = H - padT - padB;
  const plotW = Math.max(60, width - padL - padR);
  if (!days.length) return `<p class="empty">표시할 기록이 없습니다.</p>`;

  const vals = days.map((d) => d.pnl);
  let hi = Math.max(0, ...vals), lo = Math.min(0, ...vals);
  if (hi === lo) { hi += 1; lo -= 1; }
  const span = hi - lo;
  const y = (v) => padT + (1 - (v - lo) / span) * plotH;
  const zeroY = y(0);

  const band = plotW / days.length;
  const bw = Math.max(3, Math.min(24, band - 2));

  const bars = days.map((d, i) => {
    const cx = padL + band * i + band / 2;
    const bx = cx - bw / 2;
    const top = d.pnl >= 0 ? y(d.pnl) : zeroY;
    const h = Math.abs(y(d.pnl) - zeroY);
    const fill = d.pnl >= 0 ? "var(--profit)" : "var(--loss)";
    const r = Math.min(4, bw / 2, h);
    const path = d.pnl >= 0
      ? `M${bx},${zeroY} L${bx},${top + r} Q${bx},${top} ${bx + r},${top} L${bx + bw - r},${top} Q${bx + bw},${top} ${bx + bw},${top + r} L${bx + bw},${zeroY} Z`
      : `M${bx},${zeroY} L${bx},${zeroY + h - r} Q${bx},${zeroY + h} ${bx + r},${zeroY + h} L${bx + bw - r},${zeroY + h} Q${bx + bw},${zeroY + h} ${bx + bw},${zeroY + h - r} L${bx + bw},${zeroY} Z`;
    return d.pnl === 0 && d.count === 0 ? "" : `<path d="${path}" fill="${fill}"/>`;
  }).join("");

  const hits = days.map((d, i) =>
    `<rect x="${(padL + band * i).toFixed(1)}" y="${padT}" width="${band.toFixed(1)}" height="${plotH}"
      fill="transparent" data-i="${i}" data-x="${(padL + band * i + band / 2).toFixed(1)}"
      data-y="${Math.min(y(d.pnl), zeroY).toFixed(1)}"></rect>`).join("");

  const step = days.length > 20 ? 5 : days.length > 10 ? 2 : 1;
  const ticks = days.map((d, i) => (i % step === 0
    ? `<text x="${(padL + band * i + band / 2).toFixed(1)}" y="${H - 8}" font-size="10"
         fill="var(--muted)" text-anchor="middle">${d.label}</text>` : "")).join("");

  return `<svg width="${width}" height="${H}" role="img" aria-label="일별 손익">
    ${bars}
    <line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${padL + plotW}" y2="${zeroY.toFixed(1)}"
          stroke="var(--axis)" stroke-width="1"/>
    ${ticks}
    <g class="hit">${hits}</g>
  </svg>`;
}

/* 차트 박스 + 툴팁 배선 */
function chartCard(title, note, boxId, legend = "") {
  return `<div class="card chart-card">
    <div class="chart-head">
      <h2 class="chart-title">${esc(title)}</h2>
      <span class="chart-note">${esc(note)}</span>
    </div>
    <div class="chart-box" id="${boxId}"></div>
    ${legend}
  </div>`;
}

const PNL_LEGEND = `<div class="legend">
  <span><i style="background:var(--profit)"></i>수익</span>
  <span><i style="background:var(--loss)"></i>손실</span>
</div>`;

function mountChart(boxId, build, tipText) {
  const box = document.getElementById(boxId);
  if (!box) return;
  const draw = () => {
    const w = Math.max(240, box.clientWidth || 300);
    box.innerHTML = build(w) + `<div class="tip"></div>`;
    const tip = $(".tip", box);
    const xhair = $(".xhair", box);
    $$(".hit rect", box).forEach((r) => {
      const show = () => {
        const i = Number(r.dataset.i);
        tip.innerHTML = tipText(i);
        tip.style.left = r.dataset.x + "px";
        tip.style.top = r.dataset.y + "px";
        tip.classList.add("is-on");
        if (xhair) {
          xhair.setAttribute("x1", r.dataset.x);
          xhair.setAttribute("x2", r.dataset.x);
          xhair.setAttribute("opacity", "1");
        }
      };
      const hide = () => {
        tip.classList.remove("is-on");
        if (xhair) xhair.setAttribute("opacity", "0");
      };
      r.addEventListener("mouseenter", show);
      r.addEventListener("mouseleave", hide);
      r.addEventListener("touchstart", (e) => { e.preventDefault(); show(); }, { passive: false });
      r.addEventListener("touchend", hide);
    });
  };
  draw();
  box._redraw = draw;
}

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    $$(".chart-box").forEach((b) => b._redraw && b._redraw());
    // 창이 좁아지면 메모를 화면 안으로 끌어당긴다 (저장된 좌표는 그대로 둔다 —
    // 폰에서 잠깐 봤다고 PC에서 잡아둔 자리가 바뀌면 안 되므로)
    renderNotes();
  }, 150);
});

/* ── 손실 한도 (매매 가능 여부) ───────────────
   강의 규칙: 1회·하루·월 손실 한도를 정해두고 닿으면 그날(그달) 매매를 멈춘다.
   같은 날 3연속 손절도 멈춤 신호로 본다. */
function gateStatus() {
  const acct = numOf(state.account);
  const today = localDate();
  const mk = monthKey(today);
  const dayList = state.trades.filter((t) => t.traded_at === today);
  const monthList = state.trades.filter((t) => monthKey(t.traded_at) === mk);
  const dayPnl = dayList.reduce((a, t) => a + Number(t.pnl), 0);
  const monthPnl = monthList.reduce((a, t) => a + Number(t.pnl), 0);

  let streak = 0;
  [...dayList]
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    .forEach((t) => { streak = t.result === "lose" ? streak + 1 : 0; });

  const dayCap = acct > 0 && numOf(state.dailyLimit) > 0 ? acct * numOf(state.dailyLimit) / 100 : null;
  const monthCap = acct > 0 && numOf(state.monthlyLimit) > 0 ? acct * numOf(state.monthlyLimit) / 100 : null;
  const dayUsed = dayCap ? Math.max(0, -dayPnl) / dayCap : 0;
  const monthUsed = monthCap ? Math.max(0, -monthPnl) / monthCap : 0;

  let level = "go", reason = "규칙 안에 있어요. 근거 3개 이상인 자리만 기다리세요.";
  if (monthUsed >= 1) { level = "stop"; reason = "이번 달 손실 한도에 닿았어요. 이달은 매매를 멈추고 복기만 하세요."; }
  else if (dayUsed >= 1) { level = "stop"; reason = "오늘 손실 한도에 닿았어요. 오늘은 여기까지 — 내일 다시 보세요."; }
  else if (streak >= 3) { level = "stop"; reason = `오늘 ${streak}연속 손절이에요. 키보드에서 손 떼고 쉬는 시간을 가지세요.`; }
  else if (streak === 2 || dayUsed >= 0.7) { level = "warn"; reason = streak === 2 ? "2연속 손절이에요. 다음 매매는 비중을 줄이고 복구 심리가 없는지 확인하세요." : "오늘 한도의 70% 이상을 썼어요. 다음 한 번이 마지막이라고 생각하세요."; }

  return { acct, dayPnl, monthPnl, dayCap, monthCap, dayUsed, monthUsed, streak, level, reason,
           dayCount: dayList.length };
}

function renderGate() {
  const box = $("#riskGate");
  if (!box) return;
  const g = gateStatus();
  const label = { go: "매매 가능", warn: "주의", stop: "매매 중단" }[g.level];
  const bar = (used, cap, pnl) => cap === null
    ? `<span class="gate-na">계좌 금액을 넣으면 계산돼요</span>`
    : `<div class="gate-track"><div class="gate-fill" style="width:${Math.min(100, used * 100)}%"></div></div>
       <span class="gate-num">${money(Math.max(0, -pnl))} / ${money(cap)}</span>`;

  box.className = "card gate is-" + g.level;
  box.innerHTML = `
    <div class="gate-head">
      <span class="gate-pill">${label}</span>
      <p class="gate-reason">${esc(g.reason)}</p>
    </div>
    <div class="gate-rows">
      <div class="gate-row"><span class="gate-key">오늘 손실</span>${bar(g.dayUsed, g.dayCap, g.dayPnl)}</div>
      <div class="gate-row"><span class="gate-key">이번 달 손실</span>${bar(g.monthUsed, g.monthCap, g.monthPnl)}</div>
      <div class="gate-row"><span class="gate-key">오늘</span>
        <span class="gate-num gate-wide">${g.dayCount}건 · 연속 손절 ${g.streak}회</span></div>
    </div>
    <div class="gate-set">
      <label>하루 한도 <input id="gDay" type="number" step="any" min="0" inputmode="decimal" value="${esc(state.dailyLimit)}" />%</label>
      <label>월 한도 <input id="gMonth" type="number" step="any" min="0" inputmode="decimal" value="${esc(state.monthlyLimit)}" />%</label>
      <span class="gate-hint">계좌 대비 · 계좌는 아래 매매 계획의 계좌 금액을 씁니다</span>
    </div>`;

  $("#gDay").addEventListener("change", (e) => {
    state.dailyLimit = e.target.value;
    try { localStorage.setItem("mj.dailyLimit", state.dailyLimit); } catch {}
    renderGate();
  });
  $("#gMonth").addEventListener("change", (e) => {
    state.monthlyLimit = e.target.value;
    try { localStorage.setItem("mj.monthlyLimit", state.monthlyLimit); } catch {}
    renderGate();
  });
}

/* ── 단타 분석 표 ─────────────────────────── */
/* keyFn이 돌려준 칸별로 묶어 건수·승률·평균 실현 R·누적 손익을 낸다.
   단타 체크를 적지 않은 예전 기록은 keyFn이 null을 돌려 빠진다. */
function bucketCard(title, note, keyFn, order) {
  const map = new Map();
  for (const t of state.trades) {
    const k = keyFn(t);
    if (k === null || k === undefined) continue;
    const v = map.get(k) || { n: 0, w: 0, l: 0, pnl: 0, rSum: 0, rN: 0 };
    v.n++;
    v.pnl += Number(t.pnl);
    if (t.result === "win") v.w++;
    if (t.result === "lose") v.l++;
    const r = realR(t);
    if (r !== null) { v.rSum += r; v.rN++; }
    map.set(k, v);
  }
  const keys = order ? order.filter((k) => map.has(k)) : [...map.keys()].sort((a, b) => map.get(b).pnl - map.get(a).pnl);
  const rows = keys.map((k) => {
    const v = map.get(k);
    return `<tr>
      <td><strong>${esc(k)}</strong></td>
      <td>${v.n}</td>
      <td>${v.w + v.l ? ((v.w / (v.w + v.l)) * 100).toFixed(0) + "%" : "—"}</td>
      <td>${v.rN ? fmtR(v.rSum / v.rN) : "—"}</td>
      <td class="${toneOf(v.pnl)}">${money(v.pnl, { sign: true })}</td>
    </tr>`;
  }).join("");
  return `<div class="card">
    <div class="list-head"><h2 class="list-title">${esc(title)}</h2><span class="list-count">${esc(note)}</span></div>
    <div class="tbl-wrap"><table class="tbl">
      <thead><tr><th>구분</th><th>건수</th><th>승률</th><th>평균 실현 R</th><th>누적 손익</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="5" class="empty">단타 체크를 적은 기록이 쌓이면 보여드려요</td></tr>`}</tbody>
    </table></div>
  </div>`;
}

const HOLD_BUCKETS = ["15분 미만", "15분~1시간", "1~4시간", "4시간 이상"];
const holdBucket = (t) => {
  const m = holdMinutes(t);
  if (m === null) return null;
  return m < 15 ? HOLD_BUCKETS[0] : m < 60 ? HOLD_BUCKETS[1] : m < 240 ? HOLD_BUCKETS[2] : HOLD_BUCKETS[3];
};
const HOUR_BUCKETS = ["00~06시", "06~12시", "12~18시", "18~24시"];
const hourBucket = (t) => {
  if (!t.entry_time) return null;
  const h = Number(String(t.entry_time).slice(0, 2));
  return Number.isFinite(h) ? HOUR_BUCKETS[Math.min(3, Math.floor(h / 6))] : null;
};
const EV_BUCKETS = ["0개", "1개", "2개", "3개", "4개", "5개", "6개"];

function scalpSection() {
  const withR = state.trades.map(realR).filter((r) => r !== null);
  const avgR = withR.length ? withR.reduce((a, b) => a + b, 0) / withR.length : null;
  const lossR = state.trades.filter((t) => t.result === "lose").map(realR).filter((r) => r !== null);
  const keptStop = lossR.length ? lossR.filter((r) => r >= -1.2).length / lossR.length : null;
  const worstR = lossR.length ? Math.min(...lossR) : null;
  const timeStops = state.trades.filter((t) => t.exit_type === "시간 손절").length;
  const logged = state.trades.filter((t) => evCount(t) !== null && t.evidence.length).length;

  return `<div class="card section-head">
      <h2 class="list-title">⚡ 단타 분석</h2>
      <p class="tile-sub">단타 체크(시간봉·근거·감정·시각)를 적은 매매만 집계합니다 · 지금 ${logged}건 · 칸마다 30건 넘어야 믿을 만해요</p>
    </div>
    <div class="tiles">
      ${tile("평균 실현 R", avgR === null ? "—" : `<span class="${toneOf(avgR)}">${fmtR(avgR)}</span>`,
        withR.length ? `${withR.length}건 · 계좌·손실률 적은 매매` : "계좌·최대 손실률을 적으면 계산")}
      ${tile("손절 지킴률", keptStop === null ? "—" : `${(keptStop * 100).toFixed(0)}<span style="font-size:.8rem">%</span>`,
        "손실 매매 중 −1.2R 안에서 끊은 비율")}
      ${tile("최악 손실", worstR === null ? "—" : `<span class="down">${fmtR(worstR)}</span>`, "−1R보다 크면 손절을 미룬 것")}
      ${tile("시간 손절", `${timeStops}건`, "반응 없어서 정리한 매매")}
    </div>` +
    bucketCard("근거 점수별", "근거가 많이 겹칠수록 성적이 좋아야 정상", (t) => (evCount(t) === null ? null : EV_BUCKETS[t.evidence.length]), EV_BUCKETS) +
    bucketCard("감정별", "어떤 기분일 때 잃는지", (t) => t.emotion || null, EMOTIONS) +
    bucketCard("규칙 위반 여부", "태그 기준 (손절지연·FOMO·물타기 등)", (t) => (hasRuleBreak(t) ? "규칙 위반 있음" : "깨끗한 매매"), ["깨끗한 매매", "규칙 위반 있음"]) +
    bucketCard("시간봉별", "내게 맞는 시간축 찾기", (t) => (t.timeframe ? t.timeframe + "봉" : null), TIMEFRAMES.map((x) => x + "봉")) +
    bucketCard("청산 방식별", "어떻게 끝났나", (t) => t.exit_type || null, EXIT_TYPES) +
    bucketCard("보유 시간별", "오래 들수록 나빠지면 손절을 미루는 것", holdBucket, HOLD_BUCKETS) +
    bucketCard("진입 시간대별", "진입 시각 기준 (한국 시간)", hourBucket, HOUR_BUCKETS);
}

/* ── 패널: 오늘 ───────────────────────────── */
function renderToday(panel) {
  const today = localDate();
  const list = state.trades.filter((t) => t.traded_at === today);
  const s = summarize(list);

  panel.innerHTML =
    heroTile("오늘 실현 손익", s.total, list.length ? `${list.length}건 · ${s.wins}승 ${s.draws}무 ${s.loses}패` : "오늘 기록 없음") +
    `<div class="tiles">
      ${winRateTile(s)}
      ${tile("최고 수익", s.best === null ? "—" : `<span class="up">${money(s.best, { sign: true })}</span>`, "오늘 한 건 기준")}
      ${tile("최대 손실", s.worst === null ? "—" : `<span class="down">${money(s.worst, { sign: true })}</span>`, "오늘 한 건 기준")}
    </div>` +
    listCard("오늘 매매 내역", list, "오늘 기록이 아직 없습니다. 위에서 첫 매매를 기록해보세요.");
}

/* ── 패널: 이번 달 ────────────────────────── */
function renderMonth(panel) {
  const mk = monthKey(localDate());
  const list = state.trades.filter((t) => monthKey(t.traded_at) === mk);
  const s = summarize(list);

  const [yy, mm] = mk.split("-").map(Number);
  const lastDay = new Date(yy, mm, 0).getDate();
  const today = new Date();
  const upto = (today.getFullYear() === yy && today.getMonth() + 1 === mm) ? today.getDate() : lastDay;

  const days = [];
  for (let d = 1; d <= upto; d++) {
    const iso = `${mk}-${String(d).padStart(2, "0")}`;
    const dayTrades = list.filter((t) => t.traded_at === iso);
    days.push({
      label: String(d),
      iso,
      pnl: dayTrades.reduce((a, t) => a + Number(t.pnl), 0),
      count: dayTrades.length,
    });
  }

  panel.innerHTML =
    heroTile(`${mm}월 실현 손익`, s.total, list.length ? `${list.length}건 · ${s.wins}승 ${s.draws}무 ${s.loses}패` : "이번 달 기록 없음") +
    `<div class="tiles">
      ${winRateTile(s)}
      ${tile("계획 손익비", s.avgPlannedR ? s.avgPlannedR.toFixed(2) + "<span style=\"font-size:.8rem\">R</span>" : "—",
        s.plannedCount ? `${s.plannedCount}건 평균` : "TP/SL 기록 없음")}
      ${tile("실제 손익비", s.payoff ? s.payoff.toFixed(2) : "—", "평균수익 ÷ 평균손실")}
      ${tile("1회 기대값", `<span class="${toneOf(s.expectancy)}">${list.length ? money(s.expectancy, { sign: true }) : "—"}</span>`, "매매 한 건당")}
    </div>` +
    chartCard("일별 실현 손익", `${mm}월 1일 ~ ${upto}일`, "monthBars", PNL_LEGEND) +
    listCard("이번 달 매매 내역", list, "이번 달 기록이 없습니다.");

  mountChart("monthBars", (w) => dailyBarsSVG(days, w), (i) => {
    const d = days[i];
    return `${mm}월 ${d.label}일 · ${d.count}건<br>${money(d.pnl, { sign: true })}`;
  });
}

/* ── 패널: 전체 ───────────────────────────── */
function applyFilters(trades) {
  const f = state.filters;
  let out = [...trades];
  if (f.period !== "all") {
    const n = Number(f.period);
    const from = new Date();
    from.setDate(from.getDate() - (n - 1));
    const fromIso = localDate(from);
    out = out.filter((t) => t.traded_at >= fromIso);
  }
  if (f.symbol !== "all") out = out.filter((t) => t.symbol === f.symbol);
  if (f.side !== "all") out = out.filter((t) => t.position === f.side);
  if (f.result !== "all") out = out.filter((t) => t.result === f.result);
  return out;
}

function renderAll(panel) {
  const list = applyFilters(state.trades);
  const s = summarize(list);
  const syms = [...new Set(state.trades.map((t) => t.symbol))].sort();
  const f = state.filters;
  const opt = (v, label, cur) => `<option value="${esc(v)}"${cur === v ? " selected" : ""}>${esc(label)}</option>`;

  panel.innerHTML =
    `<div class="card">
      <div class="filters">
        <label class="field"><span>기간</span><select data-filter="period">
          ${opt("all", "전체", f.period)}${opt("7", "최근 7일", f.period)}${opt("30", "최근 30일", f.period)}${opt("90", "최근 90일", f.period)}
        </select></label>
        <label class="field"><span>코인</span><select data-filter="symbol">
          ${opt("all", "전체", f.symbol)}${syms.map((x) => opt(x, x, f.symbol)).join("")}
        </select></label>
        <label class="field"><span>포지션</span><select data-filter="side">
          ${opt("all", "전체", f.side)}${opt("long", "롱", f.side)}${opt("short", "숏", f.side)}
        </select></label>
        <label class="field"><span>결과</span><select data-filter="result">
          ${opt("all", "전체", f.result)}${opt("win", "승", f.result)}${opt("draw", "무", f.result)}${opt("lose", "패", f.result)}
        </select></label>
      </div>
    </div>` +
    heroTile("누적 실현 손익", s.total, `${list.length}건 · ${s.wins}승 ${s.draws}무 ${s.loses}패`) +
    chartCard("누적 손익 곡선", "매매 순서대로 누적", "equityBox", PNL_LEGEND) +
    groupedListCard("전체 매매 내역", list, "조건에 맞는 기록이 없습니다.", 200);

  mountChart("equityBox", (w) => equityCurveSVG(s.curve, w), (i) => {
    const p = s.curve[i];
    return `${shortDate(p.traded_at)} ${esc(p.symbol)} ${p.position === "long" ? "롱" : "숏"}<br>
            이 매매 ${money(Number(p.pnl), { sign: true })} · 누적 ${money(p.cum, { sign: true })}`;
  });

  $$("[data-filter]", panel).forEach((sel) => {
    sel.addEventListener("change", () => {
      state.filters[sel.dataset.filter] = sel.value;
      render();
    });
  });
}

/* 계획한 손익비와 실제로 나온 손익비의 격차 — TP/SL을 적는 진짜 이유 */
function planVsRealCard(s) {
  if (!s.plannedCount) {
    return `<div class="card">
      <div class="list-head"><h2 class="list-title">계획 vs 실제</h2></div>
      <p class="empty">진입가 · TP · SL을 적은 매매가 쌓이면<br>계획한 손익비와 실제 결과를 비교해 보여드립니다.</p>
    </div>`;
  }

  const planned = s.avgPlannedR;
  const real = s.payoff;
  let verdict, tone;

  if (real === null) {
    verdict = "아직 손실로 끝난 매매가 없어 실제 손익비를 계산할 수 없습니다.";
    tone = "flat";
  } else {
    const keep = real / planned;
    if (keep >= 0.9) {
      verdict = "계획한 대로 실행하고 있습니다. 이 습관을 유지하세요.";
      tone = "up";
    } else if (keep >= 0.6) {
      verdict = "실제가 계획보다 조금 낮습니다. 목표가 전에 미리 나오는 매매가 섞여 있는지 보세요.";
      tone = "flat";
    } else {
      verdict = "실제가 계획보다 크게 낮습니다. 이익을 일찍 확정하거나 손절을 미루고 있을 가능성이 큽니다.";
      tone = "down";
    }
  }

  const bar = (val, max, cls) =>
    `<div class="pvr-track"><div class="pvr-fill ${cls}" style="width:${Math.min(100, (val / max) * 100)}%"></div></div>`;
  const max = Math.max(planned, real || 0, 1) * 1.15;

  return `<div class="card">
    <div class="list-head">
      <h2 class="list-title">계획 vs 실제</h2>
      <span class="list-count">${s.plannedCount}건 기준</span>
    </div>
    <div class="pvr">
      <div class="pvr-row">
        <span class="pvr-name">계획한 손익비</span>
        ${bar(planned, max, "is-plan")}
        <span class="pvr-num">${planned.toFixed(2)}R</span>
      </div>
      <div class="pvr-row">
        <span class="pvr-name">실제 손익비</span>
        ${real === null ? `<div class="pvr-track"></div>` : bar(real, max, "is-real")}
        <span class="pvr-num">${real === null ? "—" : real.toFixed(2)}</span>
      </div>
    </div>
    <p class="pvr-verdict ${tone}">${esc(verdict)}</p>
  </div>`;
}

/* ── 패널: 통계 ───────────────────────────── */
function renderStats(panel) {
  const s = summarize(state.trades);
  const n = state.trades.length;

  const bySymbol = {};
  const byDow = Array.from({ length: 7 }, () => ({ pnl: 0, w: 0, l: 0, n: 0 }));
  const DOW = ["일", "월", "화", "수", "목", "금", "토"];

  for (const t of state.trades) {
    const k = t.symbol;
    bySymbol[k] ??= { pnl: 0, w: 0, l: 0, n: 0 };
    bySymbol[k].pnl += Number(t.pnl);
    bySymbol[k].n++;
    if (t.result === "win") bySymbol[k].w++;
    if (t.result === "lose") bySymbol[k].l++;

    const d = new Date(t.traded_at + "T00:00:00").getDay();
    byDow[d].pnl += Number(t.pnl);
    byDow[d].n++;
    if (t.result === "win") byDow[d].w++;
    if (t.result === "lose") byDow[d].l++;
  }

  // 전략을 여러 개 고른 매매는 각 전략에 모두 잡힌다 (합계가 전체와 다를 수 있다)
  const byStrategy = {};
  for (const t of state.trades) {
    const names = strategiesOf(t);
    for (const k of names.length ? names : ["전략 없음"]) {
      (byStrategy[k] ??= { pnl: 0, n: 0, w: 0, l: 0, rSum: 0, rN: 0 });
      byStrategy[k].pnl += Number(t.pnl);
      byStrategy[k].n++;
      if (t.result === "win") byStrategy[k].w++;
      if (t.result === "lose") byStrategy[k].l++;
      const pl = planOf(t);
      if (pl) { byStrategy[k].rSum += pl.r; byStrategy[k].rN++; }
    }
  }
  const stratRows = Object.entries(byStrategy)
    .sort((a, b) => b[1].pnl - a[1].pnl)
    .map(([name, v]) => `<tr>
      <td><strong>${esc(name)}</strong></td>
      <td>${v.n}</td>
      <td>${v.w + v.l ? ((v.w / (v.w + v.l)) * 100).toFixed(0) + "%" : "—"}</td>
      <td>${v.rN ? (v.rSum / v.rN).toFixed(2) + "R" : "—"}</td>
      <td class="${toneOf(v.pnl)}">${money(v.pnl, { sign: true })}</td>
    </tr>`).join("");

  const symRows = Object.entries(bySymbol)
    .sort((a, b) => b[1].pnl - a[1].pnl)
    .map(([sym, v]) => `<tr>
      <td><strong>${esc(sym)}</strong></td>
      <td>${v.n}</td>
      <td>${v.w + v.l ? ((v.w / (v.w + v.l)) * 100).toFixed(0) + "%" : "—"}</td>
      <td class="${toneOf(v.pnl)}">${money(v.pnl, { sign: true })}</td>
    </tr>`).join("");

  const dowRows = byDow.map((v, i) => (v.n ? `<tr>
      <td><strong>${DOW[i]}요일</strong></td>
      <td>${v.n}</td>
      <td>${v.w + v.l ? ((v.w / (v.w + v.l)) * 100).toFixed(0) + "%" : "—"}</td>
      <td class="${toneOf(v.pnl)}">${money(v.pnl, { sign: true })}</td>
    </tr>` : "")).join("");

  panel.innerHTML =
    heroTile("전체 누적 손익", s.total, `${n}건 · ${s.wins}승 ${s.draws}무 ${s.loses}패`) +
    `<div class="tiles">
      ${winRateTile(s)}
      ${tile("계획 손익비", s.avgPlannedR ? s.avgPlannedR.toFixed(2) + `<span style="font-size:.8rem">R</span>` : "—",
        s.plannedCount ? `${s.plannedCount}건 평균` : "TP/SL 기록 없음")}
      ${tile("실제 손익비", s.payoff ? s.payoff.toFixed(2) : "—", "1보다 크면 이익이 손실보다 큼")}
      ${tile("1회 기대값", `<span class="${toneOf(s.expectancy)}">${n ? money(s.expectancy, { sign: true }) : "—"}</span>`, "매매 한 건당 기대 금액")}
      ${tile("평균 수익", s.avgWin ? `<span class="up">${money(s.avgWin)}</span>` : "—", `${s.wins}건 평균`)}
      ${tile("평균 손실", s.avgLoss ? `<span class="down">${money(s.avgLoss)}</span>` : "—", `${s.loses}건 평균`)}
      ${tile("최대 낙폭", s.mdd ? `<span class="down">${money(s.mdd)}</span>` : "—", "누적 고점 대비")}
      ${tile("최대 연속 패", n ? `${s.maxStreak}연패` : "—", "연속으로 진 최대 횟수")}
      ${tile("최고 / 최악", s.best === null ? "—" : `<span class="up">${money(s.best, { sign: true })}</span>`,
        s.worst === null ? "손실 거래 없음" : `최악 ${money(s.worst, { sign: true })}`)}
    </div>` +
    scalpSection() +
    planVsRealCard(s) +
    `<div class="card">
      <div class="list-head">
        <h2 class="list-title">전략별 성적</h2>
        <span class="list-count">전략을 여러 개 고른 매매는 각 줄에 모두 잡힙니다</span>
      </div>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th>전략</th><th>건수</th><th>승률</th><th>계획 R</th><th>누적 손익</th></tr></thead>
        <tbody>${stratRows || `<tr><td colspan="5" class="empty">기록 없음</td></tr>`}</tbody>
      </table></div>
    </div>` +
    `<div class="card">
      <div class="list-head"><h2 class="list-title">코인별 성적</h2></div>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th>코인</th><th>건수</th><th>승률</th><th>누적 손익</th></tr></thead>
        <tbody>${symRows || `<tr><td colspan="4" class="empty">기록 없음</td></tr>`}</tbody>
      </table></div>
    </div>` +
    `<div class="card">
      <div class="list-head"><h2 class="list-title">요일별 성적</h2></div>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th>요일</th><th>건수</th><th>승률</th><th>누적 손익</th></tr></thead>
        <tbody>${dowRows || `<tr><td colspan="4" class="empty">기록 없음</td></tr>`}</tbody>
      </table></div>
    </div>`;
}

/* ── 패널: 복기 (월간 AI 리포트) ──────────── */
function renderReview(panel) {
  if (!state.reports.length) {
    panel.innerHTML = `<div class="card">
      <div class="list-head"><h2 class="list-title">🤖 월간 AI 복기</h2></div>
      <p class="empty">아직 생성된 리포트가 없습니다.<br><br>
        GitHub → <strong>Actions</strong> 탭 → <strong>매매일지 월간 복기</strong> → <strong>Run workflow</strong><br>
        버튼을 누르면 지난달 기록을 읽고 복기를 만들어 여기에 표시합니다.</p>
      <div class="entry-foot"><button class="btn btn-ghost btn-sm" data-reload-report type="button">다시 불러오기</button></div>
    </div>`;
    wireReviewActions(panel);
    return;
  }

  const cur = state.reports.find((r) => r.month === state.reviewMonth) || state.reports[0];
  const st = cur.stats || {};
  const rp = cur.report || {};
  const [ry, rm] = cur.month.split("-").map(Number);

  const chips = state.reports.map((r) =>
    `<button type="button" class="chip${r.month === cur.month ? " is-on" : ""}" data-month="${esc(r.month)}">${esc(r.month)}</button>`
  ).join("");

  const patterns = (rp.patterns || []).map((p, i) => `
    <div class="pattern">
      <div class="pattern-head"><span class="pattern-no">${i + 1}</span><h3 class="pattern-title">${esc(p.title)}</h3></div>
      <dl class="pattern-body">
        <dt>근거</dt><dd>${esc(p.evidence)}</dd>
        <dt>대가</dt><dd>${esc(p.cost)}</dd>
        <dt>바꿀 것</dt><dd class="fix">${esc(p.fix)}</dd>
      </dl>
    </div>`).join("");

  const listOf = (arr, cls) => (arr || []).map((x) => `<li class="${cls}">${esc(x)}</li>`).join("");

  panel.innerHTML =
    `<div class="card">
      <div class="list-head">
        <h2 class="list-title">🤖 월간 AI 복기</h2>
        <button class="btn btn-ghost btn-sm" data-reload-report type="button">새로고침</button>
      </div>
      <div class="tagpicks">${chips}</div>
    </div>` +
    `<div class="card hero">
      <div class="hero-label">${ry}년 ${rm}월</div>
      <div class="review-headline">${esc(rp.headline || "")}</div>
      <div class="hero-sub">매매 ${cur.trade_count}건 · ${st.wins ?? 0}승 ${st.draws ?? 0}무 ${st.loses ?? 0}패</div>
    </div>` +
    `<div class="tiles">
      ${tile("실현 손익", `<span class="${toneOf(st.total ?? 0)}">${money(st.total ?? 0, { sign: true })}</span>`, "")}
      ${tile("승률", `${st.win_rate ?? 0}<span style="font-size:.8rem">%</span>`, `${st.wins ?? 0}승 ${st.loses ?? 0}패`)}
      ${tile("손익비", st.payoff ?? "—", "평균수익 ÷ 평균손실")}
      ${tile("1회 기대값", `<span class="${toneOf(st.expectancy ?? 0)}">${money(st.expectancy ?? 0, { sign: true })}</span>`, "매매 한 건당")}
    </div>` +
    (rp.summary ? `<div class="card"><p class="review-summary">${esc(rp.summary)}</p></div>` : "") +
    (patterns ? `<div class="card">
      <div class="list-head"><h2 class="list-title">반복된 패턴</h2></div>
      ${patterns}
    </div>` : "") +
    ((rp.strengths || []).length ? `<div class="card">
      <div class="list-head"><h2 class="list-title">유지할 것</h2></div>
      <ul class="keeps">${listOf(rp.strengths, "keep")}</ul>
    </div>` : "") +
    ((rp.rules || []).length ? `<div class="card">
      <div class="list-head"><h2 class="list-title">${rm === 12 ? 1 : rm + 1}월 규칙</h2></div>
      <ul class="keeps">${listOf(rp.rules, "rule")}</ul>
    </div>` : "") +
    (rp.question ? `<div class="card question">
      <div class="q-mark">?</div>
      <p class="q-text">${esc(rp.question)}</p>
    </div>` : "") +
    `<p class="disclaimer">이 복기는 내가 남긴 기록만 읽고 AI가 정리한 것입니다. 시장 전망이나 투자 자문이 아닙니다.
     생성 시각 ${new Date(cur.updated_at).toLocaleString("ko-KR")}</p>`;

  wireReviewActions(panel);
}

function wireReviewActions(panel) {
  $$("[data-month]", panel).forEach((b) =>
    b.addEventListener("click", () => { state.reviewMonth = b.dataset.month; render(); }));
  const reload = $("[data-reload-report]", panel);
  if (reload) reload.addEventListener("click", async () => {
    reload.disabled = true;
    reload.textContent = "불러오는 중...";
    const err = await loadReports();
    render();
    toast(err ? "리포트를 불러오지 못했습니다" : `리포트 ${state.reports.length}개`);
  });
}

/* ── 렌더 ─────────────────────────────────── */
function render() {
  renderGate();
  const panel = $(`.panel[data-panel="${state.tab}"]`);
  if (!panel) return;
  ({ today: renderToday, month: renderMonth, all: renderAll,
     stats: renderStats, review: renderReview })[state.tab](panel);
}

$("#panels").addEventListener("click", (e) => {
  const day = e.target.closest("[data-date]");
  if (day) {
    const d = day.dataset.date;
    state.openDates.has(d) ? state.openDates.delete(d) : state.openDates.add(d);
    render();
    return;
  }
  const ed = e.target.closest("[data-edit]");
  const cp = e.target.closest("[data-copy]");
  const dl = e.target.closest("[data-del]");
  if (ed) startEdit(Number(ed.dataset.edit));
  if (cp) startCopy(Number(cp.dataset.copy));
  if (dl) deleteTrade(Number(dl.dataset.del));
});

/* ── CSV 내보내기 ─────────────────────────── */
$("#csvBtn").addEventListener("click", () => {
  if (!state.trades.length) return toast("내보낼 기록이 없습니다");
  const head = ["날짜", "코인", "전략", "포지션", "결과", "손익",
                "진입가(평균)", "진입 구간", "TP", "SL", "계획 손익비", "태그", "매매 복기",
                "시간봉", "근거", "근거 점수", "진입 시각", "청산 시각", "보유(분)", "청산 방식", "감정", "실현 R"];
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const body = [...state.trades]
    .sort((a, b) => a.traded_at.localeCompare(b.traded_at))
    .map((t) => {
      const plan = planOf(t);
      const legs = (t.legs || []).length > 1
        ? t.legs.map((l, i) => `${i + 1}) ${l.price} (${l.weight}%)`).join(" ")
        : "";
      return [
        t.traded_at, t.symbol, strategiesOf(t).join(" ") || "전략 없음", t.position === "long" ? "롱" : "숏",
        RESULT_KO[t.result], t.pnl,
        t.entry_price ?? "", legs, t.tp_price ?? "", t.sl_price ?? "",
        plan ? plan.r.toFixed(2) : "",
        (t.tags || []).join(" "), t.memo || "",
        t.timeframe || "", (t.evidence || []).join(" "), evCount(t) ?? "",
        t.entry_time ? String(t.entry_time).slice(0, 5) : "", t.exit_time ? String(t.exit_time).slice(0, 5) : "",
        holdMinutes(t) ?? "", t.exit_type || "", t.emotion || "",
        realR(t) === null ? "" : realR(t).toFixed(2),
      ].map(cell).join(",");
    });

  const csv = "﻿" + [head.map(cell).join(","), ...body].join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `매매일지_${localDate()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  toast("CSV를 내보냈습니다");
});

/* ── 시작 ─────────────────────────────────── */
$("#verMsg").textContent = "v" + APP_VERSION;
try {
  const saved = localStorage.getItem("mj.notesShown");
  state.notesShown = saved === null ? window.innerWidth >= 1100 : saved === "1";
} catch { state.notesShown = window.innerWidth >= 1100; }
$("#currency").value = state.currency;
$("#unitHint").textContent = state.currency === "KRW" ? "(원)" : "(USDT)";
$("#acctUnit").textContent = state.currency === "KRW" ? "(원)" : "(USDT)";
resetForm();

const { data: { session } } = await supabase.auth.getSession();
session ? await showApp() : showAuth();

supabase.auth.onAuthStateChange((event, sess) => {
  if (event === "SIGNED_IN" && sess) showApp();
  if (event === "SIGNED_OUT") showAuth();
});
