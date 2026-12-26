"use strict";

const get = (id) => document.getElementById(id);
const channelLabels = new Map([
  ["", "All channels"],
  ["instagram", "Instagram"],
  ["facebook", "Facebook"],
  ["whatsapp", "WhatsApp Business"],
  ["tiktok", "TikTok"],
]);
const dateFormatter = new Intl.DateTimeFormat("en-KE", { dateStyle: "medium", timeStyle: "short" });
const channelFilters = get("inbox-channels");
const statusFilters = get("inbox-status");
const messageList = get("inbox-messages");
const messageTemplate = get("message-template");
const refreshButton = get("refresh-inbox");
const suggestions = new Map();
const reviewing = new Set();
const drafting = new Set();

let messages = new Map();
let channelFilter = "";
let statusFilter = "";
let loading = false;
let hasAccess = false;

async function request(path, { method = "GET", body } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { method, headers, body: JSON.stringify(body) });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) {
    const detail = payload?.error?.message || payload?.error;
    const error = new Error(typeof detail === "string" ? detail : "The inbox request could not be completed.");
    error.status = response.status;
    throw error;
  }
  return payload;
}

function showAccess(status) {
  hasAccess = false;
  messages.clear();
  suggestions.clear();
  messageList.replaceChildren();
  get("message-count").textContent = "";
  get("inbox-announcement").textContent = "";
  get("inbox-content").hidden = true;
  refreshButton.hidden = true;
  get("inbox-error").hidden = true;
  const title = get("access-title");
  title.textContent = status === 403 ? "Manager access required" : "Staff sign-in required";
  get("access-description").textContent = status === 403
    ? "The social inbox is available to café managers."
    : "Sign in to the staff hub to access the social inbox.";
  get("inbox-access").hidden = false;
  title.focus();
}

function showError(error, retry = false) {
  if (error.status === 401 || error.status === 403) {
    showAccess(error.status);
    return;
  }
  get("inbox-error-text").textContent = error.message || "The inbox request could not be completed.";
  get("retry-inbox").hidden = !retry;
  get("inbox-error").hidden = false;
}

function updateRefreshState() {
  refreshButton.disabled = loading || reviewing.size > 0 || drafting.size > 0;
  refreshButton.textContent = loading ? "Refreshing inbox…" : "Refresh inbox";
}

function setupChannels() {
  for (const [id, label] of channelLabels) {
    const button = document.createElement("button");
    const labelText = document.createElement("span");
    const count = document.createElement("span");
    button.type = "button";
    button.className = "channel-filter";
    button.dataset.channel = id;
    button.setAttribute("aria-pressed", String(id === channelFilter));
    labelText.textContent = label;
    count.className = "channel-count";
    count.setAttribute("aria-hidden", "true");
    button.append(labelText, count);
    channelFilters.append(button);
  }
}

function renderChannelCounts() {
  const newCounts = new Map();
  let allNew = 0;
  for (const message of messages.values()) {
    if (message.status !== "new") continue;
    allNew += 1;
    newCounts.set(message.channel, (newCounts.get(message.channel) ?? 0) + 1);
  }
  for (const button of channelFilters.children) {
    const { channel } = button.dataset;
    const total = channel ? newCounts.get(channel) ?? 0 : allNew;
    const count = button.querySelector(".channel-count");
    count.textContent = String(total);
    count.classList.toggle("has-new", total > 0);
    button.setAttribute("aria-label", `${channelLabels.get(channel)}, ${total} new`);
    button.setAttribute("aria-pressed", String(channel === channelFilter));
  }
}

function renderMessage(message) {
  const row = messageTemplate.content.firstElementChild.cloneNode(true);
  const id = String(message.id);
  const isNew = message.status === "new";
  row.dataset.message = id;
  row.querySelector(".message-channel").textContent = channelLabels.get(message.channel) ?? "Social message";
  row.querySelector(".message-sender").textContent = message.senderKey || "Unknown sender";
  row.querySelector(".message-text").textContent = message.text;
  const status = row.querySelector(".message-status");
  status.textContent = isNew ? "New" : "Reviewed";
  status.classList.toggle("is-new", isNew);

  const received = row.querySelector(".message-time");
  const receivedAt = Date.parse(message.receivedAt);
  received.hidden = !Number.isFinite(receivedAt);
  if (!received.hidden) {
    received.dateTime = new Date(receivedAt).toISOString();
    received.textContent = dateFormatter.format(receivedAt);
  }

  const reviewButton = row.querySelector(".review-message");
  reviewButton.hidden = !isNew;
  reviewButton.disabled = loading || reviewing.has(id);
  reviewButton.textContent = reviewing.has(id) ? "Saving review…" : "Mark reviewed";
  const draftButton = row.querySelector(".draft-suggestion");
  draftButton.disabled = loading || drafting.has(id);
  draftButton.textContent = drafting.has(id) ? "Drafting…" : "Draft with Hazel";

  const suggestion = suggestions.get(id);
  if (suggestion) {
    row.querySelector(".message-suggestion").hidden = false;
    row.querySelector(".suggestion-text").textContent = suggestion.reply;
    row.querySelector(".suggestion-note").hidden = !suggestion.handoff;
    row.querySelector(".copy-suggestion").hidden = !navigator.clipboard?.writeText;
  }
  return row;
}

function renderMessages() {
  renderChannelCounts();
  const visible = [...messages.values()].filter((message) =>
    (!channelFilter || message.channel === channelFilter) && (!statusFilter || message.status === statusFilter));
  visible.sort((first, next) => (Date.parse(next.receivedAt) || 0) - (Date.parse(first.receivedAt) || 0));
  messageList.replaceChildren(...visible.map(renderMessage));
  get("message-count").textContent = `${visible.length} ${visible.length === 1 ? "message" : "messages"}`;
  get("inbox-empty").hidden = visible.length > 0;
  get("inbox-empty").textContent = messages.size ? "No messages match these filters." : "No incoming messages yet.";
}

async function loadInbox() {
  if (loading || reviewing.size || drafting.size) return;
  loading = true;
  get("inbox-error").hidden = true;
  get("inbox-access").hidden = true;
  get("inbox-loading").hidden = hasAccess;
  updateRefreshState();
  if (hasAccess) renderMessages();
  try {
    const data = await request("/api/staff/social-inbox");
    if (!Array.isArray(data.messages)) throw new Error("Couldn’t load incoming messages.");
    messages = new Map(data.messages.map((message) => [String(message.id), message]));
    for (const id of suggestions.keys()) {
      if (!messages.has(id)) suggestions.delete(id);
    }
    hasAccess = true;
    refreshButton.hidden = false;
    get("inbox-content").hidden = false;
  } catch (error) {
    showError(error, true);
  } finally {
    loading = false;
    get("inbox-loading").hidden = true;
    updateRefreshState();
    if (hasAccess) renderMessages();
  }
}

function announce(message) {
  get("inbox-announcement").textContent = message;
}

async function updateMessage(button, id, action) {
  if (!hasAccess || loading || !messages.has(id)) return;
  const isReview = action === "review";
  const pending = isReview ? reviewing : drafting;
  if (pending.has(id) || (isReview && messages.get(id).status !== "new")) return;
  pending.add(id);
  updateRefreshState();
  button.disabled = true;
  button.textContent = isReview ? "Saving review…" : "Drafting…";
  get("inbox-error").hidden = true;
  const path = `/api/staff/social-inbox/${encodeURIComponent(id)}`;
  try {
    if (isReview) {
      const { message } = await request(path, { method: "PATCH", body: { status: "reviewed" } });
      if (!hasAccess) return;
      if (String(message?.id) !== id || message.status !== "reviewed") throw new Error("The review could not be confirmed.");
      messages.set(id, message);
      announce("Message marked reviewed.");
    } else {
      const { reply, handoff } = await request(`${path}/suggestion`, { method: "POST" });
      if (!hasAccess) return;
      if (typeof reply !== "string" || !reply.trim()) throw new Error("Hazel did not return a suggestion.");
      suggestions.set(id, { reply, handoff });
      announce("Hazel’s suggested reply is ready for staff review.");
    }
  } catch (error) {
    showError(error);
  } finally {
    pending.delete(id);
    updateRefreshState();
    if (hasAccess) {
      const restoreFocus = document.activeElement === button || document.activeElement === document.body;
      renderMessages();
      if (restoreFocus) {
        const row = [...messageList.children].find((entry) => entry.dataset.message === id);
        (row?.querySelector(".message-sender") || get("messages-title")).focus();
      }
    }
  }
}

channelFilters.addEventListener("click", (event) => {
  const button = event.target.closest("[data-channel]");
  if (!button) return;
  channelFilter = button.dataset.channel;
  renderMessages();
});

statusFilters.addEventListener("click", (event) => {
  const button = event.target.closest("[data-status]");
  if (!button) return;
  statusFilter = button.dataset.status;
  for (const option of statusFilters.children) option.setAttribute("aria-pressed", String(option === button));
  renderMessages();
});

messageList.addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  const row = button?.closest("[data-message]");
  if (!row) return;
  const id = row.dataset.message;
  if (button.matches(".review-message")) await updateMessage(button, id, "review");
  if (button.matches(".draft-suggestion")) await updateMessage(button, id, "draft");
  if (button.matches(".copy-suggestion")) {
    const suggestion = suggestions.get(id);
    if (!suggestion) return;
    try {
      await navigator.clipboard.writeText(suggestion.reply);
      announce("Suggested reply copied.");
    } catch {
      showError(new Error("Couldn’t copy the suggested reply. Select the text to copy it."));
    }
  }
});

refreshButton.addEventListener("click", loadInbox);
get("retry-inbox").addEventListener("click", loadInbox);
setupChannels();
void loadInbox();
