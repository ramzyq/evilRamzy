/**
 * Render a generated document ({ title, subtitle, sections: [{ heading,
 * blocks }] }) as PDF, Word (.docx) or PowerPoint (.pptx). Every kind works
 * in every format; quizzes and exams put their answers on a new page/slide.
 */
import fs from 'node:fs';
import PDFDocument from 'pdfkit';
import * as fontkit from 'fontkit';
import {
  AlignmentType, BorderStyle, Document, Footer, HeadingLevel, Packer, PageNumber, Paragraph,
  ShadingType, Table, TableCell, TableRow, TextRun, WidthType,
} from 'docx';
import PptxGenJS from 'pptxgenjs';

export const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const INK = '1D1D1B';
const MUTED = '6B6A64';
const ACCENT = '1F6F4A';
const SOFT = 'F2F1EC';
const LETTERS = 'ABCDEFGHIJ';

const isAnswerSection = (s) => s.blocks.some((b) => b.type === 'answer');

export function fileNameFor(title, format) {
  const slug = String(title || 'study-material')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 60)
    .replace(/\s+/g, '-') || 'study-material';
  return `${slug}.${format}`;
}

// --- PDF ------------------------------------------------------------------------

const FONT_SETS = [
  {
    regular: 'C:/Windows/Fonts/segoeui.ttf', bold: 'C:/Windows/Fonts/segoeuib.ttf',
    italic: 'C:/Windows/Fonts/segoeuii.ttf', mono: 'C:/Windows/Fonts/consola.ttf',
  },
  {
    regular: 'C:/Windows/Fonts/arial.ttf', bold: 'C:/Windows/Fonts/arialbd.ttf',
    italic: 'C:/Windows/Fonts/ariali.ttf', mono: 'C:/Windows/Fonts/consola.ttf',
  },
  {
    regular: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bold: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    italic: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Oblique.ttf', mono: '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
  },
];

/** A Unicode TTF set if this machine has one (Arial on Windows, DejaVu on Linux). */
function pickFonts() {
  return FONT_SETS.find((set) => Object.values(set).every((f) => fs.existsSync(f))) ?? null;
}

export function renderPdf(doc) {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margins: { top: 64, bottom: 64, left: 64, right: 64 }, bufferPages: true, info: { Title: doc.title } });
    const chunks = [];
    pdf.on('data', (c) => chunks.push(c));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);

    const fonts = pickFonts();
    const F = fonts
      ? (pdf.registerFont('R', fonts.regular), pdf.registerFont('B', fonts.bold), pdf.registerFont('I', fonts.italic), pdf.registerFont('M', fonts.mono), { R: 'R', B: 'B', I: 'I', M: 'M' })
      : { R: 'Helvetica', B: 'Helvetica-Bold', I: 'Helvetica-Oblique', M: 'Courier' };
    // Without a Unicode font, keep to characters the built-in fonts can draw;
    // with one, drop what it can't draw (emoji) instead of printing boxes.
    const face = fonts ? fontkit.openSync(fonts.regular) : null;
    const drawable = (ch) => ch === '\n' || ch === '\t' || face.hasGlyphForCodePoint(ch.codePointAt(0));
    const t = (s) => (fonts
      ? [...String(s ?? '')].filter(drawable).join('').replace(/[ \t]{2,}/g, ' ')
      : String(s ?? '').replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF•–—‘’“”€…]/g, '?'));
    const width = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;
    const left = pdf.page.margins.left;
    const bottom = () => pdf.page.height - pdf.page.margins.bottom;
    const ensure = (h) => {
      if (pdf.y + h > bottom()) pdf.addPage();
    };

    // Title block
    pdf.font(F.B).fontSize(22).fillColor(`#${INK}`).text(t(doc.title), { width });
    if (doc.subtitle) pdf.moveDown(0.2).font(F.R).fontSize(12).fillColor(`#${MUTED}`).text(t(doc.subtitle), { width });
    pdf.moveDown(0.5);
    pdf.moveTo(left, pdf.y).lineTo(left + width, pdf.y).lineWidth(1.5).strokeColor(`#${ACCENT}`).stroke();
    pdf.moveDown(1);

    doc.sections.forEach((section, si) => {
      if (isAnswerSection(section) && si > 0) pdf.addPage();
      ensure(60);
      if (section.heading) {
        pdf.font(F.B).fontSize(15).fillColor(`#${ACCENT}`).text(t(section.heading), left, pdf.y, { width });
        pdf.moveDown(0.4);
      }
      for (const b of section.blocks) {
        pdf.fillColor(`#${INK}`);
        switch (b.type) {
          case 'paragraph':
            pdf.font(F.R).fontSize(11).text(t(b.text), left, pdf.y, { width, lineGap: 2 });
            pdf.moveDown(0.6);
            break;
          case 'bullets':
            for (const item of b.items) {
              ensure(20);
              const y = pdf.y;
              pdf.font(F.R).fontSize(11).text('•', left + 4, y, { width: 12 });
              pdf.text(t(item), left + 18, y, { width: width - 18, lineGap: 2 });
              pdf.moveDown(0.25);
            }
            pdf.moveDown(0.4);
            break;
          case 'question': {
            const n = b.number ? `${b.number}. ` : '';
            const marks = b.marks ? `  [${b.marks} marks]` : '';
            // Keep a question together with all of its options on one page.
            pdf.font(F.B).fontSize(11.5);
            let h = pdf.heightOfString(t(`${n}${b.text}${marks}`), { width, lineGap: 2 }) + 8;
            pdf.font(F.R).fontSize(11);
            for (const opt of b.options) h += pdf.heightOfString(t(`A.  ${opt}`), { width: width - 20, lineGap: 1 }) + 3;
            ensure(Math.min(h + 10, bottom() - pdf.page.margins.top));
            pdf.font(F.B).fontSize(11.5).text(t(`${n}${b.text}${marks}`), left, pdf.y, { width, lineGap: 2 });
            pdf.moveDown(0.25);
            b.options.forEach((opt, i) => {
              pdf.font(F.R).fontSize(11).text(t(`${LETTERS[i] ?? i + 1}.  ${opt}`), left + 20, pdf.y, { width: width - 20, lineGap: 1 });
              pdf.moveDown(0.15);
            });
            pdf.moveDown(0.7);
            break;
          }
          case 'answer': {
            ensure(40);
            const n = b.number ? `${b.number}. ` : '';
            pdf.font(F.B).fontSize(11).text(t(`${n}${b.text}`), left, pdf.y, { width, lineGap: 2 });
            if (b.explanation) {
              pdf.moveDown(0.15).font(F.I).fontSize(10).fillColor(`#${MUTED}`).text(t(b.explanation), left + 16, pdf.y, { width: width - 16, lineGap: 1 });
            }
            pdf.moveDown(0.6);
            break;
          }
          case 'flashcard': {
            const pad = 10;
            pdf.font(F.B).fontSize(11.5);
            const hf = pdf.heightOfString(t(b.front), { width: width - pad * 2 });
            pdf.font(F.R).fontSize(11);
            const hb = pdf.heightOfString(t(b.back), { width: width - pad * 2 });
            const h = hf + hb + pad * 3;
            ensure(h + 10);
            const y = pdf.y;
            pdf.roundedRect(left, y, width, h, 6).lineWidth(0.8).strokeColor('#D6D4CC').stroke();
            pdf.font(F.B).fontSize(11.5).fillColor(`#${INK}`).text(t(b.front), left + pad, y + pad, { width: width - pad * 2 });
            pdf.font(F.R).fontSize(11).fillColor(`#${MUTED}`).text(t(b.back), left + pad, y + pad * 2 + hf, { width: width - pad * 2 });
            pdf.y = y + h + 10;
            break;
          }
          case 'definition':
            pdf.font(F.B).fontSize(11).text(t(`${b.term}: `), left, pdf.y, { width, continued: true });
            pdf.font(F.R).text(t(b.text), { lineGap: 2 });
            pdf.moveDown(0.5);
            break;
          case 'code': {
            pdf.font(F.M).fontSize(9.5);
            const h = pdf.heightOfString(t(b.text), { width: width - 20 }) + 16;
            ensure(h + 8);
            const y = pdf.y;
            pdf.rect(left, y, width, h).fill(`#${SOFT}`);
            pdf.fillColor(`#${INK}`).text(t(b.text), left + 10, y + 8, { width: width - 20 });
            pdf.y = y + h + 10;
            break;
          }
          default:
            break;
        }
      }
      pdf.moveDown(0.6);
    });

    // Footer: title and page numbers
    const range = pdf.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i += 1) {
      pdf.switchToPage(i);
      // The footer sits inside the bottom margin; lift the margin while
      // writing it, or pdfkit treats it as overflow and adds a blank page.
      const margin = pdf.page.margins.bottom;
      pdf.page.margins.bottom = 0;
      pdf.font(F.R).fontSize(8.5).fillColor(`#${MUTED}`).text(
        t(`${doc.title}  ·  page ${i + 1} of ${range.count}`),
        left, pdf.page.height - 40, { width, align: 'center', lineBreak: false },
      );
      pdf.page.margins.bottom = margin;
    }
    pdf.end();
  });
}

// --- DOCX -----------------------------------------------------------------------

export async function renderDocx(doc) {
  const children = [new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun(doc.title)] })];
  if (doc.subtitle) children.push(new Paragraph({ children: [new TextRun({ text: doc.subtitle, italics: true, color: MUTED })], spacing: { after: 240 } }));

  doc.sections.forEach((section, si) => {
    if (section.heading) {
      children.push(new Paragraph({
        heading: HeadingLevel.HEADING_1,
        pageBreakBefore: isAnswerSection(section) && si > 0,
        children: [new TextRun(section.heading)],
      }));
    }
    let cards = [];
    const flushCards = () => {
      if (!cards.length) return;
      const cell = (text, bold) => new TableCell({
        width: { size: 50, type: WidthType.PERCENTAGE },
        margins: { top: 120, bottom: 120, left: 120, right: 120 },
        children: [new Paragraph({ children: [new TextRun({ text, bold })] })],
      });
      children.push(new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: cards.map((c) => new TableRow({ cantSplit: true, children: [cell(c.front, true), cell(c.back, false)] })),
      }));
      children.push(new Paragraph(''));
      cards = [];
    };
    for (const b of section.blocks) {
      if (b.type !== 'flashcard') flushCards();
      switch (b.type) {
        case 'paragraph':
          children.push(new Paragraph({ children: [new TextRun(b.text)], spacing: { after: 160 } }));
          break;
        case 'bullets':
          for (const item of b.items) children.push(new Paragraph({ text: item, bullet: { level: 0 } }));
          children.push(new Paragraph({ text: '', spacing: { after: 80 } }));
          break;
        case 'question':
          children.push(new Paragraph({
            keepNext: true,
            spacing: { before: 160, after: 60 },
            children: [new TextRun({ text: `${b.number ? `${b.number}. ` : ''}${b.text}`, bold: true }),
              ...(b.marks ? [new TextRun({ text: `  [${b.marks} marks]`, color: MUTED })] : [])],
          }));
          b.options.forEach((opt, i) => children.push(new Paragraph({
            indent: { left: 400 },
            keepNext: i < b.options.length - 1,
            children: [new TextRun(`${LETTERS[i] ?? i + 1}.  ${opt}`)],
          })));
          break;
        case 'answer':
          children.push(new Paragraph({
            spacing: { before: 120, after: 40 },
            children: [new TextRun({ text: `${b.number ? `${b.number}. ` : ''}${b.text}`, bold: true })],
          }));
          if (b.explanation) children.push(new Paragraph({ indent: { left: 400 }, children: [new TextRun({ text: b.explanation, italics: true, color: MUTED })] }));
          break;
        case 'flashcard':
          cards.push(b);
          break;
        case 'definition':
          children.push(new Paragraph({
            spacing: { after: 100 },
            children: [new TextRun({ text: `${b.term}: `, bold: true }), new TextRun(b.text)],
          }));
          break;
        case 'code':
          for (const line of b.text.split('\n')) {
            children.push(new Paragraph({
              shading: { type: ShadingType.CLEAR, fill: SOFT, color: 'auto' },
              children: [new TextRun({ text: line || ' ', font: 'Consolas', size: 19 })],
            }));
          }
          children.push(new Paragraph(''));
          break;
        default:
          break;
      }
    }
    flushCards();
  });

  const document = new Document({
    title: doc.title,
    styles: {
      default: { document: { run: { font: 'Calibri', size: 22, color: INK } } },
      paragraphStyles: [
        { id: 'Title', name: 'Title', basedOn: 'Normal', run: { size: 44, bold: true, color: INK }, paragraph: { spacing: { after: 120 } } },
        {
          id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal',
          run: { size: 30, bold: true, color: ACCENT },
          paragraph: { spacing: { before: 320, after: 140 }, border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: 'D6D4CC', space: 4 } } },
        },
      ],
    },
    sections: [{
      properties: { page: { margin: { top: 1100, bottom: 1100, left: 1100, right: 1100 } } },
      footers: {
        default: new Footer({
          children: [new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [new TextRun({ children: [`${doc.title}  ·  page `, PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES], size: 16, color: MUTED })],
          })],
        }),
      },
      children,
    }],
  });
  return Packer.toBuffer(document);
}

// --- PPTX -----------------------------------------------------------------------

const PER_SLIDE = 6;

/** Font size that keeps a slide's text inside the box. */
function bodySize(lines) {
  const chars = lines.reduce((n, l) => n + l.length, 0);
  if (chars > 700) return 13;
  if (chars > 480) return 15;
  if (chars > 300) return 17;
  return 20;
}

export async function renderPptx(doc) {
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE'; // 13.33 x 7.5 in
  pptx.title = doc.title;

  const frame = (slide, title) => {
    slide.background = { color: 'FFFFFF' };
    slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 0.18, h: 7.5, fill: { color: ACCENT }, line: { color: ACCENT } });
    slide.addText(title, { x: 0.6, y: 0.35, w: 12.1, h: 0.95, fontFace: 'Calibri', fontSize: 30, bold: true, color: INK, valign: 'middle', fit: 'shrink' });
  };
  const lineSlide = (title, lines, notes) => {
    const slide = pptx.addSlide();
    frame(slide, title);
    if (lines.length) {
      slide.addText(
        lines.map((l) => ({ text: l, options: { bullet: { indent: 18 }, breakLine: true, paraSpaceAfter: 8 } })),
        { x: 0.7, y: 1.5, w: 11.9, h: 5.4, fontFace: 'Calibri', fontSize: bodySize(lines), color: INK, valign: 'top' },
      );
    }
    if (notes) slide.addNotes(notes);
    return slide;
  };

  // Title slide
  const cover = pptx.addSlide();
  cover.background = { color: 'FFFFFF' };
  cover.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 13.33, h: 0.25, fill: { color: ACCENT }, line: { color: ACCENT } });
  cover.addText(doc.title, { x: 0.8, y: 2.4, w: 11.7, h: 1.6, fontFace: 'Calibri', fontSize: 40, bold: true, color: INK, fit: 'shrink' });
  if (doc.subtitle) cover.addText(doc.subtitle, { x: 0.8, y: 4.0, w: 11.7, h: 0.8, fontFace: 'Calibri', fontSize: 20, color: MUTED });

  for (const section of doc.sections) {
    const heading = section.heading || doc.title;
    let lines = [];
    const notes = [];
    let part = 0;
    const flush = () => {
      for (let i = 0; i < lines.length; i += PER_SLIDE) {
        part += 1;
        lineSlide(part > 1 ? `${heading} (cont.)` : heading, lines.slice(i, i + PER_SLIDE), notes.join('\n'));
      }
      lines = [];
    };

    for (const b of section.blocks) {
      switch (b.type) {
        case 'paragraph':
          // In a slide deck a paragraph next to bullets is speaker notes; on its own it's slide text.
          if (section.blocks.some((x) => x.type === 'bullets')) notes.push(b.text);
          else lines.push(b.text);
          break;
        case 'bullets':
          lines.push(...b.items);
          break;
        case 'definition':
          lines.push(`${b.term}: ${b.text}`);
          break;
        case 'answer':
          lines.push(`${b.number ? `${b.number}. ` : ''}${b.text}${b.explanation ? ` (${b.explanation})` : ''}`);
          break;
        case 'question': {
          flush();
          const slide = pptx.addSlide();
          frame(slide, `Question ${b.number ?? ''}${b.marks ? `  (${b.marks} marks)` : ''}`.trim());
          slide.addText(b.text, { x: 0.7, y: 1.45, w: 11.9, h: 1.7, fontFace: 'Calibri', fontSize: b.text.length > 220 ? 18 : 22, color: INK, valign: 'top', fit: 'shrink' });
          if (b.options.length) {
            slide.addText(
              b.options.map((o, i) => ({ text: `${LETTERS[i] ?? i + 1}.  ${o}`, options: { breakLine: true, paraSpaceAfter: 10 } })),
              { x: 1.0, y: 3.3, w: 11.4, h: 3.7, fontFace: 'Calibri', fontSize: 20, color: INK, valign: 'top' },
            );
          }
          break;
        }
        case 'flashcard': {
          flush();
          // Front, then back on the next slide: flip through to test yourself.
          const front = pptx.addSlide();
          front.background = { color: 'FFFFFF' };
          front.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 0.18, h: 7.5, fill: { color: ACCENT }, line: { color: ACCENT } });
          front.addText(b.front, { x: 1, y: 1.5, w: 11.3, h: 4.5, fontFace: 'Calibri', fontSize: 32, bold: true, color: INK, align: 'center', valign: 'middle', fit: 'shrink' });
          const back = pptx.addSlide();
          back.background = { color: SOFT };
          back.addText(b.front, { x: 1, y: 0.5, w: 11.3, h: 1.0, fontFace: 'Calibri', fontSize: 16, color: MUTED, align: 'center' });
          back.addText(b.back, { x: 1, y: 1.7, w: 11.3, h: 4.8, fontFace: 'Calibri', fontSize: 26, color: INK, align: 'center', valign: 'middle', fit: 'shrink' });
          break;
        }
        case 'code': {
          flush();
          const slide = pptx.addSlide();
          frame(slide, heading);
          slide.addText(b.text, {
            x: 0.7, y: 1.5, w: 11.9, h: 5.4, fontFace: 'Consolas', fontSize: b.text.length > 900 ? 11 : 14,
            color: INK, valign: 'top', fill: { color: SOFT },
          });
          break;
        }
        default:
          break;
      }
    }
    flush();
  }

  return pptx.write({ outputType: 'nodebuffer' });
}

/** Render to the requested format. Returns { buffer, fileName, mimetype }. */
export async function renderDocument(doc, format) {
  const fmt = MIME[format] ? format : 'pdf';
  const buffer = fmt === 'docx' ? await renderDocx(doc) : fmt === 'pptx' ? await renderPptx(doc) : await renderPdf(doc);
  return { buffer: Buffer.from(buffer), fileName: fileNameFor(doc.title, fmt), mimetype: MIME[fmt] };
}
