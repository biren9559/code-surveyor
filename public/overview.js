// The Overview page: how the last review went, and where in the code its findings are.
import {
  app, activeRun, byPriority, empty, h, icon, level, money, NO_FILTER, page, placeOf, plural, PRIORITIES, PRIORITY,
  reviewButton, rich, RUN, RUN_ICON, took, VIEWS, wasReviewed, when,
} from './ui.js';

const STAGES = {
  review: [['prepare', 'Collect the code'], ['overview', 'Learn the code'], ['review', 'Review'], ['verify', 'Double-check']],
  issues: [['prepare', 'Collect the code'], ['issue', 'Find the cause'], ['verify', 'Double-check']],
};

/** The stages of a review, each summed up from its steps. */
export function stagesOf(run) {
  let earlierDone = true;
  return STAGES[run.options.scope].map(([kind, label]) => {
    const steps = run.tasks.filter((t) => t.kind === kind);
    const has = (status) => steps.some((t) => t.status === status);
    const ended = steps.filter((t) => t.status !== 'running' && t.status !== 'waiting').length;
    let state = has('running') ? 'running' : has('failed') ? 'failed' : has('waiting') ? 'waiting' : has('skipped') ? 'skipped'
      : steps.length ? 'done' : run.active ? 'waiting' : 'skipped';
    // Findings are double-checked as they come in, so more may follow.
    const soFar = run.active && state === 'done' && !earlierDone;
    if (soFar) state = 'waiting';
    earlierDone &&= state === 'done';
    const note = soFar ? `${ended} so far` : !steps.length ? (run.active ? 'Waiting' : 'Not needed')
      : steps.length > 1 ? `${ended} of ${steps.length}` : { done: 'Done', running: 'Working', failed: 'Failed', skipped: 'Skipped', waiting: 'Waiting' }[state];
    return { kind, label, state, note, steps };
  });
}

export const pipeline = (run) => h('ol', { class: 'pipeline' }, stagesOf(run).map((s) =>
  h('li', { class: s.state }, icon(s.state), h('span', null, h('strong', null, s.label), h('span', { class: 'soft' }, s.note)))));

// Map ------------------------------------------------------------------------------------

/**
 * Lays out rectangles whose areas follow the given sizes, keeping them close to square.
 * Works in a box of the given width and height; returns [x, y, width, height] for each.
 */
export function treemap(sizes, width, height) {
  const scale = (width * height) / sizes.reduce((a, b) => a + b, 0);
  const areas = sizes.map((s) => s * scale);
  const boxes = [];
  let [x, y, w, tall] = [0, 0, width, height];
  const worst = (row, side) => {
    const sum = row.reduce((a, b) => a + b, 0);
    return Math.max((side ** 2 * row[0]) / sum ** 2, sum ** 2 / (side ** 2 * row.at(-1)));
  };
  while (boxes.length < areas.length) {
    const side = Math.min(w, tall);
    const row = [areas[boxes.length]];
    for (let i = boxes.length + 1; i < areas.length && worst([...row, areas[i]], side) <= worst(row, side); i++) row.push(areas[i]);
    const depth = row.reduce((a, b) => a + b, 0) / side;
    let along = 0;
    for (const area of row) {
      const length = area / depth;
      boxes.push(w >= tall ? [x, y + along, depth, length] : [x + along, y, length, depth]);
      along += length;
    }
    if (w >= tall) { x += depth; w -= depth; } else { y += depth; tall -= depth; }
  }
  return boxes;
}

/** The tile a file is drawn on: the one with the longest path the file starts with. */
export const tileOf = (map, file) => map.filter((t) => file.startsWith(t.path)).sort((a, b) => b.path.length - a.path.length)[0];
export const fileOf = (f) => f.evidence[0]?.file ?? f.filesToChange[0]?.path ?? null;

export function tileName(map, tile) {
  const split = map.some((t) => t !== tile && t.path.startsWith(tile.path));
  if (!tile.path) return split ? 'Top level' : 'Whole repository';
  return split ? `${tile.path} (rest)` : tile.path;
}

const SHAPES = { wide: [1000, 400], narrow: [360, 460] };

function renderMap(map, findings) {
  const { project } = app.data;
  const found = new Map(map.map((t) => [t, []]));
  for (const f of findings) {
    const file = fileOf(f);
    const tile = file && tileOf(map, file);
    if (tile) found.get(tile).push(f);
  }
  const most = Math.max(5, ...[...found.values()].map((l) => l.length));
  // Very small folders still need to be seen and clicked.
  const total = map.reduce((n, t) => n + t.lines, 0);
  const sizes = map.map((t) => Math.max(t.lines, total / 90));
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[b] - sizes[a]);
  const boxes = Object.fromEntries(Object.entries(SHAPES).map(([name, [w, t]]) => [name, treemap(order.map((i) => sizes[i]), w, t)
    .map((b) => [b[0] / w, b[1] / t, b[2] / w, b[3] / t].map((n) => `${(n * 100).toFixed(3)}%`))]));

  return h('div', { class: 'map' }, order.map((i, n) => {
    const tile = map[i];
    const own = found.get(tile);
    const urgent = own.filter((f) => f.priority === 'critical' || f.priority === 'high').length;
    const name = tileName(map, tile);
    const about = [plural(tile.files, 'file'), plural(tile.lines, 'line'), tile.read < tile.files ? `${tile.read} opened` : 'all opened',
      plural(own.length, 'finding'), urgent && `${urgent} critical or high`].filter(Boolean).join(', ');
    const [x, y, w, t] = boxes.wide[n];
    const [nx, ny, nw, nt] = boxes.narrow[n];
    return h(own.length ? 'a' : 'div', {
      class: `tile${tile.read ? '' : ' unread'}`, title: `${name}\n${about}`, 'aria-label': `${name}: ${about}`,
      href: own.length > 0 && `#/p/${project.id}/findings`,
      onclick: own.length > 0 && (() => { app.filter = { ...NO_FILTER, folder: tile.path }; }),
      style: {
        '--x': x, '--y': y, '--w': w, '--t': t, '--nx': nx, '--ny': ny, '--nw': nw, '--nt': nt,
        '--heat': own.length ? `${Math.round(12 + (30 * own.length) / most)}%` : '0%',
      },
    }, h('span', { class: 'inner' },
      h('span', { class: 'path' }, name),
      own.length > 0 && h('span', { class: 'count' }, own.length),
      urgent > 0 && h('span', { class: 'flags' }, Array.from({ length: Math.min(urgent, 6) }, () => h('i')), urgent > 6 && `+${urgent - 6}`)));
  }));
}

// Page -------------------------------------------------------------------------------------

function renderKinds(findings) {
  const { project } = app.data;
  const rows = app.categories.map((c) => ({ ...c, own: findings.filter((f) => f.category === c.id) })).filter((c) => c.own.length);
  const most = Math.max(...rows.map((r) => r.own.length));
  return h('ul', { class: 'kinds' }, rows.map((r) => h('li', null, h('a', {
    href: `#/p/${project.id}/findings`, onclick: () => { app.filter = { ...NO_FILTER, kind: r.id }; },
  }, h('span', null, r.label), h('span', { class: 'bar', 'aria-hidden': 'true' }, PRIORITIES.map((p) => {
    const n = r.own.filter((f) => f.priority === p).length;
    return n > 0 && h('i', { class: p, title: `${n} ${PRIORITY[p].toLowerCase()}`, style: { width: `${(n / most) * 100}%` } });
  })), h('strong', null, r.own.length)))));
}

export function renderOverview() {
  const { project, runs, findings } = app.data;
  if (!wasReviewed()) {
    return page('overview', empty('This code has not been reviewed yet',
      'Claude reads every source file, a second reviewer tries to disprove each finding, and what is left becomes work orders you can hand to any coding agent.', reviewButton()));
  }
  const run = runs[0];
  const survey = runs.find((r) => r.coverage);
  const overview = runs.find((r) => r.overview)?.overview;
  const ready = findings.filter(VIEWS.ready.test).sort(byPriority);
  const unsure = findings.filter(VIEWS.unsure.test).length;
  const toView = (view) => () => { app.filter = { ...NO_FILTER, view }; };
  const list = `#/p/${project.id}/findings`;

  return page('overview',
    h('section', { class: 'panel' },
      h('div', { class: 'title' }, h('h2', null, run.options.scope === 'issues' ? 'Latest work: fixes for issues' : 'Latest review'),
        h('span', { class: `chip ${run.status}` }, icon(RUN_ICON[run.status]), RUN[run.status]),
        h('span', { class: 'soft push' }, `${when(run.startedAt)}, ${run.active ? 'running for ' : 'took '}${took(run)}, ${money(run.costUsd)}`)),
      pipeline(run),
      run.message && h('p', null, run.message)),

    survey && h('section', { class: 'panel' },
      h('div', { class: 'title' }, h('h2', null, 'Survey map'),
        h('span', { class: 'soft push' }, `${survey.coverage.filesRead.toLocaleString()} of ${plural(survey.coverage.files, 'source file')} opened, ${plural(survey.coverage.lines, 'line')}`)),
      renderMap(survey.coverage.map, ready),
      h('p', { class: 'legend soft' }, h('span', null, 'Size: lines of code'), h('span', null, h('i', { class: 'heat' }), 'Stronger color: more findings'),
        h('span', null, h('i', { class: 'flag' }), 'A critical or high finding'), h('span', null, h('i', { class: 'striped' }), 'Not opened yet'))),

    h('div', { class: 'columns' },
      h('section', { class: 'panel' },
        h('div', { class: 'title' }, h('h2', null, 'Fix first'), ready.length > 0 && h('a', { class: 'push', href: list, onclick: toView('ready') }, `All ${ready.length}`)),
        ready.length ? h('ul', { class: 'short' }, ready.slice(0, 5).map((f) => h('li', null, h('a', { href: `${list}/${f.id}`, onclick: toView('ready') },
          level(f.priority), h('span', null, h('strong', null, rich(f.title)), h('span', { class: 'path soft' }, placeOf(f)))))))
          : h('p', { class: 'soft' }, activeRun() ? 'Findings appear here as soon as the second reviewer confirms them.' : 'Nothing is waiting to be fixed.'),
        unsure > 0 && h('p', { class: 'soft' }, h('a', { href: list, onclick: toView('unsure') }, `${plural(unsure, 'finding')} need${unsure === 1 ? 's' : ''} your decision`))),
      h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', null, 'By kind')),
        ready.length ? [renderKinds(ready), h('p', { class: 'legend soft' }, PRIORITIES.map((p) => h('span', null, h('i', { class: p }), PRIORITY[p])))]
          : h('p', { class: 'soft' }, 'No confirmed findings.'))),

    overview && h('section', { class: 'panel about' },
      h('div', { class: 'title' }, h('h2', null, 'About this codebase')),
      h('p', null, rich(overview.summary)),
      overview.architecture && h('details', { 'data-key': 'architecture' }, h('summary', null, 'How it is put together'), h('p', null, rich(overview.architecture))),
      h('dl', null, [['Built with', overview.stack.join(', ')], ['Build', overview.buildCommand && h('code', null, overview.buildCommand)],
        ['Test', overview.testCommand && h('code', null, overview.testCommand)]].filter(([, v]) => v).map(([k, v]) => h('div', null, h('dt', null, k), h('dd', null, v))))));
}

