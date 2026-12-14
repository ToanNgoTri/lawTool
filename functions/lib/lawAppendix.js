// ─── Phụ lục / văn bản kèm theo (port nextLawTool app/lib/lawAppendix.js) ─────
//
// Lấy PHỤ LỤC / VĂN BẢN BAN HÀNH KÈM THEO (quy chế, quy định, danh mục…) nằm SAU
// khối chữ ký "Nơi nhận" (docitem-9) — KỂ CẢ biểu mẫu ("Mẫu số …"): từ 2026-12-03
// giữ toàn văn biểu mẫu (trước đó bỏ, phụ lục chỉ gồm biểu mẫu như Phụ lục I
// TT 54/2026/TT-BNNMT mất hẳn). Mỗi biểu mẫu là 1 đề mục "Mẫu số 01: TÊN MẪU".
//
// Cách lưu (khớp lawMachine + lawRNTool):
//  - Mỗi phụ lục là 1 mục cấp cao NỐI VÀO CUỐI `content`:
//      { "\u2062" + tên phụ lục: <cùng dạng content: Chương/Điều…> }
//    hoặc khi không có Điều: { "\u2062" + tên: [{ " ": "nội dung" }] }
//  - Ký tự đầu khóa U+2062 (vô hình) để app mới nhận ra phụ lục; app cũ hiện tên
//    bình thường (như 1 Điều).
//  - Bảng trong phụ lục dùng chung cơ chế lib/lawTables.js.
//
// Luồng (cheerio, xem scrape.js parseDetail):
//  1. planAppendixBlocks  -> chia khối sau docitem-9 thành phụ lục, XOÁ biểu mẫu khỏi DOM
//     (phải TRƯỚC extractContentTables để bảng của biểu mẫu không bị lấy)
//  2. readAppendix        -> [{ title, text }] (sau khi đã thay bảng)

const APPENDIX_MARK = "\u2062";

function isAppendixKey(key) {
  return typeof key === "string" && key.startsWith(APPENDIX_MARK);
}

// không dùng \b: \b chỉ hiểu chữ ASCII, sau "ố"/"ụ" không có ranh giới từ
const FORM_HEAD_RE = /^m[ẫa]u\s*s[ốo](?=[\s.:]|$)/iu; // "Mẫu số 01", "MẪU SỐ 01"
const SECTION_HEAD_RE = /^ph[ụu]\s*l[ụu]c(?=[\s.:]|$)/iu; // "Phụ lục", "PHỤ LỤC II"
// đề mục BÊN TRONG phụ lục (không mở phụ lục mới): "Phần I", "Chương II", "Mục 1"
const INNER_HEAD_RE = /^(phần|chương|mục)\s+(thứ\s+\S+|[IVXLC]+|\d+)(?=[\s.:]|$)/iu;
// dòng rác / quốc hiệu, tiêu ngữ (chỉ lấy NỘI DUNG phụ lục)
const NOISE_LINE_RE =
  /^(tải biểu mẫu|đang theo dõi|_+|-+|cộng\s+h(?:òa|oà)\s+xã\s+hội\s+chủ\s+nghĩa\s+việt\s+nam|độc lập\s*[-–—]\s*tự do\s*[-–—]\s*hạnh phúc)$/iu;
// "HÒA" và "HOÀ" (dấu kiểu cũ) đều có thật — nhiều biểu mẫu TT 54/2026 ghi "CỘNG HOÀ"
const NATIONAL_TITLE_RE = /cộng\s+h(?:òa|oà)\s+xã\s+hội\s+chủ\s+nghĩa\s+việt\s+nam/iu;

// Bảng dàn trang ĐẦU văn bản/biểu mẫu (cơ quan | Số | quốc hiệu | ngày tháng): ngắn,
// ~150–220 ký tự. Bảng dài hơn hoặc lồng bảng mà có quốc hiệu là CẢ biểu mẫu dàn
// trong bảng (vd chứng chỉ Mẫu số 16 TT 54/2026, 459 ký tự) — xoá là mất cả mẫu.
function isNationalHeaderTable($, t) {
  const text = $(t).text().replace(/\s+/g, " ").trim();
  return NATIONAL_TITLE_RE.test(text) && text.length <= 300 && $(t).find("table").length === 0;
}

function cleanLines(text) {
  return String(text || "")
    .replace(/ /g, " ")
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l) => l && !NOISE_LINE_RE.test(l));
}

// "Phụ lục", "Phụ lục II", "Phụ lục số 3a", "Phụ lục A" (chữ cái IN HOA: phụ lục kiểu
// tiêu chuẩn — TT 217/2026/TT-BQP có Phụ lục A, B, C, D) — cả dòng chỉ có vậy.
const PL_ONLY_RE = /^[Pp][Hh][ỤụUu]\s*[Ll][ỤụUu][Cc](?:\s+(?:[Ss][Ốố]\s+)?(?:[IVXLC]+|\d+[a-zđ]*|[A-ZĐ]))?\.?\s*$/u;

// Tách tên phụ lục ở đầu khối tiêu đề. Tên gồm các dòng tới hết cụm
// "(Ban hành) kèm theo …)"; không có cụm đó thì lấy dòng đầu (+ dòng 2 nếu dòng
// đầu chỉ là "Phụ lục I").
function splitAppendixTitle(text) {
  const lines = cleanLines(text);
  if (!lines.length) return { title: "", rest: [] };
  let end = -1;
  const k = lines.slice(0, 6).findIndex((l) => /^\(.*kèm theo/i.test(l));
  if (k !== -1) {
    end = k;
    for (let j = k; j < Math.min(lines.length, k + 4); j++) {
      end = j;
      if (/\)\s*$/.test(lines[j])) break;
    }
  } else if (PL_ONLY_RE.test(lines[0]) && lines[1]) {
    // "Phụ lục A" / "Phụ lục II" đứng riêng 1 dòng → ghép dòng tên phía dưới, cả các
    // dòng nối tiếp viết thường ("… môn học" / "cho sinh viên …" — TT 217/2026/TT-BQP)
    end = 1;
    while (end + 1 < Math.min(lines.length, 5) && /^[a-zà-ỹđ]/u.test(lines[end + 1])) end++;
  } else {
    end = 0;
  }
  return {
    title: lines.slice(0, end + 1).join(" "),
    rest: lines.slice(end + 1),
  };
}

// blocks: [{ idx, cls, text, hasTable }] — các khối sau docitem-9, theo thứ tự.
// Trả về { sections: [{ blocks: [idx…], titled }], remove: [idx…] }.
//  - Mở phụ lục mới: "Phụ lục …", docitem-13 (tên văn bản kèm theo, vd "ĐỊNH MỨC
//    CHI PHÍ … (Ban hành kèm theo …)"), docitem-1 không phải "Phần/Chương/Mục".
//  - "Phần I", "Chương II", "Mẫu số 01"… là đề mục BÊN TRONG phụ lục đang mở.
//  - Bỏ: quốc hiệu (docitem-8 / khối chỉ có "CỘNG HÒA XÃ HỘI…").
//  - Biểu mẫu GIỮ như nội dung phụ lục (đầu mẫu có quốc hiệu: bảng dàn trang bị
//    bỏ ở planAppendixBlocks/readAppendix, còn lại toàn văn).
function planAppendix(blocks) {
  const sections = [];
  const remove = [];
  let cur = null;
  const moSection = () => {
    // nội dung sau chữ ký mà không có tên phụ lục (vd bắt đầu luôn bằng "Phần I" / "Mẫu số 01")
    cur = { title: "", titled: false, blocks: [], forms: 0, body: 0, headHasBody: false };
    sections.push(cur);
  };

  for (const b of blocks || []) {
    const cls = b.cls || "";
    if (/\bdocitem-9\b/.test(cls)) continue; // nơi nhận
    const lines = cleanLines(b.text);
    if (!lines.length) continue;
    const head = lines[0];
    // docitem-8 thường chỉ là quốc hiệu đầu phụ lục — trừ khi chung khối có luôn tên
    // phụ lục ("CHƯƠNG TRÌNH … (Kèm theo Thông tư …)", TT 107/2026/TT-BGDĐT): bỏ
    // khối thì phụ lục mất tên, chỉ còn "Phụ lục"
    if (
      /\bdocitem-8\b/.test(cls) &&
      !SECTION_HEAD_RE.test(head) &&
      !lines.slice(0, 6).some((l) => /^\(.*kèm theo/iu.test(l))
    )
      continue;

    // biểu mẫu: xét TRƯỚC khối quốc hiệu — khối "Mẫu số 01" ngắn có bảng
    // cơ quan + quốc hiệu ở đầu, không được coi là khối đầu văn bản mà bỏ
    if (FORM_HEAD_RE.test(head)) {
      if (!cur) moSection();
      cur.blocks.push(b.idx);
      cur.forms++;
      cur.body++;
      continue;
    }

    // khối chỉ là đầu văn bản (cơ quan + quốc hiệu) không nằm trong docitem-8
    if (NATIONAL_TITLE_RE.test(b.text) && lines.join(" ").length < 400) {
      remove.push(b.idx);
      continue;
    }

    const isInner = INNER_HEAD_RE.test(head);
    const isHead =
      /\bdocitem-8\b/.test(cls) ||
      SECTION_HEAD_RE.test(head) ||
      /\bdocitem-13\b/.test(cls) ||
      (/\bdocitem-1\b/.test(cls) && !isInner);
    if (isHead) {
      const { title, rest } = splitAppendixTitle(b.text);
      cur = {
        title,
        titled: true,
        blocks: [b.idx],
        forms: 0,
        body: 0,
        // khối tiêu đề tự mang nội dung (vd bảng danh mục nằm chung khối)
        headHasBody: !!b.hasTable || rest.join(" ").length > 200,
      };
      sections.push(cur);
      continue;
    }

    if (!cur) moSection();
    cur.blocks.push(b.idx);
    cur.body++;
  }

  const kept = [];
  // Mọi tiêu đề phụ lục THẤY trên trang + có biểu mẫu hay không
  // -> findMissingAppendix biết phụ lục nào trang chưa đăng.
  const seen = sections.map((s) => s.title).filter(Boolean);
  const hadForms = sections.some((s) => s.forms > 0) || blocksHaveForm(blocks);
  for (const s of sections) {
    // chỉ bỏ phụ lục RỖNG (có tên mà không có nội dung nào)
    if (s.body === 0 && !s.headHasBody) remove.push(...s.blocks);
    else kept.push({ blocks: s.blocks, titled: s.titled });
  }
  return { sections: kept, remove, seen, hadForms };
}

function blocksHaveForm(blocks) {
  return (blocks || []).some((b) => {
    const head = cleanLines(b.text)[0];
    return !!head && FORM_HEAD_RE.test(head);
  });
}

// ─── Phụ lục bị thiếu ─────────────────────────────────────────────────────────
// luatvietnam.vn hay đăng THÂN văn bản trước, phụ lục đăng sau vài ngày (vd
// 62/2026/TT-BNNMT). Lúc đó trang không có khối phụ lục -> appendix rỗng, push
// lên là mất phụ lục (và văn bản đã có trong Mongo nên lần quét sau bị bỏ qua).
// Ở đây dò phụ lục mà NỘI DUNG nhắc tới của CHÍNH văn bản này, so với phụ lục
// thấy trên trang (seen) + phụ lục đang có (appendix, kể cả user tự thêm).
// Trả về danh sách tên phụ lục còn thiếu ([] = đủ).
const ROMAN_OR_NUM = "([IVXLC]+|\\d+[a-zđ]?)";
const REF_RE = new RegExp(`ph[ụu]\\s*l[ụu]c\\s+(?:số\\s+)?${ROMAN_OR_NUM}(?=[\\s.,;:)]|$)`, "giu");
const TITLE_NUM_RE = new RegExp(`^\\s*ph[ụu]\\s*l[ụu]c\\s+(?:số\\s+)?${ROMAN_OR_NUM}`, "iu");
// "kèm theo Thông tư này", "kèm theo Quyết định này"…
const OWN_ATTACH_RE = /kèm theo\s+(thông tư|nghị định|quyết định|nghị quyết|chỉ thị|luật|pháp lệnh)(\s+liên tịch)?\s+này/iu;
// tham chiếu phụ lục của văn bản KHÁC: "Phụ lục II Nghị định số 08/2022/NĐ-CP",
// "Phụ lục I của Thông tư số 09/2026/TT-BCT"
const OTHER_DOC_RE =
  /(thông tư|nghị định|quyết định|nghị quyết|luật|pháp lệnh|văn bản hợp nhất)(\s+liên tịch)?\s+(số\s+)?\d+\/|\d+\/\d{4}\/[A-ZĐ]/iu;

// isAmending: văn bản sửa đổi / bổ sung / bãi bỏ -> "Phụ lục 8" trần thường là
// phụ lục của văn bản BỊ sửa, chỉ tính khi ghi rõ "kèm theo Thông tư này".
function findMissingAppendix(content, appendix, seen, hadForms, isAmending) {
  // Phần trong ngoặc kép “…” là lời văn của văn bản bị sửa ("Thông tư này" trong
  // đó là văn bản cũ) -> bỏ trước khi dò.
  const text = String(content || "").replace(/“[^“”]*”/g, " ");
  const titles = [
    ...(seen || []),
    ...(Array.isArray(appendix) ? appendix : []).map((a) => (a && a.title) || ""),
  ];
  const haveNums = new Set();
  for (const t of titles) {
    const m = String(t).match(TITLE_NUM_RE);
    if (m) haveNums.add(m[1].toUpperCase());
  }
  const haveAny = titles.some((t) => String(t).trim()) || !!hadForms;

  const wantNums = [];
  let m;
  REF_RE.lastIndex = 0;
  while ((m = REF_RE.exec(text))) {
    // phần còn lại của câu sau "Phụ lục X"
    const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 160).split(/[;\n]|\.\s/)[0];
    const own = OWN_ATTACH_RE.test(tail);
    if (!own && (isAmending || OTHER_DOC_RE.test(tail))) continue;
    const num = m[1].toUpperCase();
    if (!wantNums.includes(num)) wantNums.push(num);
  }

  const missing = wantNums.filter((n) => !haveNums.has(n)).map((n) => `Phụ lục ${n}`);
  // Không đánh số ("Phụ lục ban hành kèm theo Thông tư này", "ban hành kèm theo
  // Quyết định này Quy chế…") mà trang không có phụ lục / biểu mẫu nào.
  if (!missing.length && !wantNums.length && !haveAny) {
    const own = text.match(new RegExp(`[^\\n]{0,80}${OWN_ATTACH_RE.source}`, "iu"));
    if (own && !/m[ẫa]u\s*s[ốo]/iu.test(own[0])) missing.push("Phụ lục / văn bản kèm theo");
  }
  return missing;
}

// texts: [[text khối 1, text khối 2…], …] theo plan.sections (đọc SAU khi thay bảng)
function buildAppendixSections(texts, sections) {
  const out = [];
  (texts || []).forEach((blockTexts, k) => {
    if (!blockTexts || !blockTexts.length) return;
    const titled = !sections || !sections[k] || sections[k].titled !== false;
    const { title, rest } = titled
      ? splitAppendixTitle(blockTexts[0])
      : { title: "", rest: cleanLines(blockTexts[0]) };
    const body = [...rest, ...blockTexts.slice(1).flatMap((t) => cleanLines(t))].join("\n");
    if (!body.trim()) return;
    out.push({ title: title || "Phụ lục", text: body });
  });
  return out;
}

// ─── Text phụ lục -> cấu trúc content ─────────────────────────────────────────
// Không dùng convertContent: nó chỉ hiểu văn bản BẮT ĐẦU bằng Chương/Phần/Điều và
// đòi mỗi Phần/Chương phải có Điều (Phần chỉ có mục "1.", "1.1." -> lỗi
// RemoveNoOrder). Ở đây tách theo đề mục Phần > Chương > Mục, Điều thành mục lá,
// đoạn chữ còn lại thành mục lá " ".
//   [{ "Phần I: TÊN": [ { " ": "…" }, { "Chương I: TÊN": [ { "Điều 1: …": "…" } ] } ] }]
const HEADINGS = [
  { level: 1, label: "Phần", re: /^phần\s+(thứ\s+\S+|[IVXLC]+|\d+)(?=[\s.:]|$)[.:]?\s*(.*)$/iu },
  { level: 2, label: "Chương", re: /^chương\s+([IVXLC]+|\d+)(?=[\s.:]|$)[.:]?\s*(.*)$/iu },
  { level: 3, label: "Mục", re: /^mục\s+([IVXLC]+|\d+)(?=[\s.:]|$)[.:]?\s*(.*)$/iu },
  // biểu mẫu: cấp dưới Mục (mẫu hay nằm trong Phần/Chương của phụ lục; trong mẫu
  // hiếm khi có Phần/Chương/Mục). Tên mẫu là dòng HOA ngay sau ("ĐƠN ĐĂNG KÝ …").
  // "QUY TRÌNH 01: GIÁM ĐỊNH …" (TT 184, 185/2026/TT-BCA): mỗi quy trình có Điều 1…
  // riêng -> phải là đề mục, không thì Điều của mọi quy trình dàn phẳng lẫn nhau.
  { level: 4, label: "Quy trình", re: /^quy\s+trình\s+(?:số\s+)?(\d+[a-zđ]*)(?=[\s.:]|$)[.:]?\s*(.*)$/iu },
  { level: 4, label: "Mẫu số", re: /^m[ẫa]u\s*s[ốo]\s+(\d+[a-zđ]*(?:[.\-/]\d+[a-zđ]*)*)(?=[\s.:]|$)[.:]?\s*(.*)$/iu },
];
const ARTICLE_RE = /^(Điều|Ðiều)\s+(\d+[a-zđ]*)(?=[\s.:]|$)[.:]?\s*(.*)$/iu;
const TABLE_LINE_RE = /^[\u2063\u2064]/;

function matchHeading(line) {
  if (line.length > 250 || TABLE_LINE_RE.test(line)) return null;
  for (const h of HEADINGS) {
    const m = line.match(h.re);
    if (m) return { level: h.level, label: h.label, num: m[1], name: m[2] };
  }
  return null;
}

// dòng tên đề mục viết HOA nằm ở dòng sau ("Phần I" / "ĐỊNH MỨC CHI PHÍ …")
function isUpperTitleLine(line) {
  return (
    line.length <= 200 &&
    !TABLE_LINE_RE.test(line) &&
    !/^\d/.test(line) &&
    /\p{Lu}/u.test(line) &&
    line === line.toLocaleUpperCase("vi")
  );
}

function parseAppendixBody(text) {
  const lines = String(text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const root = { children: [] };
  const stack = [{ level: 0, node: root }];
  let buf = [];
  let article = null;
  const cur = () => stack[stack.length - 1].node;
  const flushText = () => {
    if (buf.length) cur().children.push({ " ": buf.join("\n") });
    buf = [];
  };
  const flushArticle = () => {
    if (article) cur().children.push({ [article.title]: article.lines.join("\n") });
    article = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h = matchHeading(line);
    if (h) {
      flushArticle();
      flushText();
      // tên đề mục + các dòng viết HOA ngay sau (tên dài bị xuống dòng; tối đa 3 dòng)
      const parts = h.name.trim() ? [h.name.trim()] : [];
      while (
        parts.length < 3 &&
        i + 1 < lines.length &&
        !matchHeading(lines[i + 1]) &&
        !ARTICLE_RE.test(lines[i + 1]) &&
        isUpperTitleLine(lines[i + 1])
      ) {
        parts.push(lines[++i]);
      }
      const name = parts.join(" ");
      const key = `${h.label} ${h.num}${name ? `: ${name}` : ""}`;
      while (stack.length > 1 && stack[stack.length - 1].level >= h.level) stack.pop();
      const node = { children: [] };
      cur().children.push({ [key]: node.children });
      stack.push({ level: h.level, node });
      continue;
    }
    const a = line.match(ARTICLE_RE);
    if (a) {
      flushArticle();
      flushText();
      article = { title: `Điều ${a[2]}${a[3] ? `: ${a[3]}` : ""}`, lines: [] };
      continue;
    }
    if (article) article.lines.push(line);
    else buf.push(line);
  }
  flushArticle();
  flushText();
  return root.children;
}

// ─── cheerio ───────────────────────────────────────────────────────────────────

// Chia các khối sau docitem-9 (con trực tiếp của body) thành phụ lục và XOÁ khối
// biểu mẫu / quốc hiệu khỏi DOM. Trả về { sections: [{ els: [phần tử…], titled }]
// cho readAppendix, seen: [tên mọi phụ lục trên trang], hadForms }.
// innerText($, el): hàm lấy text giống trình duyệt của scrape.js.
function planAppendixBlocks($, body, innerText) {
  const children = body.children().toArray();
  let start = children.findIndex((el) => /\bdocitem-9\b/.test($(el).attr("class") || ""));
  if (start === -1) {
    // Trang không đánh class docitem-* (vd 74/2026/TT-BCT): cả thân văn bản +
    // chữ ký nằm trong 1 div, mỗi phụ lục là 1 div riêng phía sau -> phụ lục bắt
    // đầu từ khối (không phải khối đầu) có dòng đầu "PHỤ LỤC …".
    const first = children.findIndex((el, i) => {
      if (i === 0) return false;
      const head = cleanLines(innerText($, el).slice(0, 300))[0];
      return !!head && SECTION_HEAD_RE.test(head);
    });
    if (first === -1) return { sections: [], seen: [], hadForms: false, startEl: null };
    start = first - 1;
  }
  const after = children.slice(start + 1);
  const blocks = after.map((el, idx) => {
    const cls = $(el).attr("class") || "";
    // khối "Phụ lục đính kèm / Tải về" cuối trang: không phải nội dung
    if (/\bdownload-files\b/.test(cls)) return { idx, cls, text: "", hasTable: false };
    // Đầu khối phụ lục hay là nút "Tải biểu mẫu" + bảng (cơ quan | quốc hiệu) rồi
    // mới tới "PHỤ LỤC I…" (vd 184, 185/2026/TT-BCA) -> xét dòng đầu trên bản
    // đã bỏ 2 thứ đó, không thì tiêu đề phụ lục không được nhận ra (dồn mọi phụ
    // lục vào 1) hoặc cả khối tiêu đề bị coi là khối quốc hiệu mà xoá.
    const $c = $(el).clone();
    $c.find(".document-tip, .div-taibieumau").remove();
    let stripped = false;
    $c.find("table").each((_, t) => {
      if (isNationalHeaderTable($, t)) {
        $(t).remove();
        stripped = true;
      }
    });
    let text = innerText($, $c).slice(0, 1500);
    // khối CHỈ có bảng quốc hiệu: giữ text gốc để planAppendix xoá như khối đầu văn bản
    if (stripped && !cleanLines(text).length) text = innerText($, el).slice(0, 1500);
    return { idx, cls, text, hasTable: $c.find("table").length > 0 };
  });
  const plan = planAppendix(blocks);
  plan.remove.forEach((i) => $(after[i]).remove());
  // Bảng dàn trang có quốc hiệu (đầu văn bản / bìa QCVN trong phụ lục): bỏ NGAY,
  // trước extractContentTables — để tới readAppendix thì bảng đã thành dòng bảng.
  plan.sections.forEach((s) =>
    s.blocks.forEach((i) =>
      $(after[i])
        .find("table")
        .each((_, t) => {
          if (isNationalHeaderTable($, t)) $(t).remove();
        }),
    ),
  );
  return {
    sections: plan.sections.map((s) => ({ els: s.blocks.map((i) => after[i]), titled: s.titled })),
    seen: plan.seen,
    hadForms: plan.hadForms,
    // khối đầu vùng phụ lục: parseDetail dừng lấy content tại đây
    startEl: after[0] || null,
  };
}

// Đọc text từng phụ lục (gọi SAU extractContentTables) -> [{ title, text }]
function readAppendix($, sections, innerText) {
  const list = sections || [];
  const texts = list.map((s) =>
    s.els.map((el) => {
      $(el).find(".div-taibieumau, .document-tip").remove();
      // bảng dàn trang đầu văn bản (cơ quan + quốc hiệu): chỉ lấy NỘI DUNG
      $(el)
        .find("table")
        .each((_, t) => {
          if (isNationalHeaderTable($, t)) $(t).remove();
        });
      return innerText($, el);
    }),
  );
  return buildAppendixSections(texts, list);
}

module.exports = {
  APPENDIX_MARK,
  isAppendixKey,
  splitAppendixTitle,
  planAppendix,
  buildAppendixSections,
  parseAppendixBody,
  findMissingAppendix,
  planAppendixBlocks,
  readAppendix,
};
