import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { budgetProgress, BudgetMetric, includedSpendPercent } from "./budget";
import { buildEventsCsv } from "./csv";
import { summarizeModels } from "./modelBreakdown";
import { summarizeToday } from "./today";
import { UsageCategory, modelPool, usageCategory } from "./usageCategory";
import { UsageSnapshot } from "./models";
import { formatCents, formatEventCost, formatEventTime, formatPct, formatTokens, isZh, membershipLabel, shortenModel } from "./treeView";

type SectionId = "today" | "budget" | "trend" | "models" | "recent";
type SectionState = Partial<Record<SectionId, boolean>>;
const SECTION_IDS: readonly SectionId[] = ["today", "budget", "trend", "models", "recent"];
const SECTION_STATE_KEY = "cursorTokenUsage.panelSections";

export class UsagePanel {
  public static current: UsagePanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly getSnapshot: () => UsageSnapshot | null;
  private readonly getError: () => string | null;
  private sectionState: SectionState;
  private refreshing = false;

  static show(
    context: vscode.ExtensionContext,
    getSnapshot: () => UsageSnapshot | null,
    getError: () => string | null,
    onMessage: (command: string) => void,
    onClose?: () => void,
  ): UsagePanel {
    if (UsagePanel.current) {
      UsagePanel.current.refresh();
      UsagePanel.current.panel.reveal();
      return UsagePanel.current;
    }
    const panel = vscode.window.createWebviewPanel(
      "cursorTokenUsage",
      vscode.l10n.t("Cursor Token Usage"),
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    UsagePanel.current = new UsagePanel(panel, getSnapshot, getError, onMessage, onClose, context.globalState);
    context.subscriptions.push(panel);
    return UsagePanel.current;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    getSnapshot: () => UsageSnapshot | null,
    getError: () => string | null,
    onMessage: (command: string) => void,
    onClose?: () => void,
    private readonly sectionStorage?: Pick<vscode.Memento, "get" | "update">,
  ) {
    this.panel = panel;
    this.getSnapshot = getSnapshot;
    this.getError = getError;
    this.sectionState = sectionStorage?.get<SectionState>(SECTION_STATE_KEY, {}) || {};
    this.refresh();
    panel.webview.onDidReceiveMessage((msg: { command?: string; section?: string; open?: boolean } | null) => {
      if (!msg) return;
      if (msg.command === "ready") {
        this.setRefreshing(this.refreshing);
        return;
      }
      if (msg.command === "section") {
        const section = msg.section;
        if (section && SECTION_IDS.includes(section as SectionId) && typeof msg.open === "boolean") {
          this.sectionState = { ...this.sectionState, [section]: msg.open };
          void this.sectionStorage?.update(SECTION_STATE_KEY, this.sectionState).then(undefined, () => undefined);
        }
        return;
      }
      if (msg.command === "exportCsv") {
        void this.exportEvents();
        return;
      }
      if (msg.command) onMessage(msg.command);
    });
    panel.onDidDispose(() => {
      if (UsagePanel.current === this) UsagePanel.current = undefined;
      onClose?.();
    });
  }

  refresh(): void {
    this.panel.title = vscode.l10n.t("Cursor Token Usage");
    this.panel.webview.html = renderHtml(this.panel.webview, this.getSnapshot(), this.getError(), this.sectionState, this.refreshing);
  }

  setRefreshing(refreshing: boolean): void {
    this.refreshing = refreshing;
    void this.panel.webview.postMessage({ command: "refreshing", refreshing });
  }

  updateStatus(stale: boolean): void {
    void this.panel.webview.postMessage({ command: "status", stale, error: this.getError() });
  }

  private async exportEvents(): Promise<void> {
    const snapshot = this.getSnapshot();
    if (!snapshot || snapshot.events.length === 0) {
      void vscode.window.showInformationMessage(vscode.l10n.t("No usage events to export"));
      return;
    }
    const day = new Date().toISOString().slice(0, 10);
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), `cursor-token-usage-${day}.csv`)),
      filters: { CSV: ["csv"] },
      saveLabel: vscode.l10n.t("Export CSV"),
    });
    if (!uri) return;
    await vscode.workspace.fs.writeFile(uri, Buffer.from(`\uFEFF${buildEventsCsv(snapshot.events)}`, "utf8"));
    void vscode.window.showInformationMessage(vscode.l10n.t("Exported {0} usage events", snapshot.events.length));
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function barColor(pct: number): string {
  if (pct >= 100) return "var(--err)";
  if (pct >= 80) return "var(--warn)";
  if (pct >= 40) return "var(--mid)";
  return "var(--ok)";
}

function clampPct(pct: number): number {
  return Math.max(0, Math.min(100, pct));
}

function cycleStats(snapshot: UsageSnapshot): { requests: number; costText: string } {
  const rows = summarizeModels(snapshot);
  const requests = rows.reduce((sum, row) => sum + row.requests, 0);
  const hasSpend = rows.some((row) => row.spendCents !== null);
  const spendCents = rows.reduce((sum, row) => sum + (row.spendCents ?? 0), 0);
  return {
    requests,
    costText: hasSpend ? formatCents(spendCents) : vscode.l10n.t("Cost unavailable"),
  };
}

function meter(label: string, valueText: string, pct: number, unlimited = false): string {
  const width = unlimited ? 100 : clampPct(pct);
  const color = unlimited ? "var(--ok)" : barColor(pct);
  const pctLabel = formatPct(pct, unlimited);
  return `<div class="meter">
    <div class="meter-head"><span>${escapeHtml(label)}</span><strong>${escapeHtml(valueText)}</strong></div>
    <div class="track"><div class="fill" style="width:${width}%;background:${color}"></div></div>
    <div class="meter-pct" style="color:${color}">${escapeHtml(pctLabel)}</div>
  </div>`;
}

function usageFace(pct: number, unlimited: boolean): string {
  if (unlimited || pct < 40) return "(^_^)";
  if (pct < 80) return "(・_・)";
  if (pct < 100) return "(>_<)";
  return "(×_×)";
}

function usageFaceLabel(pct: number, unlimited: boolean): string {
  if (unlimited || pct < 40) return vscode.l10n.t("Included usage is comfortable");
  if (pct < 80) return vscode.l10n.t("Included usage is building up");
  if (pct < 100) return vscode.l10n.t("Included usage is running low");
  return vscode.l10n.t("An included pool is over 100%");
}

function ringArc(radius: number, pct: number, color: string, unlimited: boolean): string {
  const length = 2 * Math.PI * radius;
  const shown = unlimited ? 100 : clampPct(pct);
  const offset = length * (1 - shown / 100);
  return `<circle class="ring-fg" cx="64" cy="64" r="${radius}" stroke="${color}"
    stroke-dasharray="${length.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"></circle>`;
}

function faceCenter(pct: number | null, unlimited: boolean): string {
  const color = pct === null ? "var(--muted)" : unlimited ? "var(--ok)" : barColor(pct);
  const label = pct === null ? vscode.l10n.t("Allowance data is unavailable") : usageFaceLabel(pct, unlimited);
  return `<div class="ring-center"><span class="ring-face" style="color:${color}" tabindex="0" aria-label="${escapeHtml(label)}">${pct === null ? "(?)" : usageFace(pct, unlimited)}<span class="face-tip" role="tooltip">${escapeHtml(label)}</span></span></div>`;
}

function ring(snapshot: UsageSnapshot): string {
  const unlimited = snapshot.isUnlimited;
  const overall = snapshot.displayMode === "overall"
    && snapshot.overallUsedCents !== null
    && snapshot.overallLimitCents !== null
    && snapshot.overallLimitCents > 0;
  let graphic: string;
  let values: string;
  if (overall) {
    const pct = (snapshot.overallUsedCents! / snapshot.overallLimitCents!) * 100;
    const color = unlimited ? "var(--ok)" : barColor(pct);
    graphic = `<svg viewBox="0 0 128 128" class="ring" aria-hidden="true">
        <circle class="ring-bg" cx="64" cy="64" r="54"></circle>
        ${ringArc(54, pct, color, unlimited)}
      </svg>
      ${faceCenter(pct, unlimited)}`;
    values = `<p class="hero-main">${escapeHtml(formatCents(snapshot.overallUsedCents!))} / ${escapeHtml(formatCents(snapshot.overallLimitCents!))}</p>
      <p class="hero-sub">${escapeHtml(vscode.l10n.t("Used: {0}", formatPct(pct, unlimited)))}</p>`;
  } else {
    const cursorPct = snapshot.cursorModelsPercent;
    const otherPct = snapshot.otherModelsPercent;
    const cursorColor = unlimited ? "var(--ok)" : barColor(cursorPct ?? 0);
    const otherColor = unlimited ? "var(--ok)" : barColor(otherPct ?? 0);
    const known = [cursorPct, otherPct].filter((value): value is number => value !== null);
    // An absent pool must not imply that all allowances are comfortable.
    const facePct = known.length === 2 || known.some((value) => value >= 80) ? Math.max(...known) : null;
    graphic = `<svg viewBox="0 0 128 128" class="ring" aria-hidden="true">
        <circle class="ring-bg" cx="64" cy="64" r="54"></circle>
        <circle class="ring-bg ring-bg-inner" cx="64" cy="64" r="40"></circle>
        ${otherPct === null && !unlimited ? "" : ringArc(54, otherPct ?? 0, otherColor, unlimited)}
        ${cursorPct === null && !unlimited ? "" : ringArc(40, cursorPct ?? 0, cursorColor, unlimited)}
      </svg>
      ${faceCenter(unlimited ? 0 : facePct, unlimited)}`;
    const cursorLabel = `${vscode.l10n.t("Cursor Models")} · ${vscode.l10n.t("Inner ring")}`;
    const otherLabel = `${vscode.l10n.t("Other Models")} · ${vscode.l10n.t("Outer ring")}`;
    values = `<div class="pool-values">
      <span class="pool-value" tabindex="0" aria-label="${escapeHtml(`${cursorLabel}: ${formatPct(cursorPct, unlimited)}`)}">C ${escapeHtml(formatPct(cursorPct, unlimited))}<span class="face-tip" role="tooltip">${escapeHtml(cursorLabel)}</span></span>
      <span class="pool-value" tabindex="0" aria-label="${escapeHtml(`${otherLabel}: ${formatPct(otherPct, unlimited)}`)}"><span aria-hidden="true">· </span>O ${escapeHtml(formatPct(otherPct, unlimited))}<span class="face-tip" role="tooltip">${escapeHtml(otherLabel)}</span></span>
    </div>`;
  }
  return `<div class="hero">
    <div class="ring-wrap">
      ${graphic}
    </div>
    <div class="hero-copy">
      <h2>${escapeHtml(vscode.l10n.t("Included usage"))}</h2>
      ${values}
      ${countdown(snapshot.billingCycleEnd) ? `<p class="hero-sub">${escapeHtml(countdown(snapshot.billingCycleEnd))}</p>` : ""}
    </div>
  </div>`;
}

function countdown(endIso: string): string {
  const end = Date.parse(endIso);
  if (!Number.isFinite(end)) return "";
  const msLeft = Math.max(0, end - Date.now());
  const totalSeconds = Math.ceil(msLeft / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  let text: string;
  if (days > 0) text = vscode.l10n.t("{0}d {1}h", days, hours);
  else if (hours > 0) text = vscode.l10n.t("{0}h {1}m", hours, minutes);
  else text = vscode.l10n.t("{0}m {1}s", minutes, totalSeconds % 60);
  return vscode.l10n.t("Reset in: {0}", text);
}

function eventMs(ts: number): number {
  return ts > 0 && ts < 1e12 ? ts * 1000 : ts;
}

function dayKey(ts: number): string {
  const d = new Date(eventMs(ts));
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function isoDay(value: string): string {
  if (!value) return "";
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "";
  return dayKey(ms);
}

function trendRange(snapshot: UsageSnapshot, eventDays: string[]): { minDay: string; maxDay: string } {
  const today = dayKey(Date.now());
  const cycleStart = isoDay(snapshot.billingCycleStart);
  const cycleEnd = isoDay(snapshot.billingCycleEnd);
  const firstEvent = eventDays[0] || today;
  const lastEvent = eventDays[eventDays.length - 1] || today;
  const minDay = cycleStart || firstEvent;
  const maxDay = cycleEnd && cycleEnd < today ? cycleEnd : today;
  if (minDay <= maxDay) return { minDay, maxDay };
  return { minDay: firstEvent, maxDay: lastEvent };
}

function renderTrend(snapshot: UsageSnapshot): string {
  const points = snapshot.events
    .filter((e) => e.timestamp)
    .map((e) => ({
      day: dayKey(e.timestamp),
      model: e.model,
      onDemand: e.kind.includes("USAGE_BASED"),
      pool: modelPool(e.model),
      input: e.inputTokens,
      output: e.outputTokens,
      cache: e.cacheWriteTokens + e.cacheReadTokens,
      tokens: e.totalTokens,
      cents: e.totalCents ?? 0,
    }));
  const models = [...new Set(points.map((p) => p.model))].sort();
  const eventDays = [...new Set(points.map((p) => p.day))].sort();
  const { minDay, maxDay } = trendRange(snapshot, eventDays);
  const payload = JSON.stringify({ points, models, minDay, maxDay, complete: snapshot.eventsComplete }).replace(/</g, "\\u003c");
  const modelOpts = [`<option value="">${escapeHtml(vscode.l10n.t("All models"))}</option>`]
    .concat(models.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(shortenModel(m))}</option>`))
    .join("");
  const chartBody = `<p class="sr-only" id="trend-range">${escapeHtml(vscode.l10n.t("Detail range: {0} ~ {1} | Metric: {2}", minDay, maxDay, vscode.l10n.t("Tokens")))}</p>
    <div id="trend-chart" class="chart-wrap"><div id="chart-tip" class="chart-tip" hidden></div></div>
    <div class="model-legend" id="trend-legend"></div>
    <details class="daily-details"><summary>${escapeHtml(vscode.l10n.t("View daily data"))}</summary>
      <div class="table-scroll" role="region" aria-label="${escapeHtml(vscode.l10n.t("Daily usage data"))}" tabindex="0">
        <table><caption class="sr-only">${escapeHtml(vscode.l10n.t("Daily usage data"))}</caption><thead><tr>
          ${["Date", "Requests", "Tokens", "Input", "Output", "Cache", "Known event cost", "Data status"].map((label) => `<th scope="col">${escapeHtml(vscode.l10n.t(label))}</th>`).join("")}
        </tr></thead><tbody id="daily-data"></tbody></table>
      </div>
    </details>
    <script type="application/json" id="trend-data">${payload}</script>`;
  const tools = `
        <label><span class="sr-only">${escapeHtml(vscode.l10n.t("Usage"))}</span>
          <select id="trend-usage" class="pretty">
            <option value="all">${escapeHtml(vscode.l10n.t("All"))}</option>
            <option value="cursor">${escapeHtml(vscode.l10n.t("Cursor Models"))}</option>
            <option value="other">${escapeHtml(vscode.l10n.t("Other Models"))}</option>
          </select>
        </label>
        <label><span class="sr-only">${escapeHtml(vscode.l10n.t("Metric"))}</span>
          <select id="trend-metric" class="pretty">
            <option value="token">${escapeHtml(vscode.l10n.t("Tokens"))}</option>
            <option value="requests">${escapeHtml(vscode.l10n.t("Requests"))}</option>
            <option value="cost">${escapeHtml(vscode.l10n.t("Cost"))}</option>
          </select>
        </label>`;
  const body = `
    <div class="trend-filters">
      <label><span class="sr-only">${escapeHtml(vscode.l10n.t("From"))}</span> <input type="date" id="trend-from" min="${minDay}" max="${maxDay}" value="${minDay}"></label>
      <span class="date-separator" aria-hidden="true">–</span>
      <label><span class="sr-only">${escapeHtml(vscode.l10n.t("To"))}</span> <input type="date" id="trend-to" min="${minDay}" max="${maxDay}" value="${maxDay}"></label>
      <label><span class="sr-only">${escapeHtml(vscode.l10n.t("Model"))}</span> <select id="trend-model" class="pretty">${modelOpts}</select></label>
      <button type="button" id="trend-reset">${escapeHtml(vscode.l10n.t("Clear filters"))}</button>
    </div>
    <p id="filter-status" class="sr-only" role="status" aria-live="polite"></p>
    ${chartBody}
    <span hidden id="trend-i18n"
      data-token="${escapeHtml(vscode.l10n.t("Tokens"))}"
      data-requests="${escapeHtml(vscode.l10n.t("Requests"))}"
      data-wan="${isZh() ? "1" : "0"}"
      data-cost="${escapeHtml(vscode.l10n.t("Cost"))}"
      data-range="${escapeHtml(vscode.l10n.t("Detail range: {0} ~ {1} | Metric: {2}", "{0}", "{1}", "{2}"))}"
      data-nocost="${escapeHtml(vscode.l10n.t("API did not return cost"))}"
      data-empty="${escapeHtml(vscode.l10n.t("Not enough event data for a trend"))}"
      data-empty-cursor="${escapeHtml(vscode.l10n.t("No Cursor Models usage in this range"))}"
      data-empty-other="${escapeHtml(vscode.l10n.t("No Other Models usage in this range"))}"
      data-input="${escapeHtml(vscode.l10n.t("Input"))}"
      data-output="${escapeHtml(vscode.l10n.t("Output"))}"
      data-cache="${escapeHtml(vscode.l10n.t("Cache"))}"
      data-unknown="${escapeHtml(vscode.l10n.t("No fetched records; usage is unknown"))}"
      data-partial="${escapeHtml(vscode.l10n.t("Partial data"))}"
      data-complete="${escapeHtml(vscode.l10n.t("Complete data"))}"
      data-knowncost="${escapeHtml(vscode.l10n.t("Known event cost"))}"
      data-missingcosts="${escapeHtml(vscode.l10n.t("Cost missing for {0}", "{0}"))}"
      data-filter="${escapeHtml(vscode.l10n.t("Trend filter: {0}", "{0}"))}"
      data-unfiltered="${escapeHtml(vscode.l10n.t("All models and pools"))}"
      data-range-limit="${escapeHtml(vscode.l10n.t("Showing at most 400 days. Narrow the date range."))}"
      data-line="${escapeHtml(vscode.l10n.t("Trend line"))}"
      data-total="${escapeHtml(vscode.l10n.t("Total"))}"></span>`;
  return staticSection(
    vscode.l10n.t("Usage Trend"),
    vscode.l10n.t("Per-day usage over the selected range"),
    tools,
    body,
  );
}

function staticSection(title: string, sub: string, tools: string, body: string, titleId = ""): string {
  return `<section class="panel-block">
    <div class="block-head">
      <div>
        <h2${titleId ? ` id="${titleId}"` : ""}>${escapeHtml(title)}</h2>
        ${sub ? `<p class="hint">${escapeHtml(sub)}</p>` : ""}
      </div>
      ${tools ? `<div class="block-tools">${tools}</div>` : ""}
    </div>
    ${body}
  </section>`;
}

function collapsibleSection(
  id: SectionId,
  title: string,
  summary: string,
  body: string,
  open: boolean,
  color = "var(--muted)",
  tools = "",
  sub = "",
  titleId = "",
): string {
  return `<details class="collapsible" data-section="${id}"${open ? " open" : ""}>
    <summary>
      <span class="fold-copy">
        <span class="section-title"${titleId ? ` id="${titleId}"` : ""}>${escapeHtml(title)}</span>
        ${sub ? `<span class="fold-sub">${escapeHtml(sub)}</span>` : ""}
      </span>
      ${summary ? `<span class="section-summary" style="color:${color}">${escapeHtml(summary)}</span>` : ""}
      ${tools ? `<span class="fold-tools" data-no-toggle>${tools}</span>` : ""}
    </summary>
    <div class="collapsible-body">${body}</div>
  </details>`;
}

function renderToday(snapshot: UsageSnapshot, open: boolean): string {
  const today = summarizeToday(snapshot);
  const amount = today.reportedCents === null
    ? vscode.l10n.t("Cost unavailable")
    : today.reportedCents === 0
      ? vscode.l10n.t("API did not return a cost")
      : formatCents(today.reportedCents);
  const scope = today.historyComplete ? vscode.l10n.t("Loaded history for today") : vscode.l10n.t("Partial history: totals include available events only");
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rows = today.models.slice(0, 3).map(row => `<div class="meter-head"><span>${escapeHtml(shortenModel(row.model))}</span><strong>${escapeHtml(formatTokens(row.tokens))}</strong></div>`).join("");
  const partial = !today.historyComplete || today.missingCosts > 0;
  const summary = `${amount} · ${vscode.l10n.t("{0} tokens", formatTokens(today.tokens))}${partial ? ` · ${vscode.l10n.t("Partial data")}` : ""}`;
  return collapsibleSection("today", vscode.l10n.t("Today"), summary, `
    <div class="daily-stats">
      <div class="stat-pill">${escapeHtml(vscode.l10n.t("Reported cost"))}<strong>${escapeHtml(amount)}</strong></div>
      <div class="stat-pill">${escapeHtml(vscode.l10n.t("Tokens"))}<strong>${escapeHtml(formatTokens(today.tokens))}</strong></div>
      <div class="stat-pill">${escapeHtml(vscode.l10n.t("Requests"))}<strong>${today.requests}</strong></div>
    </div>
    <p class="hint" title="${escapeHtml(scope)}">${escapeHtml(zone)}</p>
    ${today.missingCosts ? `<p class="hint">${escapeHtml(vscode.l10n.t("Cost is missing for {0} request(s); only known amounts are shown.", today.missingCosts))}</p>` : ""}
    ${rows ? `<h2>${escapeHtml(vscode.l10n.t("Top models today"))}</h2>${rows}` : ""}
  `, open, partial ? "var(--warn)" : "var(--muted)");
}

function finitePoolPct(value: number | null, unlimited: boolean): number | null {
  if (unlimited || typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function renderBudget(snapshot: UsageSnapshot, open: boolean): string {
  const config = vscode.workspace.getConfiguration("cursorTokenUsage");
  const progress = budgetProgress(snapshot, config.get("budgetAmount", 0), config.get<BudgetMetric>("budgetMetric", "onDemand"));
  const title = vscode.l10n.t("Allowance alerts");
  const cursorPct = finitePoolPct(snapshot.cursorModelsPercent, snapshot.isUnlimited);
  const otherPct = finitePoolPct(snapshot.otherModelsPercent, snapshot.isUnlimited);
  const includedPct = cursorPct === null && otherPct === null
    ? finitePoolPct(includedSpendPercent(snapshot), false)
    : null;
  const pools = [
    cursorPct === null ? "" : meter(vscode.l10n.t("Cursor Models"), formatPct(cursorPct, false), cursorPct),
    otherPct === null ? "" : meter(vscode.l10n.t("Other Models"), formatPct(otherPct, false), otherPct),
    includedPct === null ? "" : meter(vscode.l10n.t("Included usage"), formatPct(includedPct, false), includedPct),
  ].filter(Boolean);
  const enabled = config.get("alertEnabled", true);
  const paused = enabled ? "" : ` · ${vscode.l10n.t("Alerts paused")}`;
  const hint = enabled
    ? vscode.l10n.t(cursorPct !== null || otherPct !== null
      ? "Cursor Models and Other Models alert at 50%, 80% and 100%. Reached levels are remembered across reloads."
      : includedPct !== null
        ? "Included usage alerts at 50%, 80% and 100%. Reached levels are remembered across reloads."
        : "Alerts at 50%, 80% and 100%; reached levels are remembered across reloads.")
    : vscode.l10n.t("Usage alerts are disabled; amount alerts are paused.");
  if (!pools.length && !progress) return collapsibleSection("budget", title, vscode.l10n.t("Not configured"),
    `<p class="hint">${escapeHtml(vscode.l10n.t("No dollar alert configured. Use Configure Amount Alert to set an amount."))}</p>`, open);
  const label = progress?.metric === "included" ? vscode.l10n.t("Included usage") : vscode.l10n.t("On-Demand");
  if (!pools.length && progress && progress.percent === null) {
    const summary = `${label} · ${vscode.l10n.t("Usage unavailable")}${paused}`;
    const content = `<p>${escapeHtml(label)} · ${escapeHtml(vscode.l10n.t("Amount alert: {0}. Selected usage amount is unavailable.", formatCents(progress.budgetCents)))}</p>`;
    return collapsibleSection("budget", title, summary, `${content}<p class="hint">${escapeHtml(hint)}</p>`, open);
  }
  const dollar = progress && progress.percent !== null
    ? meter(label, `${formatCents(progress.usedCents!)} / ${formatCents(progress.budgetCents)}`, progress.percent)
    : "";
  const summary = [
    cursorPct === null ? "" : `${vscode.l10n.t("Cursor Models")} ${formatPct(cursorPct, false)}`,
    otherPct === null ? "" : `${vscode.l10n.t("Other Models")} ${formatPct(otherPct, false)}`,
    includedPct === null ? "" : `${vscode.l10n.t("Included usage")} ${formatPct(includedPct, false)}`,
    progress && progress.percent !== null
      ? `${label} ${formatCents(progress.usedCents!)} / ${formatCents(progress.budgetCents)} · ${formatPct(progress.percent, false)}`
      : "",
  ].filter(Boolean).join(" · ") + paused;
  const hot = Math.max(cursorPct ?? 0, otherPct ?? 0, includedPct ?? 0, progress?.percent ?? 0);
  return collapsibleSection("budget", title, summary, `${pools.join("")}${dollar}<p class="hint">${escapeHtml(hint)}</p>`, open,
    hot >= 80 ? barColor(hot) : "var(--muted)");
}

function categoryLabel(category: UsageCategory): string {
  if (category === "automation") return vscode.l10n.t("Automation");
  if (category === "other") return vscode.l10n.t("Other");
  return vscode.l10n.t("Models");
}

function recentCategoryOptions(snapshot: UsageSnapshot): string {
  const present = new Set(snapshot.events.map((event) => usageCategory(event.model)));
  return (["model", "automation", "other"] as const)
    .filter((category) => present.has(category))
    .map((category) => `<option value="${category}">${escapeHtml(categoryLabel(category))}</option>`)
    .join("");
}

interface ModelViewRow {
  model: string;
  short: string;
  tokens: number;
  tokenText: string;
  inputText: string;
  outputText: string;
  cacheText: string;
  requests: number;
  included: number;
  onDemand: number;
  spendCents: number | null;
  costText: string;
  costMissing: boolean;
  missingCosts: number;
  partial: boolean;
}

function modelViewRows(snapshot: UsageSnapshot): ModelViewRow[] {
  const aggs = new Map(snapshot.aggregations.map((row) => [row.model, row]));
  const breakdown = new Map(summarizeModels(snapshot).map((row) => [row.model, row]));
  const counts = new Map<string, { included: number; onDemand: number; missingCosts: number; input: number; output: number; cache: number }>();
  for (const event of snapshot.events) {
    const row = counts.get(event.model) ?? { included: 0, onDemand: 0, missingCosts: 0, input: 0, output: 0, cache: 0 };
    if (event.kind.includes("USAGE_BASED")) row.onDemand += 1;
    else row.included += 1;
    if (event.totalCents === null || event.totalCents === 0) row.missingCosts += 1;
    row.input += event.inputTokens;
    row.output += event.outputTokens;
    row.cache += event.cacheWriteTokens + event.cacheReadTokens;
    counts.set(event.model, row);
  }
  const names = new Set<string>([...aggs.keys(), ...breakdown.keys()]);
  return [...names].map((model) => {
    const agg = aggs.get(model);
    const info = breakdown.get(model);
    const extra = counts.get(model);
    const tokens = agg?.totalTokens ?? info?.tokens ?? 0;
    const spend = info?.spendCents ?? null;
    return {
      model,
      short: shortenModel(model),
      tokens,
      tokenText: formatTokens(tokens),
      inputText: formatTokens(agg?.inputTokens ?? extra?.input ?? 0),
      outputText: formatTokens(agg?.outputTokens ?? extra?.output ?? 0),
      cacheText: formatTokens(agg ? agg.cacheWriteTokens + agg.cacheReadTokens : extra?.cache ?? 0),
      requests: info?.requests ?? 0,
      included: extra?.included ?? 0,
      onDemand: extra?.onDemand ?? 0,
      spendCents: spend,
      costText: formatEventCost(spend),
      costMissing: spend == null,
      missingCosts: extra?.missingCosts ?? 0,
      partial: !snapshot.eventsComplete,
    };
  });
}

function modelTip(row: ModelViewRow, metric: "token" | "requests" | "cost"): string {
  const head = `<strong>${escapeHtml(row.model)}</strong>`;
  const partial = row.partial ? `<span class="missing">${escapeHtml(vscode.l10n.t("Partial data"))}</span>` : "";
  if (metric === "requests") {
    return `${head}<span>${escapeHtml(vscode.l10n.t("Requests"))} ${row.requests}</span><span>${escapeHtml(vscode.l10n.t("Included"))} ${row.included}</span><span>${escapeHtml(vscode.l10n.t("On-Demand"))} ${row.onDemand}</span>${partial}`;
  }
  if (metric === "cost") {
    const gap = !row.costMissing && row.missingCosts > 0
      ? `<span class="missing">${escapeHtml(vscode.l10n.t("Cost missing for {0}", row.missingCosts))}</span>`
      : "";
    return `${head}<span${row.costMissing ? ` class="missing"` : ""}>${escapeHtml(vscode.l10n.t("Cost"))} ${escapeHtml(row.costText)}</span>${gap}${partial}`;
  }
  return `${head}<span>${escapeHtml(vscode.l10n.t("Input"))} ${escapeHtml(row.inputText)}</span><span>${escapeHtml(vscode.l10n.t("Output"))} ${escapeHtml(row.outputText)}</span><span>${escapeHtml(vscode.l10n.t("Cache"))} ${escapeHtml(row.cacheText)}</span>${partial}`;
}

function renderModelBars(rows: ModelViewRow[], metric: "token" | "requests" | "cost"): string {
  const valueOf = (row: ModelViewRow) => metric === "requests" ? row.requests : metric === "cost" ? (row.spendCents ?? 0) : row.tokens;
  const total = rows.reduce((sum, row) => sum + valueOf(row), 0) || 1;
  const ranked = rows.slice().sort((a, b) => {
    if (metric === "cost" && a.costMissing !== b.costMissing) return a.costMissing ? 1 : -1;
    return valueOf(b) - valueOf(a) || a.model.localeCompare(b.model);
  }).slice(0, 12);
  const shareLabel = metric === "requests" ? "{0} of requests" : metric === "cost" ? "{0} of cost" : "{0} of total";
  return ranked.map((row, index) => {
    const value = metric === "requests" ? row.requests : metric === "cost" ? (row.spendCents ?? 0) : row.tokens;
    const share = (value / total) * 100;
    const main = metric === "requests" ? String(row.requests) : metric === "cost" ? row.costText : row.tokenText;
    return `<div class="row">
        <button type="button" class="model-button" data-filter-model="${escapeHtml(row.model)}" aria-label="${escapeHtml(vscode.l10n.t("Filter trend by {0}", row.model))}" aria-describedby="model-tip-${index}">${escapeHtml(row.short)}</button>
        <div class="mini-track"><div class="fill" style="width:${clampPct(share)}%"></div></div>
        <span class="num${metric === "cost" && row.costMissing ? " missing" : ""}">${escapeHtml(main)}<small>${metric === "cost" && row.costMissing ? "—" : escapeHtml(vscode.l10n.t(shareLabel, `${Math.round(share)}%`))}</small></span>
        <span class="row-tip" id="model-tip-${index}" role="tooltip">${modelTip(row, metric)}</span>
      </div>`;
  }).join("");
}

function recentPayload(snapshot: UsageSnapshot, limit: number): string {
  const rows = snapshot.events.map((event) => ({
    time: formatEventTime(event.timestamp),
    model: event.model,
    short: shortenModel(event.model),
    onDemand: event.kind.includes("USAGE_BASED"),
    tokens: formatTokens(event.totalTokens),
    cost: formatEventCost(event.totalCents),
    costMissing: event.totalCents === null || event.totalCents === 0,
    category: usageCategory(event.model),
  }));
  return JSON.stringify({
    limit,
    title: vscode.l10n.t("Recent Usage ({0} entries)", "{0}"),
    included: vscode.l10n.t("Included"),
    onDemand: vscode.l10n.t("On-Demand"),
    filterTrend: vscode.l10n.t("Filter trend by {0}", "{0}"),
    empty: vscode.l10n.t("No data"),
    rows,
  }).replace(/</g, "\\u003c");
}

function renderHtml(webview: vscode.Webview, snapshot: UsageSnapshot | null, error: string | null, sections: SectionState, refreshing = false): string {
  const nonce = String(Date.now());
  const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
  const actions = `
    <div class="actions">
      <button id="refresh-button" class="primary" data-cmd="refresh" data-label="${escapeHtml(vscode.l10n.t("Refresh"))}" data-loading="${escapeHtml(vscode.l10n.t("Refreshing..."))}" aria-busy="${refreshing}" ${refreshing ? "disabled" : ""}>${escapeHtml(vscode.l10n.t(refreshing ? "Refreshing..." : "Refresh"))}</button>
      <details class="settings-menu"><summary>${escapeHtml(vscode.l10n.t("Settings"))}</summary><div class="settings-actions">
        <div class="settings-group">
          <button type="button" data-cmd="token">${escapeHtml(vscode.l10n.t("Set Session Token"))}</button>
          <button type="button" data-cmd="align">${escapeHtml(vscode.l10n.t("Status bar side"))}</button>
        </div>
        <div class="settings-group">
          <button type="button" data-cmd="alerts">${escapeHtml(vscode.l10n.t("Configure Usage Alerts"))}</button>
          <button type="button" data-cmd="budget">${escapeHtml(vscode.l10n.t("Configure Amount Alert"))}</button>
        </div>
        <div class="settings-group">
          <button type="button" data-cmd="diagnostics">${escapeHtml(vscode.l10n.t("Connection diagnostics"))}</button>
        </div>
      </div></details>
      <span id="refresh-status" class="refresh-status" role="status" aria-live="polite" title="${escapeHtml(snapshot ? vscode.l10n.t("Panel data fetched at {0}", snapshot.timestamp.toLocaleString()) : "")}">${escapeHtml(refreshing ? vscode.l10n.t("Refreshing...") : snapshot ? vscode.l10n.t("Updated {0}", snapshot.timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })) : vscode.l10n.t("Loading..."))}</span>
    </div>`;

  let body: string;
  if (!snapshot) {
    const needToken = !!error && /session token/i.test(error);
    body = `<div class="empty-box">
      <h1>${escapeHtml(vscode.l10n.t("Cursor Token Usage"))}</h1>
      <p class="empty" role="status">${escapeHtml(error || vscode.l10n.t("Loading..."))}</p>
      ${needToken ? `<p class="empty">${escapeHtml(vscode.l10n.t("Need a Session Token to load usage"))}</p>` : ""}
      ${needToken ? `<button class="primary" data-cmd="token">${escapeHtml(vscode.l10n.t("Set Session Token"))}</button>` : ""}
    </div>${actions}`;
  } else {
    const modelRows = modelViewRows(snapshot);
    const modelBars = renderModelBars(modelRows, "token");
    const modelPayload = JSON.stringify({
      ofTotal: vscode.l10n.t("{0} of total", "{0}"),
      ofRequests: vscode.l10n.t("{0} of requests", "{0}"),
      ofCost: vscode.l10n.t("{0} of cost", "{0}"),
      input: vscode.l10n.t("Input"),
      output: vscode.l10n.t("Output"),
      cache: vscode.l10n.t("Cache"),
      requests: vscode.l10n.t("Requests"),
      included: vscode.l10n.t("Included"),
      onDemand: vscode.l10n.t("On-Demand"),
      cost: vscode.l10n.t("Cost"),
      missingCosts: vscode.l10n.t("Cost missing for {0}", "{0}"),
      partial: vscode.l10n.t("Partial data"),
      filterTrend: vscode.l10n.t("Filter trend by {0}", "{0}"),
      totals: {
        tokens: Math.max(1, modelRows.reduce((sum, row) => sum + row.tokens, 0)),
        requests: Math.max(1, modelRows.reduce((sum, row) => sum + row.requests, 0)),
        spend: Math.max(1, modelRows.reduce((sum, row) => sum + (row.spendCents ?? 0), 0)),
      },
      rows: modelRows,
    }).replace(/</g, "\\u003c");

    const displayCount = vscode.workspace.getConfiguration("cursorTokenUsage").get<number>("displayCount", 5);
    const visibleEvents = snapshot.events.slice(0, displayCount);
    const events = visibleEvents.map((e) => {
      const onDemand = e.kind.includes("USAGE_BASED");
      const badge = onDemand ? vscode.l10n.t("On-Demand") : vscode.l10n.t("Included");
      const costMissing = e.totalCents === null || e.totalCents === 0;
      const cost = formatEventCost(e.totalCents);
      return `<tr data-category="${usageCategory(e.model)}">
        <td>${escapeHtml(formatEventTime(e.timestamp))}</td>
        <td><button type="button" class="model-button" data-filter-model="${escapeHtml(e.model)}" aria-label="${escapeHtml(vscode.l10n.t("Filter trend by {0}", e.model))}">${escapeHtml(shortenModel(e.model))}</button></td>
        <td><span class="badge ${onDemand ? "od" : "inc"}">${badge}</span></td>
        <td class="num">${escapeHtml(formatTokens(e.totalTokens))}</td>
        <td class="num${costMissing ? " missing" : ""}">${escapeHtml(cost)}</td>
      </tr>`;
    }).join("");

    const cycle = cycleStats(snapshot);
    const cycleStart = isoDay(snapshot.billingCycleStart);
    const cycleEnd = isoDay(snapshot.billingCycleEnd);
    const cycleLabel = cycleStart && cycleEnd && cycleStart <= cycleEnd
      ? vscode.l10n.t("Cycle: {0} – {1}", cycleStart, cycleEnd)
      : "";
    body = `
      <header>
        <div>
          <h1>${escapeHtml(vscode.l10n.t("Cursor Token Usage"))}</h1>
          <p class="sub">
            <span class="chip">${escapeHtml(membershipLabel(snapshot.membershipType))}</span>
            ${escapeHtml(cycleLabel)}
          </p>
        </div>
        <div class="header-stats" tabindex="0" title="${escapeHtml(vscode.l10n.t("Cycle overview; unaffected by trend filters. Requests and cost use fetched events; tokens prefer model totals. Event cost is not the final bill."))}">
          <div class="stat-pill">${escapeHtml(vscode.l10n.t("Requests"))}<strong>${cycle.requests}</strong></div>
          <div class="stat-pill" title="${escapeHtml(vscode.l10n.t("Cost missing for {0}", snapshot.events.filter((event) => event.totalCents === null || event.totalCents === 0).length))}">${escapeHtml(vscode.l10n.t("Known cost"))}<strong>${escapeHtml(cycle.costText)}</strong></div>
          <div class="stat-pill">${escapeHtml(vscode.l10n.t("Cycle tokens"))}<strong>${escapeHtml(formatTokens(snapshot.totalTokens))}</strong></div>
        </div>
      </header>
      ${ring(snapshot)}
      ${actions}
      ${renderToday(snapshot, sections.today === true)}
      ${renderBudget(snapshot, sections.budget === true)}
      ${!snapshot.eventsComplete ? `<p class="stale-banner">${escapeHtml(vscode.l10n.t("Usage history is incomplete. Refresh to retry."))}</p>` : ""}
      ${renderTrend(snapshot)}
      ${staticSection(
        vscode.l10n.t("Model usage"),
        modelBars ? vscode.l10n.t("Click a model row to filter the trend") : "",
        modelBars ? `<label><span class="sr-only">${escapeHtml(vscode.l10n.t("Metric"))}</span>
          <select id="model-metric" class="pretty">
            <option value="token">${escapeHtml(vscode.l10n.t("Tokens"))}</option>
            <option value="requests">${escapeHtml(vscode.l10n.t("Requests"))}</option>
            <option value="cost">${escapeHtml(vscode.l10n.t("Cost"))}</option>
          </select>
        </label>` : "",
        modelBars
          ? `<div id="model-list">${modelBars}</div><script type="application/json" id="model-data">${modelPayload}</script>`
          : `<p class="empty">${escapeHtml(vscode.l10n.t("No data"))}</p>`,
      )}
      ${staticSection(
        vscode.l10n.t("Recent Usage ({0} entries)", visibleEvents.length),
        "",
        `<label class="recent-filter"><span class="sr-only">${escapeHtml(vscode.l10n.t("Category"))}</span>
              <select id="recent-category">
                <option value="all" selected>${escapeHtml(vscode.l10n.t("All"))}</option>
                ${recentCategoryOptions(snapshot)}
              </select>
            </label>
            <button type="button" data-cmd="exportCsv">${escapeHtml(vscode.l10n.t("Export CSV"))}</button>`,
        `<div class="table-scroll" role="region" aria-label="${escapeHtml(vscode.l10n.t("Recent usage data"))}" tabindex="0"><table id="events-table"><thead><tr><th>${escapeHtml(vscode.l10n.t("Time"))}</th><th>${escapeHtml(vscode.l10n.t("Model"))}</th><th>${escapeHtml(vscode.l10n.t("Kind"))}</th><th>${escapeHtml(vscode.l10n.t("Tokens"))}</th><th>${escapeHtml(vscode.l10n.t("Cost"))}</th></tr></thead><tbody>${events || `<tr><td colspan="5" class="empty">${escapeHtml(vscode.l10n.t("No data"))}</td></tr>`}</tbody></table></div>
        <script type="application/json" id="recent-data">${recentPayload(snapshot, displayCount)}</script>`,
        "recent-title",
      )}`;
  }

  return `<!DOCTYPE html>
<html lang="${escapeHtml(vscode.env.language || "en")}">
<head>
<meta charset="UTF-8"/>
<meta http-equiv="Content-Security-Policy" content="${csp}"/>
<style>
:root {
  --bg: var(--vscode-editor-background);
  --card: var(--vscode-sideBar-background, var(--vscode-editorWidget-background));
  --line: var(--vscode-panel-border, var(--vscode-widget-border, transparent));
  --text: var(--vscode-foreground);
  --muted: var(--vscode-descriptionForeground);
  --ok: var(--vscode-charts-green, #89d185);
  --mid: var(--vscode-charts-yellow, #e2c08d);
  --warn: var(--vscode-charts-orange, #d18616);
  --err: var(--vscode-errorForeground, #f85149);
  --accent: var(--vscode-textLink-foreground);
  --hover: var(--vscode-list-hoverBackground);
  --in: var(--vscode-charts-blue, #4da3ff);
  --out: var(--vscode-charts-green, #89d185);
  --cache: var(--vscode-charts-orange, #d18616);
  --linec: var(--vscode-charts-purple, #b180d7);
  --costc: var(--vscode-charts-blue, #4da3ff);
  --reqc: var(--vscode-charts-yellow, #e2c08d);
  --track: color-mix(in srgb, var(--text) 12%, transparent);
}
html, body {
  margin: 0; padding: 0;
  background: var(--bg);
  color: var(--text);
  font: var(--vscode-font-size, 13px)/1.5 var(--vscode-font-family, system-ui, sans-serif);
  color-scheme: dark;
}
body.vscode-light, body.vscode-high-contrast-light { color-scheme: light; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
:focus-visible { outline: 2px solid var(--vscode-focusBorder, var(--accent)); outline-offset: 3px; }
::selection { background: var(--vscode-editor-selectionBackground); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.wrap { max-width: 1000px; margin: 0 auto; padding: 20px 18px 36px; }
header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.header-stats { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; min-width: 0; }
header h1 { margin: 0; font-size: 20px; letter-spacing: .01em; }
.sub { margin: 6px 0 0; color: var(--muted); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.chip {
  display: inline-block; padding: 1px 8px; border-radius: 99px;
  background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
  font-size: 12px; text-transform: uppercase; letter-spacing: .04em;
}
.daily-stats { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 12px; }
.stat-pill { padding: 4px 12px; color: var(--muted); min-width: 110px; overflow-wrap: anywhere; }
.header-stats .stat-pill { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 8px 12px; min-width: 124px; }
.stat-pill strong { display: block; color: var(--text); font-size: 18px; font-variant-numeric: tabular-nums; }

.hero {
  display: flex; flex-wrap: wrap; gap: 20px; align-items: center; margin: 18px 0 8px;
  background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 16px 18px;
}
.ring-wrap { position: relative; width: 128px; height: 128px; flex: 0 0 128px; }
.ring { width: 128px; height: 128px; transform: rotate(-90deg); pointer-events: none; }
.ring-bg { fill: none; stroke: var(--line); stroke-width: 10; }
.ring-bg-inner { stroke-width: 8; }
.ring-fg { fill: none; stroke-width: 10; stroke-linecap: round; transition: stroke-dashoffset .2s ease-out; }
.ring-fg[r="40"] { stroke-width: 8; }
.ring-center { position: absolute; inset: 0; z-index: 1; display: flex; align-items: center; justify-content: center; font-size: 26px; font-weight: 700; pointer-events: none; }
.ring-face { position: relative; pointer-events: auto; font-size: 16px; font-weight: 500; letter-spacing: 0; white-space: nowrap; cursor: default; }
.face-tip {
  display: none; position: absolute; left: 50%; bottom: calc(100% + 8px); transform: translateX(-50%);
  z-index: 20; pointer-events: none; white-space: nowrap;
  background: var(--vscode-editorHoverWidget-background, var(--card));
  color: var(--vscode-editorHoverWidget-foreground, var(--text));
  border: 1px solid var(--vscode-editorHoverWidget-border, var(--line));
  border-radius: 6px; padding: 6px 10px; font-size: 12px; font-weight: 500; letter-spacing: 0;
  box-shadow: 0 6px 18px color-mix(in srgb, #000 18%, transparent);
}
.ring-face:hover .face-tip, .ring-face:focus-visible .face-tip { display: block; }
.hero-copy { flex: 1; min-width: 0; }
.hero-copy h2 { margin-bottom: 8px; color: var(--muted); font-weight: 500; }
.pool-values { display: flex; flex-wrap: wrap; gap: 0 .35em; margin: 4px 0; font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; }
.pool-value { position: relative; white-space: nowrap; cursor: default; }
.pool-value .face-tip { left: 0; transform: none; }
.pool-value:hover .face-tip, .pool-value:focus-visible .face-tip { display: block; }
.block-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 10px; flex-wrap: wrap; }
.block-head h2 { margin: 0; }
.block-head .hint { margin: 2px 0 0; }
.block-tools { margin-left: auto; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; justify-content: flex-end; }
.hero-main { font-size: 22px; font-weight: 700; margin: 4px 0; font-variant-numeric: tabular-nums; }
.hero-sub { color: var(--muted); margin: 8px 0 0; font-size: 12px; }
.actions { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; margin: 16px 0; }
button {
  background: transparent;
  color: var(--text);
  border: 1px solid color-mix(in srgb, var(--text) 14%, transparent);
  border-radius: 6px; padding: 4px 10px; cursor: pointer;
  font: inherit; font-size: 12px; font-weight: 500;
}
button:hover { background: color-mix(in srgb, var(--text) 6%, transparent); }
button:disabled { cursor: wait; opacity: .65; }
button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: transparent; }
button.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
.settings-menu { min-width: 0; position: relative; }
.refresh-status { margin-left: auto; align-self: center; color: var(--muted); font-size: 12px; }
.actions > button, .settings-menu > summary { min-height: 30px; padding: 5px 12px; font-size: 12px; line-height: 18px; }
.settings-menu > summary {
  display: flex; align-items: center; gap: 10px; width: fit-content; list-style: none;
  border: 1px solid var(--line); border-radius: 6px; font-weight: 500; cursor: pointer;
}
.settings-menu > summary::-webkit-details-marker { display: none; }
.settings-menu > summary::marker { content: ""; }
.settings-menu > summary::after {
  content: ""; width: 6px; height: 6px; margin-top: -3px; color: var(--muted);
  border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor;
  transform: rotate(45deg); transition: transform .15s ease-out;
}
.settings-menu[open] > summary::after { transform: translateY(3px) rotate(225deg); }
.settings-menu > summary:hover, .settings-menu[open] > summary { background: var(--hover); }
.settings-actions {
  position: absolute; left: 0; top: calc(100% + 6px); z-index: 30;
  width: 208px; max-width: calc(100vw - 100px); padding: 4px;
  background: var(--vscode-menu-background, var(--vscode-editorWidget-background, var(--bg)));
  color: var(--vscode-menu-foreground, var(--text));
  border: 1px solid var(--vscode-menu-border, var(--line)); border-radius: 8px;
}
.settings-group { display: grid; gap: 2px; }
.settings-group + .settings-group { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--vscode-menu-separatorBackground, var(--line)); }
.settings-actions button { min-height: 30px; padding: 6px 10px; border: 0; border-radius: 4px; color: inherit; text-align: left; line-height: 18px; }
.settings-actions button:hover, .settings-actions button:focus-visible { background: var(--vscode-menu-selectionBackground, var(--hover)); color: var(--vscode-menu-selectionForeground, var(--text)); }
.settings-actions button:focus-visible { outline-offset: -2px; }
.daily-details { margin-top: 16px; padding-top: 8px; border-top: 1px solid var(--line); }
.daily-details > summary {
  display: flex; align-items: center; gap: 8px; width: fit-content; max-width: 100%;
  margin-left: -8px; padding: 6px 8px; border-radius: 4px; list-style: none;
  color: var(--muted); font-size: 12px; font-weight: 500; cursor: pointer;
}
.daily-details > summary::-webkit-details-marker { display: none; }
.daily-details > summary::marker { content: ""; }
.daily-details > summary::before {
  content: ""; width: 6px; height: 6px; flex: 0 0 6px; margin-right: 2px;
  border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor;
  transform: rotate(-45deg); transition: transform .15s ease-out;
}
.daily-details[open] > summary::before { transform: rotate(45deg); }
.daily-details > summary:hover { color: var(--text); background: var(--hover); }
.daily-details[open] > summary { color: var(--text); }
.table-scroll { max-width: 100%; overflow-x: auto; margin-top: 8px; }
.table-scroll table { min-width: 450px; }
.daily-details table { min-width: 760px; }
.model-button { color: var(--accent); border: 0; padding: 2px 0; text-align: left; max-width: 100%; overflow-wrap: anywhere; background: transparent; }
.model-button:hover { text-decoration: underline; }
.row .model-button { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
.row:focus-within { background: var(--hover); }
.section-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.section-head h2 { margin-bottom: 0; }
.section-actions { display: flex; align-items: center; gap: 8px; }
.recent-filter { color: var(--muted); font-size: 12px; display: flex; gap: 6px; align-items: center; }
td.name { text-align: left; }
section, .collapsible { background: var(--card); border: 1px solid color-mix(in srgb, var(--text) 12%, transparent); border-radius: 8px; padding: 14px 16px; margin: 12px 0; }
.collapsible { padding: 0; }
.collapsible > summary { display: flex; align-items: center; gap: 10px; padding: 12px 16px; cursor: pointer; list-style: none; border-radius: 8px; }
.collapsible > summary::-webkit-details-marker { display: none; }
.collapsible > summary::marker { content: ""; }
.collapsible > summary::before { content: "›"; flex: 0 0 auto; font-size: 16px; line-height: 1; color: var(--muted); transition: transform .15s; }
.collapsible[open] > summary::before { transform: rotate(90deg); }
.collapsible > summary:hover { background: var(--hover); }
.collapsible > summary:focus-visible { outline: 2px solid var(--vscode-focusBorder, var(--accent)); outline-offset: -2px; }
.fold-copy { display: flex; flex-direction: column; min-width: 0; gap: 1px; }
.section-title { font-weight: 600; font-size: 13px; }
.fold-sub { color: var(--muted); font-size: 12px; font-weight: 400; }
.section-summary { margin-left: auto; text-align: right; font-size: 12px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.fold-tools { margin-left: auto; display: flex; align-items: center; justify-content: flex-end; gap: 12px; flex-wrap: wrap; }
.section-summary + .fold-tools { margin-left: 12px; }
.collapsible-body { padding: 4px 16px 14px; }
@media (max-width: 540px) {
  header { flex-direction: column; }
  .header-stats { width: 100%; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  .header-stats .stat-pill { min-width: 0; padding: 8px; }
  .header-stats .stat-pill strong { font-size: 14px; }
  .hero { gap: 12px; padding: 14px; }
  .ring-wrap, .ring { width: 100px; height: 100px; }
  .ring-wrap { flex-basis: 100px; }
  .hero-copy { flex: 1; }
  .pool-values { font-size: 20px; }
  .wrap { padding: 14px 10px 24px; }
  .collapsible > summary { flex-wrap: wrap; gap: 6px 10px; }
  .section-summary, .fold-tools { flex-basis: 100%; margin-left: 18px; text-align: left; justify-content: flex-start; }
  .block-tools { flex-basis: 100%; margin-left: 0; justify-content: flex-start; }
  .trend-filters { width: 100%; }
  #trend-model { max-width: 100%; }
  .trend-filters label { max-width: 100%; min-width: 0; }
}
h2 { margin: 0 0 8px; font-size: 13px; color: var(--text); font-weight: 600; letter-spacing: -0.005em; }
.hint { margin: 0 0 10px; color: var(--muted); font-size: 12px; }
.meter { margin: 0 -8px 8px; padding: 8px; border-radius: 8px; transition: background .15s; }
.meter:hover { background: var(--hover); }
.meter-head { display: flex; justify-content: space-between; margin-bottom: 6px; }
.meter-pct { text-align: right; font-size: 12px; margin-top: 4px; font-variant-numeric: tabular-nums; }
.track, .mini-track { height: 10px; background: var(--track); border-radius: 99px; overflow: hidden; }
.fill { height: 100%; border-radius: 99px; background: var(--ok); position: relative; transition: width .2s ease-out; }
.row { position: relative; display: grid; grid-template-columns: minmax(0, 150px) minmax(0, 1fr) minmax(90px, max-content); gap: 10px; align-items: center; margin: 4px -8px; padding: 6px 8px; border-radius: 8px; }
.num.missing { color: var(--muted); }
.row-tip {
  display: none; position: fixed; z-index: 20; left: 0; top: 0;
  flex-direction: column; gap: 2px; min-width: 140px; pointer-events: none; white-space: nowrap;
  background: var(--vscode-editorHoverWidget-background, var(--card));
  color: var(--vscode-editorHoverWidget-foreground, var(--text));
  border: 1px solid var(--vscode-editorHoverWidget-border, var(--line));
  border-radius: 6px; padding: 8px 10px; font-size: 12px;
  box-shadow: 0 6px 18px color-mix(in srgb, #000 18%, transparent);
}
.row-tip.show { display: flex; }
.row:focus-within:not(.tip-dismissed) .row-tip:not(.show) { display: flex; position: absolute; left: 0; top: 100%; max-width: 100%; white-space: normal; }
.row-tip strong { font-size: 12px; }
.row-tip .missing { color: var(--muted); }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.num small { display: block; color: var(--muted); font-size: 12px; }
.row:hover { background: var(--hover); }
.chart-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 10px; flex-wrap: wrap; }
.chart-header h2 { margin: 0; }
.chart-header .hint { margin: 2px 0 0; }
.chart-filters { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; }
.chart-filters label, .trend-filters label, .recent-filter { color: var(--muted); font-size: 12px; font-weight: 500; display: inline-flex; gap: 6px; align-items: center; }
select.pretty, #recent-category, .trend-filters input[type="date"] {
  background-color: color-mix(in srgb, var(--text) 6%, var(--card));
  color: var(--text);
  border: 1px solid color-mix(in srgb, var(--text) 10%, transparent);
  border-radius: 6px;
  font: inherit; font-size: 12px; color-scheme: inherit;
}
select.pretty, #recent-category {
  appearance: none; -webkit-appearance: none; cursor: pointer; font-weight: 500;
  padding: 4px 26px 4px 10px;
  background-image: linear-gradient(45deg, transparent 50%, var(--muted) 50%), linear-gradient(135deg, var(--muted) 50%, transparent 50%);
  background-position: calc(100% - 14px) calc(50% - 1px), calc(100% - 9px) calc(50% - 1px);
  background-size: 5px 5px, 5px 5px; background-repeat: no-repeat;
}
.trend-filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 8px; }
.trend-filters input[type="date"] {
  padding: 4px 8px;
}
.date-separator { color: var(--muted); }
#trend-reset { color: var(--muted); border-color: transparent; }
.chart-wrap { position: relative; background: transparent; border: 0; padding: 0; min-height: 240px; }
.chart-wrap svg { width: 100%; height: 260px; display: block; }
.model-legend { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px 16px; margin-top: 8px; color: var(--muted); font-size: 12px; }
.model-legend span { display: inline-flex; align-items: center; gap: 6px; }
.model-legend i, .chart-tip .legend-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; margin-right: 6px; }
.chart-tip {
  position: absolute; pointer-events: none; z-index: 5;
  background: var(--vscode-editorHoverWidget-background, var(--card));
  color: var(--vscode-editorHoverWidget-foreground, var(--text));
  border: 1px solid var(--vscode-editorHoverWidget-border, var(--line));
  border-radius: 6px; padding: 8px 10px; font-size: 12px; white-space: nowrap;
  box-shadow: 0 6px 18px color-mix(in srgb, #000 18%, transparent);
}
.chart-tip strong { display: block; margin-bottom: 4px; }
.legend { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: center; color: var(--muted); font-size: 12px; margin: 10px 0 0; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 99px; margin-right: 4px; }
.dot.in { background: var(--in); }
.dot.out { background: var(--out); }
.dot.cache { background: var(--cache); }
.dot.line { background: var(--linec); }
.dot.cost { background: var(--costc); }
.chart-empty { color: var(--muted); padding: 40px 12px; text-align: center; }
.stale-banner {
  margin: 0 0 12px; padding: 8px 12px; border-radius: 8px; font-size: 12px;
  background: color-mix(in srgb, var(--warn) 16%, transparent);
  color: var(--text); border: 1px solid color-mix(in srgb, var(--warn) 40%, transparent);
}
table { width: 100%; border-collapse: collapse; }
th, td { text-align: center; padding: 8px 4px; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 500; }
table td.num { text-align: center; }
td.missing { color: var(--muted); }
.badge { font-size: 12px; border-radius: 99px; padding: 1px 8px; }
.badge.inc { background: color-mix(in srgb, var(--ok) 18%, transparent); color: var(--ok); }
.badge.od { background: color-mix(in srgb, var(--warn) 18%, transparent); color: var(--warn); }
.empty { color: var(--muted); }
@media (max-width: 540px) {
  .row { grid-template-columns: minmax(0, 1fr) minmax(90px, max-content); gap: 4px 12px; }
  .row > .model-button { grid-column: 1 / -1; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; scroll-behavior: auto !important; }
}
</style>
</head>
<body>
<div class="wrap">
<p class="stale-banner" id="error-banner" role="status" ${error && snapshot ? "" : "hidden"}>${escapeHtml(error || "")}</p>
<p class="stale-banner" id="stale-banner" hidden>${escapeHtml(vscode.l10n.t("Status bar updated. Click Refresh for details."))}</p>
${body}
</div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
function readViewState() {
  return (typeof vscode.getState === "function" && vscode.getState()) || {};
}
function saveViewState(patch) {
  if (typeof vscode.setState === "function") vscode.setState({ ...readViewState(), ...patch });
}
for (const section of document.querySelectorAll("details[data-section]")) {
  const id = section.dataset.section;
  const savedOpen = readViewState().sections?.[id];
  if (typeof savedOpen === "boolean") section.open = savedOpen;
  section.addEventListener("toggle", () => {
    saveViewState({ sections: { ...readViewState().sections, [id]: section.open } });
    vscode.postMessage({ command: "section", section: id, open: section.open });
  });
}
for (const tools of document.querySelectorAll("[data-no-toggle]")) {
  tools.addEventListener("click", (event) => event.preventDefault());
}
(function () {
  const dataEl = document.getElementById("model-data");
  const list = document.getElementById("model-list");
  const select = document.getElementById("model-metric");
  if (!dataEl || !list || !select) return;
  const payload = JSON.parse(dataEl.textContent || "{}");
  const rows = payload.rows || [];
  function esc(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }
  function placeTip(tip, event) {
    tip.classList.add("show");
    const width = tip.offsetWidth || 160;
    const height = tip.offsetHeight || 72;
    const boundsW = window.innerWidth || 0;
    const boundsH = window.innerHeight || 0;
    let x = event.clientX + 14;
    let y = event.clientY + 16;
    if (boundsW && x + width > boundsW - 8) x = event.clientX - width - 14;
    if (boundsH && y + height > boundsH - 8) y = event.clientY - height - 16;
    tip.style.left = Math.max(8, x) + "px";
    tip.style.top = Math.max(8, y) + "px";
  }
  function tipFor(row, metric) {
    const head = "<strong>" + esc(row.model) + "</strong>";
    const partial = row.partial ? '<span class="missing">' + esc(payload.partial || "") + "</span>" : "";
    if (metric === "requests") {
      return head
        + "<span>" + esc(payload.requests) + " " + row.requests + "</span>"
        + "<span>" + esc(payload.included) + " " + row.included + "</span>"
        + "<span>" + esc(payload.onDemand) + " " + row.onDemand + "</span>"
        + partial;
    }
    if (metric === "cost") {
      const gap = !row.costMissing && row.missingCosts > 0
        ? '<span class="missing">' + esc(String(payload.missingCosts || "").replace("{0}", String(row.missingCosts))) + "</span>"
        : "";
      return head + "<span" + (row.costMissing ? ' class="missing"' : "") + ">" + esc(payload.cost) + " " + esc(row.costText) + "</span>" + gap + partial;
    }
    return head
      + "<span>" + esc(payload.input) + " " + esc(row.inputText) + "</span>"
      + "<span>" + esc(payload.output) + " " + esc(row.outputText) + "</span>"
      + "<span>" + esc(payload.cache) + " " + esc(row.cacheText) + "</span>"
      + partial;
  }
  function render(metric) {
    const valueOf = (row) => metric === "requests" ? row.requests : metric === "cost" ? (row.spendCents || 0) : row.tokens;
    const totals = payload.totals || {};
    const total = metric === "requests" ? (totals.requests || 1) : metric === "cost" ? (totals.spend || 1) : (totals.tokens || 1);
    const shareTpl = metric === "requests" ? payload.ofRequests : metric === "cost" ? payload.ofCost : payload.ofTotal;
    const ranked = rows.slice().sort((a, b) => {
      if (metric === "cost" && a.costMissing !== b.costMissing) return a.costMissing ? 1 : -1;
      return valueOf(b) - valueOf(a) || String(a.model).localeCompare(String(b.model));
    }).slice(0, 12);
    list.innerHTML = ranked.map((row, index) => {
      const value = valueOf(row);
      const pct = Math.max(0, Math.min(100, (value / total) * 100));
      const main = metric === "requests" ? String(row.requests) : metric === "cost" ? row.costText : row.tokenText;
      const share = metric === "cost" && row.costMissing ? "—" : String(shareTpl || "{0}").replace("{0}", Math.round(pct) + "%");
      const missing = metric === "cost" && row.costMissing ? " missing" : "";
      return '<div class="row">'
        + '<button type="button" class="model-button" data-filter-model="' + esc(row.model) + '" aria-label="' + esc(payload.filterTrend.replace("{0}", row.model)) + '" aria-describedby="model-tip-' + index + '">' + esc(row.short) + '</button>'
        + '<div class="mini-track"><div class="fill" style="width:' + pct + '%"></div></div>'
        + '<span class="num' + missing + '">' + esc(main) + "<small>" + esc(share) + "</small></span>"
        + '<span class="row-tip" id="model-tip-' + index + '" role="tooltip">' + tipFor(row, metric) + "</span></div>";
    }).join("");
  }
  list.addEventListener("mousemove", (event) => {
    const row = event.target.closest && event.target.closest(".row");
    list.querySelectorAll(".row-tip.show").forEach((tip) => { if (!row || tip.parentElement !== row) tip.classList.remove("show"); });
    if (!row) return;
    const tip = row.querySelector(".row-tip");
    if (tip) placeTip(tip, event);
  });
  list.addEventListener("mouseleave", () => {
    list.querySelectorAll(".row-tip.show").forEach((tip) => tip.classList.remove("show"));
  });
  list.addEventListener("focusin", (event) => {
    const row = event.target.closest && event.target.closest(".row");
    if (row) row.classList.remove("tip-dismissed");
  });
  list.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const row = event.target.closest && event.target.closest(".row");
    if (row) {
      row.classList.add("tip-dismissed");
      row.querySelectorAll(".row-tip.show").forEach((tip) => tip.classList.remove("show"));
    }
  });
  const saved = readViewState().modelMetric;
  const metric = saved === "requests" || saved === "cost" ? saved : "token";
  select.value = metric;
  if (metric !== "token") render(metric);
  select.addEventListener("change", () => {
    const next = select.value === "requests" || select.value === "cost" ? select.value : "token";
    saveViewState({ modelMetric: next });
    render(next);
  });
})();
function setRefreshBusy(busy) {
  const button = document.getElementById("refresh-button");
  if (button) {
    button.disabled = busy;
    button.setAttribute("aria-busy", String(busy));
    button.textContent = busy ? button.dataset.loading : button.dataset.label;
  }
  const status = document.getElementById("refresh-status");
  if (status && busy && button) status.textContent = button.dataset.loading;
}
window.addEventListener("message", (event) => {
  if (event.data && event.data.command === "refreshing") setRefreshBusy(!!event.data.refreshing);
  const banner = document.getElementById("stale-banner");
  if (event.data && event.data.command === "status") {
    if (banner) banner.hidden = !event.data.stale;
    const errorBanner = document.getElementById("error-banner");
    if (errorBanner) {
      errorBanner.textContent = event.data.error || "";
      errorBanner.hidden = !event.data.error;
    }
  }
});
for (const menu of document.querySelectorAll(".settings-menu")) {
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { menu.open = false; menu.querySelector("summary").focus(); }
  });
  document.addEventListener("click", (event) => {
    if (!menu.contains(event.target) || event.target.closest("button[data-cmd]")) menu.open = false;
  });
}
for (const btn of document.querySelectorAll("[data-cmd]")) {
  btn.addEventListener("click", () => {
    if (btn.dataset.cmd === "refresh") {
      if (btn.disabled) return;
      saveViewState({ refreshFocus: document.activeElement === btn, scrollY: window.scrollY || 0 });
      setRefreshBusy(true);
    }
    vscode.postMessage({ command: btn.dataset.cmd });
  });
}
(function () {
  const dataEl = document.getElementById("recent-data");
  const table = document.getElementById("events-table");
  const select = document.getElementById("recent-category");
  const title = document.getElementById("recent-title");
  if (!dataEl || !table || !select) return;
  const payload = JSON.parse(dataEl.textContent || "{}");
  const body = table.querySelector("tbody");
  if (!body) return;
  function esc(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }
  function render(category) {
    const matched = (payload.rows || []).filter((row) => category === "all" || row.category === category);
    const visible = matched.slice(0, payload.limit || matched.length);
    if (title && payload.title) title.textContent = String(payload.title).replace("{0}", String(visible.length));
    if (visible.length === 0) {
      body.innerHTML = '<tr><td colspan="5" class="empty">' + esc(payload.empty || "") + "</td></tr>";
      return;
    }
    body.innerHTML = visible.map((row) => {
      const badge = row.onDemand ? payload.onDemand : payload.included;
      const missing = row.costMissing ? " missing" : "";
      return '<tr data-category="' + esc(row.category) + '">' +
        "<td>" + esc(row.time) + '</td><td><button type="button" class="model-button" data-filter-model="' + esc(row.model) + '" aria-label="' + esc(payload.filterTrend.replace("{0}", row.model)) + '">' + esc(row.short) + '</button></td>' +
        '<td><span class="badge ' + (row.onDemand ? "od" : "inc") + '">' + esc(badge) + "</span></td>" +
        '<td class="num">' + esc(row.tokens) + '</td><td class="num' + missing + '">' + esc(row.cost) + "</td></tr>";
    }).join("");
  }
  const saved = readViewState().recentCategory;
  if (typeof saved === "string" && Array.from(select.options).some((option) => option.value === saved)) select.value = saved;
  if (select.value !== "all") render(select.value);
  select.addEventListener("change", () => {
    saveViewState({ recentCategory: select.value });
    render(select.value || "all");
  });
})();
(function () {
  const dataEl = document.getElementById("trend-data");
  const chartEl = document.getElementById("trend-chart");
  if (!dataEl || !chartEl) return;
  const i18n = document.getElementById("trend-i18n");
  const tpl = (i18n && i18n.dataset.range) || "{0} ~ {1} | {2}";
  const fmt = (s, a, b, c) => s.replace("{0}", a).replace("{1}", b).replace("{2}", c);
  const payload = JSON.parse(dataEl.textContent || "{}");
  const points = payload.points || [];
  const minDay = payload.minDay || "";
  const maxDay = payload.maxDay || "";
  const saved = readViewState();
  let metric = saved.metric === "cost" || saved.metric === "requests" ? saved.metric : "token";
  let usage = saved.usage === "cursor" || saved.usage === "other" ? saved.usage : "all";
  let model = typeof saved.model === "string" ? saved.model : "";
  function isoAdd(iso, n) {
    const parts = iso.split("-").map(Number);
    const dt = new Date(parts[0], parts[1] - 1, parts[2] + n);
    return dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0") + "-" + String(dt.getDate()).padStart(2, "0");
  }
  let from = saved.from && saved.from >= minDay && saved.from <= maxDay ? saved.from : minDay;
  let to = saved.to && saved.to >= minDay && saved.to <= maxDay ? saved.to : maxDay;
  if (from > to) { from = minDay; to = maxDay; }

  function persist() {
    saveViewState({ metric, usage, model, from, to });
  }
  function eachDay(a, b) {
    const out = [];
    if (!a || !b || a > b) return out;
    // Bound DOM/SVG work to 400 days; longer ranges get an explicit notice below.
    for (let d = a, i = 0; d <= b && i < 400; d = isoAdd(d, 1), i++) out.push(d);
    return out;
  }
  function niceMax(v) {
    if (v <= 0) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    return Math.ceil(v / p) * p;
  }
  function fmtNum(v, cost) {
    if (cost) return "$" + (v / 100).toFixed(2);
    const wan = i18n && i18n.dataset.wan === "1";
    function compact(n, suffix) {
      const text = n >= 10 ? String(Math.round(n)) : n.toFixed(1).replace(/\\.0$/, "");
      return text + suffix;
    }
    if (wan && v >= 10000) return compact(v / 10000, "万");
    if (v >= 1e6) return compact(v / 1e6, "M");
    if (v >= 1e3) return compact(v / 1e3, "K");
    return String(Math.round(v));
  }
  function esc(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }
  function axisDay(iso) {
    const parts = iso.split("-");
    const month = Number(parts[1]);
    const day = Number(parts[2]);
    if (i18n && i18n.dataset.wan === "1") return month + "/" + day;
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return (names[month - 1] || "") + " " + day;
  }
  function aggregate() {
    let filtered = points;
    if (model) filtered = filtered.filter((p) => p.model === model);
    if (usage === "cursor") filtered = filtered.filter((p) => p.pool === "cursor");
    if (usage === "other") filtered = filtered.filter((p) => p.pool === "other");
    const map = {};
    for (const p of filtered) {
      if ((from && p.day < from) || (to && p.day > to)) continue;
      if (!map[p.day]) map[p.day] = { day: p.day, input: 0, output: 0, cache: 0, tokens: 0, cents: 0, requests: 0, missingCosts: 0, known: true };
      map[p.day].input += p.input || 0;
      map[p.day].output += p.output || 0;
      map[p.day].cache += p.cache || 0;
      map[p.day].tokens += p.tokens || 0;
      map[p.day].cents += p.cents > 0 ? p.cents : 0;
      map[p.day].requests += 1;
      if (!(p.cents > 0)) map[p.day].missingCosts += 1;
    }
    return eachDay(from, to).map((day) => map[day] || { day, input: 0, output: 0, cache: 0, tokens: 0, cents: 0, requests: 0, missingCosts: 0, known: payload.complete === true });
  }
  function stackTotal(d) {
    if (!d.known || (metric === "cost" && d.requests > 0 && d.missingCosts === d.requests)) return null;
    if (metric === "cost") return d.cents;
    if (metric === "requests") return d.requests;
    return d.input + d.output + d.cache;
  }
  function hideTip() {
    const tip = document.getElementById("chart-tip");
    if (tip) tip.hidden = true;
  }
  function showTip(ev, html) {
    let tip = document.getElementById("chart-tip");
    if (!tip) {
      tip = document.createElement("div");
      tip.id = "chart-tip";
      tip.className = "chart-tip";
      chartEl.appendChild(tip);
    }
    tip.hidden = false;
    tip.innerHTML = html;
    const r = chartEl.getBoundingClientRect();
    const tw = tip.offsetWidth || 160;
    const th = tip.offsetHeight || 80;
    let x = ev.clientX - r.left + 12;
    let y = ev.clientY - r.top + 12;
    if (x + tw > r.width - 8) x = ev.clientX - r.left - tw - 8;
    if (y + th > r.height - 8) y = ev.clientY - r.top - th - 8;
    tip.style.left = Math.max(8, x) + "px";
    tip.style.top = Math.max(8, y) + "px";
  }
  function legendItem(color, label) {
    return '<span><i style="background:' + color + '"></i>' + esc(label) + "</span>";
  }
  function tipHtml(d) {
    const inputL = (i18n && i18n.dataset.input) || "Input";
    const outputL = (i18n && i18n.dataset.output) || "Output";
    const cacheL = (i18n && i18n.dataset.cache) || "Cache";
    const totalL = (i18n && i18n.dataset.total) || "Total";
    const costL = (i18n && i18n.dataset.cost) || "Cost";
    const reqL = (i18n && i18n.dataset.requests) || "Requests";
    const head = "<strong>" + esc(axisDay(d.day)) + "</strong>";
    const status = !d.known ? i18n.dataset.unknown : payload.complete ? "" : i18n.dataset.partial;
    const note = status ? "<div>" + esc(status) + "</div>" : "";
    if (!d.known) return head + note;
    if (metric === "cost") {
      const cost = d.requests > 0 && d.missingCosts === d.requests ? i18n.dataset.nocost : fmtNum(d.cents, true);
      const missing = d.missingCosts ? "<div>" + esc(i18n.dataset.missingcosts.replace("{0}", String(d.missingCosts))) + "</div>" : "";
      return head + "<div>" + esc(i18n.dataset.knowncost || costL) + ": " + esc(cost) + "</div>" + missing + note;
    }
    if (metric === "requests") return head + "<div>" + esc(reqL) + ": " + fmtNum(d.requests, false) + "</div>" + note;
    return head
      + "<div>" + esc(totalL) + ": " + fmtNum(d.tokens, false) + "</div>"
      + "<div>" + esc(inputL) + ": " + fmtNum(d.input, false) + "</div>"
      + "<div>" + esc(outputL) + ": " + fmtNum(d.output, false) + "</div>"
      + "<div>" + esc(cacheL) + ": " + fmtNum(d.cache, false) + "</div>" + note;
  }
  function renderDailyData(days) {
    const body = document.getElementById("daily-data");
    if (!body) return;
    body.innerHTML = days.map((d) => {
      const amount = (value) => d.known ? fmtNum(value, false) : "—";
      const cost = !d.known ? "—" : d.requests > 0 && d.missingCosts === d.requests ? i18n.dataset.nocost : fmtNum(d.cents, true);
      const status = !d.known ? i18n.dataset.unknown : payload.complete ? i18n.dataset.complete : i18n.dataset.partial;
      const missing = d.missingCosts ? " · " + i18n.dataset.missingcosts.replace("{0}", String(d.missingCosts)) : "";
      return '<tr><th scope="row">' + esc(d.day) + "</th>"
        + [amount(d.requests), amount(d.tokens), amount(d.input), amount(d.output), amount(d.cache), cost, status + missing].map((value) => "<td>" + esc(value) + "</td>").join("") + "</tr>";
    }).join("");
  }
  function updateLegend() {
    const el = document.getElementById("trend-legend");
    if (!el) return;
    const inputL = (i18n && i18n.dataset.input) || "Input";
    const outputL = (i18n && i18n.dataset.output) || "Output";
    const cacheL = (i18n && i18n.dataset.cache) || "Cache";
    const lineL = (i18n && i18n.dataset.line) || "Trend";
    const costL = (i18n && i18n.dataset.cost) || "Cost";
    const reqL = (i18n && i18n.dataset.requests) || "Requests";
    if (metric === "cost") el.innerHTML = legendItem("var(--costc)", costL) + legendItem("var(--linec)", lineL);
    else if (metric === "requests") el.innerHTML = legendItem("var(--reqc)", reqL) + legendItem("var(--linec)", lineL);
    else el.innerHTML = legendItem("var(--in)", inputL) + legendItem("var(--out)", outputL) + legendItem("var(--cache)", cacheL) + legendItem("var(--linec)", lineL);
  }
  function monotonePath(points) {
    if (!points.length) return "";
    let path = " M " + points[0].x + " " + points[0].y;
    if (points.length === 1) return path;
    const slopes = points.slice(1).map((p, i) => (p.y - points[i].y) / (p.x - points[i].x));
    const tangents = points.map((_, i) => i === 0 ? slopes[0] : i === points.length - 1 ? slopes[i - 1]
      : slopes[i - 1] * slopes[i] <= 0 ? 0 : (slopes[i - 1] + slopes[i]) / 2);
    // Fritsch–Carlson limiting keeps each cubic between its measured endpoints.
    // Runs are split at unknown dates; the existing 400-day bound caps this O(n) pass.
    slopes.forEach((slope, i) => {
      if (slope === 0) { tangents[i] = tangents[i + 1] = 0; return; }
      const length = Math.hypot(tangents[i] / slope, tangents[i + 1] / slope);
      if (length > 3) {
        tangents[i] *= 3 / length;
        tangents[i + 1] *= 3 / length;
      }
    });
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], dx = (b.x - a.x) / 3;
      path += " C " + (a.x + dx) + " " + (a.y + tangents[i - 1] * dx)
        + " " + (b.x - dx) + " " + (b.y - tangents[i] * dx) + " " + b.x + " " + b.y;
    }
    return path;
  }
  function render() {
    persist();
    const days = aggregate();
    renderDailyData(days);
    updateLegend();
    const rangeEl = document.getElementById("trend-range");
    const metricLabel = metric === "cost" ? ((i18n && i18n.dataset.cost) || "Cost") : metric === "requests" ? ((i18n && i18n.dataset.requests) || "Requests") : ((i18n && i18n.dataset.token) || "Tokens");
    if (rangeEl) rangeEl.textContent = fmt(tpl, from || "—", to || "—", metricLabel);
    const status = document.getElementById("filter-status");
    if (status) {
      const selected = [model, usage === "cursor" ? "Cursor Models" : usage === "other" ? "Other Models" : ""].filter(Boolean).join(" · ");
      status.textContent = i18n.dataset.filter.replace("{0}", selected || i18n.dataset.unfiltered)
        + (days.length && days[days.length - 1].day < to ? " · " + i18n.dataset.rangeLimit : "");
    }
    const reset = document.getElementById("trend-reset");
    if (reset) reset.hidden = !model && usage === "all" && from === minDay && to === maxDay;
    if (status) status.className = days.length && days[days.length - 1].day < to ? "hint" : "sr-only";
    hideTip();
    if (!days.length) {
      chartEl.innerHTML = '<p class="chart-empty">' + ((i18n && i18n.dataset.empty) || "") + "</p>";
      return;
    }
    if (metric === "cost" && !days.some((d) => d.cents > 0)) {
      chartEl.innerHTML = '<p class="chart-empty">' + ((i18n && i18n.dataset.nocost) || "") + "</p>";
      return;
    }
    const W = Math.max(280, chartEl.clientWidth - 16 || 640), H = 300, L = 52, R = 8, T = 12, B = 36;
    const plotW = W - L - R, plotH = H - T - B;
    const maxRaw = Math.max(0, ...days.map((d) => stackTotal(d) || 0));
    if (maxRaw <= 0) {
      const msg = usage === "cursor"
        ? (i18n && i18n.dataset.emptyCursor)
        : usage === "other"
          ? (i18n && i18n.dataset.emptyOther)
          : (i18n && i18n.dataset.empty);
      chartEl.innerHTML = '<p class="chart-empty">' + (msg || "") + "</p>";
      return;
    }
    const maxY = niceMax(maxRaw);
    const n = days.length;
    const slot = plotW / Math.max(1, n);
    const barW = Math.min(28, Math.max(4, slot * 0.62));
    const labelStep = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(plotW / 64))));
    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => maxY * t);
    let grid = "";
    for (const t of yTicks) {
      const y = T + plotH - (maxY ? (t / maxY) * plotH : 0);
      grid += '<line x1="' + L + '" y1="' + y + '" x2="' + (W - R) + '" y2="' + y + '" stroke="var(--line)" stroke-dasharray="3 3"/>';
      grid += '<text x="' + (L - 8) + '" y="' + (y + 3) + '" text-anchor="end" font-size="11" fill="var(--muted)">' + fmtNum(t, metric === "cost") + "</text>";
    }
    let bars = "";
    let hits = "";
    let linePath = "", lineDots = "", linePoints = [];
    days.forEach((d, i) => {
      const x = L + slot * i + (slot - barW) / 2;
      const value = stackTotal(d);
      const parts = metric === "cost"
        ? [{ h: maxY ? (d.cents / maxY) * plotH : 0, fill: "var(--costc)" }]
        : metric === "requests"
          ? [{ h: maxY ? (d.requests / maxY) * plotH : 0, fill: "var(--reqc)" }]
          : [
              { h: maxY ? (d.input / maxY) * plotH : 0, fill: "var(--in)" },
              { h: maxY ? (d.output / maxY) * plotH : 0, fill: "var(--out)" },
              { h: maxY ? (d.cache / maxY) * plotH : 0, fill: "var(--cache)" },
            ];
      let y = T + plotH;
      parts.forEach((part, idx) => {
        if (value === null) return;
        if (part.h <= 0) return;
        y -= part.h;
        const top = parts.slice(idx + 1).every((next) => next.h <= 0);
        bars += '<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' + part.h + '" fill="' + part.fill + '"' + (top ? ' rx="2"' : "") + "/>";
      });
      if (value === null) {
        linePath += monotonePath(linePoints);
        linePoints = [];
        bars += '<line x1="' + (x + barW / 2) + '" y1="' + (T + plotH - 4) + '" x2="' + (x + barW / 2) + '" y2="' + (T + plotH + 4) + '" stroke="var(--muted)" stroke-dasharray="2 2"/>';
      } else {
        linePoints.push({ x: x + barW / 2, y });
        lineDots += '<circle cx="' + (x + barW / 2) + '" cy="' + y + '" r="2" fill="var(--linec)"/>';
      }
      hits += '<rect class="hit" data-i="' + i + '" x="' + (L + slot * i) + '" y="' + T + '" width="' + slot + '" height="' + plotH + '" fill="transparent"/>';
      if (i % labelStep === 0 || i === n - 1) {
        bars += '<text x="' + (x + barW / 2) + '" y="' + (H - 12) + '" text-anchor="middle" font-size="11" fill="var(--muted)">' + axisDay(d.day) + "</text>";
      }
    });
    linePath += monotonePath(linePoints);
    const line = '<path d="' + linePath + '" fill="none" stroke="var(--linec)" stroke-width="2" pointer-events="none"/>' + lineDots;
    chartEl.innerHTML = '<div id="chart-tip" class="chart-tip" hidden></div><svg aria-hidden="true" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">' + grid + bars + line + hits + "</svg>";
    chartEl.querySelectorAll(".hit").forEach((el) => {
      const i = Number(el.getAttribute("data-i"));
      el.addEventListener("mousemove", (ev) => showTip(ev, tipHtml(days[i])));
      el.addEventListener("mouseleave", hideTip);
    });
  }
  const usageEl = document.getElementById("trend-usage");
  const metricEl = document.getElementById("trend-metric");
  if (usageEl) {
    usageEl.value = usage;
    usageEl.addEventListener("change", () => { usage = usageEl.value || "all"; render(); });
  }
  if (metricEl) {
    metricEl.value = metric;
    metricEl.addEventListener("change", () => { metric = metricEl.value || "token"; render(); });
  }
  const sel = document.getElementById("trend-model");
  if (sel) {
    if (model && [...sel.options].some((o) => o.value === model)) sel.value = model;
    else model = "";
    sel.addEventListener("change", () => { model = sel.value; render(); });
  }
  const fromEl = document.getElementById("trend-from");
  const toEl = document.getElementById("trend-to");
  if (fromEl) { fromEl.value = from; fromEl.addEventListener("change", () => { from = fromEl.value >= minDay && fromEl.value <= maxDay ? fromEl.value : minDay; if (to && from > to) from = to; fromEl.value = from; render(); }); }
  if (toEl) { toEl.value = to; toEl.addEventListener("change", () => { to = toEl.value >= minDay && toEl.value <= maxDay ? toEl.value : maxDay; if (from && to < from) to = from; toEl.value = to; render(); }); }
  const reset = document.getElementById("trend-reset");
  if (reset) reset.addEventListener("click", () => {
    model = ""; usage = "all"; from = minDay; to = maxDay;
    if (sel) sel.value = "";
    if (usageEl) usageEl.value = "all";
    if (fromEl) fromEl.value = from;
    if (toEl) toEl.value = to;
    render();
  });
  function filterByModel(value) {
    if (!sel) return;
    if ([...sel.options].some((o) => o.value === value)) {
      sel.value = value;
      model = value;
      const point = points.find((p) => p.model === value);
      if (point && usage !== "all" && point.pool !== usage) {
        usage = "all";
        if (usageEl) usageEl.value = usage;
      }
      render();
      if (typeof sel.focus === "function") sel.focus({ preventScroll: true });
      const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      chartEl.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    }
  }
  if (typeof document.addEventListener === "function") {
    document.addEventListener("click", (event) => {
      const el = event.target && event.target.closest && event.target.closest("[data-filter-model]");
      if (el) filterByModel(el.getAttribute("data-filter-model") || "");
    });
  } else {
    document.querySelectorAll("[data-filter-model]").forEach((el) => {
      el.addEventListener("click", () => filterByModel(el.getAttribute("data-filter-model") || ""));
    });
  }
  render();
  if (typeof ResizeObserver !== "undefined") {
    let previousWidth = chartEl.clientWidth;
    new ResizeObserver(() => {
      if (chartEl.clientWidth !== previousWidth) {
        previousWidth = chartEl.clientWidth;
        render();
      }
    }).observe(chartEl);
  }
})();
if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(() => {
  const state = readViewState();
  if (state.refreshFocus) document.getElementById("refresh-button")?.focus({ preventScroll: true });
  if (typeof state.scrollY === "number") window.scrollTo(0, state.scrollY);
  saveViewState({ refreshFocus: false, scrollY: undefined });
});
if (typeof vscode.postMessage === "function") vscode.postMessage({ command: "ready" });
</script>
</body>
</html>`;
}
