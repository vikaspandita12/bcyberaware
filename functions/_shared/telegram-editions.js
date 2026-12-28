import { editions, angle } from "./editions.js";
import { pickRoundup } from "./news-alerts.js";

const esc = s => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
const cut = (s,n) => { const t = String(s || "").replace(/\s+/g," ").trim(); return t.length > n ? t.slice(0,n-1)+"…" : t; };
const dayLabel = now => new Date(now).toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric",timeZone:"Asia/Kolkata"});
const footer = site => `🛡️ BCyberAware by Vikas Pandita · <a href="${esc(site)}">Live advisory dashboard</a>`;
const linkable = u => {
  try { return typeof u === "string" && u.length <= 360 && ["http:","https:"].includes(new URL(u).protocol); } catch { return false; }
};
export function storyLink(a) {
  const title = esc(cut(a.title,150));
  return linkable(a.source_url) ? `<a href="${esc(a.source_url)}">${title}</a>` : title;
}
export function sourceLabel(a) {
  return /^https?:\/\/news\.google\.com\//i.test(a.source_url || "") ? "Google News · secondary reporting" : cut(a.source || "Source",100);
}
export function formatSecurityTake(payload, now, site) {
  const {lead} = editions(payload,now);
  if (!lead) return null;
  const [question, next] = angle(lead);
  return [
    `🎯 <b>Vikas’s Security Take · ${dayLabel(now)}</b>`,
    `<b>Today’s focus</b>\n${storyLink(lead)}\n<i>${esc(sourceLabel(lead))}</i>`,
    `<b>Why it matters</b>\n${esc(cut(lead.priority?.reasons?.join(" · ") || "Assess whether your organisation is exposed to the reported issue.",220))}`,
    `<b>Leadership question</b>\n${esc(question)}`,
    `<b>What to do</b>\n${esc(cut(lead.action?.do_now || next,300))}`,
    "Automated practitioner guidance based on the live feed. Verify applicability with the source.",
    footer(site),
    "#VikasSecurityTake #CyberSecurity",
  ].join("\n\n");
}

export function formatCisoCorner(payload, now, site) {
  const {week,urgent,exploited} = editions(payload,now);
  const focus = urgent[0] || exploited[0] || week[0];
  if (!focus) return null;
  const lead = [
    `🌆 <b>CISO Corner · ${dayLabel(now)}</b>`,
    `<b>Executive risk snapshot</b>\nPast 7 days in the current feed: ${urgent.length} marked Act Now · ${exploited.length} flagged as exploited.`,
    `<b>Priority for leadership</b>\n${storyLink(focus)}\n<i>${esc(sourceLabel(focus))}</i>`,
    `<b>Decision to drive</b>\n${esc(cut(focus.action?.do_now || angle(focus)[1],280))}`,
    "<b>Board question</b>\nWhich critical services are exposed, who owns the risk and when will remediation be verified?",
    `<b>Today in cyber · ${dayLabel(now)}</b>`,
  ];
  const end = ["Automated executive brief · based on the current feed.", footer(site), "#CISOCorner #TodayInCyber #News"];
  const rows = pickRoundup(payload,now,8).filter(a=>a.ts <= now && !/^withdrawn advisory\b/i.test(a.title));
  for (const [i,a] of rows.entries()) {
    const row = `${i+1}. ${storyLink(a)}\n<i>${esc(sourceLabel(a))}</i>`;
    if ([...lead,row,...end].join("\n\n").length > 3900) break;
    lead.push(row);
  }
  if (!rows.length) lead.push("No qualifying news from the last 24 hours in this snapshot.");
  return [...lead,...end].join("\n\n");
}
