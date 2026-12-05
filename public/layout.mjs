export const sortModes = {
  manual: 'Manual', attention: 'Needs attention', status: 'Status', activity: 'Latest activity',
  alphabetical: 'Alphabetical', priority: 'Recovery priority', unreviewed: 'Unreviewed first',
};

export const defaults = Object.freeze({ sort: 'manual', columns: 'auto', density: 'standard', order: Object.freeze([]) });
export const columnChoices = ['auto', '2', '3', '4', '5', '6'];
export const densityChoices = ['standard', 'compact'];
const priorities = { high: 0, normal: 1, low: 2 };
const statuses = ['running', 'input', 'completed', 'quota', 'billing', 'error', 'hold', 'interrupted', 'unknown'];

export function appendProjects(order, ids) {
  return [...new Set([...order, ...ids])];
}

export function moveProject(order, id, target, placement) {
  if (id === target || !order.includes(id) || !order.includes(target)) return order;
  const next = order.filter(item => item !== id);
  next.splice(next.indexOf(target) + (placement === 'after' ? 1 : 0), 0, id);
  return next;
}

function attentionRank(project) {
  if (project.hidden || project.prefs.hold) return 8;
  if (project.status === 'input') return 0;
  if (['error', 'billing'].includes(project.status)) return 1;
  if (project.recovery?.readyForReview) return 2;
  if (project.status === 'quota') return 3;
  if (project.status === 'interrupted') return 4;
  if (project.status === 'running') return 5;
  return project.status === 'completed' ? 6 : 7;
}

export function sortProjects(projects, layout) {
  const rank = new Map(appendProjects(layout.order, projects.map(project => project.id)).map((id, index) => [id, index]));
  const compare = {
    manual: () => 0,
    attention: (a, b) => attentionRank(a) - attentionRank(b),
    status: (a, b) => statuses.indexOf(a.prefs.hold ? 'hold' : a.status) - statuses.indexOf(b.prefs.hold ? 'hold' : b.status),
    activity: (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
    alphabetical: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }),
    priority: (a, b) => priorities[a.prefs.priority] - priorities[b.prefs.priority],
    unreviewed: (a, b) => Number(Boolean(b.reviewUpdate)) - Number(Boolean(a.reviewUpdate)),
  }[layout.sort];
  return [...projects].sort((a, b) => compare(a, b) || rank.get(a.id) - rank.get(b.id));
}
