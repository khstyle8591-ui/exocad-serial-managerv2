import { getDb } from '../database';
import { logger } from '../utils/logger';
import { getTodayDateString, getNowTimestampString, getDaysAgoDateString } from '../utils/date-utils';
import { createCustomerSeparate, findOrCreateCustomer, getCustomerById, updateCustomer } from './customer.service';
import { logActivity as _logActivity, listLogs, getFailureLogs, getTodayLogs, pickLang } from './activity-log.service';
import type {
  SerialWithCustomer, SerialInput, AddOn, ActivityLog,
  LogFilter, StatsCountsResult, StatsSeries, SerialExportQuery, SerialListQuery, SerialListResult,
  SerialVersionSummary, SerialMailSettings,
} from '../../shared/types';
import { parseSerialListQuery } from '../../shared/serial-contract';

// ── Internal helpers ───────────────────────────────────────────────────────────

type SerialRow = Omit<SerialWithCustomer, 'customer'> & { customer_json: string };

const getErrorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const SERIAL_WITH_CUSTOMER_SQL = `
  SELECT s.*,
    json_object(
      'id', c.id, 'name', c.name, 'email', c.email, 'email_2', c.email_2, 'phone', c.phone,
      'address', c.address, 'dealer', c.dealer, 'sales_manager', c.sales_manager,
      'notes', c.notes, 'created_at', c.created_at, 'updated_at', c.updated_at
    ) AS customer_json
  FROM serials s
  JOIN customers c ON c.id = s.customer_id
`;

function parseSerialRow(row: SerialRow): SerialWithCustomer {
  const { customer_json, ...rest } = row;
  return { ...rest, customer: JSON.parse(customer_json) };
}

/** modules 컬럼은 원본 JSON 텍스트로 저장되어 레거시/수동편집으로 손상될 수 있음 — 파싱 실패 시 빈 배열로 대체 */
function parseModules(raw: string, serialId: number): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    logger.error(`Invalid modules JSON for serial id=${serialId}; treating as empty list`);
    return [];
  }
}

function buildSerialListWhere(query: SerialListQuery): { where: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (query.search) {
    const like = `%${query.search}%`;
    clauses.push(`(
      s.serial_number LIKE ?
      OR c.name LIKE ?
      OR c.email LIKE ?
      OR c.phone LIKE ?
      OR c.sales_manager LIKE ?
      OR s.notes LIKE ?
    )`);
    params.push(like, like, like, like, like, like);
  }

  if (query.status && query.status !== 'all') {
    clauses.push('s.status = ?');
    params.push(query.status);
  }

  if (query.customer_id !== undefined) {
    clauses.push('s.customer_id = ?');
    params.push(query.customer_id);
  }

  if (query.renewal_stop_requested !== undefined) {
    clauses.push('s.renewal_stop_requested = ?');
    params.push(query.renewal_stop_requested ? 1 : 0);
  }

  if (query.expiring_this_month) {
    const today = getTodayDateString();
    const d = new Date();
    const endOfMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0)
      .toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
    clauses.push("s.status = 'active'");
    clauses.push("s.expiry_date IS NOT NULL AND s.expiry_date != ''");
    clauses.push('s.expiry_date >= ? AND s.expiry_date <= ?');
    params.push(today, endOfMonth);
  }

  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

function syncExpiredStatus(): void {
  const db = getDb();
  const today = getTodayDateString();
  const now = getNowTimestampString();
  db.prepare(
    "UPDATE serials SET status = 'expired', updated_at = ? WHERE expiry_date IS NOT NULL AND expiry_date != '' AND expiry_date < ? AND status = 'active'"
  ).run(now, today);
}

/**
 * Resolve customer_id from SerialInput.
 * - If customer_id provided: use directly.
 * - Else: auto-find-or-create from flat fields.
 */
function resolveCustomerId(input: SerialInput): number {
  if (input.customer_id != null) return input.customer_id;

  const customerInput = {
    name: input.customer_name || '(Unknown)',
    email: input.customer_email,
    phone: input.customer_phone,
    address: input.customer_address,
    dealer: input.dealer,
    sales_manager: input.customer_manager,
  };

  if (input.customer_resolution === 'separate') {
    return createCustomerSeparate(customerInput).id;
  }

  if (input.customer_resolution === 'merge' && input.customer_merge_target_id != null) {
    const target = getCustomerById(input.customer_merge_target_id);
    if (!target) throw new Error(`고객 id=${input.customer_merge_target_id} 를 찾을 수 없습니다.`);
    const updated = updateCustomer(target.id, customerInput);
    return (updated ?? target).id;
  }

  return findOrCreateCustomer(customerInput).id;
}

/** Modules JSON serialization (accepts string[] or AddOn[] for compat). */
function toModulesJson(input: SerialInput): string {
  if (input.modules != null) return JSON.stringify(input.modules);
  if (input.add_ons != null) return JSON.stringify(input.add_ons.map((a: AddOn) => a.name));
  return '[]';
}

function toSqliteBoolean(value: boolean | number | undefined): number {
  return value === true || value === 1 ? 1 : 0;
}

// ── Read ───────────────────────────────────────────────────────────────────────

export class SerialService {
  /** 만료일 지난 active 시리얼을 일괄 expired로 변경. 스케줄러에서 호출. */
  syncExpired(): void {
    syncExpiredStatus();
  }

  /** @deprecated Compatibility read for legacy getSerials/export callers. New code should use list(), listForExport(), or domain-specific queries. */
  getAll(): SerialWithCustomer[] {
    const rows = getDb()
      .prepare(`${SERIAL_WITH_CUSTOMER_SQL} ORDER BY s.expiry_date ASC`)
      .all() as SerialRow[];
    return rows.map(parseSerialRow);
  }

  list(rawQuery: SerialListQuery = {}): SerialListResult {
    const query = parseSerialListQuery(rawQuery);
    const db = getDb();
    const { where, params } = buildSerialListWhere(query);

    const total = (db
      .prepare(`
        SELECT COUNT(*) as cnt
        FROM serials s
        JOIN customers c ON c.id = s.customer_id
        ${where}
      `)
      .get(...params) as { cnt: number }).cnt;

    const rows = db
      .prepare(`
        ${SERIAL_WITH_CUSTOMER_SQL}
        ${where}
        ORDER BY s.expiry_date ASC, s.id ASC
        LIMIT ? OFFSET ?
      `)
      .all(...params, query.limit, query.offset) as SerialRow[];

    return {
      items: rows.map(parseSerialRow),
      total,
      limit: query.limit,
      offset: query.offset,
    };
  }

  listForExport(rawQuery: SerialExportQuery = {}): SerialWithCustomer[] {
    const { where, params } = buildSerialListWhere(rawQuery);
    const rows = getDb()
      .prepare(`
        ${SERIAL_WITH_CUSTOMER_SQL}
        ${where}
        ORDER BY s.expiry_date ASC, s.id ASC
      `)
      .all(...params) as SerialRow[];
    return rows.map(parseSerialRow);
  }

  getExpiringSoon(days = 60, limit = 50): SerialWithCustomer[] {
    const safeDays = Math.min(Math.max(Math.trunc(days), 1), 365);
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 500);
    const today = getTodayDateString();
    const end = new Date(today);
    end.setDate(end.getDate() + safeDays);
    const endDate = end.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });

    const rows = getDb()
      .prepare(
        `${SERIAL_WITH_CUSTOMER_SQL}
         WHERE s.status = 'active'
           AND s.expiry_date IS NOT NULL
           AND s.expiry_date != ''
           AND s.expiry_date >= ?
           AND s.expiry_date <= ?
         ORDER BY s.expiry_date ASC, s.id ASC
         LIMIT ?`
      )
      .all(today, endDate, safeLimit) as SerialRow[];
    return rows.map(parseSerialRow);
  }

  getVersionSummary(): SerialVersionSummary[] {
    return getDb()
      .prepare(
        `SELECT
           COALESCE(NULLIF(TRIM(main_product), ''), '') as version,
           COUNT(*) as total,
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active,
           SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
           SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) as expired,
           SUM(CASE WHEN status = 'not-activated' THEN 1 ELSE 0 END) as not_activated,
           SUM(CASE WHEN status = 'broken' THEN 1 ELSE 0 END) as broken
         FROM serials
         GROUP BY COALESCE(NULLIF(TRIM(main_product), ''), '')
         ORDER BY version DESC`
      )
      .all() as SerialVersionSummary[];
  }

  /**
   * 자동 재갱신 대상 — active 시리얼만 대상으로 함.
   * 예외: expired 상태라도 중단 플래그가 없고 만료일로부터 3일 이내라면 대상에 포함
   * (syncExpired가 auto-renew cron보다 먼저 돌아 status를 expired로 바꿔버리는 타이밍/다운타임 문제 구제).
   * cancelled는 유예 대상이 아니다: syncExpired는 cancelled를 만들지 않고, 관리자의 [DB만 해지]
   * (cancelManual)는 중단 플래그를 세우지 않으므로 포함하면 해지한 시리얼이 +1년 부활하고 발주서가 나간다.
   * broken/not-activated/cancelled 및 중단 플래그가 있는 시리얼은 항상 제외.
   * 이중 방어: renewal_stop_requested가 어떤 경로로든 0이 되어 있어도, 아직 해소되지 않은
   * 강제만료(status_forced_expired) 이력이 있는 시리얼은 부활시키지 않는다(wasLastForcedExpired).
   */
  getAutoRenewCandidates(today = getTodayDateString()): SerialWithCustomer[] {
    const graceFrom = getDaysAgoDateString(3);
    const rows = getDb()
      .prepare(
        `${SERIAL_WITH_CUSTOMER_SQL}
         WHERE s.expiry_date IS NOT NULL
           AND s.expiry_date != ''
           AND s.expiry_date <= ?
           AND s.renewal_stop_requested = 0
           AND (
             s.status = 'active'
             OR (s.status = 'expired' AND s.expiry_date >= ?)
           )
         ORDER BY s.expiry_date ASC, s.id ASC`
      )
      .all(today, graceFrom) as SerialRow[];
    return rows.map(parseSerialRow).filter(serial => !this.wasLastForcedExpired(serial.id));
  }

  getLifecycleNoticeSample(kind: 'stop_request' | 'cancel_complete'): SerialWithCustomer | null {
    const preferredWhere = kind === 'stop_request'
      ? 's.renewal_stop_requested = 1'
      : "s.status = 'cancelled'";
    const row = getDb()
      .prepare(
        `${SERIAL_WITH_CUSTOMER_SQL}
         ORDER BY
           CASE WHEN ${preferredWhere} AND c.email != '' THEN 0 ELSE 1 END,
           CASE WHEN c.email != '' THEN 0 ELSE 1 END,
           s.updated_at DESC,
           s.id DESC
         LIMIT 1`
      )
      .get() as SerialRow | undefined;
    return row ? parseSerialRow(row) : null;
  }

  getById(id: number): SerialWithCustomer | undefined {
    const row = getDb()
      .prepare(`${SERIAL_WITH_CUSTOMER_SQL} WHERE s.id = ?`)
      .get(id) as SerialRow | undefined;
    return row ? parseSerialRow(row) : undefined;
  }

  getBySerialNumber(serialNumber: string): SerialWithCustomer | undefined {
    const row = getDb()
      .prepare(`${SERIAL_WITH_CUSTOMER_SQL} WHERE LOWER(s.serial_number) = LOWER(?)`)
      .get(serialNumber) as SerialRow | undefined;
    return row ? parseSerialRow(row) : undefined;
  }

  listSerialNumbers(): Array<{ serial_number: string }> {
    return getDb()
      .prepare("SELECT serial_number FROM serials WHERE serial_number IS NOT NULL AND serial_number != '' ORDER BY serial_number ASC")
      .all() as Array<{ serial_number: string }>;
  }

  search(query: string): SerialWithCustomer[] {
    const like = `%${query}%`;
    const rows = getDb()
      .prepare(
        `${SERIAL_WITH_CUSTOMER_SQL}
         WHERE s.serial_number LIKE ?
            OR c.name LIKE ?
            OR c.email LIKE ?
            OR c.phone LIKE ?
            OR c.sales_manager LIKE ?
            OR s.notes LIKE ?
         ORDER BY s.expiry_date ASC`
      )
      .all(like, like, like, like, like, like) as SerialRow[];
    return rows.map(parseSerialRow);
  }

  // ── Write ──────────────────────────────────────────────────────────────────

  create(input: SerialInput): SerialWithCustomer {
    const db = getDb();
    const customer_id = resolveCustomerId(input);
    const now = getNowTimestampString();
    const modulesJson = toModulesJson(input);
    const stopRequested = toSqliteBoolean(input.renewal_stop_requested);

    const result = db
      .prepare(
        `INSERT INTO serials
          (serial_number, customer_id, purchase_date, expiry_date, status,
           engine_build, version, main_product, modules, notes, notice, renewal_stop_requested,
           stop_requested_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.serial_number,
        customer_id,
        input.purchase_date || null,
        input.expiry_date || null,
        input.status || 'not-activated',
        input.engine_build || '',
        input.version || '',
        input.main_product || '',
        modulesJson,
        input.notes || '',
        input.notice || '',
        stopRequested,
        stopRequested ? now : null,
        now,
        now
      );

    this.logActivity(result.lastInsertRowid as number, 'registered', 'manual',
      {}, pickLang({
        ko: `시리얼 등록: ${input.serial_number}`,
        en: `Serial registered: ${input.serial_number}`,
        ja: `シリアル登録: ${input.serial_number}`,
      }));
    return this.getById(result.lastInsertRowid as number)!;
  }

  update(id: number, input: Partial<SerialInput>): SerialWithCustomer | undefined {
    const db = getDb();
    const existing = this.getById(id);
    if (!existing) return undefined;

    let currentCustomerId = existing.customer_id;

    // Update customer flat fields if provided (backward compat with order.service).
    // If the incoming customer name differs, move only this serial to the resolved
    // customer instead of overwriting the previously linked customer record.
    if (
      input.customer_name !== undefined ||
      input.customer_email !== undefined ||
      input.customer_phone !== undefined ||
      input.customer_address !== undefined ||
      input.customer_manager !== undefined ||
      input.dealer !== undefined
    ) {
      const incomingName = input.customer_name?.trim();
      const existingName = existing.customer.name?.trim() ?? '';
      const shouldResolveDifferentCustomer = !!incomingName && incomingName !== existingName;

      if (input.customer_resolution === 'separate') {
        currentCustomerId = createCustomerSeparate({
          name: incomingName || existingName || '(Unknown)',
          email: input.customer_email,
          phone: input.customer_phone,
          address: input.customer_address,
          sales_manager: input.customer_manager,
          dealer: input.dealer,
        }).id;
      } else if (input.customer_id != null) {
        currentCustomerId = input.customer_id;
      } else if (shouldResolveDifferentCustomer) {
        const customerInput = {
          name: incomingName,
          email: input.customer_email,
          phone: input.customer_phone,
          address: input.customer_address,
          sales_manager: input.customer_manager,
          dealer: input.dealer,
        };

        if (input.customer_resolution === 'merge' && input.customer_merge_target_id != null) {
          const target = getCustomerById(input.customer_merge_target_id);
          if (!target) throw new Error(`고객 id=${input.customer_merge_target_id} 를 찾을 수 없습니다.`);
          currentCustomerId = (updateCustomer(target.id, customerInput) ?? target).id;
        } else {
          currentCustomerId = findOrCreateCustomer(customerInput).id;
        }
      }

      if (currentCustomerId !== existing.customer_id) {
        db.prepare('UPDATE serials SET customer_id = ?, updated_at = ? WHERE id = ?')
          .run(currentCustomerId, getNowTimestampString(), id);
      }

      if (input.customer_resolution !== 'separate') {
        updateCustomer(currentCustomerId, {
          name: input.customer_name,
          email: input.customer_email,
          phone: input.customer_phone,
          address: input.customer_address,
          sales_manager: input.customer_manager,
          dealer: input.dealer,
        });
      }
    }

    // Update serial FK to a different customer if customer_id provided
    if (input.customer_id != null && input.customer_id !== currentCustomerId) {
      db.prepare('UPDATE serials SET customer_id = ?, updated_at = ? WHERE id = ?')
        .run(input.customer_id, getNowTimestampString(), id);
    }

    const fields: string[] = [];
    const values: unknown[] = [];

    if (input.serial_number !== undefined && input.serial_number !== existing.serial_number) {
      const conflict = db.prepare('SELECT id FROM serials WHERE LOWER(serial_number) = LOWER(?) AND id != ?')
        .get(input.serial_number, id);
      if (conflict) throw new Error(`시리얼 번호 '${input.serial_number}'는 이미 사용 중입니다.`);
      fields.push('serial_number = ?'); values.push(input.serial_number);
    }
    if (input.purchase_date !== undefined) { fields.push('purchase_date = ?'); values.push(input.purchase_date || null); }
    if (input.expiry_date !== undefined) { fields.push('expiry_date = ?'); values.push(input.expiry_date || null); }
    if (input.engine_build !== undefined) { fields.push('engine_build = ?'); values.push(input.engine_build); }
    if (input.version !== undefined) { fields.push('version = ?'); values.push(input.version); }
    if (input.main_product !== undefined) { fields.push('main_product = ?'); values.push(input.main_product); }
    if (input.modules !== undefined) { fields.push('modules = ?'); values.push(JSON.stringify(input.modules)); }
    else if (input.add_ons !== undefined) { fields.push('modules = ?'); values.push(JSON.stringify(input.add_ons.map((a: AddOn) => a.name))); }
    if (input.notes !== undefined) { fields.push('notes = ?'); values.push(input.notes); }
    if (input.notice !== undefined) { fields.push('notice = ?'); values.push(input.notice); }
    if (input.status !== undefined) { fields.push('status = ?'); values.push(input.status); }
    if (input.renewal_stop_requested !== undefined) {
      const nextStop = toSqliteBoolean(input.renewal_stop_requested);
      fields.push('renewal_stop_requested = ?'); values.push(nextStop);
      fields.push('stop_requested_at = ?'); values.push(nextStop ? getNowTimestampString() : null);
    }

    if (fields.length > 0) {
      fields.push('updated_at = ?');
      values.push(getNowTimestampString());
      values.push(id);
      db.prepare(`UPDATE serials SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    const updated = this.getById(id);

    // Expiry edits outside renew paths (approval field updates, manager edits) had no audit trail
    if (input.expiry_date !== undefined && (existing.expiry_date || '') !== (updated?.expiry_date || '')) {
      const before = existing.expiry_date || '-';
      const after = updated?.expiry_date || '-';
      this.logActivity(id, 'system', 'manual', { expiry_date: [existing.expiry_date || '', updated?.expiry_date || ''] }, pickLang({
        ko: `만료일 변경: ${before} -> ${after}`,
        en: `Expiry changed: ${before} -> ${after}`,
        ja: `失効日変更: ${before} -> ${after}`,
      }));
    }

    // 만료일 변경 시 갱신 안내 메일 발송 여부는 매니저 UI 팝업에서 결정 (자동 발송 없음)

    return updated;
  }

  delete(id: number): boolean {
    const result = getDb().prepare('DELETE FROM serials WHERE id = ?').run(id);
    return result.changes > 0;
  }

  // ── Domain operations ──────────────────────────────────────────────────────

  /** Not Activated → Active. purchase_date 유지, expiry_date = today + 1년. */
  activate(id: number): SerialWithCustomer | undefined {
    const db = getDb();
    const existing = this.getById(id);
    if (!existing || existing.status !== 'not-activated') return existing;

    const today = getTodayDateString();
    const expiry = new Date(today);
    expiry.setFullYear(expiry.getFullYear() + 1);
    const expiryStr = expiry.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
    const now = getNowTimestampString();

    // purchase_date 미래 날짜 보정
    let purchaseDate = existing.purchase_date;
    if (purchaseDate && purchaseDate > today) purchaseDate = today;

    db.prepare(
      "UPDATE serials SET status = 'active', expiry_date = ?, activated_at = ?, purchase_date = COALESCE(?, purchase_date), updated_at = ? WHERE id = ?"
    ).run(expiryStr, now, purchaseDate !== existing.purchase_date ? purchaseDate : null, now, id);

    this.logActivity(id, 'activated', 'manual',
      { status: ['not-activated', 'active'], expiry_date: [existing.expiry_date, expiryStr] },
      pickLang({
        ko: `수동 활성화: 만료일 -> ${expiryStr}`,
        en: `Manual activation: expiry -> ${expiryStr}`,
        ja: `手動有効化: 失効日 -> ${expiryStr}`,
      }));
    return this.getById(id);
  }

  /**
   * renewal_stop_requested = 0 → 1 전환을 단일 SQL UPDATE로 원자적으로 수행.
   * "조회 후 분기 후 업데이트" 방식(setStopRequested)은 동시 요청(예: 더블클릭, 네트워크 재시도)이
   * 둘 다 플래그=0을 읽은 뒤 둘 다 통과하는 race window가 있어 중복 신청을 막지 못함.
   * WHERE renewal_stop_requested = 0 조건으로 DB 레벨에서 단 하나의 호출만 changes>0이 되도록 보장.
   * 반환값 true = 이번 호출이 최초로 플래그를 세움(정상 처리), false = 이미 다른 요청이 선점함(중복).
   */
  claimStopRequest(id: number, trigger_id?: string, actor: ActivityLog['actor'] = 'system', details?: string): boolean {
    const db = getDb();
    const now = getNowTimestampString();
    const result = db.prepare(
      'UPDATE serials SET renewal_stop_requested = 1, stop_requested_at = ?, updated_at = ? WHERE id = ? AND renewal_stop_requested = 0'
    ).run(now, now, id);
    if (result.changes === 0) return false;
    this.logActivity(id, 'stop_requested', actor,
      { renewal_stop_requested: [0, 1] },
      details || pickLang({
        ko: '갱신 중단 요청됨',
        en: 'Renewal stop requested',
        ja: '更新停止リクエストあり',
      }),
      trigger_id);
    return true;
  }

  /** renewal_stop_requested 플래그 설정/해제. 이미 같은 값이면 no-op. */
  setStopRequested(
    id: number,
    flag: boolean,
    trigger_id?: string,
    actor: ActivityLog['actor'] = 'manual',
    details?: string,
  ): SerialWithCustomer | undefined {
    const db = getDb();
    const existing = this.getById(id);
    if (!existing) return undefined;

    const currentFlag = existing.renewal_stop_requested === 1;
    if (currentFlag === flag) return existing;   // idempotent

    const now = getNowTimestampString();
    if (flag) {
      db.prepare(
        'UPDATE serials SET renewal_stop_requested = 1, stop_requested_at = ?, updated_at = ? WHERE id = ?'
      ).run(now, now, id);
      this.logActivity(id, 'stop_requested', actor,
        { renewal_stop_requested: [0, 1] },
        details || pickLang({
          ko: '갱신 중단 요청됨',
          en: 'Renewal stop requested',
          ja: '更新停止リクエストあり',
        }),
        trigger_id);
    } else {
      db.prepare(
        'UPDATE serials SET renewal_stop_requested = 0, stop_requested_at = NULL, updated_at = ? WHERE id = ?'
      ).run(now, id);
      this.logActivity(id, 'stop_cleared', actor,
        { renewal_stop_requested: [1, 0] }, details || pickLang({
          ko: '갱신 중단 요청 해제됨',
          en: 'Renewal stop request cleared',
          ja: '更新停止リクエスト解除',
        }),
        trigger_id);
    }
    return this.getById(id);
  }

  /** 시리얼별 메일 발송 on/off 설정. 미지정 필드는 변경하지 않음. */
  setMailSettings(id: number, settings: SerialMailSettings): SerialWithCustomer | undefined {
    const db = getDb();
    const existing = this.getById(id);
    if (!existing) return undefined;

    const fields: string[] = [];
    const values: unknown[] = [];
    if (settings.mail_expiry_notice_enabled !== undefined) {
      fields.push('mail_expiry_notice_enabled = ?');
      values.push(settings.mail_expiry_notice_enabled ? 1 : 0);
    }
    if (settings.mail_order_form_enabled !== undefined) {
      fields.push('mail_order_form_enabled = ?');
      values.push(settings.mail_order_form_enabled ? 1 : 0);
    }
    if (settings.mail_lifecycle_notice_enabled !== undefined) {
      fields.push('mail_lifecycle_notice_enabled = ?');
      values.push(settings.mail_lifecycle_notice_enabled ? 1 : 0);
    }
    if (fields.length === 0) return existing;

    fields.push('updated_at = ?');
    values.push(getNowTimestampString());
    values.push(id);
    db.prepare(`UPDATE serials SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    return this.getById(id);
  }

  /** 수동 갱신: expiry +1년. */
  renewManual(id: number): SerialWithCustomer | undefined {
    return this._renew(id, 'manual');
  }

  /** renewSerial — backward compat alias (used by order.service.ts). */
  renewSerial(
    id: number,
    source: ActivityLog['actor'] = 'manual',
    opts?: { floorToToday?: boolean },
  ): SerialWithCustomer | undefined {
    return this._renew(id, source, opts);
  }

  /**
   * 특정 만료일로 갱신 (폴링 자동 처리용).
   * clearStopFlag=true(기본) 시 renewal_stop_requested를 0으로 초기화.
   * stop_requested=1인 시리얼을 갱신할 때는 경고 로그를 남겨 운영자가 인지하도록 함.
   */
  renewSerialWithExpiry(
    id: number,
    newExpiry: string,
    source: ActivityLog['actor'] = 'polling',
    clearStopFlag = true,
  ): SerialWithCustomer | undefined {
    const db = getDb();
    const existing = this.getById(id);
    if (!existing) return undefined;
    const now = getNowTimestampString();

    if (clearStopFlag) {
      if (existing.renewal_stop_requested === 1) {
        // stop_requested=1인 시리얼을 갱신 처리함 — 운영자가 명시적으로 주문을 승인했으므로
        // stop flag를 초기화하지만, 경고 로그를 남겨 추후 감사 가능하게 함.
        logger.warn(
          `[renewSerialWithExpiry] WARNING: serial_id=${id} (${existing.serial_number}) 은 ` +
          `renewal_stop_requested=1 상태였으나 ${source} 갱신으로 인해 초기화됩니다.`
        );
      }
      db.prepare("UPDATE serials SET expiry_date = ?, status = 'active', renewal_stop_requested = 0, stop_requested_at = NULL, updated_at = ? WHERE id = ?")
        .run(newExpiry, now, id);
    } else {
      db.prepare("UPDATE serials SET expiry_date = ?, status = 'active', updated_at = ? WHERE id = ?")
        .run(newExpiry, now, id);
    }

    const renewDiff: Record<string, unknown> = { expiry_date: [existing.expiry_date, newExpiry] };
    if (clearStopFlag && existing.renewal_stop_requested === 1) {
      renewDiff.renewal_stop_requested = [1, 0];
    }
    this.logActivity(id, 'renewed', source, renewDiff, pickLang({
      ko: `만료일 갱신: ${existing.expiry_date} -> ${newExpiry} (${source})`,
      en: `Expiry renewed: ${existing.expiry_date} -> ${newExpiry} (${source})`,
      ja: `失効日更新: ${existing.expiry_date} -> ${newExpiry} (${source})`,
    }));
    return this.getById(id);
  }

  private _renew(
    id: number,
    actor: ActivityLog['actor'],
    opts?: { floorToToday?: boolean },
  ): SerialWithCustomer | undefined {
    const db = getDb();
    const transaction = db.transaction(() => {
      const existing = this.getById(id);
      if (!existing) {
        return undefined;
      }

      // 멱등성 보장: 오늘 이미 갱신된 기록이 있으면 skip
      const today = getTodayDateString();
      const alreadyRenewed = db
        .prepare(
          "SELECT id FROM activity_logs WHERE serial_id=? AND action='renewed' AND created_at>=? LIMIT 1"
        )
        .get(id, today);
      if (alreadyRenewed) {
        logger.info(`[renew] skip — 오늘 이미 갱신됨: serial_id=${id}`);
        // better-sqlite3의 transaction() 래퍼가 커밋/RELEASE를 자동 처리한다.
        // 여기서 수동 COMMIT을 부르면 중첩(SAVEPOINT) 시 바깥 트랜잭션이 커밋돼
        // "no such savepoint" 에러가 난다. 그냥 return하면 no-op으로 정상 커밋된다.
        return existing;
      }

      // floorToToday: an already-expired serial is extended from today, not from its past expiry
      const baseDate = opts?.floorToToday && existing.expiry_date && existing.expiry_date < today
        ? today
        : existing.expiry_date;
      const base = baseDate ? new Date(baseDate) : new Date();
      if (isNaN(base.getTime())) {
        throw new Error(`갱신 실패: 잘못된 만료일 형식 "${existing.expiry_date}" (serial id=${id})`);
      }
      base.setFullYear(base.getFullYear() + 1);
      const newExpiry = base.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
      const now = getNowTimestampString();

      db.prepare("UPDATE serials SET expiry_date = ?, status = 'active', renewal_stop_requested = 0, stop_requested_at = NULL, updated_at = ? WHERE id = ?")
        .run(newExpiry, now, id);

      const renewDiff: Record<string, unknown> = { expiry_date: [existing.expiry_date, newExpiry] };
      if (existing.renewal_stop_requested) renewDiff.renewal_stop_requested = [1, 0];
      this.logActivity(id, 'renewed', actor, renewDiff, pickLang({
        ko: `만료일 갱신: ${existing.expiry_date} -> ${newExpiry}`,
        en: `Expiry renewed: ${existing.expiry_date} -> ${newExpiry}`,
        ja: `失効日更新: ${existing.expiry_date} -> ${newExpiry}`,
      }));

      return this.getById(id);
    });

    return transaction();
  }

  /** DB-only cancel (no Playwright). */
  cancelManual(id: number): SerialWithCustomer | undefined {
    const db = getDb();
    const existing = this.getById(id);
    if (!existing) return undefined;
    const now = getNowTimestampString();
    db.prepare("UPDATE serials SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now, id);
    this.logActivity(id, 'cancelled', 'manual',
      { status: [existing.status, 'cancelled'] }, pickLang({
        ko: 'DB 단독 취소 처리',
        en: 'DB-only cancellation',
        ja: 'DBのみキャンセル処理',
      }));
    return this.getById(id);
  }

  /** Limbo fallback: mark as expired after repeated external cancel failure. */
  forceExpired(id: number, details: string, trigger_id?: string): SerialWithCustomer | undefined {
    const db = getDb();
    const existing = this.getById(id);
    if (!existing) return undefined;
    const now = getNowTimestampString();
    db.prepare("UPDATE serials SET status = 'expired', updated_at = ? WHERE id = ?").run(now, id);
    this.logActivity(
      id,
      'status_forced_expired',
      'auto',
      { status: [existing.status, 'expired'] },
      details,
      trigger_id,
      'critical'
    );
    return this.getById(id);
  }

  /** cancelSubscription — backward compat (used by cancel.service.ts callback). */
  cancelSubscription(id: number): SerialWithCustomer | undefined {
    // 이미 cancelled면 no-op(undefined 반환) — 서로 다른 자동취소 경로(예정취소/failsafe/limbo/포털)가
    // 같은 시리얼을 겹쳐 처리할 때 완료메일·로그가 중복 발동하는 것을 막는다(멱등).
    const existing = this.getById(id);
    if (!existing || existing.status === 'cancelled') return undefined;
    return this.cancelManual(id);
  }

  // ── Module management ─────────────────────────────────────────────────────

  addAddon(id: number, addon: AddOn): SerialWithCustomer | undefined {
    const db = getDb();
    const existing = this.getById(id);
    if (!existing) return undefined;
    const modules: string[] = parseModules(existing.modules, id);
    if (!modules.includes(addon.name)) modules.push(addon.name);
    const now = getNowTimestampString();
    db.prepare('UPDATE serials SET modules = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(modules), now, id);
    this.logActivity(id, 'addon_added', 'manual', {}, pickLang({
      ko: `모듈 추가: ${addon.name}`,
      en: `Module added: ${addon.name}`,
      ja: `モジュール追加: ${addon.name}`,
    }));
    return this.getById(id);
  }

  addModule(id: number, moduleName: string): SerialWithCustomer | undefined {
    return this.addAddon(id, { name: moduleName, added_date: getTodayDateString() });
  }

  removeModule(id: number, moduleName: string): SerialWithCustomer | undefined {
    const db = getDb();
    const existing = this.getById(id);
    if (!existing) return undefined;
    const modules: string[] = parseModules(existing.modules, id).filter((m: string) => m !== moduleName);
    const now = getNowTimestampString();
    db.prepare('UPDATE serials SET modules = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(modules), now, id);
    return this.getById(id);
  }

  // ── Expiry helpers (used by cancel.service, scheduler) ────────────────────

  getExpiringSerials(date: string): SerialWithCustomer[] {
    const rows = getDb()
      .prepare(`${SERIAL_WITH_CUSTOMER_SQL} WHERE s.expiry_date IS NOT NULL AND s.expiry_date != '' AND s.expiry_date <= ? AND s.status IN ('active','expired') ORDER BY s.expiry_date ASC`)
      .all(date) as SerialRow[];
    return rows.map(parseSerialRow);
  }

  getExpiringSerialsOnDate(date: string): SerialWithCustomer[] {
    const rows = getDb()
      .prepare(`${SERIAL_WITH_CUSTOMER_SQL} WHERE s.expiry_date = ? AND s.status = 'active'`)
      .all(date) as SerialRow[];
    return rows.map(parseSerialRow);
  }

  getExpiringInMonth(year: number, month: number): SerialWithCustomer[] {
    const start = `${year}-${String(month).padStart(2, '0')}-01`;
    const em = month === 12 ? 1 : month + 1;
    const ey = month === 12 ? year + 1 : year;
    const end = `${ey}-${String(em).padStart(2, '0')}-01`;
    const rows = getDb()
      .prepare(`${SERIAL_WITH_CUSTOMER_SQL} WHERE s.expiry_date IS NOT NULL AND s.expiry_date != '' AND s.expiry_date >= ? AND s.expiry_date < ? AND s.status = 'active' ORDER BY s.expiry_date ASC`)
      .all(start, end) as SerialRow[];
    return rows.map(parseSerialRow);
  }

  /** Returns true if the serial has renewal_stop_requested=1 (customer wants to CANCEL, not renew). */
  hasStopRequested(serialId: number): boolean {
    const row = getDb()
      .prepare('SELECT renewal_stop_requested FROM serials WHERE id = ?')
      .get(serialId) as { renewal_stop_requested: number } | undefined;
    return !!(row?.renewal_stop_requested);
  }

  /** @deprecated Use hasStopRequested(). Name was misleading — returns true when customer wants to CANCEL. */
  hasPendingRenewal(serialId: number): boolean {
    return this.hasStopRequested(serialId);
  }

  /**
   * 이 시리얼의 가장 최근 "라이프사이클 결정" 로그가 status_forced_expired인지 여부.
   * true면 = 그 이후 renewed/cancelled/activated 등으로 해소되지 않은, 아직 살아있는 강제만료.
   * limbo 재시도 대상 제외 + 자동갱신 이중 방어(둘 다)에 사용 — renewal_stop_requested 플래그와
   * 무관하게 동작해, 플래그가 어떤 경로로든 꺼져도 강제만료 처리된 시리얼이 부활하지 않게 한다.
   */
  wasLastForcedExpired(serialId: number): boolean {
    const row = getDb()
      .prepare(
        `SELECT action FROM activity_logs
         WHERE serial_id = ?
           AND action IN ('status_forced_expired', 'renewed', 'cancelled', 'activated', 'registered')
         ORDER BY id DESC LIMIT 1`
      )
      .get(serialId) as { action: string } | undefined;
    return row?.action === 'status_forced_expired';
  }

  // ── Bulk import ────────────────────────────────────────────────────────────

  bulkImport(serials: SerialInput[]): { imported: number; errors: string[] } {
    const db = getDb();
    const errors: string[] = [];
    const importedIds: Array<{ id: number; serial_number: string }> = [];

    const transaction = db.transaction(() => {
      const now = getNowTimestampString();
      for (const s of serials) {
        try {
          const customerId = resolveCustomerId(s);
          const modulesJson = toModulesJson(s);
          const existing = db.prepare('SELECT id FROM serials WHERE serial_number = ?')
            .get(s.serial_number) as { id: number } | undefined;

          if (existing) {
            const fields = [
              'customer_id = ?', 'purchase_date = ?', 'expiry_date = ?',
              'engine_build = ?', 'version = ?', 'main_product = ?',
              'modules = ?', 'notes = ?',
            ];
            const values: unknown[] = [
              customerId, s.purchase_date || null, s.expiry_date || null,
              s.engine_build || '', s.version || '', s.main_product || '',
              modulesJson, s.notes || '',
            ];

            if (s.status !== undefined) {
              fields.push('status = ?');
              values.push(s.status);
            }

            if (s.renewal_stop_requested !== undefined) {
              const stopRequested = toSqliteBoolean(s.renewal_stop_requested);
              fields.push('renewal_stop_requested = ?', 'stop_requested_at = ?');
              values.push(stopRequested, stopRequested ? now : null);
            }

            fields.push('updated_at = ?');
            values.push(now, existing.id);
            db.prepare(`UPDATE serials SET ${fields.join(', ')} WHERE id = ?`).run(...values);
          } else {
            const stopRequested = toSqliteBoolean(s.renewal_stop_requested);
            db.prepare(
              `INSERT INTO serials
                (serial_number, customer_id, purchase_date, expiry_date, status,
                 engine_build, version, main_product, modules, notes, renewal_stop_requested,
                 stop_requested_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              s.serial_number, customerId,
              s.purchase_date || null, s.expiry_date || null,
              s.status || 'active',
              s.engine_build || '', s.version || '', s.main_product || '',
              modulesJson, s.notes || '', stopRequested,
              stopRequested ? now : null, now, now
            );
          }

          const row = db.prepare('SELECT id FROM serials WHERE serial_number = ?')
            .get(s.serial_number) as { id: number };
          if (row) importedIds.push({ id: row.id, serial_number: s.serial_number });
        } catch (err: unknown) {
          errors.push(`${s.serial_number}: ${getErrorMessage(err)}`);
        }
      }
    });

    transaction();

    // logActivity는 트랜잭션 커밋 후 별도 실행 — upsert 성공/실패 결과와 독립
    for (const { id, serial_number } of importedIds) {
      this.logActivity(id, 'bulk_imported', 'manual', {}, pickLang({
        ko: `대량 가져오기: ${serial_number}`,
        en: `Bulk import: ${serial_number}`,
        ja: `一括インポート: ${serial_number}`,
      }));
    }

    return { imported: importedIds.length, errors };
  }

  // ── Logging ────────────────────────────────────────────────────────────────

  /**
   * Delegate to activity-log.service.
   */
  logActivity(
    serialId: number | null,
    action: ActivityLog['action'],
    actor: ActivityLog['actor'],
    diff: Record<string, unknown> = {},
    details = '',
    trigger_id?: string,
    severity: ActivityLog['severity'] = 'info'
  ): void {
    try {
      _logActivity({ serial_id: serialId, action, actor, diff, details, trigger_id, severity });
    } catch (err: unknown) {
      // Log write failure must not crash the parent operation
      logger.error(`[logActivity] DB write failed: ${getErrorMessage(err)}`);
    }
  }

  // ── Log queries (delegate to activity-log.service) ─────────────────────────

  getLogs(limit = 100, offset = 0): ActivityLog[] {
    return listLogs({ limit, offset });
  }

  listLogs(filter: LogFilter = {}): ActivityLog[] {
    return listLogs(filter);
  }

  getTodayLogs(): ActivityLog[] {
    return getTodayLogs();
  }

  getLogsForDate(dateStr: string): ActivityLog[] {
    return listLogs({ date_from: dateStr, date_to: dateStr });
  }

  getFailureLogs(limit = 50): ActivityLog[] {
    return getFailureLogs(limit);
  }

  // ── Stats ──────────────────────────────────────────────────────────────────

  getStats(): StatsCountsResult & { total: number; notActivated: number; expiringThisMonth: number } {
    const db = getDb();
    const cnt = (sql: string, ...p: unknown[]): number =>
      (db.prepare(sql).get(...p) as { cnt: number }).cnt;

    const total = cnt('SELECT COUNT(*) as cnt FROM serials');
    const active = cnt("SELECT COUNT(*) as cnt FROM serials WHERE status = 'active'");
    const cancelled = cnt("SELECT COUNT(*) as cnt FROM serials WHERE status = 'cancelled'");
    const expired = cnt("SELECT COUNT(*) as cnt FROM serials WHERE status = 'expired'");
    const not_activated = cnt("SELECT COUNT(*) as cnt FROM serials WHERE status = 'not-activated'");
    const broken = cnt("SELECT COUNT(*) as cnt FROM serials WHERE status = 'broken'");

    const today = getTodayDateString();
    const endOfMonth = (() => {
      const d = new Date();
      return new Date(d.getFullYear(), d.getMonth() + 1, 0)
        .toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
    })();
    const expiringThisMonth = cnt(
      "SELECT COUNT(*) as cnt FROM serials WHERE expiry_date IS NOT NULL AND expiry_date != '' AND expiry_date >= ? AND expiry_date <= ? AND status = 'active'",
      today, endOfMonth
    );

    return { total, active, cancelled, expired, not_activated, broken, notActivated: not_activated, expiringThisMonth };
  }

  getStatsSeries(granularity: 'day' | 'month' | 'year', range: number = 30): StatsSeries {
    const db = getDb();
    const fmt = { day: '%Y-%m-%d', month: '%Y-%m', year: '%Y' }[granularity];

    const rows = db
      .prepare(
        `SELECT strftime(?, created_at) as label, action, COUNT(*) as cnt
         FROM activity_logs
         WHERE action IN ('registered','renewed','cancelled','addon_added')
           AND created_at >= date('now', 'localtime', ?)
         GROUP BY label, action
         ORDER BY label ASC`
      )
      .all(fmt, `-${range} ${granularity}s`) as Array<{ label: string; action: string; cnt: number }>;

    const map = new Map<string, { registered: number; renewed: number; cancelled: number; addon_added: number }>();
    for (const r of rows) {
      if (!map.has(r.label)) map.set(r.label, { registered: 0, renewed: 0, cancelled: 0, addon_added: 0 });
      const b = map.get(r.label)!;
      if (r.action === 'registered') b.registered += r.cnt;
      else if (r.action === 'renewed') b.renewed += r.cnt;
      else if (r.action === 'cancelled') b.cancelled += r.cnt;
      else if (r.action === 'addon_added') b.addon_added += r.cnt;
    }

    return {
      granularity,
      buckets: Array.from(map.entries()).map(([label, v]) => ({ label, ...v })),
    };
  }
}

export const serialService = new SerialService();
