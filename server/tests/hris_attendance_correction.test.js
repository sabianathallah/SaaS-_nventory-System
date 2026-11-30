'use strict';
process.env.NODE_ENV = 'test';

const request = require('supertest');
const app     = require('../app');
const { initDb } = require('./setup');
const { Attendance, AttendanceCorrectionRequest, Role, RolePermission } = require('../models');
const { todayDateOnly, addDaysStr } = require('../helpers/timezone');

let state;

beforeAll(async () => {
  state = await initDb();
  const [opsRole] = await Role.findOrCreate({
    where: { name: 'OPERASIONAL', companyId: state.company.id },
    defaults: { displayName: 'Operasional' },
  });
  await RolePermission.findOrCreate({ where: { roleId: opsRole.id, permissionKey: 'hris.view' } });
});

afterAll(async () => {
  await AttendanceCorrectionRequest.destroy({ where: { companyId: state.company.id } }).catch(() => {});
  await Attendance.destroy({ where: { companyId: state.company.id } }).catch(() => {});
});

const auth    = () => ({ Authorization: `Bearer ${state.tokens.admin}` });
const opsAuth = () => ({ Authorization: `Bearer ${state.tokens.ops}` });
const daysAgo = (n) => addDaysStr(todayDateOnly(), -n);

const submit = (headers, body) => request(app).post('/hris/attendance-corrections').set(headers).send(body);
const validBody = (date) => ({
  date,
  checkInTime: '09:55',
  checkOutTime: '18:05',
  reason: 'Lupa check-in, langsung meeting',
  evidence: 'Chat grup tim jam 09.57',
});

describe('POST /hris/attendance-corrections', () => {
  test('rejects today and future dates', async () => {
    const res = await submit(opsAuth(), validBody(todayDateOnly()));
    expect(res.status).toBe(400);
  });

  test('rejects dates older than the allowed window', async () => {
    const res = await submit(opsAuth(), validBody(daysAgo(40)));
    expect(res.status).toBe(400);
  });

  test('requires evidence', async () => {
    const res = await submit(opsAuth(), { ...validBody(daysAgo(2)), evidence: '  ' });
    expect(res.status).toBe(400);
  });

  test('rejects check-out before check-in', async () => {
    const res = await submit(opsAuth(), { ...validBody(daysAgo(2)), checkInTime: '18:00', checkOutTime: '09:00' });
    expect(res.status).toBe(400);
  });

  test('accepts a check-out past midnight when flagged as next day', async () => {
    const date = daysAgo(6);
    const res = await submit(opsAuth(), { ...validBody(date), checkInTime: '10:17', checkOutTime: '03:00', checkOutNextDay: true });
    expect(res.status).toBe(201);
    expect(new Date(res.body.requestedCheckOutAt).toISOString())
      .toBe(new Date(`${addDaysStr(date, 1)}T03:00:00+07:00`).toISOString());
  });

  test('rejects a next-day check-out that would exceed 24 hours', async () => {
    const res = await submit(opsAuth(), { ...validBody(daysAgo(7)), checkInTime: '10:00', checkOutTime: '11:00', checkOutNextDay: true });
    expect(res.status).toBe(400);
  });

  test('creates a PENDING request without touching attendance', async () => {
    const date = daysAgo(2);
    const res = await submit(opsAuth(), validBody(date));
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('PENDING');
    const att = await Attendance.findOne({ where: { userId: state.ops.id, date } });
    expect(att).toBeNull();
  });

  test('blocks a duplicate pending request for the same date', async () => {
    const res = await submit(opsAuth(), validBody(daysAgo(2)));
    expect(res.status).toBe(400);
  });
});

describe('PATCH /hris/attendance-corrections/:id/review', () => {
  test('requester without review permission cannot review (403)', async () => {
    const pending = await AttendanceCorrectionRequest.findOne({ where: { userId: state.ops.id, status: 'PENDING' } });
    const res = await request(app)
      .patch(`/hris/attendance-corrections/${pending.id}/review`)
      .set(opsAuth())
      .send({ status: 'APPROVED' });
    expect(res.status).toBe(403);
  });

  test('admin cannot approve their own correction request', async () => {
    const created = await submit(auth(), validBody(daysAgo(3)));
    expect(created.status).toBe(201);
    const res = await request(app)
      .patch(`/hris/attendance-corrections/${created.body.id}/review`)
      .set(auth())
      .send({ status: 'APPROVED' });
    expect(res.status).toBe(403);
    const att = await Attendance.findOne({ where: { userId: state.admin.id, date: daysAgo(3) } });
    expect(att).toBeNull();
  });

  test('rejecting requires a note', async () => {
    const pending = await AttendanceCorrectionRequest.findOne({ where: { userId: state.ops.id, status: 'PENDING' } });
    const res = await request(app)
      .patch(`/hris/attendance-corrections/${pending.id}/review`)
      .set(auth())
      .send({ status: 'REJECTED' });
    expect(res.status).toBe(400);
  });

  test('approval by another reviewer writes the corrected times with an audit trail', async () => {
    const date = daysAgo(2);
    const pending = await AttendanceCorrectionRequest.findOne({ where: { userId: state.ops.id, date, status: 'PENDING' } });
    const res = await request(app)
      .patch(`/hris/attendance-corrections/${pending.id}/review`)
      .set(auth())
      .send({ status: 'APPROVED' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('APPROVED');

    const att = await Attendance.findOne({ where: { userId: state.ops.id, date } });
    expect(att).not.toBeNull();
    expect(new Date(att.checkInAt).toISOString()).toBe(new Date(`${date}T09:55:00+07:00`).toISOString());
    expect(new Date(att.checkOutAt).toISOString()).toBe(new Date(`${date}T18:05:00+07:00`).toISOString());
    expect(att.editedBy).toBe(state.admin.id);
    expect(att.editReason).toMatch(`#${pending.id}`);
    expect(att.scoreSnapshot).toBeNull();
  });

  test('an already reviewed request cannot be reviewed again', async () => {
    const approved = await AttendanceCorrectionRequest.findOne({ where: { userId: state.ops.id, status: 'APPROVED' } });
    const res = await request(app)
      .patch(`/hris/attendance-corrections/${approved.id}/review`)
      .set(auth())
      .send({ status: 'REJECTED', reviewNote: 'x' });
    expect(res.status).toBe(400);
  });
});

describe('GET /hris/attendance-corrections', () => {
  test('non-reviewers only see their own requests', async () => {
    const res = await request(app).get('/hris/attendance-corrections').set(opsAuth());
    expect(res.status).toBe(200);
    const rows = res.body.data;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(r => r.userId === state.ops.id)).toBe(true);
  });
});

describe('PATCH /hris/attendance-corrections/:id/cancel', () => {
  test('owner can cancel a pending request', async () => {
    const created = await submit(opsAuth(), validBody(daysAgo(5)));
    expect(created.status).toBe(201);
    const res = await request(app).patch(`/hris/attendance-corrections/${created.body.id}/cancel`).set(opsAuth());
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
  });
});
