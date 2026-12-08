// OWNER: reports agent. Multi-page A4 PDF reports (EXECUTIVE / TECHNICAL) with pdf-lib.
// Vietnamese text renders through the embedded Be Vietnam Pro TTF (lib/fonts.ts).
import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { reportFonts } from './fonts';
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
  L.page.drawText('NOOSPIRE DASH', { x: MARGIN, y: L.y - 9, size: 9, font: L.bold, color: C.accent });
  L.y -= 22;
  L.paragraph(VI.kind[d.kind], { size: 20, font: L.bold });
  L.paragraph(d.org.name, { size: 13, font: L.bold, color: C.accent });
  L.gap(4);
  L.paragraph(`Thời điểm xuất: ${fmtTime(d.exported_at)}`, { size: 9, color: C.muted });
  L.paragraph(`Bộ lọc: ${filterSummary(d)}`, { size: 9, color: C.muted });
  L.paragraph('Phân loại: Nội bộ — chứa thông tin bảo mật của tổ chức. Bằng chứng đã được che thông tin nhạy cảm.', { size: 8.5, color: C.muted });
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
  doc.setAuthor('Noospire Dash');
  doc.setCreator('Noospire Dash');
  doc.setProducer('Noospire Dash (pdf-lib)');
  doc.setCreationDate(new Date(d.exported_at));
  doc.setLanguage('vi-VN');
  const L = new Layout(doc, reg, bold, `${d.org.name} · ${VI.kind[d.kind]} · ${fmtTime(d.exported_at)}`);
  return { doc, L };
}

async function finish(doc: PDFDocument, L: Layout): Promise<Uint8Array> {
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const label = `Trang ${i + 1} / ${pages.length}`;
    p.drawLine({ start: { x: MARGIN, y: 38 }, end: { x: PAGE_W - MARGIN, y: 38 }, thickness: 0.5, color: C.line });
    p.drawText(label, { x: PAGE_W - MARGIN - L.reg.widthOfTextAtSize(label, 8), y: 26, size: 8, font: L.reg, color: C.muted });
    p.drawText('Noospire Dash — Tài liệu nội bộ', { x: MARGIN, y: 26, size: 8, font: L.reg, color: C.muted });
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

  freshnessSection(L, d);
  notAssessedSection(L, d);
  return finish(doc, L);
}

export async function buildTechnicalPdf(d: ReportData): Promise<Uint8Array> {
  const { doc, L } = await setup(d);
  headerBlock(L, d);
  summarySection(L, d);
  freshnessSection(L, d);
  notAssessedSection(L, d);

  L.heading(`Chi tiết phát hiện (${d.findings.length}${d.findings_truncated ? '+' : ''})`);
  L.paragraph('Bao gồm phát hiện đang mở và phát hiện thay đổi trạng thái trong kỳ, sắp xếp theo mức độ.', { size: 8.5, color: C.muted });
  if (d.findings_truncated) L.paragraph('Danh sách đã bị giới hạn; xuất CSV để có đầy đủ.', { size: 8.5, color: C.muted });
  if (!d.findings.length) L.paragraph('Không có phát hiện phù hợp bộ lọc.', { color: C.muted });

  d.findings.forEach((f) => {
    L.ensure(80);
    L.gap(6);
    L.page.drawRectangle({ x: MARGIN, y: L.y - 14, width: 3, height: 14, color: SEV_COLOR[f.severity] ?? C.muted });
    L.paragraph(f.title, { size: 10.5, font: L.bold, indent: 8 });
    L.paragraph(`${VI.severity[f.severity]} · ${VI.status[f.status] ?? f.status} · ID ${f.id}` +
      (f.priority ? ` · Điểm ưu tiên ${f.priority.score}` : ''), { size: 8.5, color: SEV_COLOR[f.severity] ?? C.muted, indent: 8 });
    L.gap(2);
    L.table([{ header: 'Thuộc tính', width: 1.3 }, { header: 'Giá trị', width: 4.7 }], [
      ['Tài sản', `${f.asset_name} — ${f.asset_identifier} (${VI.assetType[f.asset_type] ?? f.asset_type}, ${VI.environment[f.environment] ?? f.environment})`],
      ['Dự án', f.project_name],
      ['Vị trí', f.location ?? '—'],
      ['Quy tắc / CVE', [f.rule_id, f.cve, f.cvss != null ? `CVSS ${f.cvss}` : null, f.kev ? 'CISA KEV' : null].filter(Boolean).join(' · ') || '—'],
      ['Phụ trách', f.assignee_name ?? 'Chưa giao'],
      ['Hạn xử lý', fmtDay(f.due_at)],
      ['Lần đầu / gần nhất', `${fmtTime(f.first_seen_at)} / ${fmtTime(f.last_seen_at)}`],
      ['Khuyến nghị', f.recommendation ?? '—'],
      ['Bằng chứng (đã che)', f.evidence ?? '—'],
    ], { size: 8, maxCellLines: 40 });
  });
  return finish(doc, L);
}

export function buildPdf(d: ReportData): Promise<Uint8Array> {
  return d.kind === 'EXECUTIVE' ? buildExecutivePdf(d) : buildTechnicalPdf(d);
}
