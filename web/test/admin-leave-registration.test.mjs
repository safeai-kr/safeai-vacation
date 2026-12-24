import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import * as apiError from '../app/lib/api-error.ts';
import * as balancePolicy from '../app/lib/leave-balance-policy.ts';
import * as cancellationPolicy from '../app/lib/leave-cancellation-policy.ts';
import * as registrationPolicy from '../app/lib/admin-leave-registration-policy.ts';

const admin = 'ceo@safeai.kr';
const employee = 'member@safeai.kr';
const teamLead = 'platform.lead@safeai.kr';
const kstToday = () => new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
function futureWeekday(offset = 3) {
  const date = new Date(`${kstToday()}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  while ([0, 6].includes(date.getUTCDay())) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}
function input(extra = {}) {
  return { employeeEmail: employee, duration: 'FULL_DAY', startDate: futureWeekday(), endDate: futureWeekday(), reason: '불가피한 일정으로 관리자 사용 확정', registrationKey: randomUUID(), ...extra };
}

// Load the real store with only infrastructure replaced. No Firebase or Slack calls.
function storeWithDatabase({ demo = true } = {}) {
  const rows = new Map();
  class FakeTimestamp {
    constructor(value = new Date()) { this.value = value; }
    toDate() { return this.value; }
  }
  const fieldValue = { serverTimestamp: () => new FakeTimestamp(), increment: value => ({ increment: value }) };
  const docSnapshot = ref => ({ id: ref.id, ref, exists: rows.has(ref.path), data: () => rows.get(ref.path) });
  const collection = name => {
    const query = (filters = []) => ({
      where: (field, operator, value) => { assert.equal(operator, '=='); return query([...filters, [field, value]]); },
      orderBy: () => query(filters),
      limit: () => query(filters),
      get: async () => {
        const docs = [...rows.keys()].filter(path => path.startsWith(`${name}/`))
          .map(path => docSnapshot({ path, id: path.slice(name.length + 1) }))
          .filter(doc => filters.every(([field, value]) => doc.data()[field] === value));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    });
    return { ...query(), doc: (id = randomUUID()) => {
      const ref = { id, path: `${name}/${id}` };
      ref.get = async () => docSnapshot(ref);
      return ref;
    } };
  };
  const db = {
    collection,
    runTransaction: async run => {
      const writes = [];
      let startedWrites = false;
      const transaction = {
        get: async ref => { assert.equal(startedWrites, false, 'transaction reads must precede writes'); return ref.get(); },
        create: (ref, data) => { startedWrites = true; writes.push({ type: 'create', ref, data }); },
        update: (ref, data) => { startedWrites = true; writes.push({ type: 'update', ref, data }); },
      };
      const result = await run(transaction);
      for (const write of writes) {
        if (write.type === 'create') assert.equal(rows.has(write.ref.path), false, 'duplicate document creation');
        else assert.equal(rows.has(write.ref.path), true, 'missing update target');
      }
      for (const { type, ref, data } of writes) {
        const previous = rows.get(ref.path) ?? {};
        const next = Object.fromEntries(Object.entries(data).map(([key, value]) => [key,
          value && typeof value === 'object' && 'increment' in value ? (previous[key] ?? 0) + value.increment : value]));
        rows.set(ref.path, type === 'create' ? next : { ...previous, ...next });
      }
      return result;
    },
  };
  for (const [email, permission] of [[admin, 'ADMIN'], [employee, 'GENERAL'], [teamLead, 'GENERAL']]) {
    rows.set(`employees/${email}`, { email, name: email === admin ? '김대표' : '테스트 직원', hireDate: kstToday(), active: true, profileStatus: 'COMPLETE', permission });
  }
  const filename = fileURLToPath(new URL('../app/lib/leave-store.ts', import.meta.url));
  const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const loaded = new Module(filename);
  const nativeRequire = createRequire(filename);
  const mocks = {
    'server-only': {},
    '@google-cloud/firestore': { FieldValue: fieldValue, Timestamp: FakeTimestamp },
    './auth': { isDemoMode: () => demo },
    './api-error': apiError,
    './firebase-admin': { firestore: () => db },
    './approval-routing-policy': { resolveApprovalRoute: () => ({ ok: true, approver: { email: admin, name: '김대표' } }) },
    './leave-balance-policy': balancePolicy,
    './leave-cancellation-policy': cancellationPolicy,
    './admin-leave-registration-policy': registrationPolicy,
    './reward-grant-policy': {},
  };
  loaded.require = name => name in mocks ? mocks[name] : nativeRequire(name);
  loaded._compile(compiled, filename);
  return { store: loaded.exports, rows, entries: name => [...rows.entries()].filter(([key]) => key.startsWith(`${name}/`)).map(([, data]) => data) };
}

test('잔액 0인 직원의 관리자 등록은 즉시 승인하고 원장·감사 기록을 함께 저장한다', async () => {
  const { store, entries } = storeWithDatabase();
  const result = await store.registerAdminLeave(admin, input());
  assert.equal(result.balanceAfterRegistration, -1);
  assert.equal(entries('leave_requests')[0].status, 'APPROVED');
  assert.equal(entries('leave_requests')[0].registrationType, 'ADMIN');
  assert.equal(entries('leave_requests')[0].registeredBy, admin);
  assert.equal(entries('leave_requests')[0].registeredByName, '김대표');
  assert.equal(entries('leave_ledger')[0].days, -1);
  assert.equal(entries('leave_ledger')[0].requestId, result.requestId);
  assert.equal(entries('audit_logs')[0].action, 'ADMIN_REGISTER_LEAVE');
  assert.equal(entries('audit_logs')[0].balanceAfterRegistration, -1);
  assert.equal(entries('audit_logs')[0].reason, '불가피한 일정으로 관리자 사용 확정');
});

test('등록 재시도는 중복 차감하지 않고 같은 키로 다른 내용을 보내면 거부한다', async () => {
  const { store, entries } = storeWithDatabase();
  const value = input();
  const first = await store.registerAdminLeave(admin, value);
  const retry = await store.registerAdminLeave(admin, value);
  assert.equal(retry.requestId, first.requestId);
  assert.equal(retry.alreadyRegistered, true);
  assert.equal(entries('leave_ledger').length, 1);
  assert.equal(entries('audit_logs').length, 1);
  await assert.rejects(store.registerAdminLeave(admin, { ...value, reason: '다른 사유' }), /다른 내용/);
});

test('일반 직원과 팀장은 관리자 등록을 할 수 없다', async () => {
  const { store, entries } = storeWithDatabase();
  await assert.rejects(store.registerAdminLeave(employee, input()), /관리 권한/);
  await assert.rejects(store.registerAdminLeave(teamLead, input()), /관리 권한/);
  assert.equal(entries('leave_requests').length, 0);
  assert.equal(entries('leave_ledger').length, 0);
});

test('반차는 0.5일 차감하고 동일 시간대의 중복 사용을 차단한다', async () => {
  const { store, entries } = storeWithDatabase();
  await store.registerAdminLeave(admin, input({ duration: 'AM_HALF' }));
  assert.equal(entries('leave_ledger')[0].days, -0.5);
  await assert.rejects(store.registerAdminLeave(admin, input({ duration: 'AM_HALF' })), /이미 승인/);
  await store.registerAdminLeave(admin, input({ duration: 'PM_HALF' }));
  assert.equal(entries('leave_ledger').reduce((sum, row) => sum + row.days, 0), -1);
});

test('관리자 등록은 일반 선연차 3일 한도를 넘어도 가능하며 일반 신청 한도는 유지한다', async () => {
  const { store, rows } = storeWithDatabase();
  rows.set('leave_ledger/prior-use', { employeeEmail: employee, source: 'ANNUAL', entryType: 'USE', days: -3, effectiveDate: kstToday() });
  const result = await store.registerAdminLeave(admin, input());
  assert.equal(result.balanceAfterRegistration, -4);
  const availability = balancePolicy.calculateAnnualLeaveAvailability({ ledgerBalanceDays: -4, pendingDays: 0, futureMonthlyGrantDays: 11 });
  assert.equal(balancePolicy.hasSufficientAnnualLeaveBalance(0.5, availability), false);
});

test('과거 사용 건은 실제 사용일을 보존하면서 등록 시점 잔액에 반영한다', async () => {
  const { store, rows, entries } = storeWithDatabase();
  const target = rows.get(`employees/${employee}`);
  target.hireDate = kstToday().slice(0, 8) + '01';
  const date = new Date(`${target.hireDate}T00:00:00.000Z`);
  while ([0, 6].includes(date.getUTCDay())) date.setUTCDate(date.getUTCDate() + 1);
  const usedOn = date.toISOString().slice(0, 10);
  await store.registerAdminLeave(admin, input({ startDate: usedOn, endDate: usedOn }));
  assert.equal(entries('leave_requests')[0].startDate, usedOn);
  assert.equal(entries('leave_ledger')[0].usageDate, usedOn);
  assert.equal(entries('leave_ledger')[0].effectiveDate, kstToday());
});

test('미래 관리자 등록 건도 기존 취소 경로로 원장을 복구할 수 있다', async () => {
  const { store, entries } = storeWithDatabase();
  const { requestId } = await store.registerAdminLeave(admin, input());
  const result = await store.cancelLeaveRequest(requestId, admin);
  assert.equal(result.balanceRestored, true);
  assert.equal(entries('leave_requests')[0].status, 'CANCELLED');
  assert.equal(entries('leave_ledger').reduce((sum, row) => sum + row.days, 0), 0);
});

test('잘못된 날짜·주말·사유 누락은 등록 전에 차단한다', () => {
  assert.equal(registrationPolicy.validateAdminLeaveRegistration(input({ startDate: '2026-02-30', endDate: '2026-02-30' })).ok, false);
  assert.equal(registrationPolicy.validateAdminLeaveRegistration(input({ startDate: '2026-11-21', endDate: '2026-11-22' })).ok, false);
  assert.equal(registrationPolicy.validateAdminLeaveRegistration(input({ reason: '  ' })).ok, false);
});

test('데모에서도 등록·음수 잔액·본인 신청·관리자 이력을 확인하고 재시도는 중복 반영하지 않는다', async () => {
  delete globalThis.__leaveDemoState;
  const { store } = storeWithDatabase();
  const value = input({ duration: 'AM_HALF' });
  const first = store.registerDemoAdminLeave(admin, value);
  const retry = store.registerDemoAdminLeave(admin, value);
  assert.equal(retry.requestId, first.requestId);
  assert.equal(retry.alreadyRegistered, true);
  const dashboard = await store.fetchLeaveDashboard(employee);
  assert.equal(dashboard.balances[0].annualNetRemainingDays, -1); // 0.5 - new 0.5 - existing pending 1
  assert.equal(dashboard.requests.find(row => row.requestId === first.requestId).registrationType, 'ADMIN');
  const history = await store.fetchAdminOperationRecords(admin, dashboard.requests);
  assert.equal(history.history[0].action, 'ADMIN_REGISTER_LEAVE');
  assert.throws(() => store.registerDemoAdminLeave(teamLead, input()), /관리자만/);
  delete globalThis.__leaveDemoState;
});

async function withClock(run) {
  const OriginalDate = Date;
  let instant = '2026-11-19T03:00:00.000Z';
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [instant])); }
    static now() { return OriginalDate.parse(instant); }
  };
  try { await run(value => { instant = value; }); }
  finally { globalThis.Date = OriginalDate; }
}

function nextYearInput(extra = {}) {
  return input({ startDate: '2026-11-19', endDate: '2026-11-19', registrationPurpose: 'NEXT_YEAR_ADVANCE', advanceTargetYear: 2027, ...extra });
}

test('내년도 선사용은 원장에 한 번만 차감하고 신청·감사 기록에 대상 연도를 남긴다', () => withClock(async () => {
  const { store, entries } = storeWithDatabase();
  const value = nextYearInput();
  const first = await store.registerAdminLeave(admin, value);
  await store.registerAdminLeave(admin, value);
  assert.equal(first.balanceAfterRegistration, -1);
  assert.equal(entries('leave_ledger').length, 1);
  for (const name of ['leave_requests', 'leave_ledger', 'audit_logs']) {
    assert.equal(entries(name)[0].registrationPurpose, 'NEXT_YEAR_ADVANCE');
    assert.equal(entries(name)[0].advanceTargetYear, 2027);
    assert.equal(entries(name)[0].nextYearAdvanceDays, 1);
  }
  await assert.rejects(store.registerAdminLeave(admin, { ...value, registrationPurpose: 'GENERAL' }), /다른 내용/);
}));

test('올해 잔여 0.5일에서 1일 등록 시 내년도 선사용은 부족한 0.5일만 기록한다', () => withClock(async () => {
  const { store, rows, entries } = storeWithDatabase();
  rows.set('leave_ledger/accrued-half', { employeeEmail: employee, source: 'ANNUAL', entryType: 'AUTO_MONTHLY_GRANT', days: 0.5, effectiveDate: kstToday() });
  const result = await store.registerAdminLeave(admin, nextYearInput());
  assert.equal(result.balanceAfterRegistration, -0.5);
  assert.equal(entries('leave_requests')[0].nextYearAdvanceDays, 0.5);
  assert.equal(entries('leave_ledger').find(row => row.entryType === 'USE').days, -1);
}));

test('일반 직원·팀장은 내년도 선사용도 등록할 수 없고 올해분으로 충분하면 일반 등록을 안내한다', () => withClock(async () => {
  const { store, rows, entries } = storeWithDatabase();
  await assert.rejects(store.registerAdminLeave(employee, nextYearInput()), /관리 권한/);
  await assert.rejects(store.registerAdminLeave(teamLead, nextYearInput()), /관리 권한/);
  rows.set('leave_ledger/accrued-one', { employeeEmail: employee, source: 'ANNUAL', entryType: 'AUTO_MONTHLY_GRANT', days: 1, effectiveDate: kstToday() });
  await assert.rejects(store.registerAdminLeave(admin, nextYearInput()), /일반 사용 등록/);
  assert.equal(entries('leave_requests').length, 0);
  assert.equal(entries('leave_ledger').length, 1);
}));

test('올해 외 사용일·잘못된 대상 연도·연도를 넘기는 사용 기간은 선사용으로 등록할 수 없다', () => withClock(async () => {
  const { store } = storeWithDatabase();
  assert.equal(registrationPolicy.validateAdminLeaveRegistration(nextYearInput({ advanceTargetYear: 2028 })).ok, false);
  assert.equal(registrationPolicy.validateAdminLeaveRegistration(nextYearInput({ startDate: '2026-12-31', endDate: '2027-01-01' })).ok, false);
  await assert.rejects(store.registerAdminLeave(admin, nextYearInput({ startDate: '2027-01-04', endDate: '2027-01-04', advanceTargetYear: 2028 })), /올해 사용일/);
}));

test('내년도 선사용을 복구 취소하면 그 기록을 내년 반영 일수에 다시 포함하지 않는다', () => withClock(async () => {
  const { store, entries } = storeWithDatabase();
  const value = nextYearInput({ startDate: '2026-11-20', endDate: '2026-11-20' });
  const { requestId } = await store.registerAdminLeave(admin, value);
  const result = await store.cancelLeaveRequest(requestId, admin);
  assert.equal(result.balanceRestored, true);
  assert.equal(entries('leave_ledger').reduce((sum, row) => sum + row.days, 0), 0);
  assert.equal(registrationPolicy.calculatePriorYearAdvanceAppliedDays(entries('leave_ledger'), '2027-01-01'), 0);
}));

for (const [hireDate, nextGrant] of [['2025-01-01', 15], ['2024-01-01', 16]]) {
  test(`실제 부여 로직에서 내년 ${nextGrant}일 부여 시 선사용 1일을 한 번만 상계한다`, () => withClock(async setClock => {
    const { store, rows, entries } = storeWithDatabase({ demo: false });
    rows.get(`employees/${employee}`).hireDate = hireDate;
    const balance = async () => {
      const dashboard = await store.fetchLeaveDashboard(admin);
      assert.equal(dashboard.connected, true);
      return dashboard.balances.find(row => row.email === employee);
    };
    assert.equal((await balance()).annualNetRemainingDays, 15);
    rows.set('leave_ledger/already-used-15', { employeeEmail: employee, source: 'ANNUAL', entryType: 'USE', days: -15, effectiveDate: '2026-11-18' });
    const value = nextYearInput();
    await store.registerAdminLeave(admin, value);
    assert.equal((await balance()).annualNetRemainingDays, -1);
    setClock('2027-01-01T03:00:00.000Z');
    const nextYear = await balance();
    assert.equal(nextYear.annualGrantedDays, nextGrant);
    assert.equal(nextYear.annualNetRemainingDays, nextGrant - 1);
    assert.equal(nextYear.annualPriorYearAdvanceAppliedDays, 1);
    assert.equal((await store.registerAdminLeave(admin, value)).alreadyRegistered, true);
    assert.equal((await balance()).annualNetRemainingDays, nextGrant - 1);
    assert.equal(entries('leave_ledger').filter(row => row.requestId && row.entryType === 'USE').length, 1);
    assert.equal(entries('leave_ledger').filter(row => row.employeeEmail === employee && row.entryType === 'AUTO_SENIORITY_GRANT' && row.effectiveDate === '2027-01-01').length, 1);
    setClock('2028-01-01T03:00:00.000Z');
    assert.equal((await balance()).annualNetRemainingDays, nextGrant + 1);
    assert.equal((await balance()).annualPriorYearAdvanceAppliedDays, 0);
  }));
}

test('기존 관리자 등록 3건은 수정·재분류·재차감하지 않고 새 선사용 건만 구분한다', () => withClock(async setClock => {
  const { store, rows } = storeWithDatabase({ demo: false });
  rows.get(`employees/${employee}`).hireDate = '2024-01-01';
  await store.fetchLeaveDashboard(admin);
  rows.set('leave_ledger/already-used-15', { employeeEmail: employee, source: 'ANNUAL', entryType: 'USE', days: -15, effectiveDate: '2026-10-01' });
  const original = new Map();
  for (let index = 0; index < 3; index++) {
    const id = `legacy-${index}`;
    rows.set(`leave_requests/${id}`, { applicantEmail: employee, applicantName: '기존 직원', registrationType: 'ADMIN', registeredBy: admin, source: 'ANNUAL', duration: 'FULL_DAY', startDate: `2026-11-0${index + 2}`, endDate: `2026-11-0${index + 2}`, workDates: [`2026-11-0${index + 2}`], days: 1, status: 'APPROVED' });
    rows.set(`leave_ledger/${id}`, { employeeEmail: employee, source: 'ANNUAL', entryType: 'USE', days: -1, effectiveDate: `2026-11-0${index + 2}`, requestId: id });
    rows.set(`audit_logs/${id}`, { requestId: id, action: 'ADMIN_REGISTER_LEAVE', actorEmail: admin, balanceAfterRegistration: -index - 1 });
    for (const name of ['leave_requests', 'leave_ledger', 'audit_logs']) original.set(`${name}/${id}`, JSON.stringify(rows.get(`${name}/${id}`)));
  }
  await store.registerAdminLeave(admin, nextYearInput());
  const current = await store.fetchLeaveDashboard(admin);
  assert.equal(current.balances.find(row => row.email === employee).annualNetRemainingDays, -4);
  assert.equal(current.requests.filter(row => row.registrationPurpose === 'NEXT_YEAR_ADVANCE').length, 1);
  for (const request of current.requests.filter(row => row.requestId.startsWith('legacy-'))) {
    assert.equal(registrationPolicy.adminRegistrationLabel(request), '관리자 등록');
    assert.equal(request.advanceTargetYear, undefined);
  }
  setClock('2027-01-01T03:00:00.000Z');
  const nextYear = await store.fetchLeaveDashboard(admin);
  const result = nextYear.balances.find(row => row.email === employee);
  assert.equal(result.annualNetRemainingDays, 12); // 16 - old 3 - new 1
  assert.equal(result.annualPriorYearAdvanceAppliedDays, 1); // only the explicitly marked new registration
  for (const [path, value] of original) assert.equal(JSON.stringify(rows.get(path)), value, path);
}));

test('등록한 선사용이 중간 발생분으로 이미 상계됐으면 내년 반영 일수를 과대 표시하지 않는다', () => {
  const rows = [
    { effectiveDate: '2026-11-19', entryType: 'USE', days: -2, requestId: 'advance', registrationPurpose: 'NEXT_YEAR_ADVANCE', advanceTargetYear: 2027, nextYearAdvanceDays: 2 },
    { effectiveDate: '2026-12-01', entryType: 'AUTO_MONTHLY_GRANT', days: 1 },
  ];
  assert.equal(registrationPolicy.calculatePriorYearAdvanceAppliedDays(rows, '2027-01-01'), 1);
});
