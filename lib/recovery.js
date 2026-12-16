'use strict';

const { load } = require('cheerio');
const { number } = require('./sources');
const { normalizeName, round, aggregate, snapshot, validatePlayers, jstDate } = require('./model');
const config = require('../config/season');
const GAMES_URL = 'https://m-league.jp/games/';

function apiGames(text) {
  const data = JSON.parse(text);
  if (data.stale !== false || data.season?.id !== config.stages.regular.officialId || data.season?.phase !== 'regular' || !data.season?.name?.includes(config.id) || !Array.isArray(data.games)) throw new Error('Official games API returned stale or wrong season/phase');
  const seen = new Set();
  return data.games.filter(g => g.complete === true).map(g => {
    if (typeof g.id !== 'string' || !g.id.startsWith(config.stages.regular.officialId + '_') || seen.has(g.id) || !Number.isInteger(g.gameNo) || !g.date || !Number.isFinite(Date.parse(g.date)) || !Array.isArray(g.players)) throw new Error('Invalid or duplicate official API match');
    seen.add(g.id);
    const rows = g.players.map(p => ({ name: normalizeName(p.name), score: p.point, rank: p.rank }));
    if (rows.some(p => typeof p.score !== 'number' || !Number.isFinite(p.score) || !Number.isInteger(p.rank))) throw new Error(`Invalid official API score: ${g.id}`);
    return { id: g.id, date: jstDate(new Date(g.date)), rows };
  });
}

function validateMatchRows(rows, known, id) {
  const invalidRanks = rows.some((p, i) => {
    if (!known.has(p.name)) return true;
    const firstEqual = rows.findIndex(other => other.score === p.score);
    return p.rank !== firstEqual + 1 || (i > 0 && rows[i - 1].score < p.score);
  });
  if (rows.length !== 4 || new Set(rows.map(p => p.name)).size !== 4 || invalidRanks || round(rows.reduce((sum, p) => sum + p.score, 0)) !== 0) throw new Error(`Invalid match result: ${id}`);
}

function latestResultDate(html) {
  if (html.trimStart().startsWith('{')) {
    const dates = apiGames(html).map(g => g.date).sort();
    if (!dates.length) throw new Error('Missing daily results');
    return dates.at(-1);
  }
  const $ = load(html);
  const dates = $('.p-gamesResult').toArray().map(result => {
    const id = $(result).closest('.c-modal2').attr('id');
    if (id === 'js-modal-key年0000-試合番号') return null;
    const match = id?.match(/^js-modal-key(\d{4})(\d{2})(\d{2})-\d+$/);
    if (!match) throw new Error(`Invalid result ID: ${id}`);
    const date = `${match[1]}-${match[2]}-${match[3]}`;
    if (new Date(date).toISOString().slice(0, 10) !== date) throw new Error('Invalid result date');
    return date;
  }).filter(Boolean).sort();
  if (!dates.length) throw new Error('Missing daily results');
  return dates.at(-1);
}

function recoverRegularHistory(previous, next, html) {
  if (!previous || previous.activeStage !== 'regular' || next.activeStage !== 'regular' || previous.stages.semi || next.stages.semi || next.dateKind !== 'result' || previous.resultDate > next.resultDate) {
    throw new Error('History recovery requires an advancing regular-season result date');
  }
  // A same-day partial import (e.g. three of four matches) leaves resultDate
  // already advanced; the remaining matches can still be appended when the
  // last snapshot records exactly which match IDs it already includes.
  const lastEntry = previous.history?.at(-1);
  const partialEntry = lastEntry?.date === previous.resultDate && Array.isArray(lastEntry.recovery?.matchIds) && lastEntry.recovery.matchIds.length ? lastEntry : null;
  if (previous.resultDate === next.resultDate && !partialEntry) {
    throw new Error('History recovery requires an advancing regular-season result date');
  }
  const knownMatchIds = new Set(partialEntry ? partialEntry.recovery.matchIds : []);
  const $ = load(html);
  const days = new Map();
  const seen = new Set();
  const known = new Set(next.roster.map(p => p.name));
  if (html.trimStart().startsWith('{')) {
    for (const match of apiGames(html)) {
      if (match.date < previous.resultDate || (match.date === previous.resultDate && !partialEntry) || knownMatchIds.has(match.id)) continue;
      if (match.date > next.resultDate) throw new Error('Daily results are newer than verified standings');
      validateMatchRows(match.rows, known, match.id);
      const entries = days.get(match.date) || [];
      entries.push({ id: match.id, rows: match.rows }); days.set(match.date, entries);
    }
  } else {
  $('.p-gamesResult').each((_, result) => {
    const id = $(result).closest('.c-modal2').attr('id');
    if (id === 'js-modal-key年0000-試合番号') return;
    const match = id?.match(/^js-modal-key(\d{4})(\d{2})(\d{2})-(\d+)$/);
    if (!match || seen.has(id)) throw new Error(`Invalid or duplicate result ID: ${id}`);
    seen.add(id);
    const date = `${match[1]}-${match[2]}-${match[3]}`;
    if (new Date(date).toISOString().slice(0, 10) !== date) throw new Error('Invalid result date');
    if (date < previous.resultDate || (date === previous.resultDate && !partialEntry)) return;
    if (date > next.resultDate) throw new Error('Daily results are newer than verified standings');
    const displayed = $(result).find('.p-gamesResult__date').text();
    if (!displayed.startsWith(`${Number(match[2])}/${Number(match[3])}(`)) throw new Error('Result ID and displayed date disagree');
    const columns = $(result).find('.p-gamesResult__column').toArray();
    if (columns.length !== 2) throw new Error(`Incomplete daily result: ${id}`);
    const entries = days.get(date) || [];
    columns.forEach((column, index) => {
      if ($(column).find('.p-gamesResult__number').text().trim() !== `第${index + 1}回戦`) throw new Error('Unexpected round order');
      const rows = $(column).find('.p-gamesResult__rank-item').toArray().map(row => ({
        name: normalizeName($(row).find('.p-gamesResult__name').text()),
        score: number($(row).find('.p-gamesResult__point').text(), id),
        rank: number($(row).find('.p-gamesResult__rank-badge').text(), id),
      }));
      validateMatchRows(rows, known, id);
      if (!knownMatchIds.has(`${id}/${index + 1}`)) entries.push({ id: `${id}/${index + 1}`, rows });
    });
    if (entries.length) days.set(date, entries);
  });
  }
  if (!days.size || !days.has(next.resultDate)) throw new Error('Missing daily results for recovery');
  const players = structuredClone(previous.stages.regular.players);
  const map = new Map(players.map(p => [p.name, p]));
  const history = structuredClone(previous.history);
  for (const [date, matches] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    for (const match of matches) for (const row of match.rows) {
      const player = map.get(row.name);
      if (!player?.placements) throw new Error('Missing original placement counts');
      player.score = round(player.score + row.score);
      player.games++;
      player.placements[row.rank - 1]++;
      player.avg = player.placements.reduce((sum, n, i) => sum + n * (i + 1), 0) / player.games;
    }
    validatePlayers(players, next.roster, { requireAll: true });
    const stages = { ...previous.stages, regular: { ...previous.stages.regular, players } };
    const entry = snapshot(date, aggregate(next.roster, stages), next.draft, next.updatedAt);
    entry.dateKind = 'result';
    if (date === previous.resultDate) {
      // Completing a partial same-day import replaces that day's snapshot
      // instead of duplicating its date.
      entry.recovery = { source: GAMES_URL, matchIds: [...partialEntry.recovery.matchIds, ...matches.map(m => m.id)] };
      history[history.length - 1] = entry;
    } else {
      entry.recovery = { source: GAMES_URL, matchIds: matches.map(m => m.id) };
      history.push(entry);
    }
  }
  // The entire recovered interval must reproduce every verified cumulative result.
  for (const expected of next.stages.regular.players) {
    const actual = map.get(expected.name);
    if (actual.score !== expected.score || actual.games !== expected.games || JSON.stringify(actual.placements) !== JSON.stringify(expected.placements)) {
      throw new Error(`Recovered history disagrees with standings: ${expected.name}`);
    }
  }
  return history;
}

module.exports = { recoverRegularHistory, validateMatchRows, latestResultDate, GAMES_URL };
