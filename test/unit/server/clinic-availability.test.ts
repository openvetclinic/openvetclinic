import { expect, test } from 'vitest';
import { assignedEquipment, eligibleStaff, findClinicConflict, lockClinicSettings, saveAppointmentEquipment,
  selectAppointmentResources } from '../../../server/clinic-availability.js';
import { scope } from '../../../server/db.js';
import { mockClient, recordId, relatedId, staffId } from './mocks.js';

const starts = new Date('2026-01-01T10:00Z');
const ends = new Date('2026-01-01T11:00Z');
const room = { id: recordId, name: 'Room', kind: 'room', category: 'exam', active: true };
const otherRoom = { ...room, id: staffId };
const equipment = { id: relatedId, name: 'Scope', kind: 'equipment', category: 'imaging', active: true };

test('clinic settings locks and conflicts respect reason precedence and scoped dates', async () => {
  const db = mockClient();
  expect(eligibleStaff('primary')).toContain('s.role=t.provider_role');
  expect(eligibleStaff('assisting')).toContain("s.role='technician'");
  expect(eligibleStaff()).not.toContain('s.role');
  await lockClinicSettings(db.db);
  await lockClinicSettings(db.db, true);
  expect(db.query.mock.calls[0]).toEqual([expect.stringContaining('FOR SHARE'), scope]);
  expect(db.query.mock.calls[1]).toEqual([expect.stringContaining('FOR NO KEY UPDATE'), scope]);
  for (const [closure_reason, outside_hours, expected] of [['Repairs', true, 'The clinic is closed: Repairs.'],
    [null, true, 'This slot is outside clinic opening hours.'], [null, false, null]] as const) {
    db.rows([{ closure_reason, outside_hours }]);
    await expect(findClinicConflict(db.db, starts, ends)).resolves.toBe(expected);
    expect(db.query.mock.lastCall?.[1]).toEqual([...scope, starts, ends]);
  }
});

test('resources normalize equipment IDs, prefer the requested room and fall back to an available one', async () => {
  const db = mockClient();
  await expect(selectAppointmentResources(db.db, {}, null, [], starts, ends)).resolves.toEqual({ roomId: null, equipmentIds: [] });
  expect(db.query).not.toHaveBeenCalled();
  db.rows([room, otherRoom, equipment]); db.rows([{ resource_id: staffId }]);
  await expect(selectAppointmentResources(db.db, { equipment_ids: [relatedId] }, 'exam', [relatedId], starts, ends, recordId,
    staffId, false)).resolves.toEqual({ roomId: recordId, equipmentIds: [relatedId] });
  expect(db.query.mock.calls[0]?.[0]).not.toContain('FOR UPDATE');
  expect(db.query.mock.calls[1]?.[1]).toEqual([...scope, [staffId, recordId], [relatedId], starts, ends, recordId]);
  db.rows([room, otherRoom, { ...room, id: relatedId, name: 'Z room' }, equipment]);
  await expect(selectAppointmentResources(db.db, {}, 'exam', [], starts, ends)).resolves.toEqual({ roomId: staffId, equipmentIds: [] });
  db.rows([equipment]);
  await expect(selectAppointmentResources(db.db, {}, null, [relatedId], starts, ends)).resolves.toEqual({ roomId: null, equipmentIds: [relatedId] });
});

test('invalid or unavailable rooms and equipment are rejected and assignments can be cleared', async () => {
  const db = mockClient();
  for (const [rows, selection, category, required, busy, message] of [
    [[], { room_id: recordId }, null, [], [], 'Select an active room.'],
    [[{ ...room, kind: 'equipment' }], { room_id: recordId }, null, [], [], 'Select an active room.'],
    [[room], { room_id: recordId }, 'surgery', [], [], 'Select an active room in the surgery category.'],
    [[room], {}, null, [recordId], [], 'equipment is unavailable'],
    [[{ ...equipment, active: false }], {}, null, [relatedId], [], 'equipment is unavailable'],
    [[room], { room_id: recordId }, 'exam', [], [{ resource_id: recordId }], 'Room is already booked'],
    [[], {}, 'exam', [], [], 'No active exam room'],
    [[equipment], {}, null, [relatedId], [{ resource_id: relatedId }], 'Scope is already booked'],
  ] as const) {
    db.query.mockClear().mockReset().mockResolvedValue({ rows: [], rowCount: 0 });
    db.rows([...rows]); db.rows([...busy]);
    await expect(selectAppointmentResources(db.db, selection, category, [...required], starts, ends)).rejects.toThrow(message);
  }
  db.rows([{ resource_id: relatedId }]);
  await expect(assignedEquipment(db.db, recordId)).resolves.toEqual([relatedId]);
  await saveAppointmentEquipment(db.db, recordId, [relatedId]);
  expect(db.query.mock.lastCall).toEqual([expect.stringContaining('INSERT'), [...scope, recordId, [relatedId]]]);
  await saveAppointmentEquipment(db.db, recordId, []);
  expect(db.query.mock.lastCall).toEqual([expect.stringContaining('DELETE'), [...scope, recordId, []]]);
});
