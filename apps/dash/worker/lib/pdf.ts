// OWNER: reports agent. Multi-page A4 PDF reports (EXECUTIVE / TECHNICAL) with pdf-lib.
// Vietnamese text renders through the embedded Be Vietnam Pro TTF (lib/fonts.ts).
import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { reportFonts } from './fonts';
import type { BugReport } from './bugreport';
import { severityText } from './bugreport';
import { groupFindings } from './finding-catalog';
import { VI, filterSummary, fmtDay, fmtTime, type FindingRow, type ReportData } from './report-data';

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 42;
const CONTENT_W = PAGE_W - 2 * MARGIN;
const TOP = PAGE_H - 58;
const BOTTOM = 54;

const C = {
  text: rgb(0.11, 0.12, 0.15),
  muted: rgb(0.42, 0.44, 0.5),
  line: rgb(0.85, 0.86, 0.89),
  headBg: rgb(0.93, 0.94, 0.96),
  accent: rgb(0.16, 0.27, 0.55),
  newBar: rgb(0.83, 0.33, 0.27),
  resBar: rgb(0.2, 0.6, 0.4),
};
const SEV_COLOR: Record<string, RGB> = {
  CRITICAL: rgb(0.62, 0.1, 0.13), HIGH: rgb(0.83, 0.33, 0.13), MEDIUM: rgb(0.72, 0.55, 0.05),
  LOW: rgb(0.2, 0.45, 0.7), INFO: rgb(0.42, 0.44, 0.5),
};

/** NFC (precomposed Vietnamese), tabs → spaces, drop control chars except newline. */
function sanitize(s: unknown): string {
  return String(s ?? '').normalize('NFC').replace(/\u2192/g, '->').replace(/\u2190/g, '<-').replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F\u200B-\u200F\u2028\u2029\uFEFF]/g, '');
}

interface Column { header: string; width: number; color?: (row: string[], raw: number) => RGB | undefined }

/** Per-font advance-width cache (fontkit layout per call is slow for long reports; kerning ignored). */
const widthCache = new WeakMap<PDFFont, Map<string, number>>();
function textWidth(font: PDFFont, text: string, size: number): number {
  let m = widthCache.get(font);
  if (!m) { m = new Map(); widthCache.set(font, m); }
  let w = 0;
  for (const ch of text) {
    let cw = m.get(ch);
    if (cw === undefined) { cw = font.widthOfTextAtSize(ch, 1000); m.set(ch, cw); }
    w += cw;
  }
  return (w * size) / 1000;
}

class Layout {
  page!: PDFPage;
  y = TOP;
  constructor(private doc: PDFDocument, readonly reg: PDFFont, readonly bold: PDFFont, private runningHeader: string) {
    this.newPage();
  }

  newPage(): void {
    this.page = this.doc.addPage([PAGE_W, PAGE_H]);
    this.page.drawText(this.fit(this.runningHeader, this.reg, 8, CONTENT_W), { x: MARGIN, y: PAGE_H - 30, size: 8, font: this.reg, color: C.muted });
    this.page.drawLine({ start: { x: MARGIN, y: PAGE_H - 36 }, end: { x: PAGE_W - MARGIN, y: PAGE_H - 36 }, thickness: 0.5, color: C.line });
    this.y = TOP;
  }

  ensure(h: number): void {
    if (this.y - h < BOTTOM) this.newPage();
  }

  /** Word-wrap with hard breaks for over-long tokens (URLs, hashes). */
  wrap(text: string, font: PDFFont, size: number, width: number, maxLines = 400): string[] {
    const out: string[] = [];
    for (const para of sanitize(text).split('\n')) {
      let line = '';
      for (const word of para.split(/ +/)) {
        const cand = line ? `${line} ${word}` : word;
        if (textWidth(font, cand, size) <= width) { line = cand; continue; }
        if (line) out.push(line);
        line = '';
        let w = word;
        while (textWidth(font, w, size) > width) {
          let n = Math.max(1, Math.floor((w.length * width) / textWidth(font, w, size)));
          while (n > 1 && textWidth(font, w.slice(0, n), size) > width) n--;
          out.push(w.slice(0, n));
          w = w.slice(n);
        }
        line = w;
      }
      out.push(line);
    }
    if (out.length > maxLines) return [...out.slice(0, maxLines - 1), `${out[maxLines - 1]} …`];
    return out;
  }

  fit(text: string, font: PDFFont, size: number, width: number): string {
    let s = sanitize(text).replace(/\n/g, ' ');
    if (textWidth(font, s, size) <= width) return s;
    while (s.length > 1 && textWidth(font, `${s}…`, size) > width) s = s.slice(0, -1);
    return `${s}…`;
  }

  gap(h: number): void { this.y -= h; }

  paragraph(text: string, o: { size?: number; font?: PDFFont; color?: RGB; indent?: number; maxLines?: number } = {}): void {
    const size = o.size ?? 9.5;
    const font = o.font ?? this.reg;
    const lh = size * 1.4;
    const indent = o.indent ?? 0;
    for (const ln of this.wrap(text, font, size, CONTENT_W - indent, o.maxLines)) {
      this.ensure(lh);
      this.page.drawText(ln, { x: MARGIN + indent, y: this.y - size, size, font, color: o.color ?? C.text });
      this.y -= lh;
    }
  }

  heading(text: string, level: 1 | 2 = 1): void {
    const size = level === 1 ? 13 : 10.5;
    this.ensure(size * 1.6 + 40); // keep heading with some content
    this.y -= level === 1 ? 10 : 4;
    this.page.drawText(this.fit(text, this.bold, size, CONTENT_W), { x: MARGIN, y: this.y - size, size, font: this.bold, color: level === 1 ? C.accent : C.text });
    this.y -= size * 1.5;
    if (level === 1) {
      this.page.drawLine({ start: { x: MARGIN, y: this.y + 3 }, end: { x: PAGE_W - MARGIN, y: this.y + 3 }, thickness: 0.6, color: C.line });
      this.y -= 4;
    }
  }

  table(cols: Column[], rows: string[][], o: { size?: number; empty?: string; maxCellLines?: number } = {}): void {
    const size = o.size ?? 8.5;
    const lh = size * 1.35;
    const pad = 3.5;
    const total = cols.reduce((a, c) => a + c.width, 0);
    const widths = cols.map((c) => (c.width / total) * CONTENT_W);
    const xs = widths.map((_, i) => MARGIN + widths.slice(0, i).reduce((a, b) => a + b, 0));

    const drawHeader = () => {
      const lines = cols.map((c, i) => this.wrap(c.header, this.bold, size, widths[i] - 2 * pad, 3));
      const h = Math.max(...lines.map((l) => l.length)) * lh + 2 * pad;
      this.ensure(h + lh + 2 * pad);
      this.page.drawRectangle({ x: MARGIN, y: this.y - h, width: CONTENT_W, height: h, color: C.headBg });
      lines.forEach((ls, i) => ls.forEach((ln, k) => this.page.drawText(ln, {
        x: xs[i] + pad, y: this.y - pad - size - k * lh + 1.5, size, font: this.bold, color: C.text,
      })));
      this.y -= h;
    };

    drawHeader();
    if (rows.length === 0) {
      this.paragraph(o.empty ?? 'Không có dữ liệu.', { size, color: C.muted, indent: pad });
      this.gap(4);
      return;
    }
    rows.forEach((row, ri) => {
      const lines = row.map((cell, i) => this.wrap(cell, this.reg, size, widths[i] - 2 * pad, o.maxCellLines ?? 30));
      const h = Math.max(...lines.map((l) => l.length)) * lh + 2 * pad;
      if (this.y - h < BOTTOM) { this.newPage(); drawHeader(); }
      lines.forEach((ls, i) => {
        const color = cols[i].color?.(row, ri) ?? C.text;
        ls.forEach((ln, k) => this.page.drawText(ln, { x: xs[i] + pad, y: this.y - pad - size - k * lh + 1.5, size, font: this.reg, color }));
      });
      this.y -= h;
      this.page.drawLine({ start: { x: MARGIN, y: this.y }, end: { x: PAGE_W - MARGIN, y: this.y }, thickness: 0.4, color: C.line });
    });
    this.gap(6);
  }

  /** Daily new (red) vs resolved (green) bars. */
  trendChart(trend: { day: string; new: number; resolved: number }[]): void {
    const h = 110;
    this.ensure(h + 30);
    const top = this.y;
    const base = top - h;
    const max = Math.max(1, ...trend.map((t) => Math.max(t.new, t.resolved)));
    const slot = CONTENT_W / Math.max(1, trend.length);
    const bw = Math.max(0.6, Math.min(6, slot * 0.4));
    this.page.drawLine({ start: { x: MARGIN, y: base }, end: { x: PAGE_W - MARGIN, y: base }, thickness: 0.6, color: C.muted });
    trend.forEach((t, i) => {
      const x = MARGIN + i * slot + slot / 2 - bw;
      if (t.new) this.page.drawRectangle({ x, y: base, width: bw, height: (t.new / max) * (h - 12), color: C.newBar });
      if (t.resolved) this.page.drawRectangle({ x: x + bw, y: base, width: bw, height: (t.resolved / max) * (h - 12), color: C.resBar });
    });
    const s = 7.5;
    this.page.drawText(`max ${max}`, { x: MARGIN, y: top - s, size: s, font: this.reg, color: C.muted });
    if (trend.length) {
      this.page.drawText(trend[0].day, { x: MARGIN, y: base - 10, size: s, font: this.reg, color: C.muted });
      const last = trend[trend.length - 1].day;
      this.page.drawText(last, { x: PAGE_W - MARGIN - this.reg.widthOfTextAtSize(last, s), y: base - 10, size: s, font: this.reg, color: C.muted });
    }
    const lx = MARGIN + CONTENT_W / 2 - 80;
    this.page.drawRectangle({ x: lx, y: base - 10, width: 7, height: 7, color: C.newBar });
    this.page.drawText('Mới phát hiện', { x: lx + 10, y: base - 10, size: s, font: this.reg, color: C.text });
    this.page.drawRectangle({ x: lx + 80, y: base - 10, width: 7, height: 7, color: C.resBar });
    this.page.drawText('Đã khắc phục', { x: lx + 90, y: base - 10, size: s, font: this.reg, color: C.text });
    this.y = base - 22;
  }
}

/* ---------------- Shared sections ---------------- */

const sevColor = (col: number) => (row: string[]) => {
  const key = Object.keys(VI.severity).find((k) => VI.severity[k] === row[col]);
  return key ? SEV_COLOR[key] : undefined;
};

function headerBlock(L: Layout, d: ReportData): void {
  L.page.drawText('NOOSPIRE', { x: MARGIN, y: L.y - 9, size: 9, font: L.bold, color: C.accent });
  L.y -= 22;
  L.paragraph(VI.kind[d.kind], { size: 20, font: L.bold });
  L.paragraph(d.org.name, { size: 13, font: L.bold, color: C.accent });
  L.gap(4);
  L.paragraph(`Thời điểm xuất: ${fmtTime(d.exported_at)}`, { size: 9, color: C.muted });
  L.paragraph(`Bộ lọc: ${filterSummary(d)}`, { size: 9, color: C.muted });
  L.paragraph('Phân loại: Nội bộ — chứa thông tin bảo mật của doanh nghiệp. ' + (d.secrets ? 'TUYỆT MẬT: bằng chứng hiển thị nguyên văn, không gửi ra ngoài.' : d.sensitive ? 'MẬT: bằng chứng hiển thị dữ liệu cá nhân thật, không gửi ra ngoài.' : 'Bằng chứng đã được che thông tin nhạy cảm.'), { size: 8.5, color: C.muted });
  L.gap(6);
}

function summarySection(L: Layout, d: ReportData): void {
  const o = d.overview;
  const open = Object.values(o.findings.open_by_severity).reduce((a, b) => a + b, 0);
  L.heading('Tóm tắt');
  L.table([{ header: 'Chỉ số', width: 3 }, { header: 'Giá trị', width: 1 }], [
    ['Tài sản trong phạm vi', String(o.assets.total)],
    ['Phát hiện đang mở', String(open)],
    ...Object.entries(o.findings.open_by_severity).map(([k, v]) => [`  • Mức ${VI.severity[k]}`, String(v)]),
    ['Phát hiện quá hạn xử lý', String(o.findings.overdue)],
    ['Phát hiện cần xem xét lại (ngoại lệ hết hạn)', String(o.findings.needs_review)],
    ['Phát hiện mới trong kỳ', String(d.progress.opened)],
    ['Phát hiện đã khắc phục trong kỳ', String(d.progress.resolved)],
    ['Tài sản chưa có dữ liệu đánh giá', `${o.coverage.assets_without_data} / ${o.coverage.assets_total}`],
  ]);
}

function freshnessSection(L: Layout, d: ReportData): void {
  L.heading('Độ mới dữ liệu theo nguồn');
  L.table([
    { header: 'Nguồn', width: 3 }, { header: 'Loại', width: 1 }, { header: 'Trạng thái', width: 1.8 },
    { header: 'Thành công gần nhất', width: 2 }, { header: 'Lỗi gần nhất', width: 2 }, { header: 'Chu kỳ kỳ vọng', width: 1.3 },
  ], d.sources.map((s) => [
    s.name, s.kind, VI.sourceState[s.state], fmtTime(s.last_success_at), fmtTime(s.last_error_at),
    s.expected_interval_hours ? `${s.expected_interval_hours} giờ` : '—',
  ]), { empty: 'Chưa cấu hình nguồn dữ liệu nào.' });
}

function notAssessedSection(L: Layout, d: ReportData): void {
  L.heading('Dữ liệu và phạm vi chưa đánh giá');
  L.paragraph('Các mục dưới đây chưa có dữ liệu đánh giá. Việc không có phát hiện cho các mục này KHÔNG có nghĩa là an toàn.', { size: 9, color: C.muted });
  L.gap(4);
  L.heading(`Tài sản chưa có dữ liệu (${d.not_assessed.assets_count})`, 2);
  L.table([
    { header: 'Tài sản', width: 2.4 }, { header: 'Định danh', width: 3 }, { header: 'Loại', width: 1.3 },
    { header: 'Môi trường', width: 1.2 }, { header: 'Dự án', width: 1.6 },
  ], d.not_assessed.assets.map((a) => [a.name, a.identifier, VI.assetType[a.type] ?? a.type, VI.environment[a.environment] ?? a.environment, a.project_name]),
  { empty: 'Mọi tài sản trong phạm vi đều đã có dữ liệu.' });
  if (d.not_assessed.assets_count > d.not_assessed.assets.length) {
    L.paragraph(`… và ${d.not_assessed.assets_count - d.not_assessed.assets.length} tài sản khác.`, { size: 8.5, color: C.muted });
  }
  L.heading(`Nguồn chưa từng gửi dữ liệu (${d.not_assessed.sources_never.length})`, 2);
  L.table([{ header: 'Nguồn', width: 3 }, { header: 'Loại', width: 1 }],
    d.not_assessed.sources_never.map((s) => [s.name, s.kind]), { empty: 'Không có.' });
  const errored = d.sources.filter((s) => s.state === 'error' || s.state === 'stale');
  if (errored.length) {
    L.heading(`Nguồn lỗi hoặc quá hạn cập nhật (${errored.length})`, 2);
    L.table([{ header: 'Nguồn', width: 3 }, { header: 'Trạng thái', width: 1.6 }, { header: 'Thành công gần nhất', width: 2 }],
      errored.map((s) => [s.name, VI.sourceState[s.state], fmtTime(s.last_success_at)]));
  }
}

const riskRow = (f: FindingRow, i: number) => [
  String(i + 1), f.title, VI.severity[f.severity], `${f.asset_name}`, VI.status[f.status] ?? f.status,
  f.assignee_name ?? '—', fmtDay(f.due_at), String(f.priority?.score ?? ''),
];
const RISK_COLS: Column[] = [
  { header: '#', width: 0.4 }, { header: 'Phát hiện', width: 3.6 }, { header: 'Mức độ', width: 1.3, color: sevColor(2) },
  { header: 'Tài sản', width: 2 }, { header: 'Trạng thái', width: 1.4 }, { header: 'Phụ trách', width: 1.4 },
  { header: 'Hạn xử lý', width: 1.55 }, { header: 'Điểm', width: 0.7 },
];

/* ---------------- Documents ---------------- */

async function setup(d: ReportData): Promise<{ doc: PDFDocument; L: Layout }> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const f = reportFonts();
  const reg = await doc.embedFont(f.regular, { subset: true });
  const bold = await doc.embedFont(f.bold, { subset: true });
  doc.setTitle(`${VI.kind[d.kind]} — ${sanitize(d.org.name)}`);
  doc.setAuthor('NoosPire');
  doc.setCreator('NoosPire');
  doc.setProducer('NoosPire (pdf-lib)');
  doc.setCreationDate(new Date(d.exported_at));
  doc.setLanguage('vi-VN');
  const L = new Layout(doc, reg, bold, `${d.org.name} · ${VI.kind[d.kind]} · ${fmtTime(d.exported_at)}`);
  return { doc, L };
}

async function finish(doc: PDFDocument, L: Layout, o: { footer?: string; page?: string } = {}): Promise<Uint8Array> {
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const label = `${o.page ?? 'Trang'} ${i + 1} / ${pages.length}`;
    p.drawLine({ start: { x: MARGIN, y: 38 }, end: { x: PAGE_W - MARGIN, y: 38 }, thickness: 0.5, color: C.line });
    p.drawText(label, { x: PAGE_W - MARGIN - L.reg.widthOfTextAtSize(label, 8), y: 26, size: 8, font: L.reg, color: C.muted });
    p.drawText(o.footer ?? 'NoosPire — Tài liệu mật', { x: MARGIN, y: 26, size: 8, font: L.reg, color: C.muted });
  });
  return doc.save();
}

export async function buildExecutivePdf(d: ReportData): Promise<Uint8Array> {
  const { doc, L } = await setup(d);
  headerBlock(L, d);
  summarySection(L, d);

  L.heading('Xu hướng phát hiện mới và đã khắc phục');
  L.trendChart(d.overview.trend);

  L.heading('Rủi ro ưu tiên hàng đầu');
  L.table(RISK_COLS, d.top_risks.map(riskRow), { empty: 'Không có phát hiện đang mở.' });

  L.heading('Tiến độ xử lý trong kỳ');
  const { opened, resolved } = d.progress;
  L.paragraph(`Trong kỳ ${fmtDay(d.period.from)} – ${fmtDay(d.period.to)}: ${opened} phát hiện mới, ${resolved} phát hiện đã khắc phục` +
    (opened > 0 ? ` (tỷ lệ khắc phục/phát hiện mới ${Math.round((resolved / opened) * 100)}%).` : '.'));
  L.gap(4);

  L.heading(`Phát hiện quá hạn xử lý (${d.overview.findings.overdue})`);
  L.table([
    { header: 'Phát hiện', width: 3.6 }, { header: 'Mức độ', width: 1.3, color: sevColor(1) }, { header: 'Tài sản', width: 2 },
    { header: 'Phụ trách', width: 1.5 }, { header: 'Hạn xử lý', width: 1.4 },
  ], d.overdue.map((f) => [f.title, VI.severity[f.severity], f.asset_name, f.assignee_name ?? '—', fmtDay(f.due_at)]),
  { empty: 'Không có phát hiện quá hạn.' });

  // Additive (AI, S6): AI narratives from cached scan-run summaries, clearly labelled.
  if (d.ai_narratives?.length) {
    L.heading('Nhận định do AI tạo (tham khảo)');
    L.paragraph('Tóm tắt tự động dựa trên dữ liệu đã lưu; không thay thế kiểm tra lại bằng công cụ đánh giá.', { size: 8.5, color: C.muted });
    for (const n of d.ai_narratives) {
      L.paragraph(`${n.asset_name} — ${fmtTime(n.created_at)}`, { size: 9, color: C.muted });
      L.paragraph(n.text);
      L.gap(4);
    }
  }

  freshnessSection(L, d);
  notAssessedSection(L, d);
  return finish(doc, L);
}

/* ======================================================================================================
   TECHNICAL report — penetration-test report structure (PTES reporting guidance, OWASP WSTG v4.2 reporting,
   NIST SP 800-115 §8). Sections: cover · document control · 1 executive summary · 2 scope & rules of engagement ·
   3 methodology & tooling · 4 risk rating · 5 findings summary · 6 detailed findings (ID, rating, CVSS, CWE/OWASP,
   description, impact, evidence, reproduction, remediation, references, retest status) · 7 limitations ·
   appendices. Only data NoosPire actually holds is shown; gaps are stated, never filled in.
   ====================================================================================================== */

const CONF_VI: Record<string, string> = { LOW: 'Thấp', MEDIUM: 'Trung bình', HIGH: 'Cao', CONFIRMED: 'Đã xác nhận' };
const RETEST_VI: Record<string, string> = {
  NONE: 'Chưa kiểm tra lại', STILL_PRESENT: 'Vẫn còn ở lần quét gần nhất', VERIFIED_FIXED: 'Đã xác minh khắc phục', PENDING: 'Đang chờ kiểm tra lại',
};
const CVSS_RANGE: Record<string, string> = { CRITICAL: '9.0 – 10.0', HIGH: '7.0 – 8.9', MEDIUM: '4.0 – 6.9', LOW: '0.1 – 3.9', INFO: '0.0' };
const SEV_MEANING: Record<string, string> = {
  CRITICAL: 'Khai thác từ xa, dễ thực hiện, ảnh hưởng nghiêm trọng (chiếm quyền, lộ lọt dữ liệu diện rộng). Xử lý khẩn cấp.',
  HIGH: 'Có thể dẫn tới truy cập trái phép dữ liệu hoặc chức năng quan trọng. Ưu tiên xử lý sớm.',
  MEDIUM: 'Làm suy yếu lớp phòng thủ; có thể bị khai thác khi kết hợp với điều kiện hoặc lỗ hổng khác.',
  LOW: 'Ảnh hưởng hạn chế, chủ yếu là thiếu cấu hình tăng cường (hardening).',
  INFO: 'Không phải lỗ hổng trực tiếp; ghi nhận để hoàn thiện cấu hình.',
};
const IMPACT_SEV: Record<string, string> = {
  CRITICAL: 'Kẻ tấn công có thể khai thác từ xa, không cần xác thực, dẫn tới chiếm quyền kiểm soát hoặc lộ lọt, thay đổi dữ liệu trên diện rộng.',
  HIGH: 'Kẻ tấn công có thể truy cập trái phép dữ liệu hoặc chức năng quan trọng, ảnh hưởng đáng kể tới tính bảo mật, toàn vẹn hoặc sẵn sàng.',
  MEDIUM: 'Điểm yếu làm giảm lớp phòng thủ; trong điều kiện phù hợp (ví dụ mạng không tin cậy, kết hợp lỗ hổng khác) có thể dẫn tới tấn công thành công.',
  LOW: 'Ảnh hưởng trực tiếp thấp; việc khắc phục giúp giảm bề mặt tấn công và tuân thủ thực hành cấu hình an toàn.',
  INFO: 'Không gây rủi ro trực tiếp; thông tin hỗ trợ hoàn thiện cấu hình và giám sát.',
};
const IMPACT_CAT: Record<string, string> = {
  WEB: 'Đối tượng bị ảnh hưởng: người dùng truy cập ứng dụng web qua trình duyệt và dữ liệu phiên làm việc.',
  EMAIL: 'Đối tượng bị ảnh hưởng: tên miền thư điện tử — kẻ xấu có thể giả mạo người gửi mang danh doanh nghiệp (lừa đảo, phishing).',
  NETWORK: 'Đối tượng bị ảnh hưởng: hạ tầng DNS/mạng — tính toàn vẹn và khả năng phân giải tên miền của doanh nghiệp.',
  API: 'Đối tượng bị ảnh hưởng: giao diện lập trình (API) và các hệ thống tích hợp.',
  CLOUD: 'Đối tượng bị ảnh hưởng: tài nguyên điện toán đám mây của doanh nghiệp.',
  SUPPLY_CHAIN: 'Đối tượng bị ảnh hưởng: thành phần phần mềm bên thứ ba trong chuỗi cung ứng.',
  DISCOVERY: 'Đối tượng bị ảnh hưởng: bề mặt tài sản công khai của doanh nghiệp.',
};

/** Engine descriptions are bilingual ("vi\n\nEN: en") and followed by a JSON evidence dump; keep the Vietnamese prose. */
function viPart(text: string | null | undefined): string {
  if (!text) return '';
  let t = text;
  if (/^\s*[[{]/.test(t)) return ''; // evidence-only (no prose description)
  const json = t.search(/\n\n[[{]/);
  if (json >= 0) t = t.slice(0, json);
  const en = t.indexOf('\n\nEN:');
  if (en >= 0) t = t.slice(0, en);
  return t.trim();
}
function parseRefs(raw: string | null | undefined): { type: string; value: string }[] {
  try { const v = JSON.parse(raw ?? '[]'); return Array.isArray(v) ? v.filter((x) => x && typeof x.value === 'string').slice(0, 12) : []; } catch { return []; }
}
function refLine(r: { type: string; value: string }): string {
  const cwe = /^CWE-(\d+)$/i.exec(r.value);
  if (cwe) return `${r.value} — https://cwe.mitre.org/data/definitions/${cwe[1]}.html`;
  if (r.type === 'CVE') return `${r.value} — https://nvd.nist.gov/vuln/detail/${r.value}`;
  if (r.type === 'OWASP') return `OWASP ${r.value}`;
  return r.value;
}
const safeJson = (s: string): Record<string, unknown> | null => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v as Record<string, unknown> : null; } catch { return null; } };
const str = (v: unknown): string => (v == null ? '' : typeof v === 'string' ? v : Array.isArray(v) ? (v.length ? v.map((x) => str(x)).join(', ') : '') : JSON.stringify(v));

/** Reproduction steps from the stored evidence (read-only, non-destructive commands). */
function reproSteps(f: FindingRow): string[] {
  const ev = f.evidence_items?.[0];
  const d = ev ? safeJson(ev.data) : null;
  const target = f.location ?? f.asset_identifier;
  const host = (() => { try { return new URL(/^https?:/.test(target) ? target : `https://${target}`).hostname; } catch { return f.asset_identifier; } })();
  if (ev?.kind === 'HEADER' && d) {
    const out = [`Gửi yêu cầu chỉ đọc tới trang: curl -sI "${str(d.url) || target}"`];
    if (d.header) out.push(`Kiểm tra tiêu đề "${str(d.header)}" trong phản hồi${d.status ? ` (HTTP ${str(d.status)})` : ''}.`);
    out.push(`Kết quả quan sát: ${d.observed == null || d.observed === '' ? 'không có tiêu đề này' : str(d.observed)}.`);
    return out;
  }
  if (ev?.kind === 'HTTP_EXCHANGE' && d) {
    const req = str(d.request) || `${str(d.method) || 'GET'} ${str(d.url) || target}`;
    const out = [`Gửi yêu cầu chỉ đọc: ${req}`];
    if (d.status) out.push(`Phản hồi quan sát: HTTP ${str(d.status)}${d.location ? `, chuyển hướng tới ${str(d.location)}` : ''}.`);
    else out.push(`Kiểm tra ${d.param ? `"${str(d.param)}" trong phản hồi` : 'phản hồi'} theo mô tả ở trên${d.evidence ? `; dấu hiệu: ${str(d.evidence)}` : ''}.`);
    return out;
  }
  if (ev?.kind === 'DNS_RECORD' && d) {
    const name = str(d.name) || host;
    const type = str(d.type) || 'TXT';
    return [`Truy vấn DNS công khai: dig +short ${type} ${name}`, `Bản ghi quan sát: ${str(d.answers ?? d.records ?? d.value ?? d.observed) || 'không có'}.`];
  }
  if (d && typeof d.protocol === 'string') {
    const flag: Record<string, string> = { 'SSLv3': '-ssl3', 'TLSv1.0': '-tls1', 'TLSv1': '-tls1', 'TLSv1.1': '-tls1_1', 'TLSv1.2': '-tls1_2', 'TLSv1.3': '-tls1_3' };
    return [`Thử bắt tay với giao thức ${d.protocol}: openssl s_client -connect ${host}:443 -servername ${host} ${flag[d.protocol] ?? ''} </dev/null`.replace(/\s+</, ' <'),
      `Kết quả quan sát: máy chủ ${d.accepted === false ? 'từ chối' : 'chấp nhận'} giao thức ${d.protocol}.`];
  }
  if (ev?.kind === 'TLS_CERT') {
    return [`Kiểm tra chứng chỉ/TLS: openssl s_client -connect ${host}:443 -servername ${host} </dev/null`, 'So sánh kết quả với bằng chứng bên dưới.'];
  }
  return ['Xem bằng chứng bên dưới.', 'Xác nhận lại bằng chức năng "Kiểm tra lại" trong NoosPire (quét lại có kiểm soát, không phá huỷ).'];
}
function evidenceText(f: FindingRow): string {
  const items = f.evidence_items ?? [];
  if (items.length) {
    return items.map((e) => {
      const d = safeJson(e.data);
      const body = d ? Object.entries(d).filter(([, v]) => v !== null && v !== '').map(([k, v]) => `${k}: ${str(v)}`).join('\n') : e.data;
      return `[${e.kind} · ${fmtTime(e.observed_at)}]\n${body}`;
    }).join('\n\n');
  }
  const raw = f.evidence ?? '';
  const json = raw.search(/\n\n[[{]/);
  return (json >= 0 ? raw.slice(json + 2) : raw).trim() || '—';
}
const hosts = (f: { affected: { asset: string }[] }, n = 3) => f.affected.slice(0, n).map((a) => a.asset).join(', ') + (f.affected.length > n ? ` và ${f.affected.length - n} máy chủ khác` : '');
const findingId = (i: number) => `NP-${String(i + 1).padStart(3, '0')}`;

function cover(L: Layout, d: ReportData, reportId: string, overall: string): void {
  L.page.drawRectangle({ x: 0, y: PAGE_H - 260, width: PAGE_W, height: 220, color: C.accent });
  L.page.drawText('NOOSPIRE SECURITY', { x: MARGIN, y: PAGE_H - 90, size: 11, font: L.bold, color: rgb(1, 1, 1) });
  L.page.drawText(L.fit('Báo cáo kiểm thử bảo mật', L.bold, 26, CONTENT_W), { x: MARGIN, y: PAGE_H - 140, size: 26, font: L.bold, color: rgb(1, 1, 1) });
  L.page.drawText(L.fit('Đánh giá bề mặt tấn công bên ngoài trên toàn bộ hạ tầng', L.reg, 13, CONTENT_W), { x: MARGIN, y: PAGE_H - 166, size: 13, font: L.reg, color: rgb(0.88, 0.91, 1) });
  L.page.drawText(L.fit(d.org.name, L.bold, 16, CONTENT_W), { x: MARGIN, y: PAGE_H - 210, size: 16, font: L.bold, color: rgb(1, 1, 1) });
  L.y = PAGE_H - 300;
  L.table([{ header: 'Thông tin', width: 1.4 }, { header: 'Giá trị', width: 3.6 }], [
    ['Mã báo cáo', reportId],
    ['Khách hàng', d.org.name],
    ['Kỳ đánh giá', `${fmtDay(d.period.from)} – ${fmtDay(d.period.to)}`],
    ['Ngày phát hành', fmtTime(d.exported_at)],
    ['Phạm vi lọc', filterSummary(d)],
    ['Mức rủi ro tổng thể', overall],
    ['Phân loại tài liệu', 'MẬT — chỉ lưu hành nội bộ khách hàng'],
    ['Đơn vị thực hiện', 'NoosPire'],
    ['Chuẩn tham chiếu', 'PTES · OWASP WSTG v4.2 · NIST SP 800-115 · CVSS v3.1'],
  ], { size: 9 });
  L.gap(10);
  L.paragraph('Tài liệu chứa thông tin nhạy cảm về an ninh hệ thống của khách hàng. Không sao chép, phân phối ra bên ngoài khi chưa có sự đồng ý bằng văn bản. '
    + (d.secrets ? 'BẢN TUYỆT MẬT: bằng chứng hiển thị nguyên văn, kể cả mật khẩu, token và cookie nếu máy quét thu được. Chỉ dành cho người xử lý sự cố; đổi các bí mật này sau khi khắc phục. Bằng chứng của các lượt quét cũ có thể vẫn ở dạng đã che.'
      : d.sensitive ? 'BẢN MẬT: bằng chứng hiển thị dữ liệu cá nhân thật (email, số điện thoại, dãy số); chỉ mật khẩu, token và cookie được che. Bằng chứng của các lượt quét cũ có thể vẫn ở dạng đã che.'
      : 'Bằng chứng trong báo cáo đã được che các dữ liệu bí mật (mật khẩu, token, cookie, thông tin cá nhân).'), { size: 8.5, color: C.muted });
}

export async function buildTechnicalPdf(d: ReportData): Promise<Uint8Array> {
  const { doc, L } = await setup(d);
  const pt = d.pentest ?? { assets: [], assets_total: 0, runs: [], engines: [], due_days: {} };
  const OPEN = new Set(['NEW', 'CONFIRMED', 'IN_PROGRESS', 'PENDING_VERIFICATION', 'REOPENED']);
  const open = groupFindings(d.findings.filter((f) => OPEN.has(f.status)));
  const raw = d.findings.filter((f) => OPEN.has(f.status)).length;
  const closed = (s: string) => d.findings.filter((f) => f.status === s).length;
  const sevCount = (s: string, list = open) => list.filter((f) => f.severity === s).length;
  const SEVS = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];
  const top = SEVS.find((s) => sevCount(s) > 0) ?? null;
  const overall = top ? `${VI.severity[top]} (theo phát hiện đang mở nghiêm trọng nhất)` : 'Không phát hiện rủi ro đang mở trong phạm vi đã kiểm tra';
  const reportId = `NP-${(d.org.id.split('_')[1] ?? d.org.id).slice(0, 6).toUpperCase()}-${d.exported_at.slice(0, 10).replace(/-/g, '')}`;

  cover(L, d, reportId, overall);

  // ---- Document control
  L.newPage();
  L.heading('Kiểm soát tài liệu');
  L.table([{ header: 'Phiên bản', width: 0.8 }, { header: 'Ngày', width: 1.2 }, { header: 'Mô tả', width: 3 }],
    [['1.0', fmtDay(d.exported_at), 'Bản phát hành tự động từ dữ liệu đánh giá trong kỳ']], { size: 8.5 });
  L.heading('Mục lục', 2);
  for (const [i, t] of ['Tóm tắt điều hành', 'Phạm vi và quy tắc thực hiện', 'Phương pháp và công cụ', 'Thang đánh giá rủi ro',
    'Tổng hợp phát hiện', 'Chi tiết phát hiện', 'Độ bao phủ, hạn chế và phạm vi chưa đánh giá'].entries()) L.paragraph(`${i + 1}.  ${t}`, { size: 9.5 });
  L.paragraph('Phụ lục A. Engine và phiên bản · Phụ lục B. Nhật ký các lần quét · Phụ lục C. Thuật ngữ · Phụ lục D. Tuyên bố miễn trừ · Phụ lục E. Phát hiện mức Thông tin', { size: 9.5 });

  // ---- 1. Executive summary
  L.heading('1. Tóm tắt điều hành');
  const runsDone = pt.runs.filter((r) => r.status === 'SUCCEEDED').length;
  const runsPartial = pt.runs.filter((r) => r.status === 'PARTIAL').length;
  L.paragraph(`Trong kỳ ${fmtDay(d.period.from)} – ${fmtDay(d.period.to)}, NoosPire đã thực hiện ${pt.runs.length} lần quét (${runsDone} hoàn tất${runsPartial ? `, ${runsPartial} chỉ hoàn tất một phần` : ''}) trên `
    + `${pt.assets_total} tài sản thuộc phạm vi của ${d.org.name}. Đánh giá được thực hiện từ bên ngoài, không xác thực, không phá huỷ, chỉ trên tài sản đã xác minh quyền sở hữu.`);
  L.gap(3);
  L.paragraph(`Kết quả: ${open.length} vấn đề đang mở: ${SEVS.map((s) => `${sevCount(s)} ${VI.severity[s].toLowerCase()}`).join(', ')}. `
    + `Mức rủi ro tổng thể: ${overall}.`, { font: L.bold });
  L.gap(4);
  L.table([{ header: 'Mức độ', width: 1.6, color: sevColor(0) }, { header: 'Đang mở', width: 1 }, { header: 'Hạn xử lý khuyến nghị', width: 1.6 }],
    SEVS.map((s) => [VI.severity[s], String(sevCount(s)), pt.due_days[s] ? `${pt.due_days[s]} ngày` : 'Theo kế hoạch']), { size: 8.5 });
  L.paragraph(`Các công cụ ghi nhận ${raw} lượt phát hiện; những lượt trùng nhau (cùng một vấn đề trên nhiều trang hoặc do nhiều công cụ thấy) đã được gộp thành một vấn đề. `
    + `Ngoài ra trong kỳ: ${closed('RESOLVED')} phát hiện đã khắc phục, ${closed('FALSE_POSITIVE')} được xác định là báo nhầm.`, { size: 9 });
  const keys = open.slice(0, 5);
  if (d.posture) {
    const P: Record<string, string> = { EMAIL: 'Email', WEB_CONFIG: 'Cấu hình web', TLS: 'TLS / chứng chỉ', DNS: 'DNS', EXPOSURE: 'Dịch vụ lộ ra Internet', WEB_APP: 'Ứng dụng web', API: 'API', SUPPLY_CHAIN: 'Chuỗi cung ứng' };
    L.heading('Điểm theo hạng mục', 2);
    L.table([{ header: 'Hạng mục', width: 2.2 }, { header: 'Điểm / 100', width: 1.2 }, { header: 'Tài sản đã đánh giá', width: 1.4 }, { header: 'Phát hiện đang mở', width: 1.4 }],
      [...d.posture.categories.map((c) => [P[c.key] ?? c.key, c.status === 'ASSESSED' && c.score !== null ? String(Math.round(c.score)) : c.status === 'NOT_APPLICABLE' ? 'Không áp dụng' : 'Chưa đánh giá',
        c.status === 'NOT_APPLICABLE' ? '—' : `${c.assessed_assets}/${c.applicable_assets}`, c.status === 'NOT_APPLICABLE' ? '—' : String(c.open_findings)]),
      ['Chỉ số chung', d.posture.aggregate === null ? 'Chưa đủ dữ liệu' : String(Math.round(d.posture.aggregate)), `Độ phủ ${Math.round(d.posture.coverage * 100)}%`, '']]);
    L.paragraph('Điểm phản ánh những gì đã kiểm tra, không phải bằng chứng an toàn. "Chưa đánh giá" không có nghĩa là đạt.');
  }
  if (keys.length) {
    L.heading('Các vấn đề chính cần xử lý', 2);
    keys.forEach((f) => L.paragraph(`• [${findingId(open.indexOf(f))}] ${f.title}: ${VI.severity[f.severity].toLowerCase()}, ${f.affected.length} máy chủ`, { size: 9.5 }));
  }
  L.heading('Khuyến nghị chiến lược', 2);
  const cats = new Set(open.map((f) => f.category ?? ''));
  const recs = [
    top && ['CRITICAL', 'HIGH'].includes(top) ? 'Khắc phục ngay các phát hiện mức Nghiêm trọng/Cao trong thời hạn khuyến nghị, sau đó dùng "Kiểm tra lại" để xác minh.' : null,
    cats.has('WEB') ? 'Chuẩn hoá cấu hình bảo mật máy chủ web (HTTPS bắt buộc, HSTS, CSP, cookie an toàn) bằng một mẫu cấu hình chung cho mọi trang.' : null,
    cats.has('EMAIL') ? 'Hoàn thiện SPF, DKIM và DMARC (chính sách quarantine/reject) để chống giả mạo email mang danh doanh nghiệp.' : null,
    cats.has('NETWORK') ? 'Rà soát cấu hình DNS (DNSSEC, CAA, bản ghi thừa) và giới hạn thông tin lộ ra ngoài.' : null,
    'Bật giám sát liên tục (quét định kỳ + cảnh báo) để phát hiện sớm thay đổi cấu hình và lỗ hổng mới.',
    'Bổ sung đánh giá có xác thực và kiểm thử thủ công cho chức năng nghiệp vụ quan trọng — ngoài phạm vi của đánh giá tự động này.',
  ].filter(Boolean) as string[];
  recs.forEach((r, i) => L.paragraph(`${i + 1}. ${r}`, { size: 9.5 }));

  if (d.filters.run_id) {
    L.heading('Trạng thái lần quét và độ bao phủ', 2);
    L.paragraph(`Run: ${d.filters.run_id}. Chỉ gồm phát hiện liên kết với lần quét này; trạng thái phát hiện là tại thời điểm xuất. Không có phát hiện không đồng nghĩa an toàn.`, { size: 9 });
    for (const run of pt.runs) {
      L.paragraph(`${run.status} · ${fmtTime(run.created_at)} → ${fmtTime(run.finished_at)}`, { size: 9 });
      for (const job of run.jobs ?? []) L.paragraph(`${job.engine_id}: ${job.status}${job.error ? ` · ${job.error}` : ''}`, { size: 8.5 });
      const summary = safeJson(run.summary);
      const skipped = Array.isArray(summary?.skipped) ? summary.skipped : [];
      for (const entry of skipped) if (entry && typeof entry === 'object') {
        const gap = entry as Record<string, unknown>;
        L.paragraph(`Không chạy: ${str(gap.engine_id)} · ${str(gap.reason)}`, { size: 8.5 });
      }
    }
  }
  // ---- 2. Scope & RoE
  L.heading('2. Phạm vi và quy tắc thực hiện');
  L.paragraph(`Tài sản trong phạm vi (${pt.assets_total}${pt.assets_total > pt.assets.length ? `, hiển thị ${pt.assets.length}` : ''}):`, { size: 9.5 });
  L.table([
    { header: 'Tài sản', width: 2 }, { header: 'Định danh', width: 2.6 }, { header: 'Loại', width: 1 }, { header: 'Môi trường', width: 1.1 },
    { header: 'Quyền sở hữu', width: 1.2 }, { header: 'Phạm vi', width: 1.1 }, { header: 'Quét gần nhất', width: 1.4 },
  ], pt.assets.map((a) => [a.name, a.identifier, VI.assetType[a.type] ?? a.type, VI.environment[a.environment] ?? a.environment,
    a.verification_status === 'VERIFIED' || a.verification_status === 'INHERITED' ? 'Đã xác minh' : 'Chưa xác minh',
    a.scope_status === 'IN_SCOPE' ? 'Trong phạm vi' : a.scope_status === 'OUT_OF_SCOPE' ? 'Ngoài phạm vi' : 'Chờ duyệt', fmtDay(a.last_scan_at)]),
  { size: 7.5, empty: 'Không có tài sản.' });
  if (pt.pending?.total) L.paragraph(`${pt.pending.total} tên miền con khác được tìm thấy qua nhật ký chứng chỉ công khai nhưng chưa đưa vào phạm vi${pt.pending.dead ? ` (${pt.pending.dead} tên không còn phân giải DNS)` : ''}.`, { size: 9, color: C.muted });
  L.heading('Quy tắc thực hiện (Rules of Engagement)', 2);
  [
    'Chỉ quét tài sản đã xác minh quyền sở hữu (DNS/HTTP hoặc xác nhận của quản trị) và đang ở trạng thái "Trong phạm vi".',
    'Kiểm thử hộp đen từ Internet, không xác thực; không đăng nhập, không dùng tài khoản thử nghiệm trong kỳ này.',
    'Không phá huỷ: không tấn công từ chối dịch vụ, không dò mật khẩu (brute force), không khai thác để duy trì truy cập, không trích xuất dữ liệu hàng loạt.',
    'Giới hạn tốc độ và ngân sách yêu cầu cho mỗi engine; đích đến bị khoá đúng host đã cấp phép (chống SSRF, không mở rộng sang bên thứ ba).',
    'Hồ sơ STANDARD/ADVANCED chỉ chạy khi khách hàng đã đồng ý điều khoản; mọi thao tác được ghi nhật ký kiểm toán.',
  ].forEach((x) => L.paragraph(`• ${x}`, { size: 9 }));

  // ---- 3. Methodology
  L.heading('3. Phương pháp và công cụ');
  L.paragraph('Quy trình tham chiếu: PTES (Penetration Testing Execution Standard), OWASP Web Security Testing Guide v4.2, '
    + 'NIST SP 800-115 (Technical Guide to Information Security Testing and Assessment). Phân loại điểm yếu theo CWE và OWASP Top 10 (2021); '
    + 'điểm CVSS v3.1 do NoosPire chấm cho từng loại điểm yếu, kèm chuỗi vector để kiểm chứng.', { size: 9.5 });
  L.table([{ header: 'Giai đoạn', width: 1.6 }, { header: 'Hoạt động trong NoosPire', width: 4.4 }], [
    ['1. Thu thập thông tin', 'Khám phá tên miền con qua Certificate Transparency, phân giải DNS, nhận diện công nghệ (không xâm nhập).'],
    ['2. Mô hình hoá mối đe doạ', 'Xếp loại tài sản theo môi trường, mức độ quan trọng, mức phơi bày Internet; khớp công nghệ với lỗ hổng đang bị khai thác (CISA KEV).'],
    ['3. Phân tích lỗ hổng', 'Engine kiểm tra cấu hình web/TLS/email/DNS; engine runner (ZAP baseline, Nuclei bộ mẫu an toàn, TLS scan) khi được bật.'],
    ['4. Xác minh', 'Mỗi phát hiện có bằng chứng lưu kèm; độ tin cậy theo engine; quét lại xác nhận đã khắc phục (VERIFIED_FIXED) hoặc vẫn còn.'],
    ['5. Báo cáo', 'Báo cáo này: phân loại rủi ro, ' + (d.sensitive ? 'bằng chứng với dữ liệu thật' : 'bằng chứng đã che dữ liệu nhạy cảm') + ', bước tái hiện chỉ đọc, khuyến nghị khắc phục.'],
  ], { size: 8 });
  L.paragraph(`Engine được dùng trong kỳ: ${pt.engines.length ? pt.engines.map((e) => `${e.name}${e.current_version ? ` ${e.current_version}` : ''}`).join(', ') : 'không có dữ liệu'} (chi tiết ở Phụ lục A).`, { size: 9 });

  // ---- 4. Risk rating
  L.heading('4. Thang đánh giá rủi ro');
  L.table([{ header: 'Mức độ', width: 1.2, color: sevColor(0) }, { header: 'CVSS v3.1', width: 1 }, { header: 'Ý nghĩa', width: 4 }, { header: 'Hạn xử lý', width: 1 }],
    SEVS.map((s) => [VI.severity[s], CVSS_RANGE[s], SEV_MEANING[s], pt.due_days[s] ? `${pt.due_days[s]} ngày` : '—']), { size: 8 });
  L.paragraph('Độ tin cậy: Đã xác nhận (đã kiểm chứng trực tiếp) · Cao (bằng chứng rõ ràng) · Trung bình (suy luận từ dấu hiệu) · Thấp (cần kiểm tra thủ công). '
    + 'Mức độ có thể được điều chỉnh theo ngữ cảnh kinh doanh của khách hàng.', { size: 8.5, color: C.muted });

  // ---- 5. Findings summary
  L.heading(`5. Tổng hợp phát hiện (${open.length} vấn đề${d.findings_truncated ? '+' : ''})`);
  if (d.findings_truncated) L.paragraph('Danh sách đã bị giới hạn; xuất CSV để có đầy đủ.', { size: 8.5, color: C.muted });
  L.table([
    { header: 'Mã', width: 0.9 }, { header: 'Phát hiện', width: 3.3 }, { header: 'Mức độ', width: 1.1, color: sevColor(2) },
    { header: 'CVSS', width: 0.6 }, { header: 'Tài sản', width: 1.8 }, { header: 'Trạng thái', width: 1.3 },
  ], open.map((f, i) => [findingId(i), f.title, VI.severity[f.severity], f.cvss != null ? f.cvss.toFixed(1) : '—', hosts(f), VI.status[f.status] ?? f.status]),
  { size: 7.5, empty: 'Không có phát hiện phù hợp bộ lọc.' });

  // ---- 6. Detailed findings
  L.heading('6. Chi tiết phát hiện');
  const infoN = open.filter((f) => f.severity === 'INFO').length;
  if (infoN) L.paragraph(`${infoN} phát hiện mức Thông tin không gây rủi ro trực tiếp nên chỉ được liệt kê ở bảng mục 5 và Phụ lục E; chi tiết xem trong NoosPire.`, { size: 8.5, color: C.muted });
  open.forEach((f, i) => {
    if (f.severity === 'INFO') return;
    L.ensure(140);
    L.gap(8);
    L.page.drawRectangle({ x: MARGIN, y: L.y - 16, width: 4, height: 16, color: SEV_COLOR[f.severity] ?? C.muted });
    L.paragraph(`${findingId(i)}  ${f.title}`, { size: 11, font: L.bold, indent: 10 });
    L.paragraph(`${VI.severity[f.severity]}${f.cvss != null ? ` · CVSS ${f.cvss.toFixed(1)}` : ''}${f.kev ? ' · CISA KEV (đang bị khai thác)' : ''} · ${VI.status[f.status] ?? f.status}`,
      { size: 8.5, color: SEV_COLOR[f.severity] ?? C.muted, indent: 10 });
    L.gap(2);
    const refs = parseRefs(f.refs);
    L.table([{ header: 'Thuộc tính', width: 1.4 }, { header: 'Giá trị', width: 4.6 }], [
      ['Máy chủ bị ảnh hưởng', `${hosts(f, 20)} (${f.count} lượt phát hiện)`],
      ['Vị trí', f.affected.flatMap((a) => [...a.locations, ...(a.more ? [`… và ${a.more} trang khác trên ${a.asset}`] : [])]).slice(0, 12).join('\n') || '—'],
      ...(f.vector ? [['CVSS v3.1', `${f.cvss?.toFixed(1)}  ${f.vector.replace(/^CVSS:3\.1\//, '')} (NoosPire chấm)`]] : []),
      ['Phân loại', [f.category, [...new Set([...refs.filter((r) => r.type === 'CWE' || r.type === 'OWASP').map((r) => r.value), f.issue?.owasp, f.issue?.wstg].filter(Boolean))].join(', '), f.cve].filter(Boolean).join(' · ') || '—'],
      ['Độ tin cậy', f.confidence ? CONF_VI[f.confidence] ?? f.confidence : '—'],
      ['Nguồn phát hiện', [f.engine_id ? `engine ${f.engine_id}` : null, f.rule_id ? `quy tắc ${f.rule_id}` : null].filter(Boolean).join(' · ') || '—'],
      ['Phát hiện lần đầu / gần nhất', `${fmtTime(f.first_seen_at)} / ${fmtTime(f.last_seen_at)}`],
      ['Kiểm tra lại', RETEST_VI[f.verification_status ?? 'NONE'] ?? (f.verification_status ?? '—')],
      ['Phụ trách / hạn xử lý', `${f.assignee_name ?? 'Chưa giao'} / ${fmtDay(f.due_at)}`],
    ], { size: 8 });
    const desc = viPart(f.evidence);
    L.heading('Mô tả', 2);
    L.paragraph(desc || `${f.title} — phát hiện trên ${f.asset_identifier}${f.location && f.location !== f.asset_identifier ? ` (${f.location})` : ''}. Chi tiết kỹ thuật ở phần bằng chứng bên dưới.`, { size: 9, maxLines: 6 });
    L.heading('Tác động', 2);
    L.paragraph(f.issue?.impact || [IMPACT_SEV[f.severity], f.category ? IMPACT_CAT[f.category] : null].filter(Boolean).join(' '), { size: 9 });
    L.heading('Các bước tái hiện (chỉ đọc)', 2);
    reproSteps(f).forEach((s2, k) => L.paragraph(`${k + 1}. ${s2}`, { size: 8.5 }));
    L.heading(d.sensitive ? 'Bằng chứng (dữ liệu thật)' : 'Bằng chứng (đã che dữ liệu nhạy cảm)', 2);
    L.paragraph(evidenceText(f), { size: 7.5, color: C.muted, maxLines: 18 });
    L.heading('Khuyến nghị khắc phục', 2);
    L.paragraph(f.issue?.fix || viPart(f.recommendation) || 'Khắc phục theo hướng dẫn của nhà cung cấp/tiêu chuẩn tham chiếu, sau đó dùng "Kiểm tra lại" để xác minh.', { size: 9 });
    if (refs.length) {
      L.heading('Tham chiếu', 2);
      refs.forEach((r) => L.paragraph(`• ${refLine(r)}`, { size: 8 }));
    }
  });

  // ---- 7. Limitations
  L.heading('7. Độ bao phủ, hạn chế và phạm vi chưa đánh giá');
  const ran = new Set(pt.engines.map((e) => e.id));
  const deep = ran.has('zap_baseline') || ran.has('nuclei_safe');
  L.heading('Độ bao phủ theo OWASP WSTG v4.2', 2);
  L.table([{ header: 'Nhóm kiểm thử', width: 2.2 }, { header: 'Mức độ', width: 1 }, { header: 'Ghi chú', width: 3.6 }], [
    ['INFO  Thu thập thông tin', 'Đã làm', 'Khám phá tên miền con, nhận diện công nghệ, tiêu đề máy chủ.'],
    ['CONF  Cấu hình và triển khai', 'Đã làm', `Tiêu đề bảo mật, DNS, email${deep ? ', tệp và cấu hình bị lộ (Nuclei)' : ''}.`],
    ['CRYP  Mã hóa đường truyền', ran.has('tls_scan') ? 'Đã làm' : 'Một phần', ran.has('tls_scan') ? 'Giao thức, bộ mã, chứng chỉ TLS.' : 'Chỉ kiểm tra HTTPS cơ bản.'],
    ['CLNT  Phía trình duyệt', deep ? 'Một phần' : 'Chưa làm', deep ? 'Phân tích thụ động bằng OWASP ZAP.' : 'Cần quét sâu.'],
    ['SESS  Phiên làm việc', 'Một phần', 'Chỉ kiểm tra thuộc tính cookie trước đăng nhập.'],
    ['ERRH  Xử lý lỗi', deep ? 'Một phần' : 'Chưa làm', deep ? 'Thông báo lỗi quan sát được khi duyệt trang.' : 'Cần quét sâu.'],
    ['INPV  Kiểm tra đầu vào', deep ? 'Thụ động' : 'Chưa làm', 'Không gửi mã tấn công (SQLi, XSS…) vào hệ thống đang chạy.'],
    ['IDNT, ATHN, ATHZ  Tài khoản và phân quyền', 'Chưa làm', 'Cần tài khoản thử nghiệm do khách hàng cấp.'],
    ['APIT  API', 'Một phần', 'Chỉ bề mặt công khai. Cần tài liệu API và token thử nghiệm để kiểm tra JWT, phân quyền.'],
    ['BUSL  Logic nghiệp vụ', 'Chưa làm', 'Cần kiểm thử thủ công.'],
  ], { size: 8 });
  L.heading('Hạn chế', 2);
  [
    'Đánh giá tự động, từ bên ngoài, không xác thực: không bao phủ logic nghiệp vụ, phân quyền sau đăng nhập, mã nguồn và hệ thống nội bộ.',
    'Kết quả phản ánh trạng thái tại thời điểm quét; cấu hình có thể thay đổi sau đó.',
    'Không phát hiện vấn đề trên một tài sản KHÔNG có nghĩa tài sản đó an toàn tuyệt đối.',
    pt.engines.some((e) => e.execution === 'RUNNER') ? null : 'Trong kỳ không có engine runner (ZAP/Nuclei/TLS chuyên sâu) chạy; độ bao phủ ứng dụng web ở mức cấu hình.',
    (() => {
      // Latest deep run per host that did not finish: named here, so a gap never reads as a pass.
      const last = new Map<string, string>();
      for (const r of pt.runs) if (r.profile_id !== 'QUICK' && !last.has(r.asset_name)) last.set(r.asset_name, r.status);
      const gaps = [...last].filter(([, st]) => st !== 'SUCCEEDED').map(([h]) => h);
      return gaps.length ? `Lần quét sâu gần nhất chưa kiểm tra đủ (không kết nối được hoặc không có địa chỉ): ${gaps.join(', ')}. Đây là phần CHƯA đánh giá, không phải kết quả đạt.` : null;
    })(),
  ].filter(Boolean).forEach((x) => L.paragraph(`• ${x}`, { size: 9 }));
  notAssessedSection(L, d);

  // ---- Appendices
  L.heading('Phụ lục A. Engine và phiên bản');
  L.table([{ header: 'Engine', width: 2 }, { header: 'Mã', width: 1.6 }, { header: 'Nhóm', width: 1 }, { header: 'Mức', width: 0.6 }, { header: 'Thực thi', width: 1 }, { header: 'Phiên bản', width: 1 }],
    pt.engines.map((e) => [e.name, e.id, e.category, e.tier, e.execution === 'WORKER' ? 'Nền tảng' : 'Runner', e.current_version ?? '—']), { size: 8, empty: 'Không có dữ liệu engine trong kỳ.' });
  L.heading('Phụ lục B. Nhật ký các lần quét trong kỳ');
  const quick = pt.runs.filter((r) => r.profile_id === 'QUICK').length;
  if (quick) L.paragraph(`${quick} lần quét cấu hình (QUICK, mỗi 6 giờ và thủ công) được tính vào tổng số nhưng không liệt kê; bảng dưới là các lần quét sâu.`, { size: 9, color: C.muted });
  L.table([{ header: 'Thời gian (UTC)', width: 1.5 }, { header: 'Tài sản', width: 1.9 }, { header: 'Hồ sơ', width: 0.9 }, { header: 'Kích hoạt', width: 0.9 }, { header: 'Trạng thái', width: 1 }, { header: 'Engine', width: 2.2 }],
    pt.runs.filter((r) => r.profile_id !== 'QUICK').map((r) => [fmtTime(r.created_at), r.asset_name, r.profile_id, r.trigger, r.status, (r.engines ?? '').split(',').filter(Boolean).join(', ') || '—']),
  { size: 7.5, empty: 'Không có lần quét nào trong kỳ.' });
  L.heading('Phụ lục C. Thuật ngữ');
  [
    ['CVSS', 'Common Vulnerability Scoring System — thang điểm 0–10 đánh giá mức độ nghiêm trọng của lỗ hổng.'],
    ['CWE', 'Common Weakness Enumeration — danh mục phân loại điểm yếu phần mềm.'],
    ['CISA KEV', 'Danh mục lỗ hổng đang bị khai thác thực tế do CISA (Mỹ) công bố.'],
    ['HSTS / CSP', 'Các tiêu đề bảo mật HTTP buộc dùng HTTPS / giới hạn nguồn mã được phép chạy trên trang.'],
    ['SPF / DKIM / DMARC', 'Các cơ chế xác thực email chống giả mạo người gửi.'],
    ['Runner', 'Máy chủ do NoosPire quản lý hoặc khách hàng tự host để chạy công cụ quét chuyên sâu trong giới hạn an toàn.'],
  ].forEach(([k, v]) => L.paragraph(`${k}: ${v}`, { size: 8.5 }));
  const appendixE = () => { if (!infoN) return;
    L.heading('Phụ lục E. Phát hiện mức Thông tin');
    L.table([{ header: 'Mã', width: 0.8 }, { header: 'Phát hiện', width: 2.8 }, { header: 'Tài sản', width: 1.6 }, { header: 'Vị trí', width: 2.6 }],
      open.map((f, i) => [f, i] as const).filter(([f]) => f.severity === 'INFO').map(([f, i]) => [findingId(i), f.title, hosts(f, 20), f.affected[0]?.locations[0] ?? '—']), { size: 7 });
  };
  L.heading('Phụ lục D. Tuyên bố miễn trừ');
  L.paragraph('Báo cáo được tạo tự động từ dữ liệu đánh giá trong phạm vi và thời gian nêu trên, theo quy tắc thực hiện đã mô tả. NoosPire không đảm bảo phát hiện '
    + 'mọi lỗ hổng. Khuyến nghị cần được thử nghiệm trên môi trường kiểm thử trước khi áp dụng vào hệ thống chính thức. Mọi hoạt động kiểm thử ngoài phạm vi '
    + 'đã cấp phép đều không được thực hiện.', { size: 8.5, color: C.muted });
  appendixE();
  return finish(doc, L);
}

export function buildPdf(d: ReportData): Promise<Uint8Array> {
  return d.kind === 'EXECUTIVE' ? buildExecutivePdf(d) : buildTechnicalPdf(d);
}


/* ======================================================================================================
   Vulnerability report (single finding, English) — coordinated-disclosure / bug-bounty format (0015).
   ====================================================================================================== */
export async function buildBugReportPdf(r: BugReport): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const fo = reportFonts();
  const reg = await doc.embedFont(fo.regular, { subset: true });
  const bold = await doc.embedFont(fo.bold, { subset: true });
  const f = r.finding;
  doc.setTitle(`Vulnerability report ${r.report_id} — ${sanitize(f.title)}`);
  doc.setAuthor('NoosPire Security'); doc.setCreator('NoosPire'); doc.setProducer('NoosPire (pdf-lib)');
  doc.setCreationDate(new Date(r.generated_at)); doc.setLanguage('en-US');
  const L = new Layout(doc, reg, bold, `${r.org_name} · Vulnerability report ${r.report_id} · ${r.generated_at.slice(0, 10)}`);
  const sevC = SEV_COLOR[f.severity] ?? C.muted;
  L.page.drawRectangle({ x: 0, y: PAGE_H - 150, width: PAGE_W, height: 92, color: C.accent });
  L.page.drawText('NOOSPIRE SECURITY · VULNERABILITY REPORT', { x: MARGIN, y: PAGE_H - 82, size: 9, font: bold, color: rgb(0.85, 0.9, 1) });
  L.page.drawText(L.fit(f.title, bold, 17, CONTENT_W), { x: MARGIN, y: PAGE_H - 108, size: 17, font: bold, color: rgb(1, 1, 1) });
  L.page.drawText(L.fit(`${r.report_id} · ${r.org_name} · ${r.generated_at.slice(0, 10)}`, reg, 9.5, CONTENT_W), { x: MARGIN, y: PAGE_H - 128, size: 9.5, font: reg, color: rgb(0.88, 0.91, 1) });
  L.y = PAGE_H - 175;
  L.page.drawRectangle({ x: MARGIN, y: L.y - 20, width: 4, height: 20, color: sevC });
  L.paragraph(`${severityText(f)}${f.kev ? ' · CISA KEV (known exploited)' : ''}`, { size: 12, font: bold, color: sevC, indent: 10 });
  L.gap(6);
  L.table([{ header: 'Field', width: 1.4 }, { header: 'Value', width: 4.6 }], [
    ['Report ID', r.report_id], ['Organization', r.org_name],
    ['Affected asset', `${r.asset.name} — ${r.asset.identifier} (${r.asset.type}, ${r.asset.environment}; project ${r.asset.project})`],
    ['Location', f.location ?? '-'],
    ['Weakness', [...r.weaknesses, ...r.owasp.map((o) => `OWASP ${o}`), f.cve].filter(Boolean).join(' · ') || '-'],
    ['Category', f.category ?? '-'], ['Confidence', f.confidence ?? '-'],
    ['Detected by', `${f.engine_name ?? f.engine_id ?? '-'}${f.rule_id ? ` · rule ${f.rule_id}` : ''}`],
    ['Status', `${f.status}${f.verification_status && f.verification_status !== 'NONE' ? ` · retest: ${f.verification_status}` : ''}`],
    ['Finding ID', f.id],
  ], { size: 8.5 });
  const section = (h: string, body: string, size = 9.5) => { L.heading(h, 2); L.paragraph(body, { size }); };
  section('1. Summary', r.summary);
  section('2. Description', r.description);
  section('Preconditions and scope', r.prerequisites);
  section('Expected result', r.expected);
  section('Actual result', r.actual);
  L.heading('3. Steps to reproduce (read-only)', 2);
  r.steps.forEach((s, i) => L.paragraph(`${i + 1}. ${s}`, { size: 9 }));
  const evidenceBlocks = r.evidence.map(e => `[${e.kind} · ${e.observed_at}]\n${e.fields.map(([k, v]) => `${k}: ${v}`).join('\n')}`);
  if (evidenceBlocks[0]) L.ensure(28 + Math.min(40, L.wrap(evidenceBlocks[0], reg, 7.8, CONTENT_W).length) * 7.8 * 1.4);
  L.heading('4. Proof of concept (redacted evidence)', 2);
  if (!r.evidence.length) L.paragraph('No stored evidence for this finding.', { size: 9, color: C.muted });
  for (const text of evidenceBlocks) {
    L.ensure(Math.min(40, L.wrap(text, reg, 7.8, CONTENT_W).length) * 7.8 * 1.4);
    L.paragraph(text, { size: 7.8, color: C.muted, maxLines: 40 });
  }
  section('5. Impact', r.impact);
  section('6. Remediation', r.recommendation);
  L.heading('Verification and limitations', 2);
  r.limitations.forEach(x => L.paragraph(`• ${x}`, { size: 9 }));
  L.heading('7. References', 2);
  if (!r.references.length) L.paragraph('-', { size: 9 });
  r.references.forEach((x) => L.paragraph(`• ${x}`, { size: 8.5 }));
  L.heading('8. Timeline', 2);
  L.table([{ header: 'Event', width: 2 }, { header: 'Date (UTC)', width: 4 }], [
    ['First detected', f.first_seen_at.replace('T', ' ').slice(0, 16)], ['Last observed', f.last_seen_at.replace('T', ' ').slice(0, 16)],
    ['Report generated', r.generated_at.replace('T', ' ').slice(0, 16)], ['Remediation due', f.due_at ? f.due_at.slice(0, 10) : '-'],
  ], { size: 8.5 });
  L.gap(6);
  L.paragraph('Structured for coordinated vulnerability disclosure. Classifications are included only when recorded. '
    + 'Reproduction guidance is limited to authorized review. Generated by NoosPire from an authorized, non-destructive assessment; sensitive values in evidence are redacted. '
    + 'A human reviewer must validate prerequisites, impact and reproduction before disclosure.', { size: 7.8, color: C.muted });
  return finish(doc, L, { footer: 'NoosPire Security — Confidential', page: 'Page' });
}
