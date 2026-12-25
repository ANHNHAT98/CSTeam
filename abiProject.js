'use strict';
/* Jira HQ chứa ticket của 2 dự án: ABI DMS (ABI_eSales_Support) và ABI PG (ABI_PG_Support).
   Ticket PG nhận theo thẻ [BPA] trong tiêu đề, còn lại là DMS. Có thêm ký hiệu PG khác thì sửa PG_RE
   (và PG_RE trong protected/tickets-sla-jira-abi.html, trang đó tách cả file Excel import ngay trên trình duyệt). */
const DMS = process.env.ABI_HC_PROJECT || 'ABI_eSales_Support';
const PG = 'ABI_PG_Support';
const PG_RE = /\[\s*BPA\s*\]/i;

const isPg = (summary) => PG_RE.test(String(summary || ''));
const projectOf = (summary) => (isPg(summary) ? PG : DMS);
const isAbiJira = (project) => project === DMS || project === PG;

const labelOf = (project) => (project === PG ? 'ABI PG' : 'ABI DMS');

module.exports = { DMS, PG, isPg, projectOf, isAbiJira, labelOf };
