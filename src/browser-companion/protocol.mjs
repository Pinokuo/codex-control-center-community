export const companionId = 'bpeonjhcdbciijdnjbadglkimndonjcl';
export const dashboardOrigin = 'http://127.0.0.1:4178';
export const dashboardOrigins = Object.freeze([dashboardOrigin]);
export const companionProtocol = 1;
export const workspaceDefaults = Object.freeze({ arrange: true, percent: 40, side: 'left', monitor: 'primary' });
export const workspacePercent = Object.freeze({ min: 20, max: 80, step: 5, presets: [30, 40, 50, 60, 70] });

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const route = new RegExp('^(/g/g-p-[a-z0-9-]+)?/c/(' + uuid + ')/?$', 'i');

export function chatgptLink(value) {
  if (typeof value !== 'string' || value.length > 1024) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || !['chatgpt.com', 'chat.openai.com'].includes(url.hostname) ||
        url.username || url.password || url.port) return null;
    const match = route.exec(url.pathname);
    if (!match) return null;
    const id = match[2].toLowerCase();
    return { id, url: 'https://chatgpt.com' + (match[1] ?? '') + '/c/' + id };
  } catch {
    return null;
  }
}

export function validWorkspaceLayout(value) {
  return value && Object.keys(value).length === 4 && typeof value.arrange === 'boolean' &&
    Number.isInteger(value.percent) && value.percent >= workspacePercent.min && value.percent <= workspacePercent.max &&
    value.percent % workspacePercent.step === 0 && ['left', 'right'].includes(value.side) &&
    typeof value.monitor === 'string' && /^(?:primary|[a-z0-9_-]{1,64})$/i.test(value.monitor);
}

export function browserBounds(workArea, layout) {
  const width = Math.floor(workArea.width * layout.percent / 100);
  return { left: workArea.left + (layout.side === 'right' ? workArea.width - width : 0),
    top: workArea.top, width, height: workArea.height };
}

export function validDisplay(value) {
  const rect = area => area && ['left', 'top', 'width', 'height'].every(key =>
    Number.isInteger(area[key]) && Math.abs(area[key]) <= 65_536) && area.width > 0 && area.height > 0;
  return value && typeof value.isPrimary === 'boolean' && rect(value.bounds) && rect(value.workArea);
}
