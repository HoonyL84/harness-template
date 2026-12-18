"use strict";

const crypto = require("node:crypto");
const { assertNoSecrets } = require("./planning-contract");

// A repeated click or a re-review of the same ticket is not independent evidence.
function corrections(ledger, projectId) {
  const groups = new Map();
  for (const event of ledger.events) {
    if (event.project_id !== projectId || event.kind !== "USER_REVIEW" || event.status !== "changes-requested") continue;
    if (typeof event.reason !== "string" || !event.request_id || !event.ticket_id) continue;
    const text = event.reason.normalize("NFC").trim().replace(/\s+/gu, " ");
    if (!text || Buffer.byteLength(text) > 512) continue;
    try { assertNoSecrets(text); } catch { continue; }
    if (!groups.has(text)) groups.set(text, new Set());
    groups.get(text).add(event.request_id + "/" + event.ticket_id);
  }
  const decisions = new Map((ledger.correction_decisions || []).filter(d => d.project_id === projectId).map(d => [d.id, d]));
  const candidates = [];
  for (const [text, sources] of groups) {
    if (sources.size < 2) continue;
    const id = crypto.createHash("sha256").update(JSON.stringify([projectId, text])).digest("hex");
    const decision = decisions.get(id);
    candidates.push({ id, text, count: sources.size, sources: [...sources], status: decision?.status || "pending", decided_at: decision?.timestamp });
  }
  return candidates;
}

const common = new Set(["the", "and", "for", "fix", "bug", "refactor", "test", "add", "오류", "수정", "추가", "기능", "개선", "변경", "테스트", "처리"]);
function terms(text) {
  return new Set((text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || []).filter(word => !common.has(word)));
}

function selectGuidance(ledger, projectId, ticket) {
  const query = typeof ticket === "string" ? ticket : [ticket.title, ticket.goal, ...(ticket.scope || [])].join(" ");
  const words = terms(query);
  const latest = new Map();
  for (const event of ledger.events) {
    if (event.kind !== "USER_REVIEW" || event.project_id !== projectId) continue;
    latest.set(event.request_id + "/" + event.ticket_id, event);
  }
  const results = [];
  for (const [source, event] of latest) {
    if (event.status !== "accepted" || !event.lesson) continue;
    const keywords = terms([event.title, event.lesson].join(" "));
    const score = [...words].filter(word => keywords.has(word)).length;
    if (score) results.push({ source, text: event.lesson, score });
  }
  const lessons = results.reverse().sort((a, b) => b.score - a.score).slice(0, 2)
    .map(({ source, text }) => ({ source, text }));
  const rules = corrections(ledger, projectId).filter(item => item.status === "approved")
    .sort((a, b) => b.decided_at.localeCompare(a.decided_at)).slice(0, 2)
    .map(({ id, text }) => ({ source: "correction:" + id, text }));
  return [...rules, ...lessons];
}

module.exports = { selectGuidance, corrections };
