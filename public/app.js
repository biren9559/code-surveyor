// The frame around every page: loading, the side rail, the smaller pages, and drawing.
import {
  $, act, activeRun, api, app, byPriority, empty, field, h, icon, level, listOf, money, NO_FILTER, notify, openDialog, openIssueRun, page,
  plural, PRIORITIES, PRIORITY, priority, reviewButton, rich, route, RUN, RUN_ICON, safeLink, section, took, VIEWS, wasReviewed, when,
} from './ui.js';
import { pipeline, renderOverview, stagesOf } from './overview.js';
import { isWide, renderFindings } from './findings.js';

const TRIAGE = {
  actionable: 'Fix suggested', needs_info: 'Needs more information', already_fixed: 'Looks already fixed', not_actionable: 'Nothing to change in the code',
};

app.load = async function load({ quiet = false } = {}) {
  const { project } = route();
  try {
    const [projects, data] = await Promise.all([api('GET', '/api/projects'), project ? api('GET', `/api/projects/${project}`) : null]);
    if (route().project !== project) return;
    const text = JSON.stringify([projects, data]);
    if (quiet && text === app.dataText && !app.error) return;
    Object.assign(app, { projects, data, dataText: text, error: null, loaded: true });
  } catch (error) {
    if (quiet && app.error) return;
    Object.assign(app, { error: error.message, data: null, loaded: true });
  }
  app.render();
};

// Look for news often while a review runs, rarely otherwise.
(async function watch() {
  for (;;) {
    await new Promise((r) => setTimeout(r, activeRun() ? 1500 : 10_000));
    if (!document.hidden && !document.querySelector('dialog')) await app.load({ quiet: true }).catch(console.error);
  }
})();

// Side rail ----------------------------------------------------------------------------

function renderRail() {
  const { claude } = app.status ?? {};
  const { project, tab } = route();
  const { data } = app;
  const link = (id, label, count) => h('a', { href: `#/p/${project}/${id}`, 'aria-current': tab === id && 'page' }, icon(id), label, count > 0 && h('span', { class: 'n' }, count));
  return [
    h('a', { class: 'brand', href: '#/' }, h('img', { src: '/icon.svg', alt: '', width: 28, height: 28 }), 'Code Surveyor'),
    h('nav', { 'aria-label': 'Main' },
      h('a', { href: '#/', 'aria-current': !project && 'page' }, icon('projects'), 'Projects', app.projects.length > 0 && h('span', { class: 'n' }, app.projects.length)),
      project && app.projects.length > 0 && h('select', { 'aria-label': 'Project', onchange: (e) => { location.hash = `#/p/${e.target.value}`; } },
        !app.projects.some((p) => p.id === project) && h('option', { selected: true }, 'Choose a project'),
        app.projects.map((p) => h('option', { value: p.id, selected: p.id === project }, p.name))),
      data && [link('overview', 'Overview'), link('findings', 'Findings', data.findings.filter(VIEWS.ready.test).length), link('issues', 'Issues', data.issues.length),
        link('export', 'Export'), link('reviews', 'Reviews')]),
    claude && h('p', { class: `engine${claude.ready ? '' : ' bad'}` },
      claude.ready ? [h('strong', null, `Claude Code ${claude.version}`), claude.billing === 'plan' ? 'On your Claude plan' : 'Billed to your API account'] : claude.problem),
  ];
}

// Projects -----------------------------------------------------------------------------

function projectFields() {
  const place = h('input', { name: 'location', required: true, autocomplete: 'off', spellcheck: 'false' });
  const branch = field('Branch', h('input', { name: 'branch', autocomplete: 'off', spellcheck: 'false', placeholder: 'Main branch' }));
  const placeNote = h('span', { class: 'note' });
  const placeLabel = h('span');
  const choose = (kind) => {
    const isRepo = kind === 'repo';
    placeLabel.textContent = isRepo ? 'Link' : 'Folder path';
    place.placeholder = isRepo ? 'https://github.com/owner/name' : 'C:\\Work\\my-app';
    placeNote.textContent = isRepo ? 'GitHub or GitLab. The app downloads its own copy.' : 'Reviewed as it is now, including changes you have not committed. Nothing in it is changed.';
    branch.hidden = !isRepo;
    if (!isRepo) branch.querySelector('input').value = '';
  };
  const option = (value, label, checked) => h('label', null, h('input', { type: 'radio', name: 'kind', value, checked, onchange: () => choose(value) }), h('span', null, label));
  choose('repo');
  return [
    h('fieldset', { class: 'switch' }, h('legend', null, 'Where the code is'), option('repo', 'Repository link', true), option('folder', 'Folder on this computer')),
    h('label', null, placeLabel, place, placeNote),
    h('div', { class: 'pair' }, h('label', null, 'Name', h('input', { name: 'name', autocomplete: 'off', placeholder: 'Same as the code' })), branch),
  ];
}

async function createProject(form) {
  const { kind, ...body } = Object.fromEntries(form);
  const made = await api('POST', '/api/projects', body);
  location.hash = `#/p/${made.id}`;
}

/** Kept between redraws, so nothing that is being typed is lost. */
let firstForm = null;
function buildFirstForm() {
  const problem = h('p', { class: 'problem', role: 'alert' });
  return h('form', { class: 'panel', onsubmit: async (event) => {
    event.preventDefault();
    const button = event.target.querySelector('.main');
    button.disabled = true;
    problem.textContent = '';
    try {
      await createProject(new FormData(event.target));
      firstForm = null;
    } catch (error) {
      problem.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  } }, projectFields(), problem, h('div', null, h('button', { class: 'main', type: 'submit' }, 'Create project')));
}

function renderHome() {
  if (!app.projects.length) {
    firstForm ??= buildFirstForm();
    return h('div', { class: 'page first' }, h('div', { class: 'in' },
      h('h1', null, 'Survey a codebase'),
      h('p', { class: 'lead' }, 'Claude reads all of the code, a second reviewer tries to disprove each finding, and what is left becomes work orders for you or any coding agent.'),
      firstForm));
  }
  return page('home',
    h('div', { class: 'title' }, h('h1', null, 'Projects'),
      h('button', { class: 'main push', onclick: () => openDialog('New project', () => ({ submit: 'Create project', fields: projectFields(), onsubmit: createProject })) }, 'New project')),
    h('div', { class: 'panel flush' }, h('table', null,
      h('thead', null, h('tr', null, ['Project', 'Last review', 'Files opened', 'Ready to hand over'].map((t) => h('th', { scope: 'col' }, t)))),
      h('tbody', null, app.projects.map((p) => h('tr', null,
        h('td', null, h('a', { href: `#/p/${p.id}` }, p.name), h('span', { class: 'path soft' }, p.location)),
        h('td', { 'data-label': 'Last review' }, p.lastRun ? [h('span', { class: `chip ${p.lastRun.status}` }, icon(RUN_ICON[p.lastRun.status]), RUN[p.lastRun.status]), h('span', { class: 'soft' }, when(p.lastRun.startedAt))] : h('span', { class: 'soft' }, 'Not reviewed yet')),
        h('td', { 'data-label': 'Files opened' }, p.coverage ? `${p.coverage.filesRead.toLocaleString()} of ${p.coverage.files.toLocaleString()}` : ''),
        h('td', { 'data-label': 'Ready to hand over' }, h('span', { class: 'counts' }, PRIORITIES.filter((k) => p.ready[k]).map((k) =>
          h('span', { title: `${p.ready[k]} ${PRIORITY[k].toLowerCase()}` }, level(k), p.ready[k], h('span', { class: 'hidden' }, ` ${PRIORITY[k].toLowerCase()}`)))))))))));
}

// Project head and progress ----------------------------------------------------------------

function renderHead() {
  const { project, runs } = app.data;
  const last = runs.find((r) => r.commit) ?? runs[0];
  const branch = last?.branch ?? project.branch;
  return h('div', { class: 'head' },
    h('div', null, h('h1', null, project.name),
      h('p', { class: 'path soft' }, project.location, branch && h('span', { class: 'chip' }, branch), last?.commit && h('span', { class: 'chip' }, last.commit.slice(0, 7)))),
    h('div', { class: 'actions push' }, h('button', { class: 'quiet', onclick: () => removeProject(project) }, 'Delete project'), reviewButton()));
}

function renderProgress(run) {
  return h('div', { class: 'progress' }, icon('running'),
    h('span', { class: 'steps-done' }), h('progress', { 'aria-label': 'Steps finished' }), h('span', { class: 'now' }), h('span', { class: 'cost' }),
    h('button', { onclick: act(async () => { await api('POST', `/api/runs/${run.id}/cancel`); await app.load(); }) }, 'Stop'));
}

/** Changes the numbers in place, so the Stop button is never swapped out from under the pointer. */
function updateProgress(run) {
  const finished = run.tasks.filter((t) => !['waiting', 'running'].includes(t.status)).length;
  const working = run.tasks.filter((t) => t.status === 'running');
  const find = (selector) => $('progress').querySelector(selector);
  find('progress').max = run.tasks.length || 1;
  find('progress').value = finished;
  find('.steps-done').textContent = `${finished} of ${plural(run.tasks.length, 'step')}`;
  find('.now').textContent = working.map((t) => `${t.label}: ${t.detail}`).join('; ') || 'Getting ready';
  find('.cost').textContent = `${money(run.costUsd)} of ${money(run.options.budgetUsd)}`;
}

function removeProject(project) {
  openDialog(`Delete ${project.name}?`, () => ({
    submit: 'Delete project', danger: true,
    fields: h('p', null, project.sourceType === 'local'
      ? 'This removes its findings, issues, and reviews from this app. Your folder is not touched.'
      : 'This removes its findings, issues, reviews, and the downloaded copy from this app. The repository online is not touched.'),
    onsubmit: async () => {
      await api('DELETE', `/api/projects/${project.id}`);
      location.hash = '#/';
    },
  }));
}

// Issues --------------------------------------------------------------------------------

function renderIssues(issues, findings) {
  const { project } = app.data;
  const busy = Boolean(activeRun());
  const canImport = Boolean(project.remote?.provider);
  const picked = issues.filter((i) => app.picked.has(i.id)).map((i) => i.id);
  const importAll = act(async () => {
    const { imported, complete } = await api('POST', `/api/projects/${project.id}/issues/import`);
    notify(`${plural(imported, 'open issue')} imported${complete ? '' : ', the most recent ones'}`);
    await app.load();
  });
  const importButton = canImport && h('button', { onclick: importAll, disabled: busy }, `Import from ${project.remote.provider === 'github' ? 'GitHub' : 'GitLab'}`);
  const addButton = h('button', { onclick: addIssue }, 'Add an issue');
  if (!issues.length) {
    return page('issues', empty('No issues yet', `${canImport ? 'Import the open issues, or add one by hand.' : 'Add an issue by hand.'} Claude finds the cause in the code and writes the fix as a work order.`,
      h('div', { class: 'actions' }, importButton, addButton)));
  }
  return page('issues',
    h('div', { class: 'title' }, h('h2', null, 'Issues'), importButton, addButton,
      h('button', { class: 'quiet', onclick: () => {
        app.picked = new Set(picked.length === issues.length ? [] : issues.map((i) => i.id));
        app.render();
      } }, picked.length === issues.length ? 'Clear selection' : 'Select all'),
      h('button', { class: 'main push', disabled: !picked.length || busy || !app.status?.claude.ready, onclick: () => openIssueRun(picked) },
        picked.length > 1 ? `Suggest fixes for ${picked.length} issues` : 'Suggest a fix')),
    h('ul', { class: 'panel flush cards' }, issues.map((i) => {
      const fix = findings.find((f) => f.issueId === i.id);
      return h('li', { class: 'pick' },
        h('input', { type: 'checkbox', 'aria-label': `Select ${i.title}`, checked: app.picked.has(i.id), onchange: (e) => {
          app.picked[e.target.checked ? 'add' : 'delete'](i.id);
          app.render();
        } }),
        h('div', null,
          h('h3', null, i.number ? h('span', { class: 'soft' }, `#${i.number} `) : '', rich(i.title)),
          h('p', { class: 'meta soft' }, i.labels.map((l) => h('span', { class: 'chip' }, l)), h('span', null, `Updated ${when(i.updatedAt)}`),
            i.url && h('a', { href: safeLink(i.url), target: '_blank', rel: 'noreferrer' }, 'Open the original')),
          i.body && h('details', { 'data-key': `issue-${i.id}` }, h('summary', null, 'Read it'), h('pre', { class: 'wrap' }, i.body)),
          i.triage && h('div', { class: `verdict ${i.triage.status === 'actionable' ? 'confirmed' : ''}` }, h('strong', null, TRIAGE[i.triage.status]), h('p', null, rich(i.triage.explanation)),
            i.triage.questions.length > 0 && listOf(i.triage.questions)),
          (fix || i.source === 'manual') && h('div', { class: 'actions' },
            fix && h('a', { class: 'button', href: `#/p/${project.id}/findings/${fix.id}` }, 'See the work order'),
            i.source === 'manual' && h('button', { class: 'quiet', disabled: busy, onclick: act(async () => { await api('DELETE', `/api/issues/${i.id}`); await app.load(); }) }, 'Delete'))));
    })));
}

function addIssue() {
  openDialog('Add an issue', () => ({
    submit: 'Add issue',
    fields: [
      field('Title', h('input', { name: 'title', required: true, maxlength: 300 })),
      field('What happens', h('textarea', { name: 'body' }), 'Steps, error messages, and what you expected help most'),
    ],
    onsubmit: async (form) => {
      const made = await api('POST', `/api/projects/${app.data.project.id}/issues`, Object.fromEntries(form));
      app.picked.add(made.id);
      await app.load();
    },
  }));
}

// Export ----------------------------------------------------------------------------------

function renderExport() {
  const { project, findings } = app.data;
  const { handoff } = app;
  const chosen = findings.filter(VIEWS[handoff.which].test).sort(byPriority);
  const url = `/api/projects/${project.id}/packages?which=${handoff.which}&format=${handoff.format}`;
  const pick = (key, label, options) => h('fieldset', { class: 'switch' }, h('legend', null, label), Object.entries(options).map(([value, text]) =>
    h('label', null, h('input', { type: 'radio', name: key, value, checked: handoff[key] === value, onchange: () => { handoff[key] = value; app.render(); } }), h('span', null, text))));
  // In Windows PowerShell, "curl" is another command under the same name.
  const windows = navigator.userAgent.includes('Windows');
  const fetchAll = windows ? `Invoke-RestMethod "${location.origin}${url}"` : `curl "${location.origin}${url}"`;
  const report = windows
    ? `Invoke-RestMethod -Method Patch "${location.origin}/api/findings/12" -ContentType "application/json" -Body '{"status":"done"}'`
    : `curl -X PATCH "${location.origin}/api/findings/12" -H "Content-Type: application/json" -d '{"status":"done"}'`;
  return page('export',
    h('section', { class: 'panel' },
      h('div', { class: 'title' }, h('h2', null, `Export ${plural(chosen.length, 'work order')}`),
        chosen.length > 0 && h('a', { class: 'button main push', href: `${url}&download`, download: true }, 'Download')),
      h('div', { class: 'pair' },
        h('div', null, pick('which', 'Which ones', { ready: 'All confirmed', approved: 'Only approved' }),
          h('p', { class: 'note' }, handoff.which === 'ready' ? 'Confirmed by the second reviewer, and not yet done or dismissed.' : 'Use this when a person should look at each one before an agent starts.')),
        h('div', null, pick('format', 'Format', { json: 'JSON', jsonl: 'JSON Lines', md: 'Markdown' }),
          h('p', { class: 'note' }, { json: 'One file with a list. Each entry has separate fields and a ready-made prompt.', jsonl: 'One work order per line, for queues and scripts.', md: 'For reading, or for pasting into a chat.' }[handoff.format])))),
    h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', null, 'From a script or agent pipeline')),
      h('p', null, 'While the app is running, anything on this computer can fetch the current list:'), h('pre', { class: 'wrap' }, fetchAll),
      h('p', null, 'And report back when one is finished, with the number from its id (12 for FIX-12):'), h('pre', { class: 'wrap' }, report)),
    chosen.length > 0 && h('ul', { class: 'panel flush lines' }, chosen.map((f) =>
      h('li', null, priority(f.priority), h('a', { href: `#/p/${project.id}/findings/${f.id}` }, rich(f.title)), h('span', { class: 'soft push' }, `FIX-${f.id}`)))));
}

// Reviews -----------------------------------------------------------------------------------

function renderReviews(runs) {
  if (!runs.length) return page('reviews', empty('No reviews yet', 'Each review is listed here with every step it took, what it cost, and which files nobody opened.', reviewButton()));
  const files = (key, label, list) => list.length > 0 && h('details', { 'data-key': key }, h('summary', null, label), h('ul', { class: 'paths' }, list.map((p) => h('li', null, p))));
  return page('reviews', runs.map((r, i) => {
    const c = r.coverage;
    const what = r.options.scope === 'issues' ? `Fixes for ${plural(r.options.issueIds.length, 'issue')}` : `${r.options.depth === 'deep' ? 'Deep' : 'Standard'} review`;
    return h('section', { class: 'panel' },
      h('div', { class: 'title' }, h('h2', null, what), h('span', { class: `chip ${r.status}` }, icon(RUN_ICON[r.status]), RUN[r.status]), h('span', { class: 'soft push' }, when(r.startedAt))),
      h('p', { class: 'meta soft' }, h('span', null, `Claude ${r.options.model[0].toUpperCase()}${r.options.model.slice(1)}`), h('span', null, `${money(r.costUsd)} of ${money(r.options.budgetUsd)}`),
        h('span', null, took(r)), r.commit && h('span', null, `Commit ${r.commit.slice(0, 7)}${r.dirty ? ' with uncommitted changes' : ''}`)),
      pipeline(r),
      r.message && h('p', null, r.message),
      c && h('p', null, `Reviewers ${r.active ? 'have finished with' : 'opened'} ${c.filesRead.toLocaleString()} of ${plural(c.files, 'source file')} (${plural(c.lines, 'line')})${r.active ? ' so far' : ''}.`),
      c && !r.active && files(`unread-${r.id}`, `${plural(c.unread.length, 'file')} nobody opened`, c.unread),
      c && files(`skipped-${r.id}`, `${plural(c.skipped.length, 'file')} left out on purpose`, c.skipped.map((s) => `${s.path} (${s.reason})`)),
      h('details', { 'data-key': `steps-${r.id}`, open: r.active && i === 0 }, h('summary', null, plural(r.tasks.length, 'step')),
        stagesOf(r).filter((s) => s.steps.length).map((s) => [h('h3', null, s.label), h('ul', { class: 'steps' }, s.steps.map((t) => h('li', { class: t.status },
          icon(t.status), h('p', null, t.label, t.detail && h('span', { class: 'soft' }, rich(t.detail))), h('span', { class: 'soft' }, t.costUsd ? money(t.costUsd) : ''))))])));
  }));
}

// Drawing -------------------------------------------------------------------------------------

/**
 * Redraws one part of the page if what it shows has changed, then puts back what a redraw
 * would lose. Parts that did not change are left alone, so a running review never swallows
 * a click or a text selection somewhere else.
 */
function redraw(id, shows, build) {
  const slot = $(id);
  const signature = JSON.stringify(shows);
  if (slot.dataset.shows === signature) return false;
  const scroll = new Map([...slot.querySelectorAll('[data-scroll]')].map((el) => [el.dataset.scroll, el.scrollTop]));
  const opened = new Map([...slot.querySelectorAll('details[data-key]')].map((el) => [el.dataset.key, el.open]));
  const focusable = 'a, button, input, select, summary';
  const active = document.activeElement;
  const focused = slot.contains(active) ? [...slot.querySelectorAll(focusable)].indexOf(active) : -1;
  const cursor = active?.type === 'search' ? active.selectionStart : null;

  slot.replaceChildren(...[build()].flat().filter(Boolean));
  slot.dataset.shows = signature;

  for (const el of slot.querySelectorAll('details[data-key]')) if (opened.has(el.dataset.key)) el.open = opened.get(el.dataset.key);
  for (const el of slot.querySelectorAll('[data-scroll]')) el.scrollTop = scroll.get(el.dataset.scroll) ?? 0;
  const again = focused >= 0 ? slot.querySelectorAll(focusable)[focused] : null;
  if (again && again.tagName === active.tagName && (again.matches('input, select') || again.textContent === active.textContent)) {
    again.focus({ preventScroll: true });
    if (cursor !== null) again.setSelectionRange(cursor, cursor);
  }
  return true;
}

app.render = function render() {
  const { status, projects, data, error, filter, handoff } = app;
  const { project, tab, item } = route();
  const nothing = () => [];
  const counts = data && [data.findings.filter(VIEWS.ready.test).length, data.issues.length];
  const railIsNew = redraw('rail', [status, project, tab, counts, projects.map((p) => [p.id, p.name])], renderRail);
  // On a phone the pages are a strip that can be wider than the screen.
  const here = $('rail').querySelector('nav [aria-current]');
  if (here && railIsNew) here.parentElement.scrollLeft = here.offsetLeft - (here.parentElement.clientWidth - here.offsetWidth) / 2;
  document.title = data ? `${data.project.name} - Code Surveyor` : 'Code Surveyor';

  if (!app.loaded) return;
  if (error || !data) {
    redraw('head', null, nothing);
    redraw('progress', null, nothing);
    if (error) redraw('body', ['error', error], () => page('error', empty('This page could not be shown', error, h('a', { class: 'button', href: '#/' }, 'All projects'))));
    else if (!project) redraw('body', ['home', projects], renderHome);
    return;
  }

  const { runs, findings, issues } = data;
  const run = activeRun();
  const general = [data.project, tab, Boolean(run), wasReviewed(), status?.claude.ready];
  const last = runs.find((r) => r.commit) ?? runs[0];
  redraw('head', [general, last?.commit, last?.branch], renderHead);
  redraw('progress', run?.id ?? null, () => (run ? renderProgress(run) : []));
  if (run) updateProgress(run);
  const map = runs.find((r) => r.coverage)?.coverage.map;
  const pages = {
    overview: [[runs, findings], renderOverview],
    findings: [[findings, issues, filter, item, isWide(), map], () => renderFindings(findings, item)],
    issues: [[issues, findings, [...app.picked]], () => renderIssues(issues, findings)],
    export: [[findings, handoff], renderExport],
    reviews: [[runs], () => renderReviews(runs)],
  };
  const [shows, build] = pages[tab] ?? pages.overview;
  redraw('body', [general, shows], build);
};

let shownProject = route().project;
addEventListener('hashchange', () => {
  const { project } = route();
  if (project === shownProject && app.data) return app.render();
  shownProject = project;
  app.data = null;
  app.filter = { ...NO_FILTER };
  app.picked = new Set();
  app.load();
});
matchMedia('(min-width: 1081px)').addEventListener('change', () => app.render());

// Asking Claude Code takes a moment, so the page doesn't wait for it.
api('GET', '/api/status').then((status) => { app.status = status; app.render(); }, () => {});
api('GET', '/api/categories').then((categories) => { app.categories = categories; }, () => {}).then(() => app.load());
