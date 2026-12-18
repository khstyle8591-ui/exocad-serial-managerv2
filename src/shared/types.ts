// =========================================================
// Database Models
// =========================================================

/** Customer — 회사(업체) 단위. 동명이인 없음. */
export interface Customer {
  id: number;
  name: string;
  email: string;
  email_2: string;
  phone: string;
  address: string;
  dealer: string;
  sales_manager: string;
  notes: string;
  ai_credits: number;
  created_at: string;
  updated_at: string;
}

export interface CustomerCreditLog {
  id: number;
  customer_id: number;
  credits: number;
  purchase_date: string;
  source: string;
  pending_id: number | null;
  created_at: string;
}

export interface CustomerInput {
  name: string;
  email?: string;
  email_2?: string;
  phone?: string;
  address?: string;
  dealer?: string;
  sales_manager?: string;
  notes?: string;
}

/** 고객에 연결된 포털 계정 정보 (portal_account_links → portal_accounts JOIN 결과, 읽기 전용). */
export interface CustomerPortalInfo {
  customer_id: number;
  login_id: string;
  exocad_id: string;
}

export interface MergeCandidate {
  customer: Customer;
  score: number;
  matched_field: 'email' | 'name_phone' | 'name_dealer' | 'name_partial';
}

export interface CustomerSerialSummary {
  customer_id: number;
  total: number;
  active: number;
  cancelled: number;
  expired: number;
  not_activated: number;
  broken: number;
}

/** Serial — 신규 스키마. customer_id FK. */
export interface Serial {
  id: number;
  serial_number: string;
  customer_id: number;
  purchase_date: string | null;
  expiry_date: string | null;
  status: 'active' | 'cancelled' | 'expired' | 'not-activated' | 'broken';
  engine_build: string;
  version: string;
  main_product: string;
  modules: string;          // JSON string[]
  notes: string;
  notice: string;           // customer-facing notice, mail variable {{NOTICE}}
  renewal_stop_requested: number;   // 0 | 1 (SQLite BOOLEAN)
  stop_requested_at: string | null;
  activated_at: string | null;
  mail_expiry_notice_enabled: number;    // 0 | 1 — 만료안내 메일 (시리얼별)
  mail_order_form_enabled: number;       // 0 | 1 — 내부 주문서 메일 (시리얼별)
  mail_lifecycle_notice_enabled: number; // 0 | 1 — 중단접수·취소완료 등 라이프사이클 안내 (시리얼별)
  created_at: string;
  updated_at: string;
}

/** Serial with joined Customer data (returned by getAll/getById/search). */
export interface SerialWithCustomer extends Serial {
  customer: Customer;
}

export interface ActivityLog {
  id: number;
  serial_id: number | null;
  action:
    | 'registered' | 'renewed' | 'cancelled' | 'addon_added'
    | 'activated' | 'stop_requested' | 'stop_cleared'
    | 'status_forced_expired' | 'bulk_imported' | 'customer_merged'
    | 'legacy_imported' | 'mail_sent' | 'mail_failed' | 'cron_ran' | 'system';
  actor: 'manual' | 'auto' | 'email' | 'polling' | 'system';
  diff: string;             // JSON {field:[old,new]}
  details: string;
  trigger_id: string | null;
  severity: 'info' | 'warn' | 'error' | 'critical';
  created_at: string;
  serial_number?: string | null; // 일부 조회(getTodayLogs)에서만 JOIN으로 채워짐
}

/** Customer-written portal memo on a serial (read-only in the manager UI). */
export interface PortalSerialMemo {
  serial_id: number;
  memo: string;
  account_id: number;
  login_id: string;
  updated_at: string;
}

export interface SerialMailNoticeLog {
  id: number;
  serial_id: number | null;
  serial_number: string;
  template_code: string;
  notice_kind: 'expiry_renewal' | 'expiry_stop';
  days_before: number;
  recipient_email: string;
  status: 'sent' | 'failed';
  message: string;
  sent_at: string;
  expires_at: string;
  created_at: string;
}

export interface AutoRenewalOrderNoticeLog {
  id: number;
  serial_id: number | null;
  serial_number: string;
  customer_name: string;
  customer_email: string;
  main_product: string;
  modules: string;
  previous_expiry_date: string;
  renewed_expiry_date: string;
  recipient_email: string;
  subject: string;
  html_body: string;
  status: 'sent' | 'failed';
  message: string;
  sent_at: string;
  created_at: string;
}

// 발송(outbound) 메일 통합 로그. 템플릿 메일과 시스템 메일(리포트/알림) 모두 여기에 기록.
export interface SentMail {
  id: number;
  template_code: string;
  to_addr: string;
  subject: string;
  body_html: string;
  reason: string;
  actor: string;
  serial_id: number | null;
  status: 'sent' | 'failed';
  error: string;
  created_at: string;
}

export interface SentMailFilter {
  template_code?: string;
  status?: 'sent' | 'failed';
  date_from?: string;
  date_to?: string;
  q?: string;          // 수신자 주소 부분검색
  limit?: number;
  offset?: number;
}

// ── Mail ──────────────────────────────────────────────────────────────────────

export interface MailTemplate {
  id: number;
  code: string;
  name: string;
  subject: string;
  body: string;
  is_builtin: number;
  enabled: number;
  updated_at: string;
}

export interface MailTemplateUpsert {
  id?: number;
  code: string;
  name: string;
  subject: string;
  body: string;
  enabled: boolean;
}

export interface InboundMail {
  id: number;
  message_id: string | null;
  mail_from: string;
  mail_to: string;
  subject: string;
  body: string;
  received_at: string;
  classification: 'unclassified' | 'renewal_request' | 'stop_request_candidate' | 'stop_request' | 'missing_info' | 'invalid_cancellation_response' | 'unrelated' | 'error';
  matched_template: string | null;
  matched_keywords: string;     // JSON string[]
  extracted_serial: string | null;
  linked_serial_id: number | null;
  processed: number;
  missing_fields: string | null; // JSON string[]
  template_sent_at: string | null;
  response_errors: string;
  response_attempt: number;
  response_customer_name: string | null;
  admin_review: number;
  admin_review_resolved: number;
  error: string | null;
}

export interface InboundDryRunEntry {
  from: string;
  subject: string;
  date: string;
  classification: InboundMail['classification'];
  matched_keywords: string[];
  extracted_serial: string | null;
  serial_exists: boolean;
  is_duplicate: boolean;
  message_id: string | null;
  missing_fields: string[];
}

export interface InboundDryRunResult {
  total_checked: number;
  would_save: number;
  would_skip: number;
  entries: InboundDryRunEntry[];
  error?: string;
}

// ── Pending Orders ────────────────────────────────────────────────────────────

export interface PendingOrder {
  id: number;
  source_id: string;
  source_url: string;
  trade_number: string;
  serial_number: string;
  customer_name: string;
  customer_email: string;
  customer_address: string;
  customer_phone: string;
  dealer: string;
  sales_manager: string;
  purchase_date: string;
  expiry_date: string;
  engine_build: string;
  version: string;
  main_product: string;
  modules: string;              // JSON string[]
  order_type: 'new' | 'renewal' | 'addon';
  raw_data: string;
  status: 'pending' | 'approved' | 'rejected';
  flag_duplicate: number;
  review_flag: string;
  notes: string;
  product_code: string;
  created_at: string;

  // JOIN helpers (UI)
  existing_status?: string;
  existing_expiry?: string;
  existing_customer_name?: string;
  customer_name_mismatch?: boolean;
  serial_status?: Serial['status'];
  // Grouped-order list only: false when approving this order cannot change the serial's expiry
  expiry_editable?: boolean;
}

export interface GroupedOrder {
  trade_number: string;
  main: PendingOrder | null;
  modules: PendingOrder[];
  flagged_duplicate: boolean;
  review_flag: string;
  created_at: string;
}

// ── Service Input Types ───────────────────────────────────────────────────────

export interface SerialInput {
  serial_number: string;
  customer_id?: number;
  customer_resolution?: 'merge' | 'separate';
  customer_merge_target_id?: number;
  customer_name?: string;
  customer_email?: string;
  customer_address?: string;
  customer_phone?: string;
  customer_manager?: string;
  dealer?: string;
  purchase_date?: string;
  expiry_date?: string | null;
  engine_build?: string;
  version?: string;
  main_product?: string;
  modules?: string[];
  add_ons?: AddOn[];
  notes?: string;
  notice?: string;
  status?: Serial['status'];
  renewal_stop_requested?: boolean | number;
}

export interface SerialListQuery {
  limit?: number;
  offset?: number;
  search?: string;
  status?: Serial['status'] | 'all';
  customer_id?: number;
  renewal_stop_requested?: boolean;
  expiring_this_month?: boolean;
}

export interface SerialExportQuery {
  search?: string;
  status?: Serial['status'] | 'all';
  customer_id?: number;
  renewal_stop_requested?: boolean;
  expiring_this_month?: boolean;
}

export interface SerialListResult {
  items: SerialWithCustomer[];
  total: number;
  limit: number;
  offset: number;
}

/** 시리얼별 메일 발송 on/off (미지정 필드는 변경 없음). */
export interface SerialMailSettings {
  mail_expiry_notice_enabled?: boolean;
  mail_order_form_enabled?: boolean;
  mail_lifecycle_notice_enabled?: boolean;
}

// ── Bulk update (Excel upsert: 다운로드→편집→업로드) ─────────────────────────
/** 업로드된 워크북을 파싱한 원본(서버 내부 전용). */
export interface ParsedBulkUpdateRow {
  rowNum: number;            // 메인 시트의 엑셀 행 번호
  id: number | null;         // 숨김 id 열 (기존 시리얼=값 있음, 신규 행=null)
  fields: Record<string, unknown>;  // header → 셀 원본값 (id 제외)
}
export interface ParsedBulkUpdate {
  rows: ParsedBulkUpdateRow[];
  snapshot: Record<number, Record<string, unknown>>;  // id → export 시점 원본값 (변경 감지 기준)
  hasSnapshot: boolean;      // 숨김 스냅샷 시트 존재 여부
  parseErrors: string[];
}

export type BulkRowAction = 'insert' | 'update' | 'skip' | 'error';
export interface BulkFieldChange {
  field: string;             // 엑셀 header
  from: string;              // 현재(DB) 값
  to: string;                // 반영하려는 값
  status: 'apply' | 'conflict';  // apply=반영, conflict=편집 창 중 시스템도 바꿔서 건너뜀
}
export interface BulkRowResult {
  rowNum: number;
  serial_number: string;
  action: BulkRowAction;
  changes: BulkFieldChange[];
  error?: string;            // action==='error'일 때 사유
  warning?: string;          // 스냅샷 없음 등 주의
}
export interface BulkUpdatePreview {
  summary: {
    insert: number;
    update: number;
    skip: number;
    conflict: number;        // 충돌 칸을 1개 이상 가진 행 수
    error: number;
    total: number;
  };
  hasSnapshot: boolean;
  rows: BulkRowResult[];
  committed: boolean;        // dry-run=false, 실제 반영=true
  backupPath?: string;       // 반영 시 생성한 백업 파일 경로
}

export interface SerialVersionSummary {
  version: string;
  total: number;
  active: number;
  cancelled: number;
  expired: number;
  not_activated: number;
  broken: number;
}

/** Legacy AddOn — kept for backward compatibility */
export interface AddOn {
  name: string;
  added_date: string;
}

export interface LogFilter {
  date_from?: string;
  date_to?: string;
  actions?: ActivityLog['action'][];
  actors?: ActivityLog['actor'][];
  severities?: ActivityLog['severity'][];
  serial_id?: number;
  limit?: number;
  offset?: number;
}

export interface StatsSeries {
  granularity: 'day' | 'month' | 'year';
  buckets: Array<{
    label: string;
    registered: number;
    renewed: number;
    cancelled: number;
    addon_added: number;
  }>;
}

export interface StatsCountsResult {
  total: number;
  active: number;
  cancelled: number;
  expired: number;
  not_activated: number;
  broken: number;
  expiringThisMonth: number;
}

export interface OrderApproveInput {
  id: number;
  customer: { kind: 'existing'; customer_id: number } | { kind: 'new'; data: CustomerInput };
  target_status?: 'not-activated' | 'active';
  overrides?: Partial<SerialInput>;
}

export interface LegacyImportInput {
  legacy_id: number;
  target_customer:
    | { kind: 'existing'; customer_id: number }
    | { kind: 'new'; data: CustomerInput };
  set_stop_requested?: boolean;
  status_override?: Serial['status'];
  field_overrides?: Partial<SerialInput>;
}

export interface LegacyImportResult {
  success: boolean;
  serial_id?: number;
  error?: string;
}

export interface ExcelSerialRow {
  serial_number: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  customer_address: string;
  purchase_date: string;
  expiry_date: string;
  status: string;
  engine_build: string;
  version: string;
  main_product: string;
  modules: string;
  dealer: string;
  customer_manager: string;
  renewal_stop_requested: string;
  notes: string;
  [key: string]: string;
}

// ── Product Code Groups ───────────────────────────────────────────────────────

export type ProductCodeGroup =
  | 'main'           // 신규 필수 메인 프로덕트. serial이 DB에 있으면 중복(노랑)
  | 'addon'          // 메인에 종속되는 모듈. 연결 메인 없으면 orphan(노랑)
  | 'renewal'        // 메인 갱신 시 발급. 자동갱신 처리 / stop-flag 충돌 시 대응
  | 'renewal_addon'  // 갱신과 함께 발급되는 모듈. 단독이면 노랑
  | 'memo'           // 메모만 추가
  | 'upgrade'        // 스페셜1 — Basic→Ultimate 승급(메인 교체+갱신 수동)
  | 'credits'        // 스페셜2 — AI credits, customer DB에 기록
  | 'ignore';        // 완전 무시(수집 안 함)

export interface ProductCodeRule {
  code: string;
  group: ProductCodeGroup;
  note?: string;
}

export interface ExpiryNoticeRule {
  id: string;
  days_before: number;
  renewal_template: string;
}

export interface ExpiryNoticeStopRule {
  id: string;
  days_before: number;
  stop_template: string;
}

// ── Poll Types ────────────────────────────────────────────────────────────────

export interface PollSource {
  id: string;
  name: string;
  url: string;
  login_url: string;
  login_id: string;
  login_pw: string;
  enabled: boolean;
  field_serial: string;
  field_customer: string;
  field_phone: string;
  field_purchase: string;
  field_expiry: string;
  field_product: string;
  product_filter: string;
  last_polled: string;
  schedule_times: string[];
  interval_min?: number;
  register_directly?: boolean;
}

export interface PreviewRow {
  serial_number: string;
  customer_name: string;
  phone: string;
  purchase_date: string;
  expiry_date: string;
  product: string;
  already_exists: boolean;
  filtered_out: boolean;
}

export interface PollDryRunSourceResult {
  source_name: string;
  source_id: string;
  rows: PreviewRow[];
  already_fetched: number;
  would_insert: number;
  error?: string;
}

export interface PollDryRunResult {
  sources: PollDryRunSourceResult[];
}

// ── Cancel ───────────────────────────────────────────────────────────────────

export interface CancelResult {
  serial_number: string;
  success: boolean;
  error?: string;
  verified?: boolean;
  verified_status?: string;
  screenshot_path?: string;
}

// ── Credit distribution (partner.exocad.com/credits) ───────────────────────────

export interface CreditDistributeResult {
  exocad_id: string;
  success: boolean;
  // 성공 신호(성공 토스트)로 확인된 성공이면 true. 토스트를 못 잡았지만 modal이 닫혀
  // 성공으로 추정한 경우 false — 호출부는 이 경우 자동승인/발주서를 보류하고 사람 확인을 받는다.
  // (undefined = 하위호환: verified로 간주)
  verified?: boolean;
  error?: string;
  screenshot_path?: string;
  // 슬롯 대기 중 신청 상태가 바뀌어(좌초 복구로 failed 등) 배분을 시도하지 않고 건너뛴 경우 true.
  skipped?: boolean;
}

export interface CancelDryRunResult {
  serial_number: string;
  customer_name: string;
  expiry_date: string | null;
  stop_requested: boolean;
  cancel_skipped: boolean;
  /** @deprecated Use cancel_skipped. Older UI used this as "skip because no stop request". */
  has_renewal: boolean;
  is_test_serial?: boolean;
  product_name?: string;
  cancel_btn_label?: string;
  login_ok?: boolean;
  serial_found?: boolean;
  option_btn_found?: boolean;
  cancel_item_found?: boolean;
  cancel_item_clicked?: boolean;
  error?: string;
}

// ── Mail connection ───────────────────────────────────────────────────────────

export interface MailConnectionResult {
  success: boolean;
  message: string;
  mail_count?: number;
}

export interface RenewalDryRunEmail {
  from: string;
  subject: string;
  date: string;
  matched_keywords: string[];
  is_dedicated: boolean;
  serial_number: string | null;
  serial_exists: boolean;
  is_renewal: boolean;
  is_related: boolean;
}

export interface RenewalDryRunResult {
  total_checked: number;
  matched: number;
  emails: RenewalDryRunEmail[];
  error?: string;
}

// ── Reports ───────────────────────────────────────────────────────────────────

export interface DailyReport {
  date: string;
  new_registrations: number;
  renewals: number;
  auto_renewals: number;
  manual_renewals: number;
  cancellations: number;
  failed_cancellations: CancelResult[];
  details: ActivityLog[];
}

export interface MonthlyExpiryReport {
  report_date: string;
  target_month: string;
  expiring_serials: SerialWithCustomer[];
  total_count: number;
}

// ── Settings ─────────────────────────────────────────────────────────────────

export interface CreditPackage {
  id: string;
  label: string;
  quantity: number;
  price: number;
}

export interface LocalizedText {
  ko: string;
  en: string;
  ja: string;
}

// 안내 문구 표시 스타일(색상/크기/굵기) — 언어별 텍스트와 별개로 문구 단위로 적용됨
export interface StyledLocalizedText extends LocalizedText {
  color?: string;
  fontSize?: number;
  bold?: boolean;
}

export interface PortalRequestDescriptions {
  credit: StyledLocalizedText;
  renewal_stop: StyledLocalizedText;
  renewal_resume: StyledLocalizedText;
}

export interface AppSettings {
  mail_protocol: 'pop3' | 'imap';
  pop3_host: string;
  pop3_port: number;
  pop3_user: string;
  pop3_password: string;
  pop3_tls: boolean;
  pop3_keep_copy: boolean;
  imap_host: string;
  imap_port: number;
  imap_user: string;
  imap_password: string;
  imap_tls: boolean;
  imap_mark_seen_after_check: boolean;
  smtp_host: string;
  smtp_port: number;
  smtp_user: string;
  smtp_password: string;
  smtp_tls: boolean;
  smtp_from_name: string;
  report_email_to: string;
  smtp_test_address: string;
  slack_webhook_url: string;
  slack_webhook_url_related: string;
  slack_enabled: boolean;
  critical_alert_emails: string[];
  slack_alert_enabled: boolean;
  alert_suppress_minutes: number;
  slack_language: 'ko' | 'en' | 'ja';
  exocad_site_url: string;
  exocad_login_url: string;
  exocad_username: string;
  exocad_password: string;
  cancel_button_text: string;
  cancel_confirm_text: string;
  cancel_option_button_text: string;
  poll_sources: PollSource[];
  renewal_product_keywords: string[];
  renewal_action_keywords: string[];
  renewal_exclude_keywords: string[];
  require_serial_format: boolean;
  mail_serial_pattern: string;
  missing_info_auto_reply_enabled: boolean;
  missing_info_template: string;
  invalid_response_auto_reply_enabled: boolean;
  invalid_response_template: string;
  renewal_keywords: string[];
  mail_check_times: string[];
  auto_cancel_enabled: boolean;
  auto_cancel_days_before: number;
  app_language: 'ko' | 'en' | 'ja';
  auto_cancel_time: string;
  dedicated_email: string;
  custom_product_code_rules: ProductCodeRule[];
  daily_report_times: string[];
  expiry_notice_enabled: boolean;
  expiry_notice_time: string;
  expiry_notice_rules: ExpiryNoticeRule[];
  expiry_notice_days: number[];
  expiry_notice_renewal_template: string;
  expiry_notice_stop_template: string;
  expiry_notice_stop_rules: ExpiryNoticeStopRule[];
  stop_request_notice_enabled: boolean;
  stop_request_notice_template: string;
  cancel_complete_notice_enabled: boolean;
  cancel_complete_notice_template: string;
  // ── 고객 포털 (feature/credit-system) ─────────────────────────────────────
  portal_enabled: boolean;
  credit_auto_alloc_enabled: boolean;
  credit_notification_email: string;
  credit_packages: CreditPackage[];
  portal_request_descriptions: PortalRequestDescriptions;
  // 데이터 미매치 시 안내 팝업 문구 (PM 연락 안내 포함)
  portal_mismatch_message: StyledLocalizedText;
  // 갱신재개 신청 시 견적서 안내 2단계 팝업 문구
  portal_resume_quote_prompt: StyledLocalizedText;
  // 견적서 신청 완료 안내 문구
  portal_resume_quote_sent: StyledLocalizedText;
  // 제품명 드롭다운 목록 (빈 배열이면 자유 입력)
  product_list: string[];
}
