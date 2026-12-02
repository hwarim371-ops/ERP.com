const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
const script = html.match(/var ErpCore = \(\(\) => \{[\s\S]+?(?=<\/script>)/);
const sandbox = { crypto: webcrypto, module: {} };
vm.runInNewContext(script[0], sandbox);
const core = sandbox.module.exports;

const account = { id: 'site', reportData: [], vatReports: [] };
const entry = (id, transactionDate, amount, extra = {}) => ({
  id, transactionId: id, accountId: account.id, label: id, transactionDate,
  amount, vatMode: 'included', ...extra,
});
const finish = (blocks, period, options = {}) => core.closeMonth({
  account, blocks, period, label: period, closeMode: 'keep', ...options,
});
const find = (blocks, id) => core.leaves(blocks).find(record => record.transactionId === id);

const october = entry('oct', '2026-10-15', 110000);
const november = entry('nov', '2026-11-15', 220000);

test('closes each month in order with future entries present', () => {
  assert.throws(() => finish([october, november], '2026-11'), /2026-10 미결산/);
  const first = finish([october, november], '2026-10');
  assert.equal(first.report.summary.income, 110000);
  assert.equal(first.report.summary.balance, 110000);
  assert.equal(first.report.summary.calculatedVat, 10000);
  assert.equal(find(first.report.blocks, 'nov'), undefined);
  assert.equal(find(first.blocks, 'nov').closedPeriod, '');
  const updatedAccount = { ...account, reportData: [first.report] };
  const second = finish(first.blocks, '2026-11', { account: updatedAccount });
  assert.equal(second.report.summary.income, 220000);
  assert.equal(second.report.summary.openingBalance, 110000);
  assert.equal(second.report.summary.balance, 330000);
  assert.equal(second.report.summary.calculatedVat, 20000);
  assert.throws(() => finish(first.blocks, '2026-10', { account: updatedAccount }), /이미 결산한 월/);
});

test('reset retains future entries in nested groups and carries open obligations', () => {
  const payable = entry('payable', '2026-10-27', -10000, { isPlanned: true });
  const futurePayable = entry('futurePayable', '2026-11-21', -30000, { isPlanned: true });
  const group = { id: 'group', label: 'group', amount: 0, accountId: account.id, subItems: [october, november, payable, futurePayable] };
  const initialBalance = entry('opening', '', 50000, { openingEntry: true, isCarryover: true, carryoverFrom: '2026-09' });
  const original = [initialBalance, group];
  const result = finish(original, '2026-10', { closeMode: 'reset' });
  assert.equal(result.report.summary.balance, 160000);
  assert.equal(result.report.summary.payable, 10000);
  assert.equal(find(result.report.blocks, 'futurePayable'), undefined);
  assert.equal(find(result.blocks, 'oct').openingEntry, true);
  assert.equal(find(result.blocks, 'nov').closedPeriod, '');
  assert.equal(find(result.blocks, 'futurePayable').vatClosedPeriod, '');
  assert.equal(result.blocks.find(block => block.isCarryover).amount, 50000);
  assert.equal(core.totals(result.blocks).balance, core.totals(original).balance);
  assert.equal(core.validate({ accountsData: [{ ...account, reportData: [result.report] }], blocks: result.blocks }), true);
});

test('reset consumes the closed part of a group without dropping an unselected future child', () => {
  const group = { id: 'group', label: 'group', amount: 0, accountId: account.id, subItems: [october, november] };
  const result = finish([group], '2026-10', { closeMode: 'reset' });
  assert.equal(result.blocks.find(block => block.isCarryover).amount, 110000);
  assert.equal(find(result.blocks, 'oct'), undefined);
  assert.equal(find(result.blocks, 'nov').amount, 220000);
  assert.equal(core.totals(result.blocks).balance, 330000);
});

test('backfills from the next frozen report and preserves prior reports and live amounts', () => {
  const existingNovember = {
    id: 'saved-nov', periodKey: '2026-11', month: '2026-11', schemaVersion: 4,
    revision: 1, closeMode: 'keep', summary: { income: 220000, balance: 330000 },
    blocks: [october, { ...november, closedPeriod: '2026-11', vatClosedPeriod: '2026-11' }],
  };
  const updatedAccount = { ...account, reportData: [existingNovember] };
  const result = finish(existingNovember.blocks, '2026-10', { account: updatedAccount });
  assert.equal(result.report.liveLinkDetached, true);
  assert.equal(result.report.summary.balance, 110000);
  assert.equal(find(result.blocks, 'oct').closedPeriod, '2026-10');
  assert.equal(find(existingNovember.blocks, 'oct').closedPeriod, '');
  assert.equal(find(result.blocks, 'nov').amount, 220000);
  assert.equal(core.totals(result.blocks).balance, 330000);
  const data = { accountsData: [{ ...account, reportData: [result.report, existingNovember] }], blocks: result.blocks };
  assert.equal(core.transactionIndex(data, 'history').find(row => row.transactionId === 'oct').reportMonth, '2026-10');
  assert.throws(() => finish(result.blocks, '2026-10', { account: updatedAccount, closeMode: 'reset' }), /내역 유지/);
});

test('backfills a reset ledger using the archived rows rather than the live opening entry', () => {
  const archived = { id: 'saved-nov', periodKey: '2026-11', schemaVersion: 4, revision: 1, closeMode: 'reset', blocks: [october, november] };
  const updatedAccount = { ...account, reportData: [archived] };
  const opening = entry('opening', '', 330000, { openingEntry: true, isCarryover: true, carryoverFrom: '2026-11' });
  const result = finish([opening], '2026-10', { account: updatedAccount });
  assert.equal(result.report.summary.balance, 110000);
  assert.equal(find(result.blocks, 'opening').amount, 330000);
  assert.throws(() => finish([opening], '2026-09', { account: updatedAccount }), /해당 월 거래가 없어/);
});

test('recognizes an existing older report without transaction close stamps', () => {
  const legacy = { id: 'legacy', periodKey: '2026-10', blocks: [october] };
  const updatedAccount = { ...account, reportData: [legacy] };
  const result = finish([october, november], '2026-11', { account: updatedAccount });
  assert.equal(result.report.summary.income, 220000);
  assert.equal(result.report.summary.openingBalance, 110000);
  assert.throws(() => finish([{ ...october, amount: 100000 }, november], '2026-11', { account: updatedAccount }), /결산서에 반영되지 않은 거래/);
});

test('retains compatibility with stored VAT number strings and explains invalid older data', () => {
  const valid = { ...account, vatReports: [{ date: '2026-10-31', amount: '1100' }] };
  assert.equal(finish([october], '2026-10', { account: valid }).report.summary.reportedVat, 1100);
  const invalid = { ...account, vatReports: [{ date: '2026-10-31', amount: '1-2' }] };
  assert.throws(() => finish([october], '2026-10', { account: invalid }), /현장 설정의 은행 부가세 기록/);
});

test('annual export reconciles finalized transactions and keeps month-end balances separate', () => {
  const opening = entry('opening', '', 50000, { openingEntry: true });
  const payable = entry('payable', '2026-10-20', -30000, { isPlanned: true });
  const closedOctober = { ...october, closedPeriod: '2026-10' };
  const closedNovember = { ...november, closedPeriod: '2026-11' };
  const reports = [
    { periodKey: '2026-11', blocks: [opening, closedOctober, closedNovember, payable] },
    { periodKey: '2026-10', blocks: [opening, closedOctober, payable] },
  ];
  const accounts = [{ id: 'site', name: '현장 A', reports }];
  const originalArchive = JSON.stringify(accounts);
  const { transactions, monthEnd } = core.yearlyReportRows(accounts);
  assert.deepEqual(Array.from(transactions, row => [row.transactionId, row.reportMonth]), [
    ['oct', '2026-10'], ['nov', '2026-11'],
  ]);
  assert.equal(transactions.reduce((sum, row) => sum + row.amount, 0), 330000);
  assert.equal(monthEnd.filter(row => row.openingEntry).length, 2);
  assert.equal(monthEnd.filter(row => row.isPlanned).length, 2);
  assert.equal(JSON.stringify(accounts), originalArchive);
});

test('annual export keeps report-only revisions and does not merge transactions across sites', () => {
  const undated = entry('legacy', '', 40000);
  const corrected = { ...undated, amount: 45000, closedPeriod: '2026-12' };
  const accounts = [
    { id: 'site', name: '현장 A', reports: [
      { periodKey: '2026-10', blocks: [undated] },
      { periodKey: '2026-12', blocks: [corrected], liveLinkDetached: true },
    ] },
    { id: 'other', name: '현장 B', reports: [{ periodKey: '2026-11', blocks: [undated] }] },
  ];
  const { transactions } = core.yearlyReportRows(accounts);
  assert.deepEqual(Array.from(transactions, row => [row.accountName, row.reportMonth, row.amount]), [
    ['현장 A', '2026-12', 45000], ['현장 B', '2026-11', 40000],
  ]);
});
