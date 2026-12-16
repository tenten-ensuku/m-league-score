'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { load } = require('cheerio');
const config = require('../config/season');
const { parseOfficial, parseOfficialAPI, parseKinma, reconcile, number, officialDataURL } = require('../lib/sources');
const { STAGES, normalizeName, aggregate, teamTotals, validateSeason, validatePlayers, validateProgress, snapshot, updateHistory, jstDate } = require('../lib/model');
const { readJSON, readAssignment, writeJSON, fingerprint, assertClean } = require('../lib/store');
const { withDeltas } = require('../scripts/build');
const { collect } = require('../scrape');
const root = path.resolve(__dirname, '..');
const officialHTML = fs.readFileSync(path.join(__dirname, 'fixtures/official-2026-09-14.html'), 'utf8');
const kinmaHTML = fs.readFileSync(path.join(__dirname, 'fixtures/kinma-2026-09-14.html'), 'utf8');
const draft = readJSON(path.join(root, 'data/draft-2026-27.json')).teams;
const original = readJSON(path.join(__dirname, 'fixtures/season-opener.json'));
const official = () => parseOfficial(officialHTML, config, 'regular');
const kinma = () => parseKinma(kinmaHTML, config, 'regular', config.stages.regular.kinmaUrl);

test('live opener fixtures reconcile all forty players and exact fantasy totals', () => {
  const rows = reconcile(kinma(), official());
  assert.equal(rows.length, 40);
  assert.equal(kinma().resultDate, '2026-09-14');
  const totals = teamTotals(aggregate(config.players, { regular: { players: rows } }), draft);
  assert.deepEqual(totals.map(t => [t.id, t.score, t.balance]), [['ten', 54.7, 144.6], ['aji', -56.3, -188.4], ['sat', 21.1, 43.8]]);
});

test('name variants and strict numeric parsing preserve HIRO', () => {
  assert.equal(normalizeName(' ＨＩＲＯ　柴田 '), 'HIRO柴田');
  assert.equal(normalizeName('a尻無濵　航'), '尻無濱航');
  assert.equal(number('▲1,234.5pt', 'test'), -1234.5);
  for (const value of ['1.2broken', '', '—', '1/2', 'NaN', 'Infinity']) assert.throws(() => number(value, 'test'));
});

test('wrong season, mislabeled phase and absent ranking table fail closed', () => {
  assert.throws(() => parseOfficial('<html><head><title>Mリーグ公式サイト メンテナンスのお知らせ</title></head><body><h1>メンテナンス中</h1></body></html>', config, 'regular'), /公式サイトはメンテナンス中/);
  assert.throws(() => parseOfficial(officialHTML.replace('2026-27', '2025-26'), config, 'regular'), /different season/);
  assert.throws(() => parseOfficial(officialHTML, config, 'semi'), /wrong phase/);
  assert.throws(() => parseKinma(kinmaHTML.replaceAll('2026-27', '2025-26').replace('202-27', '2025-26'), config, 'regular', config.stages.regular.kinmaUrl), /another season/);
  assert.throws(() => parseKinma(kinmaHTML.replaceAll('雀士', '不明'), config, 'regular', config.stages.regular.kinmaUrl), /one individual/);
});

test('truncated, unknown and duplicate players cannot erase results', () => {
  const rows = official().players;
  assert.throws(() => validatePlayers(rows.slice(1), config.players, { requireAll: true }), /Incomplete roster/);
  assert.throws(() => validatePlayers([...rows, rows[0]], config.players), /duplicate/);
  assert.throws(() => validatePlayers([{ ...rows[0], name: '架空選手' }, ...rows.slice(1)], config.players), /Unknown/);
  const malformed = load(officialHTML);
  malformed('table').first().find('tr').filter((_, tr) => malformed(tr).find('th').first().text() === 'ポイント').find('td').first().text('broken');
  assert.throws(() => parseOfficial(malformed.html(), config, 'regular'), /Invalid number/);
});

test('source disagreement stops instead of substituting zeros or stale points', () => {
  const k = kinma();
  k.players.find(p => p.name === '朝倉康心').score += 0.1;
  assert.throws(() => reconcile(k, official()), /Sources disagree/);
});

const incidentOfficial = fs.readFileSync(path.join(__dirname, 'fixtures/official-2026-09-22.html'), 'utf8');
const incidentKinma = fs.readFileSync(path.join(__dirname, 'fixtures/kinma-2026-09-22.html'), 'utf8');
const incidentGames = fs.readFileSync(path.join(__dirname, 'fixtures/games-2026-09-22.html'), 'utf8');
const { GAMES_URL, recoverRegularHistory, validateMatchRows } = require('../lib/recovery');

test('tied official ranks are accepted only for equal points in the correct order', () => {
  const rows = [
    { name: 'A', rank: 1, score: 56.7 }, { name: 'B', rank: 2, score: 8.7 },
    { name: 'C', rank: 3, score: -32.7 }, { name: 'D', rank: 3, score: -32.7 },
  ];
  const known = new Set(rows.map(p => p.name));
  assert.doesNotThrow(() => validateMatchRows(rows, known, 'tie'));
  for (const bad of [
    rows.map((p, i) => i === 3 ? { ...p, rank: 4 } : p),
    rows.map((p, i) => i === 2 ? { ...p, score: -32.6 } : i === 3 ? { ...p, score: -32.8 } : p),
    [rows[0], rows[2], rows[1], rows[3]],
    rows.map((p, i) => i === 3 ? { ...p, name: 'unknown' } : p),
  ]) assert.throws(() => validateMatchRows(bad, known, 'invalid'), /Invalid match result/);
});
const incidentFetcher = async url => url === GAMES_URL ? incidentGames : url === config.stages.regular.kinmaUrl ? incidentKinma : incidentOfficial;

function officialAPIData() {
  const source = parseOfficial(incidentOfficial, config, 'regular');
  const names = ['試合数', 'ポイント', '平着', '1位', '2位', '3位', '4位'];
  const teams = config.teams.map(team => {
    const players = team.names.map(name => source.players.find(p => p.name === name));
    const vals = p => [p.games, p.score, p.avg ?? 0, ...p.placements];
    return { players: players.map(p => p.name), metrics: names.map((name, i) => ({ name, values: players.map(p => vals(p)[i]) })) };
  });
  return { stale: false, season: { id: config.stages.regular.officialId, name: config.id, phase: 'regular' }, seasons: [{ id: config.stages.regular.officialId, phase: 'regular' }], stats: { teams } };
}

function officialGamesAPIData() {
  const $ = load(incidentGames);
  const games = [];
  $('.p-gamesResult').each((_, result) => {
    const m = $(result).closest('.c-modal2').attr('id')?.match(/^js-modal-key(\d{4})(\d{2})(\d{2})-(\d+)$/);
    if (!m) return;
    $(result).find('.p-gamesResult__column').each((i, column) => {
      const players = $(column).find('.p-gamesResult__rank-item').toArray().map(row => ({ name: $(row).find('.p-gamesResult__name').text().trim(), point: number($(row).find('.p-gamesResult__point').text(), 'fixture'), rank: number($(row).find('.p-gamesResult__rank-badge').text(), 'fixture') }));
      games.push({ id: `${config.stages.regular.officialId}_${m[4]}_${i}`, date: `${m[1]}-${m[2]}-${m[3]}T00:00:00+09:00`, gameNo: games.length + 1, complete: true, players });
    });
  });
  return { stale: false, season: { id: config.stages.regular.officialId, name: config.id, phase: 'regular' }, games };
}

test('official API format recovers daily history and rejects stale, missing and corrupt data', async t => {
  const stats = officialAPIData();
  const games = officialGamesAPIData();
  const parsed = parseOfficialAPI(JSON.stringify(stats), config, 'regular');
  assert.equal(parsed.players.length, 40);
  assert.equal(parsed.players.find(p => p.name === '逢川恵夢').score, 53.9);
  for (const bad of [{ ...stats, stale: true }, { ...stats, season: { ...stats.season, id: 'other' } }, { ...stats, stats: {} }]) assert.throws(() => parseOfficialAPI(JSON.stringify(bad), config, 'regular'));
  const placeholder = '<button id="tab_1" role="tab" aria-selected="true"></button>';
  const emptyGames = '<div class="c-modal2" id="js-modal-key年0000-試合番号"><div class="p-gamesResult"></div></div>';
  const fetcher = async url => url === officialDataURL('stats') ? JSON.stringify(stats) : url === officialDataURL('games') ? JSON.stringify(games) : url === GAMES_URL ? emptyGames : url === config.stages.regular.kinmaUrl ? incidentKinma : placeholder;
  const dir = tempRepo(t);
  const result = await collect({ root: dir, fetcher, now: new Date('2026-09-22T17:15:00Z'), dryRun: true });
  assert.deepEqual(result.history.map(r => r.date), ['2026-09-13', '2026-09-14', '2026-09-15', '2026-09-17', '2026-09-18', '2026-09-21', '2026-09-22']);
  assert.deepEqual(result.history.slice(0, original.history.length), original.history);
  for (const bad of [{ ...games, stale: true }, { ...games, games: [...games.games, games.games.at(-1)] }, { ...games, games: games.games.slice(0, -1) }]) {
    const altered = async url => url === officialDataURL('games') ? JSON.stringify(bad) : fetcher(url);
    await assert.rejects(collect({ root: dir, fetcher: altered, now: new Date('2026-09-22T17:15:00Z'), dryRun: true }));
  }
  assert.deepEqual(readJSON(path.join(dir, 'data/seasons/2026-27.json')), original);
});

function kinmaDailyFixture() {
  const $ = load(incidentGames);
  return $('.p-gamesResult').toArray().map(result => {
    const id = $(result).closest('.c-modal2').attr('id');
    const match = id?.match(/^js-modal-key(\d{4})(\d{2})(\d{2})-/);
    if (!match) return '';
    const rounds = $(result).find('.p-gamesResult__column').toArray().map((col, index) => {
      const rows = $(col).find('.p-gamesResult__rank-item').toArray().map(row => `<tr><th>${$(row).find('.p-gamesResult__rank-badge').text().trim()}着</th><td><a>${$(row).find('.p-gamesResult__name').text().trim()}</a></td><td>${$(row).find('.p-gamesResult__point').text().trim()}</td></tr>`).join('');
      return `<tr><th>第${index + 1}試合</th></tr>${rows}`;
    }).join('');
    return `<h2>${match[1]}年${Number(match[2])}月${Number(match[3])}日</h2><table class="m_league_dailyscore">${rounds}</table>`;
  }).join('');
}

test('maintenance uses Kinma daily ledger and reconciles provisional history with official restoration', async t => {
  const dir = tempRepo(t);
  const monthly = kinmaDailyFixture();
  const maintenance = '<html><title>メンテナンス</title><h1>メンテナンス中</h1></html>';
  const fetcher = async url => url === config.stages.regular.kinmaUrl ? incidentKinma : url.includes('-result') ? monthly : maintenance;
  const options = { root: dir, fetcher, now: new Date('2026-09-22T17:15:00Z'), dryRun: true };
  const interim = await collect(options);
  assert.equal(interim.resultDate, '2026-09-22');
  assert.deepEqual(interim.history.slice(0, original.history.length), original.history);
  assert.equal(interim.history.length, 7);
  assert.equal(interim.pendingOfficial.resultDate, original.resultDate);
  writeJSON(path.join(dir, 'data/seasons/2026-27.json'), interim);
  const repeated = await collect(options);
  assert.deepEqual(repeated.history, interim.history);
  assert.equal(repeated.updatedAt, interim.updatedAt);
  const restored = await collect({ ...options, fetcher: incidentFetcher });
  assert.equal(restored.pendingOfficial, undefined);
  assert.equal(restored.resultDate, interim.resultDate);
  assert.deepEqual(restored.history.map(r => r.date), interim.history.map(r => r.date));
  const altered = structuredClone(interim);
  altered.stages.regular.players[0].score += 0.1;
  altered.players = aggregate(altered.roster, altered.stages);
  const last = altered.history.at(-1);
  altered.history[altered.history.length - 1] = { ...snapshot(last.date, altered.players, altered.draft, last.observedAt), dateKind: 'result', recovery: last.recovery };
  writeJSON(path.join(dir, 'data/seasons/2026-27.json'), altered);
  const corrected = await collect({ ...options, fetcher: incidentFetcher });
  assert.deepEqual(corrected.sourceCorrections[0].previousSnapshots, [altered.history.at(-1)]);
  assert.deepEqual(corrected.history.at(-1).players, restored.history.at(-1).players);
  const broken = monthly.replace('2026年9月21日', '2026年8月21日');
  const fresh = tempRepo(t);
  await assert.rejects(collect({ ...options, root: fresh, fetcher: async url => url === config.stages.regular.kinmaUrl ? incidentKinma : url.includes('-result') ? broken : maintenance }), /disagree|another month|Invalid/);
  assert.deepEqual(readJSON(path.join(fresh, 'data/seasons/2026-27.json')), original);
});

test('real September 22 average-only discrepancy uses verified official placements', () => {
  const k = parseKinma(incidentKinma, config, 'regular', config.stages.regular.kinmaUrl);
  const o = parseOfficial(incidentOfficial, config, 'regular');
  const warnings = [];
  const rows = reconcile(k, o, { warnings });
  const player = rows.find(p => p.name === '逢川恵夢');
  assert.equal(k.players.find(p => p.name === player.name).avg, 2);
  assert.deepEqual([player.score, player.games, player.avg, player.placements], [53.9, 2, 1.5, [1, 1, 0, 0]]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /逢川恵夢.*2.00.*1.50/);
  for (const field of ['score', 'games']) {
    const altered = structuredClone(k);
    altered.players.find(p => p.name === player.name)[field]++;
    assert.throws(() => reconcile(altered, o), /Sources disagree: 逢川恵夢.*Kinma PT=.*official PT=/);
  }
  for (const placements of [undefined, [0, 2, 0, 0], [1, 0, 0, 0], [1.5, 0.5, 0, 0]]) {
    const altered = structuredClone(o);
    altered.players.find(p => p.name === player.name).placements = placements;
    assert.throws(() => reconcile(k, altered), /Unverified official average/);
  }
});

test('out-of-range Kinma average reaches reconciliation but never canonical data', () => {
  const page = load(incidentKinma);
  const row = page('tr').filter((_, tr) => page(tr).text().includes('鈴木たろう'));
  assert.equal(row.length, 1);
  row.children('td,th').last().text('32.88');
  const k = parseKinma(page.html(), config, 'regular', config.stages.regular.kinmaUrl);
  assert.equal(k.players.find(p => p.name === '鈴木たろう').avg, 32.88);
  assert.throws(() => validatePlayers(k.players, config.players), /Invalid average/);
  const o = parseOfficial(incidentOfficial, config, 'regular');
  const warnings = [];
  const rows = reconcile(k, o, { warnings });
  validatePlayers(rows, config.players, { requireAll: true });
  assert.match(warnings.join('\n'), /鈴木たろう.*32.88/);
  for (const field of ['score', 'games']) {
    const altered = structuredClone(k);
    altered.players.find(p => p.name === '鈴木たろう')[field]++;
    assert.throws(() => reconcile(altered, o), /Sources disagree/);
  }
  const altered = structuredClone(o);
  altered.players.find(p => p.name === '鈴木たろう').placements = undefined;
  assert.throws(() => reconcile(k, altered), /Unverified official average/);
});

test('official daily results recover every missed day without changing existing snapshots', async t => {
  const dir = tempRepo(t);
  const next = await collect({ root: dir, fetcher: incidentFetcher, now: new Date('2026-09-22T17:15:00Z'), dryRun: true, recoverHistory: true });
  assert.deepEqual(next.history.map(r => r.date), ['2026-09-13', '2026-09-14', '2026-09-15', '2026-09-17', '2026-09-18', '2026-09-21', '2026-09-22']);
  assert.deepEqual(next.history.slice(0, 2), original.history);
  assert.equal(next.history.at(-2).recovery.matchIds.length, 4);
  assert.equal(next.history.at(-1).recovery.matchIds.length, 4);
  assert.equal(next.players.reduce((n, p) => n + p.games, 0) / 4, 16);
  assert.equal(next.warnings.length, 1);
  validateSeason(next);
  const corrupt = load(incidentGames);
  corrupt('#js-modal-key20260921-6 .p-gamesResult__point').first().text('102.0pt');
  assert.throws(() => recoverRegularHistory(original, next, corrupt.html()), /Invalid match result/);
  const missing = load(incidentGames);
  missing('#js-modal-key20260921-6').remove();
  assert.throws(() => recoverRegularHistory(original, next, missing.html()), /disagrees with standings/);
  await assert.rejects(collect({ root: dir, fetcher: async url => url === GAMES_URL ? missing.html() : incidentFetcher(url), now: new Date('2026-09-22T17:15:00Z'), recoverHistory: true }), /disagrees with standings/);
  assert.equal(fs.existsSync(path.join(dir, 'app-data.js')), false);
  const duplicate = load(incidentGames);
  duplicate('body').append(duplicate('#js-modal-key20260921-6').toString());
  assert.throws(() => recoverRegularHistory(original, next, duplicate.html()), /duplicate result ID/);
  const crossed = incidentGames.replaceAll('js-modal-key2026', 'js-modal-key2025');
  assert.throws(() => recoverRegularHistory(original, next, crossed), /Missing daily results/);
  assert.deepEqual(readJSON(path.join(dir, 'data/seasons/2026-27.json')), original);
});

test('same-day partial import is completed by appending only the missing matches', () => {
  const rows = [
    { name: '石井一馬', score: 50, rank: 1 }, { name: '三浦智博', score: 10, rank: 2 },
    { name: '逢川恵夢', score: -20, rank: 3 }, { name: 'HIRO柴田', score: -40, rank: 4 },
  ];
  const previous = structuredClone(original);
  previous.resultDate = '2026-09-15';
  previous.history.at(-1).date = '2026-09-15';
  previous.history.at(-1).recovery = { source: GAMES_URL, matchIds: ['L001_S025_0002_01A'] };
  const next = structuredClone(previous);
  next.dateKind = 'result';
  next.updatedAt = '2026-09-15T14:00:00.000Z';
  for (const row of rows) {
    const player = next.stages.regular.players.find(p => p.name === row.name);
    player.score = Math.round((player.score + row.score) * 10) / 10;
    player.games++;
    player.placements[row.rank - 1]++;
    player.avg = player.placements.reduce((sum, n, i) => sum + n * (i + 1), 0) / player.games;
  }
  const games = JSON.stringify({ stale: false, season: { id: config.stages.regular.officialId, phase: 'regular', name: '2026-27' }, games: [
    { id: 'L001_S025_0002_01A', gameNo: 3, date: '2026-09-15T10:00:00Z', complete: true, players: rows.map(p => ({ name: p.name, point: p.score, rank: p.rank })) },
    { id: 'L001_S025_0002_01B', gameNo: 4, date: '2026-09-15T12:00:00Z', complete: true, players: rows.map(p => ({ name: p.name, point: p.score, rank: p.rank })) },
  ] });
  const history = recoverRegularHistory(previous, next, games);
  assert.equal(history.length, previous.history.length);
  assert.deepEqual(history.slice(0, -1), previous.history.slice(0, -1));
  assert.equal(history.at(-1).date, '2026-09-15');
  assert.deepEqual(history.at(-1).recovery.matchIds, ['L001_S025_0002_01A', 'L001_S025_0002_01B']);
  const unverified = structuredClone(previous);
  delete unverified.history.at(-1).recovery;
  assert.throws(() => recoverRegularHistory(unverified, next, games), /advancing regular-season result date/);
});

test('warning recovery does not reset score dates, history or previous-match deltas', async t => {
  const dir = tempRepo(t);
  const file = path.join(dir, 'data/seasons/2026-27.json');
  const next = await collect({ root: dir, fetcher: incidentFetcher, now: new Date('2026-09-22T17:15:00Z'), dryRun: true });
  writeJSON(file, next);
  const fixed = load(incidentKinma);
  fixed('tr').filter((_, tr) => fixed(tr).text().includes('逢川恵夢')).find('td').last().text('1.50');
  const fetcher = async url => url === config.stages.regular.kinmaUrl ? fixed.html() : incidentOfficial;
  const corrected = await collect({ root: dir, fetcher, now: new Date('2026-09-23T17:15:00Z'), dryRun: true });
  assert.deepEqual(corrected.warnings, []);
  assert.deepEqual(corrected.history, next.history);
  assert.equal(corrected.updatedAt, next.updatedAt);
  assert.equal(corrected.resultDate, next.resultDate);
});

test('inconsistent secondary standings require exact official match-ledger recovery', async t => {
  const dir = tempRepo(t);
  const malformed = load(incidentKinma);
  const row = malformed('tr').filter((_, tr) => malformed(tr).text().includes('鈴木たろう'));
  row.children('td,th').eq(3).text('999');
  const fetcher = async url => url === config.stages.regular.kinmaUrl ? malformed.html() : incidentFetcher(url);
  const options = { root: dir, fetcher, now: new Date('2026-09-22T17:15:00Z'), dryRun: true };
  const next = await collect(options);
  assert.equal(next.resultDate, '2026-09-22');
  assert.equal(next.history.length, 7);
  assert.deepEqual(next.history.slice(0, original.history.length), original.history);
  assert.match(next.warnings.join(''), /全選手のPT・試合数・着順回数/);
  assert.ok(next.stages.regular.sources.some(s => s.url === GAMES_URL));
  writeJSON(path.join(dir, 'data/seasons/2026-27.json'), next);
  const repeated = await collect(options);
  assert.deepEqual(repeated.history, next.history);
  assert.equal(repeated.updatedAt, next.updatedAt);

  const freshDir = tempRepo(t);
  const corrupt = load(incidentGames);
  corrupt('#js-modal-key20260921-6 .p-gamesResult__point').first().text('102.0pt');
  await assert.rejects(collect({ ...options, root: freshDir, fetcher: async url => url === GAMES_URL ? corrupt.html() : fetcher(url) }), /Invalid match result/);
  assert.deepEqual(readJSON(path.join(freshDir, 'data/seasons/2026-27.json')), original);
  const unknown = malformed.html().replaceAll('鈴木たろう', '未知の選手');
  await assert.rejects(collect({ ...options, fetcher: async url => url === config.stages.regular.kinmaUrl ? unknown : incidentFetcher(url) }), /Unknown/);
});

test('secondary point mismatch cannot publish when official ledger disagrees', async t => {
  const dir = tempRepo(t);
  const secondary = load(incidentKinma);
  secondary('tr').filter((_, tr) => secondary(tr).text().includes('鈴木たろう')).children('td,th').eq(2).text('999');
  const missing = load(incidentGames);
  missing('#js-modal-key20260921-6').remove();
  const fetcher = async url => url === GAMES_URL ? missing.html() : url === config.stages.regular.kinmaUrl ? secondary.html() : incidentOfficial;
  await assert.rejects(collect({ root: dir, fetcher, now: new Date('2026-09-22T17:15:00Z'), dryRun: true }), /disagrees with standings/);
  assert.deepEqual(readJSON(path.join(dir, 'data/seasons/2026-27.json')), original);
});

test('game counts may grow but never disappear or go backwards', () => {
  const a = official();
  const b = official();
  b.players.find(p => p.name === '朝倉康心').games = 0;
  assert.throws(() => validateProgress(a, b), /decreased/);
  assert.throws(() => validateProgress(a, { players: b.players.slice(1) }), /disappeared/);
});

function playoffHTML(stage, finalEnabled = false) {
  const $ = load(officialHTML);
  $('.p-stats__tab').html(STAGES.filter(k => k !== 'final' || finalEnabled).map(k => `<a role="tab" aria-selected="${k === stage}" id="${config.stages[k].tabId}" href="/stats/?season=${config.stages[k].officialId}">${config.stages[k].label}</a>`).join(''));
  if (stage !== 'regular') {
    const count = stage === 'semi' ? 6 : 4;
    $('table').slice(count).remove();
    $('table').each((tableIndex, table) => {
      $(table).find('tr').each((_, tr) => {
        const title = $(tr).find('th').first().text().trim();
        if (title === '選手名') return;
        $(tr).find('td').each((i, td) => {
          let value = 0;
          if (tableIndex === 0) {
            if (title === '試合数') value = 1;
            if (title === 'ポイント') value = [50, 10, -10, -50][i];
            if (title === '平着') value = i + 1;
            if (title === `${i + 1}位`) value = 1;
          }
          $(td).text(value);
        });
      });
    });
  }
  return $.html();
}

test('semifinal and final discover only active official links, never commented future URLs', () => {
  assert.deepEqual(Object.keys(official().available), ['regular']);
  const semi = parseOfficial(playoffHTML('semi'), config, 'semi');
  const final = parseOfficial(playoffHTML('final', true), config, 'final');
  assert.equal(semi.players.length, 24);
  assert.equal(final.players.length, 16);
  const truncated = load(playoffHTML('semi'));
  truncated('table').slice(1).remove();
  assert.throws(() => parseOfficial(truncated.html(), config, 'semi'), /Incomplete phase roster/);
  const players = aggregate(config.players, { regular: official(), semi, final });
  const p = players.find(p => p.name === '逢川恵夢');
  assert.equal(p.score, 38);
  assert.equal(p.games, 3);
  assert.equal(p.avg, 2.33);
  assert.equal(players.find(p => p.name === '朝倉康心').score, 54.7);
  assert.equal(players.length, 40);
});

test('same-day updates replace a snapshot and keep previous-day deltas; reruns do not append', () => {
  const next = structuredClone(original.history.at(-1));
  next.observedAt = '2026-09-15T01:00:00Z';
  const history = updateHistory(original.history, next);
  assert.equal(history.length, original.history.length);
  assert.equal(history[0].baseline, true);
  assert.equal(withDeltas({ ...original, history }).find(p => p.name === '朝倉康心').score_delta, 54.7);
  assert.throws(() => updateHistory(history, { ...next, date: '2026-09-12' }), /backwards/);
  assert.equal(jstDate(new Date('2026-12-31T16:00:00Z')), '2027-01-01');
});

test('corrupt history, altered totals, missing stages and crossed seasons are rejected', () => {
  assert.throws(() => assertClean('<'.repeat(7) + ' HEAD\nbad\n' + '='.repeat(7), 'history.js'), /conflict/);
  for (const mutate of [
    s => { s.history = []; },
    s => { s.history[1].date = s.history[0].date; },
    s => { s.history[1].date = '2028-01-01'; },
    s => { s.history[1].ten_pt += 1; },
    s => { s.history[1].players[0].regular_score += 1; },
    s => { s.history[1].players[0].name = '不明'; },
    s => { s.stages.regular = null; },
    s => { s.players[0].score += 1; },
  ]) {
    const altered = structuredClone(original); mutate(altered);
    assert.throws(() => validateSeason(altered));
  }
});

function tempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mleague-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'data/seasons'), { recursive: true });
  fs.copyFileSync(path.join(root, 'data/draft-2026-27.json'), path.join(dir, 'data/draft-2026-27.json'));
  writeJSON(path.join(dir, 'data/seasons/2026-27.json'), original);
  return dir;
}

test('collector keeps files byte-identical after network and parse failures', async t => {
  const dir = tempRepo(t);
  const file = path.join(dir, 'data/seasons/2026-27.json');
  const hash = fingerprint(fs.readFileSync(file));
  await assert.rejects(collect({ root: dir, fetcher: async () => { throw new Error('HTTP 503'); }, dryRun: true }), /503/);
  await assert.rejects(collect({ root: dir, fetcher: async () => '<html>error</html>', dryRun: true }), /different season/);
  assert.equal(fingerprint(fs.readFileSync(file)), hash);
});

test('collector aborts on broken generated history before even fetching', async t => {
  const dir = tempRepo(t);
  fs.writeFileSync(path.join(dir, 'history.js'), 'window.MLEAGUE_HISTORY = ' + '<'.repeat(7) + ' HEAD;\n');
  let fetched = false;
  await assert.rejects(collect({ root: dir, fetcher: async () => { fetched = true; return officialHTML; }, dryRun: true }));
  assert.equal(fetched, false);
});

test('collector regular -> semi -> final preserves eliminated players and all previous history', async t => {
  const dir = tempRepo(t);
  const initialHash = fingerprint(original.history);
  let finalEnabled = false;
  const fetcher = async url => {
    if (url === config.stages.regular.kinmaUrl) return kinmaHTML;
    const key = STAGES.find(k => new URL(url).searchParams.get('season') === config.stages[k].officialId);
    return playoffHTML(key, finalEnabled);
  };
  const semi = await collect({ root: dir, fetcher, now: new Date('2027-04-05T17:00:00Z'), dryRun: true });
  assert.equal(semi.activeStage, 'semi');
  assert.equal(semi.history.length, 3);
  assert.equal(fingerprint(semi.history.slice(0, 2)), initialHash);
  writeJSON(path.join(dir, 'data/seasons/2026-27.json'), semi);
  finalEnabled = true;
  const final = await collect({ root: dir, fetcher, now: new Date('2027-05-05T17:00:00Z'), dryRun: true });
  assert.equal(final.activeStage, 'final');
  assert.equal(final.history.length, 4);
  assert.equal(final.players.find(p => p.name === '朝倉康心').score, 54.7);
  validateSeason(final);
  writeJSON(path.join(dir, 'data/seasons/2026-27.json'), final);
  const repeat = await collect({ root: dir, fetcher, now: new Date('2027-05-06T17:00:00Z'), dryRun: true });
  assert.deepEqual(repeat, final);
  finalEnabled = false;
  await assert.rejects(collect({ root: dir, fetcher, now: new Date('2027-05-07T17:00:00Z'), dryRun: true }), /disappeared/);
});

test('legacy migration preserves every original log value and original app', () => {
  const legacy = readJSON(path.join(root, 'data/seasons/2025-26.json'));
  const old = readAssignment(path.join(root, 'archive/2025-26/history.js'), 'MLEAGUE_HISTORY');
  assert.equal(legacy.history.length, 81);
  assert.equal(legacy.provenance.originalHistoryHash, fingerprint(old));
  for (const row of old) {
    const match = legacy.history.find(h => `${Number(h.date.slice(5, 7))}/${Number(h.date.slice(8, 10))}` === row.date);
    for (const [key, value] of Object.entries(row)) if (key !== 'date') assert.equal(match[key], value);
  }
  validateSeason(legacy);
});
