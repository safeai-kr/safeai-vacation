'use client';

import { type FormEvent, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { calculateNextYearAdvanceDays, validateAdminLeaveRegistration, type AdminLeaveRegistrationPurpose } from '../lib/admin-leave-registration-policy';
import type { EmployeeBalance, LeaveDuration } from '../lib/leave-store';

function formatDays(value: number) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export default function AdminLeaveRegistration({ employees, currentDate }: { employees: EmployeeBalance[]; currentDate: string }) {
  const router = useRouter();
  const [employeeEmail, setEmployeeEmail] = useState(employees[0]?.email ?? '');
  const [duration, setDuration] = useState<LeaveDuration>('FULL_DAY');
  const [startDate, setStartDate] = useState(currentDate);
  const [endDate, setEndDate] = useState(currentDate);
  const [reason, setReason] = useState('');
  const [registrationPurpose, setRegistrationPurpose] = useState<AdminLeaveRegistrationPurpose>('GENERAL');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);
  const registrationKey = useRef<string | null>(null);
  const submitting = useRef(false);
  const employee = employees.find(value => value.email === employeeEmail);
  const isNextYearAdvance = registrationPurpose === 'NEXT_YEAR_ADVANCE';
  const currentYear = Number(currentDate.slice(0, 4));
  const target = isNextYearAdvance ? { advanceTargetYear: currentYear + 1 } : {};
  const preview = validateAdminLeaveRegistration({ employeeEmail, duration, startDate, endDate, registrationPurpose, ...target, reason: reason || '미리보기', registrationKey: '00000000-0000-4000-8000-000000000000' });
  const days = preview.ok ? preview.input.days : 0;
  const projected = employee ? employee.annualNetRemainingDays - days : 0;
  const nextYearDays = employee ? calculateNextYearAdvanceDays(employee.annualNetRemainingDays + employee.annualPendingDays, days) : 0;
  const nextYearError = isNextYearAdvance
    ? !startDate.startsWith(`${currentYear}-`) || !endDate.startsWith(`${currentYear}-`)
      ? '차년도 선사용은 올해 사용일에 대해서만 등록할 수 있습니다.'
      : preview.ok && employee && nextYearDays <= 0 ? '올해 잔여 연차로 사용할 수 있습니다. 일반 사용 등록을 선택해 주세요.' : ''
    : '';
  const minDate = isNextYearAdvance ? [employee?.hireDate || '', `${currentYear}-01-01`].sort().at(-1) : employee?.hireDate;

  function edit() {
    setFeedback(null);
    registrationKey.current = null;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    registrationKey.current ??= crypto.randomUUID();
    const validation = validateAdminLeaveRegistration({ employeeEmail, duration, startDate, endDate, reason, registrationPurpose, ...target, registrationKey: registrationKey.current });
    if (!validation.ok) { setFeedback({ error: true, text: validation.error }); return; }
    if (nextYearError) { setFeedback({ error: true, text: nextYearError }); return; }
    submitting.current = true;
    setSaving(true);
    setFeedback(null);
    try {
      const response = await fetch('/api/admin/leave-registrations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validation.input),
      });
      const result = await response.json() as { error?: string; demo?: boolean };
      if (!response.ok) throw new Error(result.error || '연차 사용을 등록하지 못했습니다.');
      setFeedback({ error: false, text: result.demo
        ? '데모 연차 사용을 확정했습니다. 신청 내역, 승인 관리, 기록 관리에서 확인할 수 있습니다.'
        : '연차 사용을 확정했습니다. 신청 내역, 승인 관리, 기록 관리에 반영했습니다.' });
      setReason('');
      registrationKey.current = null;
      router.refresh();
    } catch (error) {
      setFeedback({ error: true, text: error instanceof Error ? error.message : '연차 사용을 등록하지 못했습니다.' });
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  return (
    <section className="content-card form-card">
      <div className="card-header"><div><h2>관리자 연차 사용 등록</h2><p>잔액과 관계없이 사용을 즉시 확정합니다. 등록 사유와 처리자가 기록됩니다.</p></div></div>
      <form onSubmit={submit}>
        <fieldset className="admin-registration-fields" disabled={saving}>
          <div className="form-grid-2">
            <label className="field-label">등록 구분
              <select className="field-input" aria-label="등록 구분" value={registrationPurpose} onChange={event => { edit(); setRegistrationPurpose(event.target.value as AdminLeaveRegistrationPurpose); }}>
                <option value="GENERAL">일반 사용 등록</option><option value="NEXT_YEAR_ADVANCE">차년도 연차 선사용</option>
              </select>
            </label>
            {isNextYearAdvance && <label className="field-label">차감 대상 연도<input className="field-input" value={`${currentYear + 1}년 연차`} readOnly /></label>}
            <label className="field-label">대상 직원
              <select className="field-input" aria-label="대상 직원" value={employeeEmail} required onChange={event => { edit(); setEmployeeEmail(event.target.value); }}>
                {employees.map(value => <option key={value.email} value={value.email}>{value.name} · {value.teamName || '소속 없음'} · 잔여 {formatDays(value.annualNetRemainingDays)}일</option>)}
              </select>
            </label>
            <label className="field-label">사용 단위
              <select className="field-input" aria-label="사용 단위" value={duration} onChange={event => { edit(); const value = event.target.value as LeaveDuration; setDuration(value); if (value !== 'FULL_DAY') setEndDate(startDate); }}>
                <option value="FULL_DAY">종일 연차</option><option value="AM_HALF">오전 반차 · 0.5일</option><option value="PM_HALF">오후 반차 · 0.5일</option>
              </select>
            </label>
            <label className="field-label">사용 시작일<input className="field-input" type="date" required min={minDate} max={isNextYearAdvance ? `${currentYear}-12-31` : undefined} value={startDate} onChange={event => { edit(); setStartDate(event.target.value); if (duration !== 'FULL_DAY' || endDate < event.target.value) setEndDate(event.target.value); }} /></label>
            <label className="field-label">사용 종료일<input className="field-input" type="date" required min={startDate} max={isNextYearAdvance ? `${currentYear}-12-31` : undefined} readOnly={duration !== 'FULL_DAY'} value={endDate} onChange={event => { edit(); setEndDate(event.target.value); }} /></label>
          </div>
          <p className="field-help">{isNextYearAdvance
            ? `올해 잔여 연차를 먼저 사용하고 부족분만 ${currentYear + 1}년 선사용으로 기록합니다. 등록 시 한 번 차감하고 차년도 부여 연차와 자동 상계합니다.`
            : '과거 사용 건도 등록할 수 있습니다. 사용 일수는 주말을 제외하며, 등록 시점의 정기 연차 잔액에서 차감됩니다.'}</p>
          {preview.ok && employee && <div className="admin-registration-preview"><span>사용 {formatDays(days)}일{isNextYearAdvance && ` · ${currentYear + 1}년 선사용 ${formatDays(nextYearDays)}일`}</span><strong>등록 후 예상 잔여 {formatDays(projected)}일</strong></div>}
          {nextYearError && <p className="form-error" role="alert">{nextYearError}</p>}
          <label className="field-label">관리자 등록 사유<textarea className="field-input" required maxLength={500} value={reason} placeholder="잔액 부족 상태에서 사용을 등록하는 사유를 입력해 주세요." onChange={event => { edit(); setReason(event.target.value); }} /></label>
          {employees.length === 0 && <p className="form-error">등록할 수 있는 활성 직원이 없습니다.</p>}
          {feedback && <p className={feedback.error ? 'form-error' : 'form-success'} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
          <button className="primary-button" disabled={saving || !employees.length || !preview.ok || Boolean(nextYearError)}>{saving ? '등록 중…' : isNextYearAdvance ? '차년도 선사용 등록 · 즉시 확정' : '연차 사용 등록 · 즉시 확정'}</button>
        </fieldset>
      </form>
    </section>
  );
}
