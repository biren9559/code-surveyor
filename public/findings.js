// The Findings page: filters on top, the list, and the chosen finding with its work order.
import {
  act, activeRun, api, app, byPriority, category, empty, h, inline, level, listOf, NO_FILTER, notify, page, placeOf, PRIORITIES, PRIORITY,
  priority, reviewButton, rich, route, safeLink, section, subLabel, VIEWS, wasReviewed,
} from './ui.js';
import { fileOf, tileName, tileOf } from './overview.js';

const EFFORT = { small: 'Small job', medium: 'Medium job', large: 'Large job' };
const STATUS = { open: 'Open', approved: 'Approved', dismissed: 'Dismissed', done: 'Done' };
const VERDICT = {
  confirmed: 'Confirmed by a second reviewer',
  uncertain: 'The second reviewer could not settle this',
  rejected: 'The second reviewer disagreed',
  unchecked: 'Not double-checked yet',
};

export const isWide = () => matchMedia('(min-width: 1081px)').matches;
const mapOf = () => app.data.runs.find((r) => r.coverage)?.coverage.map ?? [];

/** Kind is "defect" for a whole category, or "defect/logic" for one part of it. */
function matches(f, filter, map) {
  const [kind, sub] = filter.kind.split('/');
  const words = filter.text.toLowerCase().split(/\s+/).filter(Boolean);
  const text = `${f.title} ${placeOf(f)} ${f.problem} FIX-${f.id}`.toLowerCase();
  const file = fileOf(f);
  return (!kind || f.category === kind) && (!sub || f.subcategory === sub)
    && (filter.folder === null || (file !== null && tileOf(map, file)?.path === filter.folder))
    && words.every((w) => text.includes(w));
}

export function renderFindings(findings, chosenId) {
  const { data, filter } = app;
  if (!findings.length) {
    const busy = activeRun();
    return page('findings', busy ? empty('Findings appear here as they are confirmed', 'You can leave this page; the review goes on while the app is running.')
      : wasReviewed() ? empty('Nothing was found', 'See the Reviews page for what was read and whether any step failed.')
        : empty('This code has not been reviewed yet', 'Start a review to fill this list.', reviewButton()));
  }
  const map = mapOf();
  const inView = findings.filter(VIEWS[filter.view].test);
  const matching = inView.filter((f) => matches(f, filter, map));
  const shown = matching.filter((f) => !filter.priority || f.priority === filter.priority).sort(byPriority);
  const chosen = findings.find((f) => f.id === chosenId) ?? (isWide() ? shown[0] : null);
  const base = `#/p/${data.project.id}/findings`;
  const set = (patch) => { Object.assign(app.filter, patch); if (route().item) location.hash = base; else app.render(); };
  const narrowed = filter.kind || filter.priority || filter.text || filter.folder !== null;
  const tile = filter.folder !== null && map.find((t) => t.path === filter.folder);

  return h('div', { class: `desk${chosenId && chosen ? ' open' : ''}` },
    h('div', { class: 'filters' },
      h('input', { type: 'search', placeholder: 'Search title, file, or text', 'aria-label': 'Search findings', value: filter.text, oninput: (e) => set({ text: e.target.value }) }),
      h('select', { 'aria-label': 'Show', onchange: (e) => set({ view: e.target.value }) },
        Object.entries(VIEWS).map(([id, v]) => [id, v, findings.filter(v.test).length]).filter(([id, , n]) => n || id === 'ready' || id === filter.view)
          .map(([id, v, n]) => h('option', { value: id, selected: id === filter.view }, `${v.label} (${n})`))),
      h('select', { 'aria-label': 'Kind', onchange: (e) => set({ kind: e.target.value }) },
        h('option', { value: '' }, 'Every kind'),
        app.categories.map((c) => {
          const own = inView.filter((f) => f.category === c.id);
          if (!own.length && filter.kind.split('/')[0] !== c.id) return null;
          return h('optgroup', { label: c.label }, h('option', { value: c.id, selected: filter.kind === c.id }, `${c.label} (${own.length})`),
            c.subcategories.map((s) => {
              const n = own.filter((f) => f.subcategory === s.id).length;
              const value = `${c.id}/${s.id}`;
              return (n > 0 || filter.kind === value) && h('option', { value, selected: filter.kind === value }, `${s.label} (${n})`);
            }));
        })),
      h('div', { class: 'levels', role: 'group', 'aria-label': 'Priority' }, PRIORITIES.map((p) => h('button', {
        'aria-pressed': String(filter.priority === p), 'aria-label': PRIORITY[p], title: PRIORITY[p], onclick: () => set({ priority: filter.priority === p ? '' : p }),
      }, level(p), matching.filter((f) => f.priority === p).length))),
      tile && h('span', { class: 'chip' }, `In ${tileName(map, tile)}`),
      narrowed && h('button', { class: 'quiet', onclick: () => set({ ...NO_FILTER, view: filter.view }) }, 'Clear filters')),
    h('ul', { class: 'rows', 'data-scroll': 'rows' }, shown.length ? shown.map((f) => h('li', { class: ['done', 'dismissed'].includes(f.status) && 'off' },
      h('a', { href: `${base}/${f.id}`, 'aria-current': f === chosen && 'true' },
        level(f.priority), h('span', { class: 'what' }, h('strong', null, rich(f.title)), h('span', { class: 'path soft' }, placeOf(f)),
          h('span', { class: 'soft' }, `${PRIORITY[f.priority]}, ${inline(subLabel(f))}`, f.status === 'approved' && ', approved')))))
      : h('li', { class: 'none soft' }, narrowed ? 'No finding matches these filters.' : 'Nothing here. Choose another group above.')),
    h('div', { class: 'detail', 'data-scroll': `detail-${chosen?.id}` }, chosen ? renderDetail(chosen, base) : ''));
}

function numbered(e) {
  return h('pre', { style: { 'counter-reset': `line ${e.startLine - 1}` } }, e.code.split('\n').map((line) => h('span', { class: 'ln' }, `${line}\n`)));
}

function renderDetail(f, base) {
  const issue = f.issueId && app.data.issues.find((i) => i.id === f.issueId);
  const setStatus = (status, said) => act(async () => {
    await api('PATCH', `/api/findings/${f.id}`, { status });
    notify(said);
    await app.load();
  });
  const copy = act(async () => {
    const pack = await api('GET', `/api/findings/${f.id}/package`);
    await navigator.clipboard.writeText(pack.prompt);
    notify('Work order copied. Paste it into any coding agent.');
  });
  const settled = f.status === 'done' || f.status === 'dismissed';
  return h('article', null,
    h('a', { class: 'button back', href: base }, 'Back to the list'),
    h('header', null,
      h('p', { class: 'meta soft' }, h('span', { class: 'chip' }, `FIX-${f.id}`), priority(f.priority),
        h('span', null, `${category(f.category)?.label}, ${inline(subLabel(f))}`), h('span', null, EFFORT[f.effort]),
        f.status !== 'open' && h('span', { class: 'chip strong' }, STATUS[f.status])),
      h('h1', null, rich(f.title)),
      h('div', { class: 'actions' },
        h('button', { class: 'main', onclick: copy }, 'Copy work order'),
        f.status === 'open' && h('button', { onclick: setStatus('approved', 'Approved') }, 'Approve'),
        !settled && h('button', { onclick: setStatus('done', 'Marked as done') }, 'Mark as done'),
        !settled && h('button', { onclick: setStatus('dismissed', 'Dismissed') }, 'Dismiss'),
        f.status !== 'open' && h('button', { class: 'quiet', onclick: setStatus('open', 'Reopened') }, 'Reopen'))),
    issue && h('p', null, 'For the issue ', issue.url ? h('a', { href: safeLink(issue.url), target: '_blank', rel: 'noreferrer' }, `#${issue.number} ${issue.title}`) : issue.title),
    section(f.category === 'feature' ? 'What is missing' : 'Problem', h('p', null, rich(f.problem))),
    f.impact && section('Why it matters', h('p', null, rich(f.impact))),
    f.evidence.length > 0 && section('In the code', f.evidence.map((e) => h('figure', null, h('figcaption', null, e.file), numbered(e)))),
    h('div', { class: `verdict ${f.verdict}` }, h('strong', null, VERDICT[f.verdict]), h('p', null, rich(f.verdictReason))),
    h('div', { class: 'order' },
      h('div', { class: 'title' }, h('h2', null, 'Work order'),
        h('a', { class: 'button push', href: `/api/findings/${f.id}/package`, download: `FIX-${f.id}.json` }, 'Download JSON')),
      section('What to do', h('p', null, rich(f.solution)), f.steps.length > 0 && listOf(f.steps, null, 'ol')),
      f.correction && h('section', { class: 'correction' }, h('h3', null, 'Correction from the second reviewer'), h('p', null, rich(f.correction))),
      f.filesToChange.length > 0 && section('Files to change', h('ul', { class: 'files' }, f.filesToChange.map((c) => h('li', null, h('code', null, c.path), h('span', null, rich(c.change)))))),
      f.acceptanceCriteria.length > 0 && section('Done when', listOf(f.acceptanceCriteria, { class: 'criteria' })),
      f.tests.length > 0 && section('Tests to add or update', listOf(f.tests)),
      f.risks.length > 0 && section('Watch out for', listOf(f.risks))));
}
