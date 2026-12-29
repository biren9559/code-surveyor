// What every page shares: building elements, talking to the server, dialogs, and wording.
// Text from repositories and tickets is untrusted, so every element is built with h(),
// which only ever sets text, never HTML.

export const $ = (id) => document.getElementById(id);

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith('on')) el.addEventListener(name.slice(2), value);
    else if (name === 'value') el.value = value;
    else if (name === 'checked') el.checked = value;
    else if (name === 'style') for (const [key, v] of Object.entries(value)) el.style.setProperty(key, v);
    else el.setAttribute(name, value === true ? '' : value);
  }
  el.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false && c !== ''));
  return el;
}

const ICONS = {
  overview: 'M2.5 4 6 2.5l4 1.5 3.5-1.5V12L10 13.5 6 12l-3.5 1.5zM6 2.5V12M10 4v9.5',
  findings: 'M3.5 14V2.5h8L9.5 6l2 3.5h-8',
  issues: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 5v3.5M8 10.8v.2',
  export: 'M8 10V2.5M5 5l3-3 3 3M3 9.5v4h10v-4',
  reviews: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 4.5V8l2.5 1.5',
  projects: 'M2.5 3h4.5v4.5H2.5zM9 3h4.5v4.5H9zM2.5 9.5h4.5V13H2.5zM9 9.5h4.5V13H9z',
  done: 'm3.5 8.5 3 3 6-7',
  failed: 'm4 4 8 8M12 4l-8 8',
  running: 'M8 2.5A5.5 5.5 0 1 1 2.5 8',
  waiting: 'M8 9.2a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4z',
  skipped: 'M4 8h8',
};

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', `icon ${name}`);
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  line.setAttribute('d', ICONS[name]);
  svg.append(line);
  return svg;
}

export async function api(method, url, body) {
  let response;
  try {
    response = await fetch(url, {
      method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
    });
  } catch {
    throw new Error('The app is not answering. Check that it is still running in the terminal.');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

let noticeTimer;
export function notify(message, bad = false) {
  const box = $('notice');
  box.textContent = message;
  box.className = bad ? 'on bad' : 'on';
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { box.className = ''; }, bad ? 8000 : 3000);
}

/** Runs an action from a button, holding the button until it is done. */
export const act = (work) => async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await work();
  } catch (error) {
    notify(error.message, true);
  } finally {
    button.disabled = false;
  }
};

// State ------------------------------------------------------------------------------

export const NO_FILTER = { view: 'ready', kind: '', priority: '', folder: null, text: '' };

export const app = {
  status: null, categories: [], projects: [], data: null, dataText: '', error: null,
  /** False until the first answer from the server, so a page is never shown as empty by mistake. */
  loaded: false,
  filter: { ...NO_FILTER },
  handoff: { which: 'ready', format: 'json' },
  picked: new Set(),
  /** Set by app.js, so that pages can ask for a redraw or for fresh data. */
  render: null, load: null,
};

/** #/p/<project>/<tab>/<finding> */
export function route() {
  const [, kind, id, tab, item] = location.hash.split('/');
  return kind === 'p' && Number(id) ? { project: Number(id), tab: tab || 'overview', item: Number(item) || null } : { project: null };
}

export const wasReviewed = () => app.data.runs.some((r) => r.options.scope === 'review');
export const activeRun = () => app.data?.runs.find((r) => r.active) ?? null;

// Wording ----------------------------------------------------------------------------

export const PRIORITY = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
export const PRIORITIES = Object.keys(PRIORITY);
export const byPriority = (a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || a.id - b.id;
export const VIEWS = {
  ready: { label: 'Ready to hand over', test: (f) => f.verdict === 'confirmed' && (f.status === 'open' || f.status === 'approved') },
  approved: { label: 'Approved', test: (f) => f.status === 'approved' },
  unsure: { label: 'Needs a decision', test: (f) => f.status === 'open' && (f.verdict === 'uncertain' || f.verdict === 'unchecked') },
  done: { label: 'Done', test: (f) => f.status === 'done' },
  dismissed: { label: 'Dismissed', test: (f) => f.status === 'dismissed' },
  rejected: { label: 'Disproved', test: (f) => f.verdict === 'rejected' && f.status !== 'done' && f.status !== 'dismissed' && f.status !== 'approved' },
};
export const RUN = { running: 'Running', done: 'Finished', stopped: 'Stopped early', failed: 'Failed', cancelled: 'Stopped by you' };
export const RUN_ICON = { running: 'running', done: 'done', stopped: 'skipped', failed: 'failed', cancelled: 'skipped' };

export const plural = (n, noun) => `${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`;
export const money = (n) => `$${n.toFixed(2)}`;
export const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** For use inside a sentence: "Wrong logic" becomes "wrong logic", "API misuse" stays. */
export const inline = (label) => (/^[A-Z][a-z]/.test(label) ? label[0].toLowerCase() + label.slice(1) : label);
export const category = (id) => app.categories.find((c) => c.id === id);
export const subLabel = (f) => category(f.category)?.subcategories.find((s) => s.id === f.subcategory)?.label ?? f.subcategory;
export const placeOf = (f) => (f.evidence[0] ? `${f.evidence[0].file}:${f.evidence[0].startLine}` : f.filesToChange[0]?.path ?? 'Whole repository');
export function took(run) {
  const minutes = (new Date(run.finishedAt ?? Date.now()) - new Date(run.startedAt)) / 60_000;
  return minutes < 1 ? 'under a minute' : minutes < 90 ? `${Math.round(minutes)} min` : `${(minutes / 60).toFixed(1)} hours`;
}

/** Like the marks on a levelling staff: the more of the four bars, the more urgent. */
export const level = (p) => h('span', { class: `level ${p}`, 'aria-hidden': 'true' }, h('i'), h('i'), h('i'), h('i'));
export const priority = (p) => h('span', { class: `priority ${p}` }, level(p), PRIORITY[p]);

/**
 * Shows `code` in backticks as code. Backticks inside code, as in run(`x`), belong to
 * that code and stay, so only a pair that stands apart like a word counts.
 */
const CODE = /((?<=^|\s|(?:^|\s)\()`[^`\n]+`(?=$|[\s.,;:!?)]))/;
export const rich = (text) => text.split(CODE).map((part, i) => (i % 2 ? h('code', null, part.slice(1, -1)) : part));

export const listOf = (items, props, tag = 'ul') => h(tag, props, items.map((i) => h('li', null, h('span', null, rich(i)))));
export const section = (title, ...body) => h('section', null, h('h3', null, title), ...body);
export const page = (name, ...content) => h('div', { class: 'page', 'data-scroll': name }, h('div', { class: 'in' }, ...content));
export const empty = (title, text, ...actions) => h('div', { class: 'empty' }, h('h2', null, title), text && h('p', { class: 'soft' }, text), ...actions);

/** Links come from the issue tracker; only ordinary web addresses are followed. */
export const safeLink = (url) => (/^https?:\/\//i.test(url) ? url : undefined);

// Dialogs ------------------------------------------------------------------------------

export function openDialog(title, build) {
  const problem = h('p', { class: 'problem', role: 'alert' });
  const dialog = h('dialog', { 'aria-label': title });
  const close = () => dialog.close();
  const { fields, submit, onsubmit, danger } = build(close);
  const button = h('button', { class: danger ? 'main danger' : 'main', type: 'submit' }, submit);
  dialog.append(h('form', {
    onsubmit: async (event) => {
      event.preventDefault();
      button.disabled = true;
      problem.textContent = '';
      try {
        await onsubmit(new FormData(event.target));
        close();
      } catch (error) {
        problem.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    },
  }, h('h2', null, title), h('div', { class: 'fields' }, fields, problem),
  h('div', { class: 'foot' }, h('button', { type: 'button', onclick: close }, 'Cancel'), button)));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

export const field = (label, input, note) => h('label', null, label, input, note && h('span', { class: 'note' }, note));

const choice = (name, label, options, chosen) =>
  field(label, h('select', { name }, options.map(([value, text]) => h('option', { value, selected: value === chosen }, text))));

/** Model, thoroughness, and spending limit: the same for reviews and tickets. */
function runSettings(withDepth) {
  const plan = app.status?.claude.billing === 'plan';
  return [
    h('div', { class: 'pair' },
      choice('model', 'Claude model', [['opus', 'Opus (most accurate)'], ['sonnet', 'Sonnet (about half the price)'], ['haiku', 'Haiku (cheapest)']], 'opus'),
      withDepth && choice('depth', 'Thoroughness', [['standard', 'Standard'], ['deep', 'Deep (one reviewer per topic)']], 'standard')),
    field('Spending limit in US dollars',
      h('input', { type: 'number', name: 'budgetUsd', min: '0.5', max: '500', step: '0.5', value: withDepth ? '10' : '5', required: true }),
      plan ? 'The review stops here and keeps what it found. You are signed in with a Claude plan, so this counts against your plan’s usage; the dollars are what the same work costs on the API.'
        : 'The review stops here and keeps what it found. This is billed to your Claude API account.'),
  ];
}

async function startRun(body) {
  await api('POST', `/api/projects/${app.data.project.id}/runs`, { ...body, budgetUsd: Number(body.budgetUsd) });
  await app.load();
}

export function openReview() {
  openDialog(`Review ${app.data.project.name}`, () => ({
    submit: 'Start review',
    fields: [
      h('fieldset', null, h('legend', null, 'What to look for'),
        app.categories.filter((c) => c.scope !== 'issue').map((c) => h('label', { class: 'tick' },
          h('input', { type: 'checkbox', name: 'categories', value: c.id, checked: true }),
          h('span', null, c.label, h('span', { class: 'note' }, c.subcategories.map((s, i) => (i ? inline(s.label) : s.label)).join(', ')))))),
      ...runSettings(true),
      h('p', { class: 'note' }, 'The code is sent to Claude to be read. Reviewers can open files in this repository and nothing else; they can’t change files, run commands, or open files that usually hold secrets, such as .env.'),
    ],
    onsubmit: async (form) => {
      await startRun({ ...Object.fromEntries(form), scope: 'review', categories: form.getAll('categories') });
      location.hash = `#/p/${app.data.project.id}/overview`;
    },
  }));
}

export function openIssueRun(ids) {
  openDialog(`Suggest ${ids.length === 1 ? 'a fix' : `fixes for ${ids.length} issues`}`, () => ({
    submit: 'Start',
    fields: runSettings(false),
    onsubmit: async (form) => {
      await startRun({ ...Object.fromEntries(form), scope: 'issues', issueIds: ids });
      app.picked.clear();
      app.render();
    },
  }));
}

export const reviewButton = () => h('button', { class: 'main', disabled: Boolean(activeRun()) || !app.status?.claude.ready, onclick: openReview },
  wasReviewed() ? 'Review again' : 'Start a review');
