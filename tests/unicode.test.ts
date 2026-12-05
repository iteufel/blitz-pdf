import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { renderPdf, renderPdfInWorker } from "blitz-pdf";
import { inspect } from "./helpers";

// PDF.js currently ignores /ActualText, which PDF requires for glyphs with
// multiple Unicode meanings and many-to-many shaping clusters. Use an
// independent, ActualText-aware reader for exact code-point assertions.
async function inspectUnicode(bytes: Uint8Array, mode = "-raw") {
  const result = await inspect(bytes);
  const extracted = spawnSync("pdftotext", [mode, "-enc", "UTF-8", "-", "-"], { input: bytes, encoding: "utf8" });
  if (extracted.error) throw new Error("Unicode tests require Poppler's pdftotext (brew install poppler / apt-get install poppler-utils)", { cause: extracted.error });
  expect(extracted.status, extracted.stderr).toBe(0);
  const unicode = extracted.stdout.split("\f").slice(0, -1).map(page => page
    .replace(/[\u202a-\u202e]/g, "") // Poppler inserts bidi display controls.
    .replace(/\s+/g, " ").trim());
  expect(unicode).toHaveLength(result.pages.length);
  return { ...result, unicode };
}

const equivalentShapes = ["é", "e\u0301", "fi", "ﬁ", "ffi", "ﬃ"];

test.each([["literal", "\u0002"], ["decimal entity", "&#2;"], ["hex entity", "&#x02;"]])("ignores STX in rendered text: %s", async (_, control) => {
  const result = await inspectUnicode(await renderPdf(`<p>be${control}fore${control}after</p>`));
  expect(result.unicode).toEqual(["beforeafter"]);
  expect(result.images).toHaveLength(0);
});

test("ignores text controls before shaping without changing whitespace or Unicode", async () => {
  const controls = String.fromCharCode(...Array.from({ length: 31 }, (_, i) => i + 1)
    .filter(code => ![9, 10, 12, 13].includes(code)), 127);
  const html = (control: string) => `<p>é${control}é fi${control}ffi\tA\nB\r\nC\fD</p><pre>E\nF\r\nG</pre>`;
  const expected = await inspectUnicode(await renderPdf(html("")));
  const result = await inspectUnicode(await renderPdf(html(controls)));
  expect(result.unicode).toEqual(expected.unicode);
  // Ignored controls must not leave gaps or disrupt shaping/line layout.
  // PDF.js assigns a new internal font name for each opened document.
  const geometry = (page: typeof result.pages[number]) => page.items.map(({ fontName, ...item }) => item);
  expect(geometry(result.pages[0])).toEqual(geometry(expected.pages[0]));
});

test("ignores STX in form values, generated text, and list markers", async () => {
  const result = await inspectUnicode(await renderPdf(`<style>
    .generated::before { content: "Gen\\2 erated" }
    li { list-style-type: "Mar\\2 ker " }
  </style><input value="In&#2;put"><textarea>Text\u0002area</textarea>
  <p class="generated"></p><ul><li>Outside</li><li style="list-style-position:inside">Inside</li></ul>`));
  expect(result.unicode).toEqual(["Input Textarea Generated Outside Marker Marker Inside"]);
});

test("ignores STX in worker body and margin templates", async () => {
  const result = await inspectUnicode(await renderPdfInWorker("<p>Bo\u0002dy</p>", {
    margin: 40,
    headerTemplate: "<div>Head&#2;er</div>",
    footerTemplate: "<div>Foot&#x02;er</div>",
  }));
  expect(result.unicode).toEqual(["Body Header Footer"]);
});

test("renders control-only content and keeps subsequent renders usable", async () => {
  const result = await inspectUnicode(await renderPdf("<p>\u0002&#2;&#x02;</p>"));
  expect(result.unicode).toEqual([""]);
  expect(result.pages[0].hasText).toBe(false);
  expect((await inspectUnicode(await renderPdf("<p>Still usable</p>"))).unicode).toEqual(["Still usable"]);
});

test("preserves tab stops and exports the surrounding text through both render paths", async () => {
  const rows = (tab4: string, tab8: string, tab0: string) => `<style>
    div { white-space: pre-wrap; font: 16px monospace }
    .short { tab-size: 4 }
    .none { tab-size: 0 }
  </style>
  <div class="short">A<span>${tab4}</span>B</div>
  <div>AB${tab8}C</div>
  <div class="none">C${tab0}D</div>`;
  const reference = await inspectUnicode(await renderPdf(rows("   ", "      ", "")));
  const expectedItems = reference.pages[0].items.filter(item => item.str.trim());
  for (const render of [renderPdf, renderPdfInWorker]) {
    const result = await inspectUnicode(await render(rows("\t", "&#9;", "\t")));
    expect(result.unicode).toEqual(["A B AB C CD"]);
    expect(result.pages).toHaveLength(1);
    const items = result.pages[0].items.filter(item => item.str.trim());
    expect(items.map(item => item.str)).toEqual(expectedItems.map(item => item.str));
    for (const [i, item] of items.entries()) {
      expect(item.transform[4]).toBeCloseTo(expectedItems[i].transform[4], 2);
      expect(item.transform[5]).toBeCloseTo(expectedItems[i].transform[5], 2);
    }
  }
});

test("uses length-based tab stops when wrapping preserved whitespace", async () => {
  const html = `<style>
    div { white-space: pre-wrap; font: 16px monospace; width: 48px }
  </style>
  <div style="tab-size: 32px">A&#9;B</div>
  <div style="tab-size: 44px">C&#9;D</div>`;
  const { pages } = await inspectUnicode(await renderPdf(html));
  const items = pages[0].items.filter(item => item.str.trim());
  const [a, b, c, d] = items;
  expect(items.map(item => item.str)).toEqual(["A", "B", "C", "D"]);
  expect(b.transform[4] - a.transform[4]).toBeCloseTo(32 * 0.75, 2);
  expect(b.transform[5]).toBeCloseTo(a.transform[5], 2);
  expect(d.transform[4]).toBeCloseTo(c.transform[4], 2);
  expect(d.transform[5]).toBeLessThan(c.transform[5]);
});

test("preserves distinct Unicode sequences that shape to identical glyphs", async () => {
  const result = await inspectUnicode(await renderPdf(equivalentShapes.map(text => `<p>${text}</p>`).join("")));
  expect(result.unicode).toEqual([equivalentShapes.join(" ")]);
  expect(result.images).toHaveLength(0);
  expect(result.embeddedFonts.length).toBeGreaterThan(0);
  expect(result.unicodeMaps.length).toBeGreaterThan(0);
});

test("associates Unicode with painted runs when hidden nodes and flex order change traversal", async () => {
  const result = await inspectUnicode(await renderPdf(`<style>
    .hidden { visibility: hidden } .flex { display: flex; flex-direction: column }
    .first { order: -1 } p { margin: 0 }
  </style><p class="hidden">ﬁ</p><div class="flex"><p>fi</p><p class="first">ﬁ</p></div>
  <p style="display:none">é</p><p>é</p><p>é</p>
  <div style="height:0;overflow:hidden">fi</div><p>ﬁ</p>`));
  expect(result.unicode).toEqual(["ﬁ fi é é ﬁ"]);
});

test("keeps Unicode aligned when the painter skips invisible glyph runs", async () => {
  const result = await inspectUnicode(await renderPdf(`<style>
    .transparent { color: transparent }
    .empty { font-size: 0 }
    .shadow { text-shadow: 1px 1px #aaa }
  </style><p><span class="transparent">fi</span><span class="shadow">ﬁ</span>
  <span class="empty">é</span>é</p>`));
  expect(result.unicode).toEqual(["ﬁ é"]);
});

test("preserves Unicode independently on each page and in margin templates", async () => {
  const result = await inspectUnicode(await renderPdf('<p>fi</p><p style="break-before:page">ﬁ</p>', {
    margin: "40px",
    // Keep the two-line templates within 40px independently of font metrics.
    headerTemplate: '<div style="font:14px/18px sans-serif"><div>é</div><div>é</div></div>',
    footerTemplate: '<div style="font:14px/18px sans-serif"><div>ffi</div><div>ﬃ</div></div>',
  }));
  expect(result.pages).toHaveLength(2);
  for (const [i, text] of result.unicode.entries()) {
    expect(text).toBe(`${i === 0 ? "fi" : "ﬁ"} é é ffi ﬃ`);
  }
});

test("keeps form values separate from identically shaped body text", async () => {
  const result = await inspectUnicode(await renderPdf('<p>fi</p><input value="ﬁ"><p>é</p><textarea>é</textarea>'));
  expect(result.unicode).toEqual(["fi ﬁ é é"]);
});

test("preserves multilingual and supplementary-plane text through the worker API", async () => {
  const lines = ["Grüße café €", "Ελληνικά", "Русский Українська", "😀", "x́ q̇", ...equivalentShapes];
  const result = await inspectUnicode(await renderPdfInWorker(lines.map(text => `<p>${text}</p>`).join("")));
  expect(result.unicode).toEqual([lines.join(" ")]);
  expect(result.images).toHaveLength(0);
});

test.each(["مرحبا بالعالم", "שלום עולם"])("preserves shaped RTL text: %s", async text => {
  const result = await inspectUnicode(await renderPdf(`<p dir="rtl">${text}</p>`), "-layout");
  expect(result.unicode).toEqual([text]);
});

test("preserves CJK, supplementary ideographs, and composed/decomposed Hangul with supplied fonts", async () => {
  const font = await readFile(new URL("fixtures/fonts/NotoSansCJKsc-Regular.otf", import.meta.url));
  const lines = ["中文 日本語 한국어 𠮷", "한", "한"];
  const result = await inspectUnicode(await renderPdf(`<style>p { font-family: 'Noto Sans CJK SC' }</style>${lines.map(text => `<p>${text}</p>`).join("")}`, { fonts: [font] }));
  expect(result.unicode).toEqual([lines.join(" ")]);
  expect(result.images).toHaveLength(0);
});

test("preserves reordered Indic clusters and equivalent Unicode through asynchronous font loading", async () => {
  const font = await readFile(new URL("fixtures/fonts/NotoSansDevanagari-Regular.ttf", import.meta.url));
  const lines = ["नमस्ते दुनिया", "क़", "क़", "हिन्दी", "क्षि"];
  const result = await inspectUnicode(await renderPdf(`<style>
    @font-face { font-family: Indic; src: url(indic.ttf) } p { font-family: Indic }
  </style>${lines.map(text => `<p>${text}</p>`).join("")}`, { assets: async () => font }));
  expect(result.unicode).toEqual([lines.join(" ")]);
  expect(result.images).toHaveLength(0);
});

test("preserves Unicode as a single line falls back across supplied and bundled fonts", async () => {
  const fonts = await Promise.all(["NotoSansCJKsc-Regular.otf", "NotoSansDevanagari-Regular.ttf"]
    .map(name => readFile(new URL(`fixtures/fonts/${name}`, import.meta.url))));
  const text = "café Ελληνικά 中文 नमस्ते 한국어 😀";
  const result = await inspectUnicode(await renderPdf(`<p style="font-family:'Noto Sans CJK SC','Noto Sans Devanagari',sans-serif">${text}</p>`, { fonts }));
  expect(result.unicode).toEqual([text]);
  // Noto Sans and the bundled emoji fallback are separate from the two supplied fonts.
  expect(result.embeddedFonts).toHaveLength(4);
  expect(result.images).toHaveLength(0);
});

test("retains source identity when table headers replay on subsequent pages", async () => {
  const result = await inspectUnicode(await renderPdf(`<style>
    table { border-collapse: collapse } td, th { padding: 10px; font-weight: normal }
  </style><table><thead><tr><th>ﬁ</th><th>é</th></tr></thead><tbody>
    ${Array.from({ length: 12 }, () => '<tr><td>fi</td><td>é</td></tr>').join("")}
  </tbody></table>`, { width: 240, height: 180, margin: 10 }));
  expect(result.pages.length).toBeGreaterThan(1);
  for (const text of result.unicode) expect(text).toStartWith("ﬁ é fi é");
  expect(result.unicode.join(" ").match(/fi é/g)).toHaveLength(12);
});

test("maps style-split, wrapped, transformed, and overlapping runs independently", async () => {
  const result = await inspectUnicode(await renderPdf(`<style>
    body { min-height: 260px } p { width: 45px } .overlap { position: absolute; top: 200px; left: 20px }
  </style><p><span style="color:red">fi</span> <span style="color:blue">ﬁ</span> ffi ﬃ é é</p>
  <div class="overlap">fi</div><div class="overlap">ﬁ</div>
  <div style="transform:translateX(20px)">é</div><div>é</div>`));
  expect(result.unicode).toEqual(["fi ﬁ ffi ﬃ é é é é fi ﬁ"]);
});

test("retains Unicode mappings in automatic page numbers", async () => {
  const result = await inspectUnicode(await renderPdf('<p>fi</p><p style="break-before:page">ﬁ</p>', {
    pageNumbers: { template: "é é fi ﬁ ffi ﬃ {page}/{pages}" },
  }));
  expect(result.unicode).toEqual(["fi é é fi ﬁ ffi ﬃ 1/2", "ﬁ é é fi ﬁ ffi ﬃ 2/2"]);
});

test("does not let missing glyph failures corrupt subsequent Unicode renders", async () => {
  await expect(renderPdf("<p>\u{10ffff}</p>")).rejects.toThrow("PDF/A-3u export failed");
  expect((await inspectUnicode(await renderPdf("<p>é</p><p>é</p>"))).unicode).toEqual(["é é"]);
});
