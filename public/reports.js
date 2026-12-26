"use strict";

const get = (id) => document.getElementById(id);
const timezone = "Africa/Nairobi";
const dayLength = 86400000;
const maxDays = 93;
const dateFrom = get("date-from");
const dateTo = get("date-to");
const form = get("report-form");
const reportButton = get("load-report");
const columns = [
  { key: "completedOrders", title: "Completed orders", count: true },
  { key: "recognizedGross", title: "Gross sales" },
  { key: "recognizedRefunds", title: "Recognised refunds" },
  { key: "recognizedNet", title: "Net sales" },
  { key: "cashReceipts", title: "Cash collected" },
  { key: "cashRefunds", title: "Cash refunded" },
  { key: "cashNet", title: "Net cash" },
  { key: "sandboxReceipts", title: "Sandbox receipts" },
  { key: "sandboxReceiptCount", title: "Sandbox payments", count: true },
];
const counts = new Set(columns.filter((column) => column.count).map((column) => column.key));
const channelNames = new Map([["web", "Website"], ["counter", "Counter"]]);
const money = new Intl.NumberFormat("en-KE", { style: "currency", currency: "KES", currencyDisplay: "code" });
const count = new Intl.NumberFormat("en-KE");
const dateLabel = new Intl.DateTimeFormat("en-KE", { dateStyle: "medium", timeZone: "UTC" });

let verifiedReport;
let loading = false;

function formatTimestamp(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function parseDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const timestamp = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(timestamp) && formatTimestamp(timestamp) === date ? timestamp : NaN;
}

function setDefaultDates() {
  const formatter = new Intl.DateTimeFormat("en-KE", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date()).map(({ type, value }) => [type, value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  dateTo.value = today;
  dateFrom.value = formatTimestamp(parseDate(today) - 6 * dayLength);
}

function dateRange() {
  const from = dateFrom.value;
  const to = dateTo.value;
  const start = parseDate(from);
  const end = parseDate(to);
  const days = (end - start) / dayLength + 1;
  if (!Number.isInteger(days) || days < 1 || days > maxDays) {
    const message = days > maxDays ? "Choose a date range of 93 days or less." : "Choose an end date on or after the start date.";
    dateTo.setCustomValidity(message);
    dateTo.reportValidity();
    return null;
  }
  return { from, to, start, days };
}

function validateReport(report, range) {
  const validMetrics = (metrics) => metrics && columns.every(({ key, count: isCount }) =>
    Number.isSafeInteger(metrics[key]) && (!isCount || metrics[key] >= 0));
  if (report?.from !== range.from || report.to !== range.to || report.timezone !== timezone ||
    report.currency !== "KES" || !validMetrics(report.totals) || !Array.isArray(report.days) ||
    !Array.isArray(report.byChannel)) {
    throw new Error("The report did not match the requested range.");
  }
  const days = [...report.days].sort((a, b) => String(a?.date).localeCompare(String(b?.date)));
  if (days.length !== range.days || days.some((row, index) =>
    row?.date !== formatTimestamp(range.start + index * dayLength) || !validMetrics(row)) ||
    report.byChannel.some((row) => typeof row?.channel !== "string" || !validMetrics(row))) {
    throw new Error("The report data is incomplete. Try loading the date range again.");
  }
  return { ...report, days };
}

function displayMetric(key, value) {
  return counts.has(key) ? count.format(value) : money.format(value / 100);
}

function setHeaders(id) {
  const headers = get(id);
  for (const column of columns) {
    const heading = document.createElement("th");
    heading.scope = "col";
    heading.textContent = column.title;
    headers.append(heading);
  }
}

function setRows(id, data, rowLabel) {
  const rows = get(id);
  rows.replaceChildren();
  for (const values of data) {
    const row = document.createElement("tr");
    const heading = document.createElement("th");
    heading.scope = "row";
    heading.textContent = rowLabel(values);
    row.append(heading);
    for (const { key } of columns) {
      const cell = document.createElement("td");
      cell.textContent = displayMetric(key, values[key]);
      row.append(cell);
    }
    rows.append(row);
  }
}

function renderReport(report) {
  const start = dateLabel.format(parseDate(report.from));
  const end = dateLabel.format(parseDate(report.to));
  get("report-period").textContent = start === end ? start : `${start} to ${end}`;
  for (const metric of document.querySelectorAll("[data-metric]")) {
    const { metric: key } = metric.dataset;
    metric.textContent = displayMetric(key, report.totals[key]);
  }
  setRows("day-body", report.days, (day) => dateLabel.format(parseDate(day.date)));
  setRows("channel-body", report.byChannel, (entry) => channelNames.get(entry.channel) ?? entry.channel);
  get("report-data").hidden = false;
}

function showError(error) {
  if (error.status === 401 || error.status === 403) {
    form.hidden = true;
    const title = get("access-title");
    title.textContent = error.status === 403 ? "Manager access required" : "Staff sign-in required";
    get("access-description").textContent = error.status === 403
      ? "Sales reports are available to café managers."
      : "Sign in to the staff hub to access sales reports.";
    get("report-access").hidden = false;
    title.focus();
    return;
  }
  get("report-error-text").textContent = error.message;
  get("report-error").hidden = false;
}

async function loadReport() {
  if (loading) return;
  const range = dateRange();
  if (!range) return;
  loading = true;
  verifiedReport = undefined;
  get("report-loading").hidden = false;
  get("report-data").hidden = true;
  get("report-error").hidden = true;
  reportButton.disabled = true;
  try {
    const parameters = new URLSearchParams({ from: range.from, to: range.to });
    const response = await fetch(`/api/staff/reports/sales?${parameters}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    }).catch(() => { throw new Error("Couldn’t connect to the sales report. Try again."); });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(typeof payload?.error === "string" ? payload.error : "Couldn’t load the sales report. Try again.");
      error.status = response.status;
      throw error;
    }
    const report = validateReport(payload?.report, range);
    renderReport(report);
    verifiedReport = report;
  } catch (error) {
    showError(error);
  } finally {
    loading = false;
    reportButton.disabled = false;
    get("report-loading").hidden = true;
  }
}

function csvCell(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function downloadDailyReport() {
  if (!verifiedReport) return;
  const { from, to, days } = verifiedReport;
  const headings = columns.map(({ title, count: isCount }) => isCount ? title : `${title} (KES)`);
  const rows = [
    ["Date", "Time zone", ...headings],
    ...days.map((day) => [
      day.date,
      timezone,
      ...columns.map(({ key }) => counts.has(key) ? day[key] : (day[key] / 100).toFixed(2)),
    ]),
  ];
  const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv + "\r\n"], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `bake-and-brew-daily-${from}-to-${to}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void loadReport();
});
form.addEventListener("input", () => dateTo.setCustomValidity(""));
get("download-report").addEventListener("click", downloadDailyReport);
setHeaders("day-head");
setHeaders("channel-head");
setDefaultDates();
void loadReport();
