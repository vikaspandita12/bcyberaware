const DAY = 86400000;
export function editions(feed, now) {
  const stories = [...(feed.advisories || []), ...(feed.news || []), ...(feed.exploits || [])]
    .filter(a => a?.title && !/^withdrawn advisory\b/i.test(a.title) && a.ts <= now && a.ts > now - 7 * DAY)
    .sort((a,b) => (b.priority?.score || 0) - (a.priority?.score || 0) || b.ts - a.ts);
  function distinct(rows) {
    const seen = new Set();
    return rows.filter(a => {
      const keys = [a.title.trim().toLowerCase(), ...(a.cve_ids || [])];
      if (keys.some(k => seen.has(k))) return false;
      keys.forEach(k => seen.add(k));
      return true;
    });
  }
  const week = distinct(stories);
  const today = distinct(stories.filter(a => a.ts > now - DAY));
  return { chai: today.slice(0,5), lead: today[0], week,
    urgent: week.filter(a => a.priority?.label === 'ACT NOW'),
    exploited: week.filter(a => a.exploit_in_wild === true) };
}

export function angle(a) {
  if (a.exploit_in_wild) return ['Where are we exposed?', 'Ask the service owner to confirm affected versions and external access. Check for signs of compromise even after patching.'];
  if (a.category === 'news') return ['Could this affect a supplier?', 'Trace the services and data you share with the organisation. Ask the supplier what changed and which customers are affected before escalating.'];
  if (a.patch_available) return ['How will we verify the fix?', 'Ask the owner to confirm affected versions, agree a maintenance window and verify the installed version after rollout.'];
  return ['Which service depends on this?', 'Match the advisory to your inventory. Identify the business owner and confirm whether the affected feature is enabled before assigning urgency.'];
}
